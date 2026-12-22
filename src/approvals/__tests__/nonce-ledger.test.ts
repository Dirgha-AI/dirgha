/**
 * Durable S2 ticket-nonce ledger for the local approval store.
 *
 * The control plane refuses a replayed quorum ticket through a unique index on
 * `approval_votes.ticket_nonce`; the local store has no database, so the same
 * one-use invariant is projected from its hash-chained JSONL decision log: a
 * counted vote persists the exact verified ticket, and every later decision
 * rebuilds the spent-nonce set before appending. These tests cover:
 *
 *  - first use accepted, replay on the same approval refused;
 *  - replay on another approval refused (same action digest, so only the nonce
 *    distinguishes it);
 *  - the refusal survives a process restart (new store instance);
 *  - concurrent and sequential decides cannot double-spend one nonce;
 *  - a malformed, tampered or duplicate ledger fails closed;
 *  - a deny never spends a ticket, matching the control plane;
 *  - existing records without tickets keep working.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildApprovalRecord,
  canonicalJson,
  sha256Hex,
  type ApprovalDecision,
  type ApprovalRecord,
  type QuorumVerifier,
} from "../model.js";
import { LocalApprovalStore } from "../store.js";
import { createS2QuorumVerifier } from "../quorum.js";
import { ApprovalNonceLedgerError, collectNonceLedger } from "../nonce-ledger.js";
import { createUnifiedApprovalTicket } from "../../safety/approval-contract.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";

const T0 = new Date("2026-12-19T12:00:00.000Z");
const TOOL = "shell";
const INPUT = { command: "deploy" };
const QUORUM_900S = { m: 2, n: 3, ttlSeconds: 900 };

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "dirgha-nonce-ledger-"));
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
  const mint = (approverId: "steward-a" | "steward-b" | "steward-c") =>
    createUnifiedApprovalTicket({
      tool: TOOL,
      input: INPUT,
      approverId,
      approverPrivateKeyPem:
        keys[approverId === "steward-a" ? "a" : approverId === "steward-b" ? "b" : "c"].privateKeyPem,
      config: QUORUM_900S,
      now: T0,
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
    quorum: { m: 2, n: 2 },
    ...overrides,
  };
}

interface RawEvent {
  seq: number;
  ts: string;
  type: string;
  payload: ApprovalRecord;
  prevHash: string;
  hash: string;
}

/** Rewrite the queue and re-seal the hash chain, to plant a defect in the ledger. */
function rewriteQueue(dir: string, mutate: (events: RawEvent[]) => void): void {
  const path = join(dir, "queue.jsonl");
  const events = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RawEvent);
  mutate(events);
  let prev = "GENESIS";
  events.forEach((event, index) => {
    event.seq = index + 1;
    event.prevHash = prev;
    event.hash = sha256Hex(
      canonicalJson({
        seq: event.seq,
        ts: event.ts,
        type: event.type,
        payload: event.payload,
        prevHash: event.prevHash,
      }),
    );
    prev = event.hash;
  });
  writeFileSync(path, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
}

