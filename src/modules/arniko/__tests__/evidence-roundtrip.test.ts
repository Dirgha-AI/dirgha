/**
 * Evidence export/verify roundtrip including real scan evidence (lane L4).
 *
 * Flow: small fixture repo -> local scan engine -> `arniko.findings/2`
 * document -> module host `afterAction` reference -> canonical decision
 * receipt (core-owned signing) -> exported bundle JSON -> parse ->
 * `verifyBundle` under a pinned key -> host mapping -> module
 * `verifyEvidence`. A tampered scan digest must fail verification.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDecisionReceipt,
  createEvidenceBundle,
  parseEvidenceBundle,
  signReceipt,
  verifyBundle,
} from "../../../evidence/decision-receipt.js";
import { generateEd25519Keypair } from "../../../safety/lokahi-crypto.js";
import {
  canonicalBundleToHostBundle,
  createModuleHost,
  hostBundleToCanonicalReceiptInput,
  type ModuleHost,
} from "../../index.js";
import {
  ARNIKO_FINDINGS_SCHEMA,
  arnikoFindingsDigest,
  createArnikoModule,
  validateArnikoFindingsDocument,
  type ActionContext,
} from "../index.js";
import { createLocalArnikoBackend, runArnikoScan, scanReportToFindingsDocument } from "../local-scan.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const signer = generateEd25519Keypair();
const hosts: ModuleHost[] = [];
const tempDirs: string[] = [];

// Constructed so static repo scanners do not flag this test file.
const FAKE_AWS_KEY = "AKIA" + "IOSFODNN7EXAMPLE";

function makeFixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-arniko-fixture-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "clean.ts"),
    "export const port = Number(process.env.PORT ?? 3000);\n",
    "utf8",
  );
  writeFileSync(join(dir, "leak.ts"), `export const k = "${FAKE_AWS_KEY}";\n`, "utf8");
  return dir;
}

function action(): ActionContext {
  return {
    schema: "dirgha.action-context/1",
    actionId: "act_arniko_fixture_1",
    argumentsDigest: DIGEST,
    timestamp: "2026-12-10T00:00:00Z",
    nonce: "arniko-fixture-nonce",
    principal: { id: "user_1" },
    agent: { id: "agent_1", version: "2.1.9" },
    workspace: { id: "ws_1" },
    session: { id: "ses_1", traceId: "trace-fixture-1" },
    tool: { id: "arniko.scan", version: "0.3.0" },
    target: { resource: "repo:fixture", jurisdiction: "IN", dataClass: "internal" },
    effect: "read",
    reversibility: "reversible",
    policy: { pack: "test/1", digest: DIGEST },
    approvals: [],
  };
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("scan evidence export/verify roundtrip", () => {
  it("round-trips a real fixture scan through sign, export, and verify", async () => {
    const dir = makeFixtureRepo();

    // 1. Real local scan of the fixture repo via the module engine.
    const report = await runArnikoScan({
      targetDir: dir,
      scanners: ["dirgha-builtin-secrets"],
    });
    expect(report.executedCount).toBe(1);
    expect(report.totalFindings).toBeGreaterThanOrEqual(1);

    const document = scanReportToFindingsDocument(report);
    expect(validateArnikoFindingsDocument(document)).toEqual([]);
    expect(document.scanners[0]?.version).not.toBeNull();
    expect(document.coverage.completed).toBe(1);

    // 2. The local backend wiring produces a valid document on demand,
    // and the module host records its digest-linked reference. (The
    // backend is exercised separately because each fresh scan carries a
    // new generatedAt; the host step uses the fixed document so the
    // digest equality below is exact.)
    const liveBackend = createLocalArnikoBackend({
      targetDir: dir,
      scanners: ["dirgha-builtin-secrets"],
    });
    const liveDocument = await liveBackend.getEvidence("act_arniko_fixture_1");
    expect(liveDocument).not.toBeNull();
    expect(validateArnikoFindingsDocument(liveDocument!)).toEqual([]);

    const host = createModuleHost({
      modules: [
        createArnikoModule({
          backend: { getEvidence: () => document },
        }),
      ],
    });
    hosts.push(host);
    expect((await host.initialize()).ok).toBe(true);

    const after = await host.afterAction(action(), { status: "succeeded" });
    expect(after.ok).toBe(true);
    const scanRef = after.evidenceRefs.find((r) => r.type === ARNIKO_FINDINGS_SCHEMA);
    expect(scanRef?.state).toBe("present");
    expect(scanRef?.digest).toBe(arnikoFindingsDigest(document));

    // 3. Core-owned canonical receipt + signature + bundle export.
    const receiptInput = hostBundleToCanonicalReceiptInput({
      schema: "dirgha.evidence-bundle/1",
      actionId: "act_arniko_fixture_1",
      evidenceRefs: after.evidenceRefs,
    });
    const receipt = signReceipt(
      createDecisionReceipt({
        actionId: receiptInput.actionId,
        actionDigest: DIGEST,
        decision: "ALLOW",
        reasonCode: "ARNIKO_EVIDENCE_RECORDED",
        policy: { id: "test-policy/1", digest: DIGEST },
        evidenceRefs: receiptInput.evidenceRefs,
        issuedAt: "2026-12-10T00:00:00.000Z",
      }),
      signer.privateKeyPem,
      "arniko-fixture-key-1",
    );
    const bundle = createEvidenceBundle([receipt]);
    const exported = JSON.stringify(bundle);

    // 4. Parse the exported bundle and verify offline under the pinned key.
    const parsed = parseEvidenceBundle(exported);
    const verification = verifyBundle(parsed, signer.publicKeyPem);
    expect(verification.ok).toBe(true);

    // 5. Map back to the host bundle and let the module verify its evidence.
    const hostBundle = canonicalBundleToHostBundle(parsed, signer.publicKeyPem);
    expect(hostBundle.evidenceRefs).toEqual(expect.arrayContaining([scanRef]));
    const hostVerification = await host.verifyEvidence(hostBundle);
    expect(hostVerification.valid).toBe(true);
  });

  it("fails verification when the scan evidence digest is tampered in the bundle", async () => {
    const dir = makeFixtureRepo();
    const report = await runArnikoScan({
      targetDir: dir,
      scanners: ["dirgha-builtin-secrets"],
    });
    const document = scanReportToFindingsDocument(report);
    const goodDigest = arnikoFindingsDigest(document);

    const receipt = signReceipt(
      createDecisionReceipt({
        actionId: "act_arniko_fixture_1",
        actionDigest: DIGEST,
        decision: "ALLOW",
        reasonCode: "ARNIKO_EVIDENCE_RECORDED",
        policy: { id: "test-policy/1", digest: DIGEST },
        evidenceRefs: [{ type: ARNIKO_FINDINGS_SCHEMA, digest: goodDigest, state: "present" }],
        issuedAt: "2026-12-10T00:00:00.000Z",
      }),
      signer.privateKeyPem,
      "arniko-fixture-key-1",
    );
    const bundle = createEvidenceBundle([receipt]);

    // Tamper AFTER signing: verification must fail and name the receipt.
    const tampered = JSON.parse(JSON.stringify(bundle)) as typeof bundle;
    const ref = tampered.receipts[0]!.evidenceRefs.find(
      (r) => r.type === ARNIKO_FINDINGS_SCHEMA,
    )!;
    ref.digest = `sha256:${"b".repeat(64)}`;

    const verification = verifyBundle(tampered, signer.publicKeyPem);
    expect(verification.ok).toBe(false);
    expect(() => canonicalBundleToHostBundle(tampered, signer.publicKeyPem)).toThrow(
      /verification failed/,
    );
  });
});
