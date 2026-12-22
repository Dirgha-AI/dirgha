/**
 * Runtime m-of-n quorum wiring for the approval center.
 *
 * Covers: 2-of-2 and 2-of-3 happy paths, deny-wins, duplicate approver,
 * expiry, restart persistence, the step-up placeholder, the unchanged
 * single-approver default, fail-closed store/verifier errors and the durable
 * ApprovalWaiter's honest outcomes (ADR-0002: unknown/partial is not pending).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPROVAL_QUORUM_TWO_OF_THREE,
  buildApprovalRecord,
  defaultStepUpVerifier,
  type ApprovalRecord,
  type QuorumVerifier,
} from "../model.js";
import { LocalApprovalStore } from "../store.js";
import { createDurableApprovalWaiter } from "../wait.js";
import { createS2QuorumVerifier, parseQuorumSpec } from "../quorum.js";
import { createUnifiedApprovalTicket } from "../../safety/approval-contract.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";

const T0 = new Date("2026-12-19T12:00:00.000Z");
const TOOL = "shell";
const INPUT = { command: "deploy" };
const QUORUM_900S = { m: 2, n: 3, ttlSeconds: 900 };

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "dirgha-quorum-"));
}

function ring() {
  const keys = {
    a: generateEd25519Keypair(),
    b: generateEd25519Keypair(),
    c: generateEd25519Keypair(),
  };
  const trustedApprovers = [
    { approverId: "steward-a", publicKeyPem: keys.a.publicKeyPem },
    { approverId: "steward-b", publicKeyPem: keys.b.publicKeyPem },
    { approverId: "steward-c", publicKeyPem: keys.c.publicKeyPem },
  ];
  const mint = (
    approverId: "steward-a" | "steward-b" | "steward-c",
    opts: { input?: unknown; now?: Date; ttlSeconds?: number } = {},
  ) =>
    createUnifiedApprovalTicket({
      tool: TOOL,
      input: opts.input ?? INPUT,
      approverId,
      approverPrivateKeyPem: keys[approverId === "steward-a" ? "a" : approverId === "steward-b" ? "b" : "c"]
        .privateKeyPem,
      config: { ...QUORUM_900S, ttlSeconds: opts.ttlSeconds ?? QUORUM_900S.ttlSeconds },
      now: opts.now ?? T0,
    });
  return { trustedApprovers, mint };
}

function requestInput(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: "wsp_test",
    kind: "tool_action" as const,
    requester: { id: "agent-1", kind: "agent" as const },
    action: { tool: TOOL, action: "exec", target: "prod-host", input: INPUT },
    resource: { summary: "Deploy release 2.2.3" },
    riskLevel: "high" as const,
    ttlSeconds: 900,
    ...overrides,
  };
}

describe("runtime approval quorum", () => {
  let dir: string;
  let now: Date;
  let store: LocalApprovalStore;
  const audit: Array<Record<string, unknown>> = [];

  const makeStore = (opts: { quorumVerifier?: QuorumVerifier } = {}): LocalApprovalStore =>
    new LocalApprovalStore({
      dir,
      now: () => now,
      auditWriter: async (entry) => {
        audit.push(entry);
      },
      ...(opts.quorumVerifier ? { quorumVerifier: opts.quorumVerifier } : {}),
    });

  beforeEach(() => {
    dir = tempDir();
    now = T0;
    audit.length = 0;
    store = makeStore();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("2-of-2 needs both distinct approvers before it approves", async () => {
    const { trustedApprovers, mint } = ring();
    store = makeStore({ quorumVerifier: createS2QuorumVerifier({ trustedApprovers }) });
    await store.request(requestInput({ id: "apr_22", quorum: { m: 2, n: 2 } }));

    const first = await store.decide("apr_22", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.record.status).toBe("pending");
    expect(first.quorum).toMatchObject({ required: 2, met: 1, approvers: ["steward-a"] });
    expect(first.record.decision).toBeNull();
    expect((await store.get("apr_22"))?.status).toBe("pending");

    const second = await store.decide("apr_22", {
      decision: "approve",
      decidedBy: "steward-b",
      idempotencyKey: "b-1",
      ticket: mint("steward-b"),
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.record.status).toBe("approved");
    expect(second.record.decision?.decidedBy).toBe("steward-b");
    expect(second.quorum).toMatchObject({ required: 2, met: 2 });
    expect(second.record.receiptRef).toMatch(/^approval_receipt:/);
    expect((await store.get("apr_22"))?.status).toBe("approved");
  });

  it("2-of-3 approves on two approvers and refuses a third after it is closed", async () => {
    const { trustedApprovers, mint } = ring();
    store = makeStore({ quorumVerifier: createS2QuorumVerifier({ trustedApprovers }) });
    expect(APPROVAL_QUORUM_TWO_OF_THREE).toEqual({ m: 2, n: 3 });
    await store.request(requestInput({ id: "apr_23", quorum: APPROVAL_QUORUM_TWO_OF_THREE }));

    for (const approver of ["steward-a", "steward-b"] as const) {
      const result = await store.decide("apr_23", {
        decision: "approve",
        decidedBy: approver,
        idempotencyKey: `${approver}-1`,
        ticket: mint(approver),
      });
      expect(result.ok).toBe(true);
    }
    expect((await store.get("apr_23"))?.status).toBe("approved");

    const late = await store.decide("apr_23", {
      decision: "approve",
      decidedBy: "steward-c",
      idempotencyKey: "c-1",
      ticket: mint("steward-c"),
    });
    expect(late).toMatchObject({ ok: false, code: "already_decided" });
  });

  it("deny wins over collected approvals", async () => {
    const { trustedApprovers, mint } = ring();
    store = makeStore({ quorumVerifier: createS2QuorumVerifier({ trustedApprovers }) });
    await store.request(requestInput({ id: "apr_deny", quorum: APPROVAL_QUORUM_TWO_OF_THREE }));
    const approve = await store.decide("apr_deny", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    expect(approve.ok && approve.record.status).toBe("pending");

    const deny = await store.decide("apr_deny", {
      decision: "deny",
      decidedBy: "steward-b",
      idempotencyKey: "b-deny",
      reason: "not this release",
    });
    expect(deny.ok).toBe(true);
    if (!deny.ok) return;
    expect(deny.record.status).toBe("denied");

    const override = await store.decide("apr_deny", {
      decision: "approve",
      decidedBy: "steward-c",
      idempotencyKey: "c-1",
      ticket: mint("steward-c"),
    });
    expect(override).toMatchObject({ ok: false, code: "denied_wins" });
    expect((await store.get("apr_deny"))?.status).toBe("denied");
  });

  it("the same approver cannot count twice", async () => {
    const { trustedApprovers, mint } = ring();
    store = makeStore({ quorumVerifier: createS2QuorumVerifier({ trustedApprovers }) });
    await store.request(requestInput({ id: "apr_dup", quorum: { m: 2, n: 2 } }));
    const first = await store.decide("apr_dup", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    expect(first.ok).toBe(true);

    const duplicate = await store.decide("apr_dup", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-2",
      ticket: mint("steward-a"),
    });
    expect(duplicate).toMatchObject({ ok: false, code: "duplicate_approver" });
    expect((await store.get("apr_dup"))?.votes).toHaveLength(1);

    const replay = await store.decide("apr_dup", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    expect(replay).toMatchObject({ ok: true, idempotent: true });
  });

  it("expiry clears a pending quorum without approving", async () => {
    const { trustedApprovers, mint } = ring();
    store = makeStore({ quorumVerifier: createS2QuorumVerifier({ trustedApprovers }) });
    await store.request(requestInput({ id: "apr_exp", ttlSeconds: 45, quorum: { m: 2, n: 2 } }));
    const first = await store.decide("apr_exp", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a", { ttlSeconds: 45 }),
    });
    expect(first.ok && first.record.status).toBe("pending");

    now = new Date(T0.getTime() + 46_000);
    const late = await store.decide("apr_exp", {
      decision: "approve",
      decidedBy: "steward-b",
      idempotencyKey: "b-1",
      ticket: mint("steward-b", { ttlSeconds: 45 }),
    });
    expect(late).toMatchObject({ ok: false, code: "expired" });
    expect((await store.get("apr_exp"))?.status).toBe("expired");
  });

  it("cancellation clears a pending quorum", async () => {
    const { trustedApprovers, mint } = ring();
    const verifier = createS2QuorumVerifier({ trustedApprovers });
    store = makeStore({ quorumVerifier: verifier });
    await store.request(requestInput({ id: "apr_cancel_q", quorum: { m: 2, n: 2 } }));
    await store.decide("apr_cancel_q", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    const cancelled = await store.cancel("apr_cancel_q", {
      cancelledBy: "requester-1",
      reason: "withdrawn",
      idempotencyKey: "cancel-1",
    });
    expect(cancelled.ok && cancelled.record.status).toBe("cancelled");

    const late = await store.decide("apr_cancel_q", {
      decision: "approve",
      decidedBy: "steward-b",
      idempotencyKey: "b-1",
      ticket: mint("steward-b"),
    });
    expect(late).toMatchObject({ ok: false, code: "already_decided" });
    expect((await store.get("apr_cancel_q"))?.status).toBe("cancelled");
  });

  it("votes survive a restart: a new store instance replays the JSONL log", async () => {
    const { trustedApprovers, mint } = ring();
    const verifier = createS2QuorumVerifier({ trustedApprovers });
    store = makeStore({ quorumVerifier: verifier });
    await store.request(requestInput({ id: "apr_restart", quorum: { m: 2, n: 2 } }));
    await store.decide("apr_restart", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });

    // New process: nothing in memory, same directory.
    const restarted = makeStore({ quorumVerifier: verifier });
    const replayed = await restarted.get("apr_restart");
    expect(replayed?.status).toBe("pending");
    expect(replayed?.votes?.map((vote) => vote.decidedBy)).toEqual(["steward-a"]);

    const second = await restarted.decide("apr_restart", {
      decision: "approve",
      decidedBy: "steward-b",
      idempotencyKey: "b-1",
      ticket: mint("steward-b"),
    });
    expect(second.ok && second.record.status).toBe("approved");

    const third = makeStore({ quorumVerifier: verifier });
    const waiter = createDurableApprovalWaiter(third, {
      timeoutMs: 500,
      pollIntervalMs: 10,
      now: () => now,
      verifyQuorum: verifier,
    });
    const result = await waiter.wait("apr_restart");
    expect(result.outcome).toBe("approved");
    expect(result.quorum).toMatchObject({ required: 2, met: 2 });
  });

  it("keeps the step-up placeholder honest: method allowlist + min length, no assertion check", async () => {
    const { trustedApprovers, mint } = ring();
    store = makeStore({ quorumVerifier: createS2QuorumVerifier({ trustedApprovers }) });
    await store.request(
      requestInput({ id: "apr_step", quorum: { m: 2, n: 2 }, stepUp: { required: true, methods: ["webauthn"] } }),
    );

    const missing = await store.decide("apr_step", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    expect(missing).toMatchObject({ ok: false, code: "step_up_required" });

    // The default verifier is a PLACEHOLDER: it checks the method is allowed
    // and the proof is at least 8 characters. It does not verify a WebAuthn
    // assertion. Deployments replace it through the StepUpVerifier hook.
    const record = (await store.get("apr_step"))!;
    expect(
      defaultStepUpVerifier({
        approval: record,
        proof: { method: "webauthn", proof: "not-a-real-assertion" },
        deciderId: "steward-a",
        now: now,
      }),
    ).toBe(true);

    const first = await store.decide("apr_step", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      stepUp: { method: "webauthn", proof: "placeholder-1" },
      ticket: mint("steward-a"),
    });
    expect(first.ok && first.record.status).toBe("pending");
    const second = await store.decide("apr_step", {
      decision: "approve",
      decidedBy: "steward-b",
      idempotencyKey: "b-1",
      stepUp: { method: "webauthn", proof: "placeholder-2" },
      ticket: mint("steward-b"),
    });
    expect(second.ok && second.record.status).toBe("approved");
  });

  it("leaves the default single-approver path unchanged", async () => {
    const record = await store.request(requestInput({ id: "apr_single" }));
    expect(record.quorum ?? null).toBeNull();
    expect(record.votes ?? []).toEqual([]);

    const decided = await store.decide("apr_single", {
      decision: "approve",
      decidedBy: "user-1",
      idempotencyKey: "single-1",
    });
    expect(decided.ok && decided.record.status).toBe("approved");

    const replay = await store.decide("apr_single", {
      decision: "approve",
      decidedBy: "user-1",
      idempotencyKey: "single-1",
    });
    expect(replay).toMatchObject({ ok: true, idempotent: true });

    const other = await store.decide("apr_single", {
      decision: "approve",
      decidedBy: "user-2",
      idempotencyKey: "single-2",
    });
    expect(other).toMatchObject({ ok: false, code: "already_decided" });
  });

  it("a quorum record without a verifier stays pending (fail closed)", async () => {
    await store.request(requestInput({ id: "apr_nover", quorum: { m: 2, n: 2 } }));
    const result = await store.decide("apr_nover", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
    });
    expect(result).toMatchObject({ ok: false, code: "quorum_not_met" });
    if (result.ok) return;
    expect(result.message).toContain("quorum_verifier_not_configured");
    expect((await store.get("apr_nover"))?.status).toBe("pending");
    expect((await store.get("apr_nover"))?.votes ?? []).toHaveLength(0);
  });

  it("a ticket for a different action does not count", async () => {
    const { trustedApprovers, mint } = ring();
    store = makeStore({ quorumVerifier: createS2QuorumVerifier({ trustedApprovers }) });
    await store.request(requestInput({ id: "apr_mismatch", quorum: { m: 2, n: 3 } }));
    const result = await store.decide("apr_mismatch", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a", { input: { command: "something-else" } }),
    });
    expect(result).toMatchObject({ ok: false, code: "quorum_not_met" });
    if (result.ok) return;
    expect(result.message).toContain("digest_mismatch");
    expect((await store.get("apr_mismatch"))?.votes ?? []).toHaveLength(0);
  });

  it("fails closed on store and verifier errors without recording a vote", async () => {
    const { trustedApprovers, mint } = ring();
    const throwing: QuorumVerifier = () => {
      throw new Error("verifier backend unavailable");
    };
    store = makeStore({ quorumVerifier: throwing });
    await store.request(requestInput({ id: "apr_err", quorum: { m: 2, n: 2 } }));
    const result = await store.decide("apr_err", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    expect(result).toMatchObject({ ok: false, code: "quorum_not_met" });
    if (result.ok) return;
    expect(result.message).toContain("quorum_verification_error");
    expect((await store.get("apr_err"))?.status).toBe("pending");
    expect((await store.get("apr_err"))?.votes ?? []).toHaveLength(0);

    // A corrupted queue log is a read error: every operation refuses by
    // throwing rather than pretending the approval is absent or pending.
    const corrupt = makeStore({ quorumVerifier: createS2QuorumVerifier({ trustedApprovers }) });
    writeFileSync(join(dir, "queue.jsonl"), "{not json}\n", "utf8");
    await expect(corrupt.get("apr_err")).rejects.toThrow();
    await expect(
      corrupt.decide("apr_err", { decision: "approve", decidedBy: "steward-a", idempotencyKey: "a-2" }),
    ).rejects.toThrow();

    // The waiter turns that same read error into an unverified outcome, never approved.
    const errorWaiter = createDurableApprovalWaiter(
      {
        get: async () => {
          throw new Error("queue unreadable");
        },
      },
      { timeoutMs: 100, pollIntervalMs: 10 },
    );
    const waited = await errorWaiter.wait("apr_err");
    expect(waited.outcome).toBe("unverified");
    expect(waited.reason).toContain("store_error");
  });

  it("refuses an invalid quorum configuration at request time", async () => {
    await expect(store.request(requestInput({ quorum: { m: 3, n: 2 } }))).rejects.toThrow(/invalid_quorum/);
    await expect(store.request(requestInput({ quorum: { m: 0, n: 1 } }))).rejects.toThrow(/invalid_quorum/);
    expect(parseQuorumSpec("2-of-3")).toEqual({ ok: true, quorum: { m: 2, n: 3 } });
    expect(parseQuorumSpec("2/3")).toEqual({ ok: true, quorum: { m: 2, n: 3 } });
    expect(parseQuorumSpec("3-of-2").ok).toBe(false);
    expect(parseQuorumSpec("nope").ok).toBe(false);
  });
});

describe("durable approval waiter", () => {
  let dir: string;
  let now: Date;

  beforeEach(() => {
    dir = tempDir();
    now = new Date(T0);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("waits through a partial quorum and resolves only when the second vote lands", async () => {
    const { trustedApprovers, mint } = ring();
    const verifier = createS2QuorumVerifier({ trustedApprovers });
    const store = new LocalApprovalStore({ dir, now: () => now, auditWriter: async () => undefined, quorumVerifier: verifier });
    await store.request(requestInput({ id: "apr_wait_q", quorum: { m: 2, n: 2 } }));
    await store.decide("apr_wait_q", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });

    const waiter = createDurableApprovalWaiter(store, {
      timeoutMs: 2000,
      pollIntervalMs: 10,
      now: () => now,
      verifyQuorum: verifier,
    });
    const waiting = waiter.wait("apr_wait_q");
    // Yield so the waiter observes the partial state before the second vote.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.decide("apr_wait_q", {
      decision: "approve",
      decidedBy: "steward-b",
      idempotencyKey: "b-1",
      ticket: mint("steward-b"),
    });
    const result = await waiting;
    expect(result.outcome).toBe("approved");
    expect(result.quorum).toMatchObject({ required: 2, met: 2 });
  });

  it("times out on a partial quorum without ever acting on it", async () => {
    const { trustedApprovers, mint } = ring();
    const verifier = createS2QuorumVerifier({ trustedApprovers });
    const store = new LocalApprovalStore({ dir, now: () => now, auditWriter: async () => undefined, quorumVerifier: verifier });
    await store.request(requestInput({ id: "apr_partial", quorum: { m: 2, n: 2 } }));
    await store.decide("apr_partial", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    const waiter = createDurableApprovalWaiter(store, {
      timeoutMs: 100,
      pollIntervalMs: 10,
      now: () => now,
      verifyQuorum: verifier,
    });
    const result = await waiter.wait("apr_partial");
    expect(result.outcome).toBe("timeout");
    expect(result.quorum).toMatchObject({ required: 2, met: 1 });
  });

  it("does not report approved when the persisted quorum does not re-verify", async () => {
    const { trustedApprovers, mint } = ring();
    const verifier = createS2QuorumVerifier({ trustedApprovers });
    const store = new LocalApprovalStore({ dir, now: () => now, auditWriter: async () => undefined, quorumVerifier: verifier });
    await store.request(requestInput({ id: "apr_tampered", quorum: { m: 2, n: 2 } }));
    for (const approver of ["steward-a", "steward-b"] as const) {
      await store.decide("apr_tampered", {
        decision: "approve",
        decidedBy: approver,
        idempotencyKey: `${approver}-1`,
        ticket: mint(approver),
      });
    }
    expect((await store.get("apr_tampered"))?.status).toBe("approved");

    // A record that claims approval but whose votes no longer verify (e.g. an
    // approver was swapped after the fact) must not be acted on.
    const tamperedReader = {
      get: async (): Promise<ApprovalRecord | null> => {
        const record = await store.get("apr_tampered");
        if (!record) return null;
        return { ...record, votes: (record.votes ?? []).slice(0, 1) };
      },
    };
    const waiter = createDurableApprovalWaiter(tamperedReader, {
      timeoutMs: 100,
      pollIntervalMs: 10,
      now: () => now,
      verifyQuorum: verifier,
    });
    const result = await waiter.wait("apr_tampered");
    expect(result.outcome).toBe("unverified");
    expect(result.reason).toContain("quorum");

    // Without a verifier an approved quorum record is also not trusted.
    const blind = createDurableApprovalWaiter(store, { timeoutMs: 100, pollIntervalMs: 10, now: () => now });
    expect((await blind.wait("apr_tampered")).outcome).toBe("unverified");
  });

  it("honours expiry even if the reader does not apply it", async () => {
    const record: ApprovalRecord = {
      ...buildApprovalRecord(requestInput({ id: "apr_stale", ttlSeconds: 45 }), T0),
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    };
    const waiter = createDurableApprovalWaiter({ get: async () => record }, {
      timeoutMs: 100,
      pollIntervalMs: 10,
    });
    const result = await waiter.wait("apr_stale");
    expect(result.outcome).toBe("expired");
    expect(result.record?.status).toBe("expired");
  });
});