describe("local S2 ticket-nonce ledger", () => {
  let dir: string;
  let store: LocalApprovalStore;
  let trustedApprovers: ReturnType<typeof ring>["trustedApprovers"];
  let mint: ReturnType<typeof ring>["mint"];

  const makeStore = (opts: { quorumVerifier?: QuorumVerifier } = {}): LocalApprovalStore =>
    new LocalApprovalStore({
      dir,
      now: () => T0,
      auditWriter: async () => undefined,
      quorumVerifier: opts.quorumVerifier ?? createS2QuorumVerifier({ trustedApprovers }),
    });

  beforeEach(() => {
    dir = tempDir();
    ({ trustedApprovers, mint } = ring());
    store = makeStore();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("accepts a nonce once and refuses its replay on the same approval", async () => {
    // A permissive verifier proves the ledger is an independent backstop: even
    // when the quorum verifier would count the same ticket twice, the store
    // refuses to spend its nonce twice.
    const permissive: QuorumVerifier = ({ record, votes }) => ({
      approved: votes.length >= (record.quorum?.m ?? 1),
      reason: "permissive",
      quorumRequired: record.quorum?.m ?? 1,
      quorumMet: votes.length,
      approvers: votes.map((vote) => vote.decidedBy),
    });
    store = makeStore({ quorumVerifier: permissive });
    await store.request(requestInput({ id: "apr_same" }));
    const ticket = mint("steward-a");

    const first = await store.decide("apr_same", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket,
    });
    expect(first.ok).toBe(true);
    expect((await store.get("apr_same"))?.votes).toHaveLength(1);

    const replay = await store.decide("apr_same", {
      decision: "approve",
      decidedBy: "steward-b",
      idempotencyKey: "b-1",
      ticket,
    });
    expect(replay).toMatchObject({ ok: false, code: "ticket_replayed" });
    if (replay.ok) return;
    expect(replay.message).toContain("ticket_replayed");
    // Nothing from the refused vote was persisted.
    expect((await store.get("apr_same"))?.votes).toHaveLength(1);
    expect((await store.get("apr_same"))?.status).toBe("pending");
  });

  it("refuses the same ticket on another approval", async () => {
    await store.request(requestInput({ id: "apr_a" }));
    await store.request(requestInput({ id: "apr_b" }));
    const ticket = mint("steward-a");

    const first = await store.decide("apr_a", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket,
    });
    expect(first.ok).toBe(true);

    // Same tool + input, so the digest binding alone would accept it on B.
    const replay = await store.decide("apr_b", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "b-1",
      ticket,
    });
    expect(replay).toMatchObject({ ok: false, code: "ticket_replayed" });
    expect((await store.get("apr_b"))?.votes ?? []).toHaveLength(0);
    expect((await store.get("apr_b"))?.status).toBe("pending");
  });

  it("refuses a replay after a restart: a new store instance rebuilds the ledger", async () => {
    await store.request(requestInput({ id: "apr_restart_a" }));
    await store.request(requestInput({ id: "apr_restart_b" }));
    const ticket = mint("steward-a");
    const first = await store.decide("apr_restart_a", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket,
    });
    expect(first.ok).toBe(true);

    const restarted = makeStore();
    expect((await restarted.verifyNonceLedger()).entries).toBe(1);
    const replay = await restarted.decide("apr_restart_b", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "b-1",
      ticket,
    });
    expect(replay).toMatchObject({ ok: false, code: "ticket_replayed" });
    expect((await restarted.get("apr_restart_b"))?.votes ?? []).toHaveLength(0);
  });

  it("concurrent and sequential decides cannot double-spend one nonce", async () => {
    await store.request(requestInput({ id: "apr_conc_a" }));
    await store.request(requestInput({ id: "apr_conc_b" }));
    const ticket = mint("steward-a");

    const [a, b] = await Promise.all([
      store.decide("apr_conc_a", {
        decision: "approve",
        decidedBy: "steward-a",
        idempotencyKey: "a-1",
        ticket,
      }),
      store.decide("apr_conc_b", {
        decision: "approve",
        decidedBy: "steward-a",
        idempotencyKey: "b-1",
        ticket,
      }),
    ]);
    const results = [a, b];
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const refused = results.filter((result) => !result.ok);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ ok: false, code: "ticket_replayed" });

    const votes =
      ((await store.get("apr_conc_a"))?.votes?.length ?? 0) +
      ((await store.get("apr_conc_b"))?.votes?.length ?? 0);
    expect(votes).toBe(1);

    // Sequential retry of the same ticket is refused too.
    const again = await store.decide("apr_conc_b", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "b-2",
      ticket,
    });
    expect(again).toMatchObject({ ok: false, code: "ticket_replayed" });
  });

  it("fails closed when the log is truncated or tampered", async () => {
    await store.request(requestInput({ id: "apr_corrupt_a" }));
    await store.request(requestInput({ id: "apr_corrupt_b" }));
    await store.decide("apr_corrupt_a", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });

    // A truncated line is unreadable: every operation refuses by throwing.
    const path = join(dir, "queue.jsonl");
    const intact = readFileSync(path, "utf8");
    writeFileSync(path, `${intact}{"seq":`, "utf8");
    await expect(
      store.decide("apr_corrupt_b", {
        decision: "approve",
        decidedBy: "steward-b",
        idempotencyKey: "b-1",
        ticket: mint("steward-b"),
      }),
    ).rejects.toThrow();

    // A well-formed but edited line breaks the hash chain: the ledger cannot
    // vouch for a nonce from a log it cannot trust.
    writeFileSync(path, intact, "utf8");
    const lines = intact.split("\n").filter((line) => line.trim().length > 0);
    const edited = JSON.parse(lines[1]!) as RawEvent;
    edited.ts = new Date(T0.getTime() + 1).toISOString();
    lines[1] = JSON.stringify(edited);
    writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
    await expect(
      store.decide("apr_corrupt_b", {
        decision: "approve",
        decidedBy: "steward-b",
        idempotencyKey: "b-1",
        ticket: mint("steward-b"),
      }),
    ).rejects.toThrow(/not intact/);
  });

  it("fails closed on a duplicate nonce already in the ledger", async () => {
    await store.request(requestInput({ id: "apr_dup_a" }));
    await store.request(requestInput({ id: "apr_dup_b" }));
    const ticket = mint("steward-a");
    await store.decide("apr_dup_a", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket,
    });

    // Plant a second, distinct vote carrying the same ticket, re-sealing the
    // chain so only the nonce duplication is wrong.
    rewriteQueue(dir, (events) => {
      const event = events.find(
        (item) => item.payload.id === "apr_dup_a" && (item.payload.votes?.length ?? 0) > 0,
      )!;
      const record = event.payload;
      const vote = record.votes![0]!;
      record.votes = [...record.votes!, { ...vote, decidedBy: "steward-b", idempotencyKey: "b-dup" }];
    });

    const verified = await store.verifyNonceLedger();
    expect(verified.valid).toBe(false);
    expect(verified.reason).toContain("duplicate_ticket_nonce");
    expect(verified.duplicates).toEqual([ticket.nonce]);
    // The chain itself still verifies; only the ledger invariant is broken.
    expect((await store.verify()).valid).toBe(false);

    await expect(
      store.decide("apr_dup_b", {
        decision: "approve",
        decidedBy: "steward-b",
        idempotencyKey: "b-1",
        ticket: mint("steward-b"),
      }),
    ).rejects.toBeInstanceOf(ApprovalNonceLedgerError);
  });

  it("treats a malformed ticket in the log as a corrupt ledger", async () => {
    await store.request(requestInput({ id: "apr_bad_ticket" }));
    await store.decide("apr_bad_ticket", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket: mint("steward-a"),
    });
    rewriteQueue(dir, (events) => {
      const event = events.find(
        (item) => item.payload.id === "apr_bad_ticket" && (item.payload.votes?.length ?? 0) > 0,
      )!;
      const vote = event.payload.votes![0]!;
      vote.ticket = { ...vote.ticket!, nonce: "" };
    });

    const verified = await store.verifyNonceLedger();
    expect(verified).toMatchObject({ valid: false, reason: "nonce_ledger_corrupt" });
  });

  it("does not spend a nonce on a deny (control-plane parity)", async () => {
    await store.request(requestInput({ id: "apr_deny_a" }));
    await store.request(requestInput({ id: "apr_deny_b" }));
    const ticket = mint("steward-a");
    const denied = await store.decide("apr_deny_a", {
      decision: "deny",
      decidedBy: "steward-a",
      idempotencyKey: "deny-1",
      ticket,
    });
    expect(denied.ok && denied.record.status).toBe("denied");

    // The deny was never a verified ticket vote, so the same ticket can still
    // be used on an approve vote.
    const approved = await store.decide("apr_deny_b", {
      decision: "approve",
      decidedBy: "steward-a",
      idempotencyKey: "a-1",
      ticket,
    });
    expect(approved.ok).toBe(true);
    expect((await store.get("apr_deny_b"))?.votes).toHaveLength(1);
  });

  it("leaves records without tickets compatible", async () => {
    await store.request(
      requestInput({ id: "apr_plain", quorum: null as unknown as { m: number; n: number } }),
    );
    const decided = await store.decide("apr_plain", {
      decision: "approve",
      decidedBy: "user-1",
      idempotencyKey: "plain-1",
    });
    expect(decided.ok && decided.record.status).toBe("approved");
    expect(await store.verifyNonceLedger()).toEqual({ valid: true, entries: 0 });
    expect(await store.verify()).toMatchObject({ valid: true, entries: 2, nonces: 0 });
  });
});

