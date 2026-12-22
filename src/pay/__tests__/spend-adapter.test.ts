/**
 * Pay spend boundary tests — offline, deterministic, fail-closed.
 *
 * No network, no keys outside the test process, no live settlement.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyDecision,
  buildApprovalRecord,
  type ApprovalRecord,
} from "../../approvals/model.js";
import type { ApprovalQueueAdapter } from "../../approvals/adapters.js";
import { createGuard } from "../../safety/guard/index.js";
import {
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyReceipt,
} from "../../receipts/index.js";
import {
  buildSpendReceiptPayload,
  computeSpendIntentDigest,
  createSpendAdapter,
  spendApprovalInput,
  type SpendAdapter,
} from "../spend-adapter.js";
import {
  createFakePayRailClient,
  createUnavailablePayRailClient,
} from "../rail-client.js";
import type { SpendIntent } from "../types.js";

const T0 = new Date("2026-12-19T12:00:00.000Z");
const KEY_ID = "pay-test-2026";
const seed = Buffer.alloc(32, 0x5c);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-pay-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function intent(overrides: Partial<SpendIntent> = {}): SpendIntent {
  return {
    workspaceId: "wsp_pay",
    requester: { id: "avatar-nova", kind: "avatar", label: "Nova" },
    amount: 2_500,
    currency: "usd_cents",
    counterparty: "studio@example.test",
    reason: "Render deposit for the Q1 catalogue",
    walletRef: "wallet_01",
    ...overrides,
  };
}

function makeGuard(effect: "allow" | "deny") {
  const dir = makeTempDir();
  return createGuard({
    cwd: dir,
    includeBuiltins: false,
    homeDir: dir,
    userFile: join(dir, "permissions.json"),
    projectFile: join(dir, "project-permissions.json"),
    rules: [
      {
        id: `pay.test.${effect}`,
        action: "spend",
        resource: "*",
        effect,
        reason: `test ${effect} for spend`,
      },
    ],
  });
}

function fakeApprovals(
  record: ApprovalRecord | null,
  options: { failGet?: boolean } = {},
): ApprovalQueueAdapter {
  return {
    surface: "cli",
    async list() {
      return record ? [record] : [];
    },
    async get(id: string) {
      if (options.failGet) throw new Error("queue unavailable");
      return record && record.id === id ? record : null;
    },
    async request() {
      throw new Error("not used in tests");
    },
    async decide() {
      throw new Error("not used in tests");
    },
    async cancel() {
      throw new Error("not used in tests");
    },
    async verify() {
      return { valid: true, entries: record ? 1 : 0 };
    },
  };
}

async function approvedRecord(
  spendIntent: SpendIntent,
  now: Date = T0,
): Promise<ApprovalRecord> {
  const input = spendApprovalInput(spendIntent, {
    riskLevel: "medium",
    stepUp: false,
    ttlSeconds: 600,
  });
  const record = buildApprovalRecord(input, now);
  const result = await applyDecision(
    record,
    { decision: "approve", decidedBy: "user-1", reason: "ok" },
    { now: new Date(now.getTime() + 1_000) },
  );
  if (!result.ok) throw new Error(`approval fixture failed: ${result.code}`);
  return result.record;
}

function recordingSink(options: { failOnStage?: "decision" | "outcome" } = {}) {
  const written: Array<{ kind: string; stage: string; receipt: unknown }> = [];
  return {
    written,
    async write(receipt: { kind: string }, meta: { stage: string }) {
      if (options.failOnStage === meta.stage) throw new Error("receipt sink down");
      written.push({ kind: receipt.kind, stage: meta.stage, receipt });
    },
  };
}

function adapter(overrides: {
  guardEffect?: "allow" | "deny";
  rail?: ReturnType<typeof createFakePayRailClient>;
  approvals?: ApprovalQueueAdapter;
  receipts?: { write: (receipt: never, meta: never) => Promise<void> };
  now?: () => Date;
} = {}): SpendAdapter {
  const rail = overrides.rail ?? createFakePayRailClient();
  return createSpendAdapter({
    guard: makeGuard(overrides.guardEffect ?? "allow"),
    approvals: overrides.approvals ?? fakeApprovals(null),
    rail,
    signer: { keyId: KEY_ID, privateKey },
    ...(overrides.receipts ? { receipts: overrides.receipts as never } : {}),
    now: overrides.now ?? (() => T0),
  });
}

describe("pay spend adapter — allow path", () => {
  it("gates, requires an approved spend approval, and receipts the run", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const rail = createFakePayRailClient();
    const sink = recordingSink();
    const spendAdapter = adapter({ rail, approvals: fakeApprovals(approval), receipts: sink });

    const outcome = await spendAdapter.run(spend, { approvalId: approval.id, issuedAt: T0.toISOString() });

    expect(outcome.ok).toBe(true);
    expect(outcome.code).toBeNull();
    expect(outcome.settled).toBe(false); // fake rail is simulated
    expect(outcome.receipted).toBe(true);
    expect(outcome.decision?.effect).toBe("allow");
    expect(rail.calls).toHaveLength(1);
    expect(rail.calls[0]).toMatchObject({
      amount: 2_500,
      currency: "usd_cents",
      counterparty: "studio@example.test",
      walletRef: "wallet_01",
      approvalId: approval.id,
    });
    expect(spendAdapter.live).toBe(false);

    expect(sink.written.map((entry) => entry.stage)).toEqual(["decision", "outcome"]);
    expect(outcome.receipt?.kind).toBe("pay.spend.decision");
    expect(outcome.outcomeReceipt?.kind).toBe("pay.spend.outcome");

    // Both receipts verify offline with the pinned public key.
    for (const receipt of [outcome.receipt, outcome.outcomeReceipt]) {
      expect(receipt).toBeTruthy();
      const verified = verifyReceipt(receipt, { publicKey });
      expect(verified.ok).toBe(true);
    }
    expect(outcome.receipt?.payload).toMatchObject({
      amount: 2_500,
      currency: "usd_cents",
      counterparty: "studio@example.test",
      wallet_ref: "wallet_01",
      approval_kind: "spend",
      approval_status: "approved",
      verdict: "allow",
    });
    expect(outcome.receipt?.payload).not.toHaveProperty("outcome");
    expect(outcome.outcomeReceipt?.payload).toMatchObject({ outcome: "authorized" });
  });

  it("keeps the receipt payload deterministic (no timestamps or random ids)", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const decision = makeGuard("allow").check(
      { tool: "pay", action: "spend", target: spend.counterparty, inputs: {} },
      { explain: "fails" },
    );
    const first = buildSpendReceiptPayload({ intent: spend, decision, approval, module: "pay" });
    const second = buildSpendReceiptPayload({ intent: spend, decision, approval, module: "pay" });
    expect(second).toEqual(first);
    expect(first.intent_digest).toBe(computeSpendIntentDigest(spend));

    const timeish = new Set([
      "issued_at",
      "created_at",
      "createdAt",
      "decided_at",
      "decidedAt",
      "nonce",
      "approval_id",
      "approvalId",
    ]);
    for (const key of Object.keys(first)) expect(timeish.has(key)).toBe(false);

    // Two runs with the same intent and approval produce the same payload hash.
    const runAdapter = adapter({ approvals: fakeApprovals(approval) });
    const a = await runAdapter.run(spend, { approvalId: approval.id, issuedAt: T0.toISOString() });
    const b = await runAdapter.run(spend, { approvalId: approval.id, issuedAt: T0.toISOString() });
    expect(a.receipt?.payload_sha256).toBe(b.receipt?.payload_sha256);
    expect(a.receipt?.nonce).not.toBe(b.receipt?.nonce);
  });
});

describe("pay spend adapter — refusals (fail closed)", () => {
  it("denies before any rail call when Guard denies the spend", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const rail = createFakePayRailClient();
    const sink = recordingSink();
    const outcome = await adapter({
      guardEffect: "deny",
      rail,
      approvals: fakeApprovals(approval),
      receipts: sink,
    }).run(spend, { approvalId: approval.id });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("gate_denied");
    expect(outcome.decision?.effect).toBe("deny");
    expect(rail.calls).toHaveLength(0);
    expect(sink.written).toHaveLength(0);
  });

  it("fails closed when the gate is unavailable", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const rail = createFakePayRailClient();
    const brokenGuard = {
      ...makeGuard("allow"),
      check() {
        throw new Error("engine exploded");
      },
      failClosed() {
        throw new Error("engine exploded");
      },
    };
    const outcome = await createSpendAdapter({
      guard: brokenGuard,
      approvals: fakeApprovals(approval),
      rail,
      signer: { keyId: KEY_ID, privateKey },
      now: () => T0,
    }).run(spend, { approvalId: approval.id });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("gate_unavailable");
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses when no approval id is supplied", async () => {
    const rail = createFakePayRailClient();
    const outcome = await adapter({ rail }).run(intent());
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("approval_required");
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses an unknown approval id", async () => {
    const rail = createFakePayRailClient();
    const outcome = await adapter({ rail, approvals: fakeApprovals(null) }).run(intent(), {
      approvalId: "apr_missing",
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("approval_not_found");
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses a pending (unapproved) record", async () => {
    const spend = intent();
    const pending = buildApprovalRecord(
      spendApprovalInput(spend, { riskLevel: "medium", stepUp: false, ttlSeconds: 600 }),
      T0,
    );
    const rail = createFakePayRailClient();
    const outcome = await adapter({ rail, approvals: fakeApprovals(pending) }).run(spend, {
      approvalId: pending.id,
    });
    expect(outcome.code).toBe("approval_not_approved");
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses an expired approval", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const rail = createFakePayRailClient();
    const outcome = await adapter({
      rail,
      approvals: fakeApprovals(approval),
      now: () => new Date(T0.getTime() + 3_600_000),
    }).run(spend, { approvalId: approval.id });
    expect(outcome.code).toBe("approval_expired");
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses an approval for a different amount or payee", async () => {
    const spend = intent();
    const approval = await approvedRecord(intent({ amount: 999_000 }));
    const rail = createFakePayRailClient();
    const outcome = await adapter({ rail, approvals: fakeApprovals(approval) }).run(spend, {
      approvalId: approval.id,
    });
    expect(outcome.code).toBe("approval_mismatch");
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses a non-spend approval kind", async () => {
    const spend = intent();
    const record = buildApprovalRecord(
      {
        workspaceId: spend.workspaceId,
        kind: "tool_action",
        requester: spend.requester,
        action: { tool: "pay", action: "spend", target: spend.counterparty, input: {} },
        resource: { summary: "wrong kind" },
      },
      T0,
    );
    const approved = await applyDecision(
      record,
      { decision: "approve", decidedBy: "user-1" },
      { now: new Date(T0.getTime() + 1_000) },
    );
    const rail = createFakePayRailClient();
    const outcome = await adapter({ rail, approvals: fakeApprovals(approved.record) }).run(spend, {
      approvalId: approved.record.id,
    });
    expect(outcome.code).toBe("approval_mismatch");
    expect(rail.calls).toHaveLength(0);
  });

  it("fails closed when the decision receipt cannot be persisted", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const rail = createFakePayRailClient();
    const sink = recordingSink({ failOnStage: "decision" });
    const outcome = await adapter({ rail, approvals: fakeApprovals(approval), receipts: sink }).run(
      spend,
      { approvalId: approval.id },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("receipt_unavailable");
    expect(rail.calls).toHaveLength(0);
  });

  it("refuses malformed intents before the gate", async () => {
    const rail = createFakePayRailClient();
    for (const bad of [
      intent({ amount: 0 }),
      intent({ amount: -5 }),
      intent({ amount: 1.5 }),
      intent({ currency: "usd" as never }),
      intent({ counterparty: "" }),
      intent({ walletRef: "" }),
    ]) {
      const outcome = await adapter({ rail }).run(bad);
      expect(outcome.code).toBe("invalid_intent");
    }
    expect(rail.calls).toHaveLength(0);
  });
});

describe("pay spend adapter — rail boundary", () => {
  it("reports a rail transport failure as a refusal and receipts it", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const sink = recordingSink();
    const rail = createFakePayRailClient({ throwOnAuthorize: "socket closed" });
    const outcome = await adapter({ rail, approvals: fakeApprovals(approval), receipts: sink }).run(
      spend,
      { approvalId: approval.id },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("rail_unavailable");
    expect(outcome.settled).toBe(false);
    expect(outcome.receipted).toBe(true);
    expect(sink.written.map((entry) => entry.stage)).toEqual(["decision", "outcome"]);
    expect(outcome.outcomeReceipt?.payload).toMatchObject({ outcome: "rail_unavailable" });
  });

  it("reports a rail refusal without claiming settlement", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const rail = createFakePayRailClient({ refuse: { code: "insufficient_funds" } });
    const outcome = await adapter({ rail, approvals: fakeApprovals(approval) }).run(spend, {
      approvalId: approval.id,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("rail_refused");
    expect(outcome.settled).toBe(false);
    expect(outcome.settlement?.code).toBe("insufficient_funds");
  });

  it("fails closed when the outcome receipt cannot be persisted after settlement", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const sink = recordingSink({ failOnStage: "outcome" });
    const rail = createFakePayRailClient();
    const outcome = await adapter({ rail, approvals: fakeApprovals(approval), receipts: sink }).run(
      spend,
      { approvalId: approval.id },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("outcome_receipt_unavailable");
    expect(outcome.settlement?.ok).toBe(true);
  });

  it("fails closed with the unavailable rail client", async () => {
    const spend = intent();
    const approval = await approvedRecord(spend);
    const outcome = await createSpendAdapter({
      guard: makeGuard("allow"),
      approvals: fakeApprovals(approval),
      rail: createUnavailablePayRailClient(),
      signer: { keyId: KEY_ID, privateKey },
      now: () => T0,
    }).run(spend, { approvalId: approval.id });
    expect(outcome.code).toBe("rail_unavailable");
    expect(outcome.settled).toBe(false);
  });
});
