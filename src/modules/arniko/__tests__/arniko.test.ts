/**
 * Offline conformance tests for the Arniko module adapter.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createModuleHost, type ActionContext, type ModuleHost } from "../../index.js";
import {
  ARNIKO_FINDINGS_SCHEMA,
  arnikoFindingsDigest,
  createArnikoModule,
  validateArnikoFindingsDocument,
  type ArnikoFindingsDocument,
} from "../index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const hosts: ModuleHost[] = [];

function findings(overrides: Partial<ArnikoFindingsDocument> = {}): ArnikoFindingsDocument {
  return {
    schema: ARNIKO_FINDINGS_SCHEMA,
    scanners: [{ id: "semgrep", version: "1.2.3", status: "completed", findings: 1 }],
    coverage: {
      requested: 1,
      completed: 1,
      skipped: 0,
      failed: 0,
      skippedScanners: [],
      failedScanners: [],
      notLocated: 0,
      analysis: null,
    },
    findings: [{ ruleId: "python.sql-injection", state: "present" }],
    summary: { total: 1 },
    states: { present: 1 },
    ...overrides,
  };
}

function action(): ActionContext {
  return {
    schema: "dirgha.action-context/1",
    actionId: "act_arniko_1",
    argumentsDigest: DIGEST,
    timestamp: "2026-12-08T00:00:00Z",
    nonce: "arniko-nonce",
    principal: { id: "user_1" },
    agent: { id: "agent_1", version: "2.1.7" },
    workspace: { id: "ws_1" },
    session: { id: "ses_1", traceId: "trace-1" },
    tool: { id: "arniko.scan", version: "0.3.0" },
    target: { resource: "repo:1", jurisdiction: "IN", dataClass: "internal" },
    effect: "read",
    reversibility: "reversible",
    policy: { pack: "test/1", digest: DIGEST },
    approvals: [],
  };
}

function makeHost(document: ArnikoFindingsDocument | null, healthy = true): ModuleHost {
  const host = createModuleHost({
    modules: [createArnikoModule({
      backend: {
        health: () => ({ healthy }),
        getEvidence: () => document,
      },
      artifactDigest: DIGEST,
      signatureRef: "arniko-release-key",
    })],
  });
  hosts.push(host);
  return host;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
});

describe("Arniko findings validation", () => {
  it("accepts a canonical document with consistent coverage", () => {
    expect(validateArnikoFindingsDocument(findings())).toEqual([]);
  });

  it("refuses coverage that does not match scanner statuses", () => {
    const document = findings({
      coverage: {
        requested: 1,
        completed: 0,
        skipped: 1,
        failed: 0,
        skippedScanners: ["semgrep"],
        failedScanners: [],
      },
    });
    expect(validateArnikoFindingsDocument(document).some((error) => error.includes("coverage.completed"))).toBe(true);
  });

  it("refuses a summary count that does not match findings", () => {
    expect(validateArnikoFindingsDocument(findings({ summary: { total: 2 } })).some(
      (error) => error.includes("summary.total"),
    )).toBe(true);
  });
});

describe("Arniko module adapter", () => {
  it("declares evidence capabilities without decision ownership", async () => {
    const host = makeHost(findings());
    expect((await host.initialize()).ok).toBe(true);
    const manifest = host.listModules()[0]!;
    expect(manifest.name).toBe("arniko");
    expect(manifest.capabilities).toContain("evidence.findings");
    expect(manifest.decisionOwnership).toEqual([]);
  });

  it("attaches a digest-linked findings reference after an action", async () => {
    const document = findings();
    const host = makeHost(document);
    await host.initialize();

    const result = await host.afterAction(action(), { status: "succeeded" });

    expect(result.ok).toBe(true);
    expect(result.evidenceRefs).toEqual([{
      type: ARNIKO_FINDINGS_SCHEMA,
      digest: arnikoFindingsDigest(document),
      state: "present",
    }]);
    expect(result.observations[0]).toMatchObject({ actionId: "act_arniko_1" });
  });

  it("records missing evidence explicitly", async () => {
    const host = makeHost(null);
    await host.initialize();

    const result = await host.afterAction(action(), { status: "succeeded" });

    expect(result.evidenceRefs).toEqual([{ type: ARNIKO_FINDINGS_SCHEMA, state: "missing" }]);
    expect(result.evaluations[0]?.reasonCode).toBe("ARNIKO_EVIDENCE_MISSING");
  });

  it("records invalid evidence instead of presenting it as clean", async () => {
    const host = makeHost(findings({ summary: { total: 9 } }));
    await host.initialize();

    const result = await host.afterAction(action(), { status: "succeeded" });

    expect(result.evidenceRefs).toEqual([{ type: ARNIKO_FINDINGS_SCHEMA, state: "invalid" }]);
    expect(result.evaluations[0]?.reasonCode).toBe("ARNIKO_EVIDENCE_INVALID");
  });

  it("verifies present digest references and rejects missing or invalid ones", async () => {
    const host = makeHost(findings());
    await host.initialize();
    const reference = { type: ARNIKO_FINDINGS_SCHEMA, digest: DIGEST, state: "present" as const };

    expect((await host.verifyEvidence({
      schema: "test.bundle/1",
      actionId: "act_arniko_1",
      evidenceRefs: [reference],
    })).valid).toBe(true);

    expect((await host.verifyEvidence({
      schema: "test.bundle/1",
      actionId: "act_arniko_1",
      evidenceRefs: [{ type: ARNIKO_FINDINGS_SCHEMA, state: "present" }],
    })).valid).toBe(false);

    expect((await host.verifyEvidence({
      schema: "test.bundle/1",
      actionId: "act_arniko_1",
      evidenceRefs: [{ type: ARNIKO_FINDINGS_SCHEMA, state: "missing" }],
    })).valid).toBe(false);
  });

  it("is explicitly not applicable when a bundle has no Arniko evidence", async () => {
    const host = makeHost(findings());
    await host.initialize();

    const result = await host.verifyEvidence({
      schema: "test.bundle/1",
      actionId: "act_arniko_1",
      evidenceRefs: [],
    });

    expect(result.valid).toBe(true);
    expect(result.verifications[0]?.reasonCode).toBe("ARNIKO_NOT_APPLICABLE");
  });

  it("fails initialization when the backend is unhealthy", async () => {
    const host = makeHost(findings(), false);
    expect((await host.initialize()).ok).toBe(false);
  });
});