describe("collectNonceLedger", () => {
  const T0 = new Date("2026-12-19T12:00:00.000Z");

  function recordWithVotes(id: string, votes: ApprovalDecision[]): ApprovalRecord {
    return {
      ...buildApprovalRecord(
        {
          id,
          workspaceId: "wsp_test",
          kind: "tool_action",
          requester: { id: "agent-1", kind: "agent" },
          action: { tool: TOOL, action: "exec", target: "prod-host", input: INPUT },
          resource: { summary: "Deploy" },
          quorum: { m: 2, n: 2 },
          ttlSeconds: 900,
        },
        T0,
      ),
      votes,
    };
  }

  function vote(decidedBy: string, key: string, ticket: ApprovalDecision["ticket"]): ApprovalDecision {
    return {
      outcome: "approve",
      decidedBy,
      decidedAt: T0.toISOString(),
      reason: null,
      idempotencyKey: key,
      stepUp: null,
      signature: null,
      ticket,
    };
  }

  it("counts a final vote stored twice (decision + last vote) once", () => {
    const { mint } = ring();
    const ticket = mint("steward-a");
    const final = vote("steward-a", "a-1", ticket);
    const record: ApprovalRecord = {
      ...recordWithVotes("apr_final", [final]),
      status: "approved",
      decision: final,
    };
    const ledger = collectNonceLedger([record]);
    expect(ledger.duplicates).toEqual([]);
    expect([...ledger.entries.keys()]).toEqual([ticket.nonce]);
    // Public metadata only: never the signature or any key material.
    expect(ledger.entries.get(ticket.nonce)).not.toHaveProperty("signature");
    expect(ledger.entries.get(ticket.nonce)).not.toHaveProperty("publicKeyPem");
  });

  it("reports one nonce used by two different approvals", () => {
    const { mint } = ring();
    const ticket = mint("steward-a");
    const a = recordWithVotes("apr_a", [vote("steward-a", "a-1", ticket)]);
    const b = recordWithVotes("apr_b", [vote("steward-a", "b-1", ticket)]);
    const ledger = collectNonceLedger([a, b]);
    expect(ledger.duplicates).toEqual([ticket.nonce]);
  });

  it("ignores deny votes and non-quorum records", () => {
    const { mint } = ring();
    const ticket = mint("steward-a");
    const deny: ApprovalDecision = { ...vote("steward-a", "d-1", ticket), outcome: "deny" };
    const quorumRecord = recordWithVotes("apr_deny", [deny]);
    const single: ApprovalRecord = {
      ...buildApprovalRecord(
        {
          id: "apr_single",
          workspaceId: "wsp_test",
          kind: "tool_action",
          requester: { id: "agent-1", kind: "agent" },
          action: { tool: TOOL, action: "exec", target: "prod-host", input: INPUT },
          resource: { summary: "Deploy" },
          ttlSeconds: 900,
        },
        T0,
      ),
      decision: vote("steward-a", "s-1", ticket),
    };
    expect(collectNonceLedger([quorumRecord, single]).entries.size).toBe(0);
  });

  it("throws a named corruption error for a malformed ticket", () => {
    const malformed = vote("steward-a", "a-1", {
      ticketVersion: "lokahi.s2.v1",
      nonce: 42,
    } as unknown as ApprovalDecision["ticket"]);
    const record = recordWithVotes("apr_bad", [malformed]);
    try {
      collectNonceLedger([record]);
      expect.unreachable("collectNonceLedger should refuse a malformed ticket");
    } catch (error) {
      expect(error).toBeInstanceOf(ApprovalNonceLedgerError);
      expect((error as ApprovalNonceLedgerError).reason).toBe("nonce_ledger_corrupt");
    }
  });
});
