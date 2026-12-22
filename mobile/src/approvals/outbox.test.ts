import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalOutbox, MemoryOutboxStore } from "./outbox.ts";
import type { OutboxItem } from "./outbox.ts";
import type { ApprovalSummary, DecideApiResult } from "./types.ts";

const APPROVAL: ApprovalSummary = {
  id: "apr_1",
  tool: "shell",
  action: "run",
  target: "npm test",
  status: "pending",
  requestedAt: "2026-12-19T00:00:00.000Z",
  expiresAt: "2026-12-19T01:00:00.000Z",
};

function ok(): DecideApiResult {
  return { kind: "ok", approval: { ...APPROVAL, status: "approved" } };
}

function enqueueInput(overrides: Partial<Parameters<ApprovalOutbox["enqueue"]>[0]> = {}) {
  return {
    approvalId: "apr_1",
    decision: "approve" as const,
    idempotencyKey: "key_1",
    expiresAt: 1_000,
    now: 10,
    ...overrides,
  };
}

test("enqueue stores the decision and de-duplicates the same key", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore() });
  const first = await outbox.enqueue(enqueueInput());
  const second = await outbox.enqueue(enqueueInput());
  assert.equal(second.id, first.id);
  assert.equal((await outbox.list()).length, 1);
  assert.equal(first.state, "queued");
});

test("find returns the queued key so a retry reuses it", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore() });
  await outbox.enqueue(enqueueInput());
  const found = await outbox.find("apr_1", "approve");
  assert.equal(found?.idempotencyKey, "key_1");
  assert.equal(await outbox.find("apr_1", "deny"), undefined);
});

test("drain replays in creation order and removes acked items", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore() });
  await outbox.enqueue(enqueueInput({ idempotencyKey: "key_a", now: 10 }));
  await outbox.enqueue(enqueueInput({ idempotencyKey: "key_b", now: 20, approvalId: "apr_2" }));
  const sent: string[] = [];
  const report = await outbox.drain(async (item) => {
    sent.push(item.idempotencyKey);
    return ok();
  }, 100);
  assert.deepEqual(sent, ["key_a", "key_b"]);
  assert.equal(report.sent, 2);
  assert.equal(report.remaining, 0);
  assert.equal((await outbox.list()).length, 0);
});

test("drain expires items past their TTL instead of sending them", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore() });
  await outbox.enqueue(enqueueInput({ expiresAt: 50 }));
  let calls = 0;
  const report = await outbox.drain(async () => {
    calls += 1;
    return ok();
  }, 50);
  assert.equal(calls, 0);
  assert.equal(report.expired, 1);
  assert.equal((await outbox.list()).length, 0);
});

test("drain drops a conflict (already decided) and reports it", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore() });
  await outbox.enqueue(enqueueInput());
  const report = await outbox.drain(async () => ({ kind: "conflict", message: "already approved" }), 100);
  assert.equal(report.conflicts, 1);
  assert.equal((await outbox.list()).length, 0);
});

test("drain stops on unauthorized and keeps the item for after sign-in", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore() });
  await outbox.enqueue(enqueueInput({ idempotencyKey: "key_a", now: 10 }));
  await outbox.enqueue(enqueueInput({ idempotencyKey: "key_b", now: 20, approvalId: "apr_2" }));
  let calls = 0;
  const report = await outbox.drain(async () => {
    calls += 1;
    return { kind: "unauthorized" };
  }, 100);
  assert.equal(calls, 1);
  assert.equal(report.skipped, 1);
  assert.equal(report.remaining, 2);
});

test("retryable failures back off and are retried when due", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore(), baseBackoffMs: 100, maxAttempts: 3 });
  await outbox.enqueue(enqueueInput());

  const first = await outbox.drain(async () => ({ kind: "offline" }), 100);
  assert.equal(first.retried, 1);
  const backedOff = (await outbox.list())[0] as OutboxItem;
  assert.equal(backedOff.attempts, 1);
  assert.equal(backedOff.nextAttemptAt, 200);

  const early = await outbox.drain(async () => ok(), 150);
  assert.equal(early.skipped, 1);

  const due = await outbox.drain(async () => ok(), 200);
  assert.equal(due.sent, 1);
  assert.equal((await outbox.list()).length, 0);
});

test("an item is failed and dropped after maxAttempts", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore(), baseBackoffMs: 10, maxAttempts: 2 });
  await outbox.enqueue(enqueueInput());
  await outbox.drain(async () => ({ kind: "error", status: 503, retryable: true }), 0);
  const report = await outbox.drain(async () => ({ kind: "error", status: 503, retryable: true }), 100);
  assert.equal(report.failed, 1);
  assert.equal((await outbox.list()).length, 0);
});

test("a second drain while one is running joins the first", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore() });
  await outbox.enqueue(enqueueInput());
  let calls = 0;
  const send = async (): Promise<DecideApiResult> => {
    calls += 1;
    return ok();
  };
  const first = outbox.drain(send, 0);
  const second = outbox.drain(send, 0);
  assert.equal(first, second);
  await first;
  assert.equal(calls, 1);
});

test("replay sends the stored idempotency key, not a new one", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore() });
  await outbox.enqueue(enqueueInput({ idempotencyKey: "stable-key" }));
  const seen: string[] = [];
  await outbox.drain(async (item) => {
    seen.push(item.idempotencyKey);
    return ok();
  }, 100);
  assert.deepEqual(seen, ["stable-key"]);
});

test("drain clears leftover terminal rows", async () => {
  const store = new MemoryOutboxStore();
  await store.put({
    id: "old",
    approvalId: "apr_9",
    decision: "deny",
    idempotencyKey: "old-key",
    createdAt: 1,
    expiresAt: 1_000,
    attempts: 0,
    nextAttemptAt: 0,
    state: "conflict",
  });
  const outbox = new ApprovalOutbox({ store });
  const report = await outbox.drain(async () => ok(), 100);
  assert.equal(report.remaining, 0);
});

test("a 2xx whose record is already cancelled is terminal, not a send", async () => {
  const outbox = new ApprovalOutbox({ store: new MemoryOutboxStore(), baseBackoffMs: 10, maxAttempts: 3 });
  await outbox.enqueue(enqueueInput());
  let calls = 0;
  const report = await outbox.drain(async () => {
    calls += 1;
    return { kind: "ok", approval: { ...APPROVAL, status: "cancelled" } };
  }, 100);
  assert.equal(report.cancelled, 1);
  assert.equal(report.sent, 0);
  assert.equal(report.retried, 0);
  assert.equal(calls, 1);
  assert.equal((await outbox.list()).length, 0);

  const after = await outbox.drain(async () => {
    calls += 1;
    return ok();
  }, 200);
  assert.equal(calls, 1);
  assert.equal(after.remaining, 0);
});
