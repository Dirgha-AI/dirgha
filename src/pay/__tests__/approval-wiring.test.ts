/**
 * Pay approval wiring — full flow over the real local approval store.
 *
 * create request → step-up + approve (real store, real quorum/step-up) →
 * adapter executes against a fake rail → decision/outcome receipts verify
 * offline. Refusals (deny, pending, expired, insufficient quorum, missing
 * step-up, tampered intent) all stop before the rail is called.
 *
 * Offline and deterministic: no network, no keys outside the test process.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionInputDigest } from "../../approvals/model.js";
import { createLocalApprovalAdapter } from "../../approvals/adapters.js";
import { LocalApprovalStore } from "../../approvals/store.js";
import { createS2QuorumVerifier } from "../../approvals/quorum.js";
import { AdapterApprovalRequestError } from "../../approvals/request-binding.js";
import { createUnifiedApprovalTicket } from "../../safety/approval-contract.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import { createGuard } from "../../safety/guard/index.js";
import {
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyReceipt,
} from "../../receipts/index.js";
import {
  computeSpendIntentDigest,
  createSpendAdapter,
  spendActionInput,
  type SpendAdapter,
} from "../spend-adapter.js";
import { requestPayApproval } from "../approval-request.js";
import { createFakePayRailClient } from "../rail-client.js";
import type { SpendIntent } from "../types.js";

const T0 = new Date("2026-12-22T10:00:00.000Z");
const KEY_ID = "pay-wiring-2026";
const seed = Buffer.alloc(32, 0x7a);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-pay-wiring-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function intent(overrides: Partial<SpendIntent> = {}): SpendIntent {
  return {
    workspaceId: "wsp_pay_wiring",
    requester: { id: "avatar-nova", kind: "avatar", label: "Nova" },
    // At/above the escalation threshold: high risk + step-up by default.
    amount: 250_000,
    currency: "usd_cents",
    counterparty: "studio@example.test",
    reason: "Render deposit for the Q1 catalogue",
    walletRef: "wallet_01",
    ...overrides,
  };
}

function makeGuard(): ReturnType<typeof createGuard> {
  const dir = makeTempDir();
  return createGuard({
    cwd: dir,
    includeBuiltins: false,
    homeDir: dir,
    userFile: join(dir, "permissions.json"),
    projectFile: join(dir, "project-permissions.json"),
    rules: [
      { id: "pay.wiring.allow", action: "spend", resource: "*", effect: "allow", reason: "test allow" },
    ],
  });
}

function makeStore(options: {
  now: () => Date;
  quorumVerifier?: ReturnType<typeof createS2QuorumVerifier>;
  highRiskKinds?: string[];
}): LocalApprovalStore {
  return new LocalApprovalStore({
    dir: makeTempDir(),
    now: options.now,
    auditWriter: async () => undefined,
    stepUpPolicy: {
      highRiskKinds: (options.highRiskKinds ?? ["spend"]) as never,
      methods: ["local-confirm"],
    },
    ...(options.quorumVerifier ? { quorumVerifier: options.quorumVerifier } : {}),
  });
}

function recordingSink() {
  const written: Array<{ kind: string; stage: string }> = [];
  return {
    written,
    async write(receipt: { kind: string }, meta: { stage: string }) {
      written.push({ kind: receipt.kind, stage: meta.stage });
    },
  };
}

function adapter(approvals: ReturnType<typeof createLocalApprovalAdapter>, rail: ReturnType<typeof createFakePayRailClient>, now: () => Date, sink = recordingSink()): SpendAdapter {
  return createSpendAdapter({
    guard: makeGuard(),
    approvals,
    rail,
    signer: { keyId: KEY_ID, privateKey },
    receipts: sink,
    now,
  });
}

describe("pay approval wiring — full flow", () => {
  it("creates the exact spend request, requires step-up, then executes and receipts offline", async () => {
    let now = T0;
    const clock = () => now;
    const store = makeStore({ now: clock });
    const approvals = createLocalApprovalAdapter(store);
    const spend = intent();

    const request = await requestPayApproval(spend, { approvals, now: T0 });
    expect(request.schema).toBe("dirgha.adapter-approval-request/v1");
    expect(request.record.status).toBe("pending");
    expect(request.record.kind).toBe("spend");
    expect(request.record.riskLevel).toBe("high");
    expect(request.record.stepUp.required).toBe(true);
    expect(request.record.action).toMatchObject({
      tool: "pay",
      action: "spend",
      target: spend.counterparty,
    });
    // The created record binds exactly the adapter's action input.
    expect(request.actionDigest).toBe(actionInputDigest(spendActionInput(spend)));
    expect(request.record.action.inputDigest).toBe(request.actionDigest);
    expect(request.intentDigest).toBe(computeSpendIntentDigest(spend));

    // 1. Missing step-up: the store refuses the approve and keeps it pending.
    const noStepUp = await store.decide(request.approvalId, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k-missing",
      now,
    });
    expect(noStepUp).toMatchObject({ ok: false, code: "step_up_required" });
    expect((await store.get(request.approvalId))?.status).toBe("pending");

    // 2. Action-bound step-up (the documented local approach), then approve.
    await store.stepUp({
      operatorId: "alice",
      scope: "action",
      approvalId: request.approvalId,
      confirmation: { source: "flag" },
      now,
    });
    now = new Date(T0.getTime() + 5_000);
    const approved = await store.decide(request.approvalId, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k-approve",
      now,
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.record.status).toBe("approved");
    expect(approved.record.decision?.stepUp).toMatchObject({ verified: true, method: "local-confirm" });

    // 3. Execute with the real adapter; both receipts verify offline.
    const rail = createFakePayRailClient();
    const sink = recordingSink();
    const outcome = await adapter(approvals, rail, clock, sink).run(spend, {
      approvalId: request.approvalId,
      issuedAt: T0.toISOString(),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.code).toBeNull();
    expect(outcome.settled).toBe(false); // fake rail is simulated
    expect(outcome.receipted).toBe(true);
    expect(rail.calls).toHaveLength(1);
    expect(rail.calls[0]?.approvalId).toBe(request.approvalId);
    expect(rail.calls[0]?.intentDigest).toBe(request.intentDigest);

    expect(sink.written.map((entry) => entry.stage)).toEqual(["decision", "outcome"]);
    for (const receipt of [outcome.receipt, outcome.outcomeReceipt]) {
      expect(receipt).toBeTruthy();
      expect(verifyReceipt(receipt, { publicKey }).ok).toBe(true);
    }
    expect(outcome.receipt?.payload).toMatchObject({
      approval_kind: "spend",
      approval_status: "approved",
      approval_digest: request.actionDigest,
      intent_digest: request.intentDigest,
      verdict: "allow",
    });
    expect(outcome.outcomeReceipt?.payload).toMatchObject({ outcome: "authorized" });
  });

  it("is deterministic: the same intent yields the same action and intent digests", async () => {
    const now = () => T0;
    const store = makeStore({ now });
    const approvals = createLocalApprovalAdapter(store);
    const spend = intent({ amount: 1_500 });

    const first = await requestPayApproval(spend, { approvals, now: T0 });
    const second = await requestPayApproval(spend, { approvals, now: T0 });

    expect(first.approvalId).not.toBe(second.approvalId);
    expect(first.actionDigest).toBe(second.actionDigest);
    expect(first.intentDigest).toBe(second.intentDigest);
  });
});

describe("pay approval wiring — refusals stop before the rail", () => {
  async function pendingRequest() {
    let now = T0;
    const clock = () => now;
    const store = makeStore({ now: clock });
    const approvals = createLocalApprovalAdapter(store);
    const spend = intent();
    const request = await requestPayApproval(spend, { approvals, now: T0, policy: { ttlSeconds: 60 } });
    return { spend, request, store, approvals, clock, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
  }

  it("refuses a pending approval", async () => {
    const ctx = await pendingRequest();
    const rail = createFakePayRailClient();
    const outcome = await adapter(ctx.approvals, rail, ctx.clock).run(ctx.spend, {
      approvalId: ctx.request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_not_approved", stage: "approval" });
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses a denied approval", async () => {
    const ctx = await pendingRequest();
    const denied = await ctx.store.decide(ctx.request.approvalId, {
      decision: "deny",
      decidedBy: "alice",
      idempotencyKey: "k-deny",
      now: T0,
    });
    expect(denied.ok).toBe(true);
    const rail = createFakePayRailClient();
    const outcome = await adapter(ctx.approvals, rail, ctx.clock).run(ctx.spend, {
      approvalId: ctx.request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_not_approved" });
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses an expired approval", async () => {
    const ctx = await pendingRequest();
    ctx.advance(120_000);
    const rail = createFakePayRailClient();
    const outcome = await adapter(ctx.approvals, rail, ctx.clock).run(ctx.spend, {
      approvalId: ctx.request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_expired" });
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses insufficient quorum: one vote leaves it pending and the rail never runs", async () => {
    let now = T0;
    const clock = () => now;
    const keys = {
      a: generateEd25519Keypair(),
      b: generateEd25519Keypair(),
    };
    const trustedApprovers = [
      { approverId: "steward-a", publicKeyPem: keys.a.publicKeyPem },
      { approverId: "steward-b", publicKeyPem: keys.b.publicKeyPem },
    ];
    const verifier = createS2QuorumVerifier({ trustedApprovers });
    const store = makeStore({ now: clock, quorumVerifier: verifier });
    const approvals = createLocalApprovalAdapter(store);
    const spend = intent();
    const request = await requestPayApproval(spend, {
      approvals,
      now: T0,
      quorum: { m: 2, n: 2 },
    });
    expect(request.record.quorum).toEqual({ m: 2, n: 2 });

    const ticketFor = (approverId: "steward-a" | "steward-b") =>
      createUnifiedApprovalTicket({
        tool: "pay",
        input: spendActionInput(spend),
        approverId,
        approverPrivateKeyPem: approverId === "steward-a" ? keys.a.privateKeyPem : keys.b.privateKeyPem,
        config: { m: 2, n: 2, ttlSeconds: request.record.ttlSeconds },
        now,
      });

    await store.stepUp({
      operatorId: "steward-a",
      scope: "action",
      approvalId: request.approvalId,
      confirmation: { source: "flag" },
      now,
    });
    const first = await store.decide(request.approvalId, {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: ticketFor("steward-a"),
      now,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.record.status).toBe("pending");
    expect(first.quorum).toMatchObject({ required: 2, met: 1 });

    const rail = createFakePayRailClient();
    const refused = await adapter(approvals, rail, clock).run(spend, {
      approvalId: request.approvalId,
    });
    expect(refused).toMatchObject({ ok: false, code: "approval_not_approved" });
    expect(rail.calls).toHaveLength(0);

    // Second distinct, ticket-bound vote satisfies the real quorum verifier.
    now = new Date(T0.getTime() + 10_000);
    await store.stepUp({
      operatorId: "steward-b",
      scope: "action",
      approvalId: request.approvalId,
      confirmation: { source: "flag" },
      now,
    });
    const second = await store.decide(request.approvalId, {
      decision: "approve",
      decidedBy: "steward-b",
      idempotencyKey: "b-1",
      ticket: ticketFor("steward-b"),
      now,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.record.status).toBe("approved");

    const outcome = await adapter(approvals, rail, clock).run(spend, {
      approvalId: request.approvalId,
    });
    expect(outcome.ok).toBe(true);
    expect(rail.calls).toHaveLength(1);
  });

  it("refuses a tampered intent whose digest no longer matches the approval", async () => {
    const ctx = await pendingRequest();
    // Approve properly, then try to spend a different amount.
    await ctx.store.stepUp({
      operatorId: "alice",
      scope: "action",
      approvalId: ctx.request.approvalId,
      confirmation: { source: "flag" },
      now: T0,
    });
    const approved = await ctx.store.decide(ctx.request.approvalId, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k-approve",
      now: T0,
    });
    expect(approved.ok).toBe(true);

    const rail = createFakePayRailClient();
    const tampered = { ...ctx.spend, amount: ctx.spend.amount + 1 };
    const outcome = await adapter(ctx.approvals, rail, ctx.clock).run(tampered, {
      approvalId: ctx.request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_mismatch" });
    expect(rail.calls).toHaveLength(0);
  });

  it("creates no request for an invalid intent or an invalid quorum", async () => {
    const now = () => T0;
    const store = makeStore({ now });
    const approvals = createLocalApprovalAdapter(store);

    await expect(
      requestPayApproval(intent({ amount: 0 }), { approvals, now: T0 }),
    ).rejects.toBeInstanceOf(AdapterApprovalRequestError);
    await expect(
      requestPayApproval(intent({ amount: 0 }), { approvals, now: T0 }),
    ).rejects.toMatchObject({ code: "invalid_intent" });
    await expect(
      requestPayApproval(intent(), { approvals, now: T0, quorum: { m: 0, n: 2 } }),
    ).rejects.toMatchObject({ code: "invalid_quorum" });

    expect(await store.list()).toHaveLength(0);
  });
});
