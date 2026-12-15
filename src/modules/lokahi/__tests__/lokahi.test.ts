/**
 * Offline conformance tests for the Lokahi AuthZEN module adapter.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { computeActionDigest } from "../../../kernel/action-pipeline.js";
import { createModuleHost, type ActionContext, type ModuleHost } from "../../index.js";
import { createHttpLokahiBackend } from "../authzen.js";
import {
  LOKAHI_EVIDENCE_SCHEMA,
  createLokahiModule,
  type LokahiBackend,
} from "../index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const hosts: ModuleHost[] = [];

function action(overrides: Partial<ActionContext> = {}): ActionContext {
  return {
    schema: "dirgha.action-context/1",
    actionId: "act_lokahi_1",
    argumentsDigest: DIGEST,
    arguments: { path: "README.md", mode: "read" },
    timestamp: "2026-12-08T00:00:00Z",
    nonce: "lokahi-nonce",
    principal: { id: "agent:support-bot", type: "workload" },
    agent: { id: "agent_1", version: "2.1.7" },
    workspace: { id: "ws_1" },
    session: { id: "ses_1", traceId: "trace-1" },
    tool: { id: "read_meter", version: "1.0.0" },
    target: { resource: "meter:M-101", jurisdiction: "IN", dataClass: "internal" },
    effect: "read",
    reversibility: "reversible",
    policy: { pack: "test-policy/1", digest: DIGEST },
    approvals: [],
    ...overrides,
  };
}

function responseFor(
  context: ActionContext,
  decision: boolean,
  approvalStatus = "not_requested",
  reasons: string[] = [],
) {
  return {
    decision,
    context: {
      consumer: context.principal.id,
      action_digest: computeActionDigest(context),
      approval_status: approvalStatus,
      reasons,
    },
  };
}

function makeHost(backend: LokahiBackend): ModuleHost {
  const host = createModuleHost({
    modules: [createLokahiModule({
      backend,
      artifactDigest: DIGEST,
      signatureRef: "lokahi-release-key",
    })],
  });
  hosts.push(host);
  return host;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
});

describe("Lokahi module adapter", () => {
  it("maps ActionContext to AuthZEN and returns ALLOW for a bound compliant decision", async () => {
    const context = action();
    const evaluate = vi.fn(async () => responseFor(context, true));
    const host = makeHost({ evaluate });
    await host.initialize();

    const result = await host.beforeAction(context);

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate.mock.calls[0]?.[0]).toMatchObject({
      subject: { type: "workload", id: "agent:support-bot" },
      action: { name: "read_meter", properties: context.arguments },
      resource: { type: "tool", id: "read_meter" },
      context: { actionId: context.actionId, policyDigest: context.policy.digest },
    });
    expect(result.decision).toBe("ALLOW");
    expect(result.evidenceRefs[0]?.type).toBe(LOKAHI_EVIDENCE_SCHEMA);
  });

  it("refuses argument-aware evaluation when exact arguments are absent", async () => {
    const evaluate = vi.fn();
    const host = makeHost({ evaluate });
    await host.initialize();
    const context = action();
    delete (context as { arguments?: unknown }).arguments;

    const result = await host.beforeAction(context);

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.evaluations[0]?.reasonCode).toBe("LOKAHI_ARGUMENTS_MISSING");
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("maps pending approval to ESCALATE", async () => {
    const context = action();
    const host = makeHost({ evaluate: () => responseFor(context, false, "pending", ["approval_required"]) });
    await host.initialize();
    expect((await host.beforeAction(context)).decision).toBe("ESCALATE");
  });

  it("maps explicit refusal and timeout to DENY", async () => {
    const context = action();
    for (const status of ["refused", "timed_out"]) {
      const host = makeHost({ evaluate: () => responseFor(context, false, status, ["non_response"]) });
      await host.initialize();
      expect((await host.beforeAction(context)).decision).toBe("DENY");
    }
  });

  it("fails closed on backend errors and unbound allow responses", async () => {
    const context = action();
    const failed = makeHost({ evaluate: () => { throw new Error("PDP unavailable"); } });
    await failed.initialize();
    expect((await failed.beforeAction(context)).decision).toBe("INDETERMINATE");

    const unbound = makeHost({
      evaluate: () => ({ decision: true, context: { approval_status: "not_requested", reasons: [] } }),
    });
    await unbound.initialize();
    expect((await unbound.beforeAction(context)).decision).toBe("INDETERMINATE");
  });

  it("rejects a response bound to another action digest", async () => {
    const context = action();
    const host = makeHost({
      evaluate: () => ({
        decision: true,
        context: { action_digest: `sha256:${"b".repeat(64)}`, approval_status: "not_requested", reasons: [] },
      }),
    });
    await host.initialize();
    expect((await host.beforeAction(context)).decision).toBe("INDETERMINATE");
  });

  it("attaches receipt evidence after execution", async () => {
    const context = action();
    const receipt = { format: "lokahi-evidence/1", seq: 4 };
    const host = makeHost({
      evaluate: () => responseFor(context, true),
      getReceipt: () => receipt,
    });
    await host.initialize();

    const result = await host.afterAction(context, { status: "succeeded" });

    expect(result.evidenceRefs[0]).toMatchObject({ type: LOKAHI_EVIDENCE_SCHEMA, state: "present" });
    expect(result.evidenceRefs[0]?.digest).toMatch(/^sha256:/);
  });

  it("verifies Lokahi evidence only when a verifier is configured", async () => {
    const context = action();
    const bundle = {
      schema: "test.bundle/1",
      actionId: context.actionId,
      evidenceRefs: [{ type: LOKAHI_EVIDENCE_SCHEMA, digest: DIGEST, state: "present" as const }],
    };
    const noVerifier = makeHost({ evaluate: () => responseFor(context, true) });
    await noVerifier.initialize();
    expect((await noVerifier.verifyEvidence(bundle)).valid).toBe(false);

    const verified = makeHost({
      evaluate: () => responseFor(context, true),
      verifyEvidence: () => true,
    });
    await verified.initialize();
    expect((await verified.verifyEvidence(bundle)).valid).toBe(true);
  });
});

describe("Lokahi AuthZEN HTTP backend", () => {
  it("posts the exact request with bearer auth and request correlation", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      decision: true,
      context: { action_digest: "sha256:abc", approval_status: "not_requested", reasons: [] },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const backend = createHttpLokahiBackend({
      baseUrl: "https://pdp.example.com",
      token: "test-token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const request = {
      subject: { type: "workload", id: "agent:1" },
      action: { name: "read_meter", properties: { meter_id: "M-101" } },
      resource: { type: "tool", id: "read_meter" },
      context: { actionId: "act-1" },
    };

    const response = await backend.evaluate(request);

    expect(response.decision).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("https://pdp.example.com/access/v1/evaluation"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer test-token",
          "x-request-id": "act-1",
        }),
        body: JSON.stringify(request),
      }),
    );
  });

  it("rejects insecure remote HTTP and malformed responses", async () => {
    expect(() => createHttpLokahiBackend({
      baseUrl: "http://pdp.example.com",
      token: "test-token",
    })).toThrow(/loopback/);

    const backend = createHttpLokahiBackend({
      baseUrl: "https://pdp.example.com",
      token: "test-token",
      fetchImpl: (async () => new Response("not-json", { status: 200 })) as unknown as typeof fetch,
    });
    await expect(backend.evaluate({
      subject: { type: "workload", id: "agent:1" },
      action: { name: "read_meter", properties: {} },
      resource: { type: "tool", id: "read_meter" },
    })).rejects.toThrow();
  });
});
