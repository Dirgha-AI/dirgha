/**
 * Offline conformance tests for the non-custodial Abundance module adapter.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { computeActionDigest } from "../../../kernel/action-pipeline.js";
import {
  createModuleHost,
  validateModuleManifest,
  type ActionContext,
  type ModuleHost,
} from "../../index.js";
import {
  ABUNDANCE_AUTHORIZATION_SCHEMA,
  ABUNDANCE_SETTLEMENT_SCHEMA,
  createAbundanceModule,
  type AbundanceAuthorizationResponse,
  type AbundanceBackend,
  type AbundanceMandate,
} from "../index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
const hosts: ModuleHost[] = [];

const mandate: AbundanceMandate = {
  version: "ap2/0.2",
  mandateId: "mandate-1",
  entityId: "entity-1",
  issuer: `0x${"1".repeat(40)}`,
  agentId: "agent-1",
  subject: `0x${"2".repeat(40)}`,
  payee: `0x${"3".repeat(40)}`,
  asset: "tUSD8",
  chainId: 44005,
  maxAmountMicro: 1_000_000,
  escrow: `0x${"4".repeat(40)}`,
  purpose: "approved compute rental",
  issuedAt: 1_700_000_000,
  expiresAt: 2_000_000_000,
  nonce: `0x${"5".repeat(64)}`,
};

function action(overrides: Partial<ActionContext> = {}): ActionContext {
  return {
    schema: "dirgha.action-context/1",
    actionId: "act_abundance_1",
    argumentsDigest: DIGEST,
    arguments: { mandate, mandateSignature: "0xsigned", payee: mandate.payee },
    timestamp: "2026-12-08T00:00:00Z",
    nonce: "abundance-nonce",
    principal: { id: "agent:support-bot", type: "workload" },
    agent: { id: "agent-1", version: "2.1.7" },
    workspace: { id: "ws_1" },
    session: { id: "ses_1", traceId: "trace-1" },
    tool: { id: "pay_vendor", version: "1.0.0" },
    target: { resource: "payment:vendor-1", destination: mandate.payee, jurisdiction: "IN", dataClass: "internal" },
    effect: "spend",
    reversibility: "irreversible",
    estimatedSpend: { amountMinor: 25_000, currency: "tUSD8", window: "day" },
    policy: { pack: "test-policy/1", digest: DIGEST },
    approvals: [],
    ...overrides,
  };
}

function responseFor(
  context: ActionContext,
  status: AbundanceAuthorizationResponse["status"],
  overrides: Partial<AbundanceAuthorizationResponse> = {},
): AbundanceAuthorizationResponse {
  return {
    schema: ABUNDANCE_AUTHORIZATION_SCHEMA,
    nonCustodial: true,
    actionId: context.actionId,
    actionDigest: computeActionDigest(context),
    mandateId: mandate.mandateId,
    status,
    ...overrides,
  };
}

function makeHost(backend?: AbundanceBackend): ModuleHost {
  const host = createModuleHost({
    modules: [createAbundanceModule({
      ...(backend ? { backend } : {}),
      artifactDigest: DIGEST,
      signatureRef: "abundance-release-key",
    })],
  });
  hosts.push(host);
  return host;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
});

describe("Abundance module adapter", () => {
  it("allows out-of-scope actions without calling the backend", async () => {
    const context = action({ effect: "read", estimatedSpend: undefined });
    const authorizeSpend = vi.fn();
    const host = makeHost({ authorizeSpend });
    await host.initialize();

    const result = await host.beforeAction(context);

    expect(result.decision).toBe("ALLOW");
    expect(result.evaluations[0]?.reasonCode).toBe("ABUNDANCE_NOT_APPLICABLE");
    expect(authorizeSpend).not.toHaveBeenCalled();
  });

  it("allows spend only for a matching action digest and mandate, with a settlement obligation", async () => {
    const context = action();
    const authorizeSpend = vi.fn(() => responseFor(context, "allowed"));
    const host = makeHost({ authorizeSpend });
    await host.initialize();

    const result = await host.beforeAction(context);

    expect(authorizeSpend).toHaveBeenCalledTimes(1);
    const request = authorizeSpend.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      nonCustodial: true,
      actionId: context.actionId,
      actionDigest: computeActionDigest(context),
      mandate: { mandateId: mandate.mandateId },
      estimatedSpend: context.estimatedSpend,
    });
    expect(() => JSON.stringify(request)).not.toThrow();
    expect(result.decision).toBe("ALLOW");
    expect(result.obligations).toEqual([expect.objectContaining({
      type: "abundance.capture-settlement-evidence",
      actionId: context.actionId,
      required: true,
    })]);
  });

  it("returns INDETERMINATE for a digest mismatch", async () => {
    const context = action();
    const host = makeHost({
      authorizeSpend: () => responseFor(context, "allowed", { actionDigest: OTHER_DIGEST }),
    });
    await host.initialize();

    const result = await host.beforeAction(context);

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.evaluations[0]?.reasonCode).toBe("ABUNDANCE_ACTION_DIGEST_MISMATCH");
  });

  it("returns INDETERMINATE for a missing or malformed mandate", async () => {
    for (const args of [{}, { mandate: { ...mandate, mandateId: "" } }, { mandate: "bad" }]) {
      const context = action({ arguments: args });
      const authorizeSpend = vi.fn();
      const host = makeHost({ authorizeSpend });
      await host.initialize();
      const result = await host.beforeAction(context);
      expect(result.decision).toBe("INDETERMINATE");
      expect(result.evaluations[0]?.reasonCode).toBe("ABUNDANCE_MANDATE_MISSING_OR_MALFORMED");
      expect(authorizeSpend).not.toHaveBeenCalled();
    }
  });

  it("returns INDETERMINATE for missing, negative or non-integer spend amounts", async () => {
    for (const estimatedSpend of [
      undefined,
      { amountMinor: -1, currency: "tUSD8", window: "day" },
      { amountMinor: 1.5, currency: "tUSD8", window: "day" },
      { amountMinor: 10, currency: "", window: "day" },
      { amountMinor: 10, currency: "tUSD8", window: "" },
    ]) {
      const module = createAbundanceModule({
        backend: { authorizeSpend: vi.fn() },
        artifactDigest: DIGEST,
        signatureRef: "abundance-release-key",
      });
      const context = action({ effect: "external-commitment", estimatedSpend });
      const result = await module.beforeAction!(context);
      expect(result).toMatchObject({
        decision: "INDETERMINATE",
        reasonCode: "ABUNDANCE_SPEND_MISSING_OR_MALFORMED",
      });
    }
  });

  it("returns INDETERMINATE for an unknown backend and never allows", async () => {
    const host = makeHost();
    await host.initialize();
    const result = await host.beforeAction(action());
    expect(result.decision).toBe("INDETERMINATE");
  });

  it("maps backend denial to DENY and approval states to ESCALATE", async () => {
    for (const [status, decision] of [
      ["denied", "DENY"],
      ["approval_required", "ESCALATE"],
      ["pending", "ESCALATE"],
    ] as const) {
      const context = action();
      const host = makeHost({ authorizeSpend: () => responseFor(context, status) });
      await host.initialize();
      expect((await host.beforeAction(context)).decision).toBe(decision);
    }
  });

  it("fails closed on backend errors and allows no response without a mandate id", async () => {
    const failed = makeHost({ authorizeSpend: () => { throw new Error("unavailable"); } });
    await failed.initialize();
    expect((await failed.beforeAction(action())).decision).toBe("INDETERMINATE");

    const context = action();
    const unbound = makeHost({
      authorizeSpend: () => responseFor(context, "allowed", { mandateId: undefined }),
    });
    await unbound.initialize();
    expect((await unbound.beforeAction(context)).decision).toBe("INDETERMINATE");
  });

  it("records missing settlement after success rather than claiming success", async () => {
    const host = makeHost({ authorizeSpend: vi.fn() });
    await host.initialize();

    const result = await host.afterAction(action(), { status: "succeeded" });

    expect(result.evaluations[0]?.reasonCode).toBe("ABUNDANCE_SETTLEMENT_MISSING");
    expect(result.evidenceRefs[0]).toEqual({ type: ABUNDANCE_SETTLEMENT_SCHEMA, state: "missing" });
    expect(result.observations[0]).toMatchObject({ settlementStatus: "missing", settlementRef: null });
  });

  it("records a digest for a backend settlement reference", async () => {
    const context = action();
    const settlement = {
      schema: ABUNDANCE_SETTLEMENT_SCHEMA,
      nonCustodial: true,
      actionId: context.actionId,
      status: "settled" as const,
      settlementRef: "settlement:external-1",
      txHash: "0xabc",
    };
    const host = makeHost({
      authorizeSpend: () => responseFor(context, "allowed"),
      getSettlement: () => settlement,
    });
    await host.initialize();

    const result = await host.afterAction(context, { status: "succeeded" });

    expect(result.evaluations[0]?.reasonCode).toBe("ABUNDANCE_SETTLEMENT_RECORDED");
    expect(result.evidenceRefs[0]).toMatchObject({ type: ABUNDANCE_SETTLEMENT_SCHEMA, state: "present" });
    expect(result.evidenceRefs[0]?.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("records failed and unknown outcomes without inventing a settlement reference", async () => {
    const host = makeHost({ authorizeSpend: vi.fn() });
    await host.initialize();
    for (const status of ["failed", "unknown"] as const) {
      const result = await host.afterAction(action(), { status });
      expect(result.evidenceRefs[0]?.digest).toMatch(/^sha256:/);
      expect(result.observations[0]).toMatchObject({ settlementStatus: status, settlementRef: null });
    }
  });

  it("does not verify evidence without a backend verifier", async () => {
    const host = makeHost({ authorizeSpend: vi.fn() });
    await host.initialize();
    const bundle = {
      schema: "dirgha.evidence-bundle/1",
      actionId: action().actionId,
      evidenceRefs: [{ type: ABUNDANCE_AUTHORIZATION_SCHEMA, digest: DIGEST, state: "present" as const }],
    };

    expect((await host.verifyEvidence(bundle)).valid).toBe(false);
  });

  it("uses the backend verifier and fails closed when it throws", async () => {
    const bundle = {
      schema: "dirgha.evidence-bundle/1",
      actionId: action().actionId,
      evidenceRefs: [{ type: ABUNDANCE_SETTLEMENT_SCHEMA, digest: DIGEST, state: "present" as const }],
    };
    const verified = makeHost({ authorizeSpend: vi.fn(), verifyEvidence: () => true });
    await verified.initialize();
    expect((await verified.verifyEvidence(bundle)).valid).toBe(true);

    const failed = makeHost({
      authorizeSpend: vi.fn(),
      verifyEvidence: () => { throw new Error("verifier unavailable"); },
    });
    await failed.initialize();
    expect((await failed.verifyEvidence(bundle)).valid).toBe(false);
  });

  it("declares a valid non-custodial manifest with Abundance's real Apache-2.0 license", () => {
    const manifest = createAbundanceModule({
      backend: { authorizeSpend: vi.fn() },
      artifactDigest: DIGEST,
      signatureRef: "abundance-release-key",
    }).manifest();

    expect(validateModuleManifest(manifest)).toEqual([]);
    expect(manifest).toMatchObject({
      name: "abundance",
      apiVersion: 1,
      capabilities: ["payment.authorize", "payment.evidence"],
      decisionOwnership: ["spend", "payment"],
      isolation: "in-process",
      licenses: ["Apache-2.0"],
      artifact: { digest: DIGEST, signatureRef: "abundance-release-key" },
    });
  });
});
