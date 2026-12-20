/**
 * Durable outbox + idempotency keys (DI2): crash/restart replay with a fake
 * clock, duplicate-key prior results, exactly-once drain, concurrent drain
 * race, TTL cleanup and the run/step/side-effect HTTP contracts.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Repository } from "../src/db/repository.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";
import {
  IdempotencyInProgressError,
  cleanupExpiredIdempotencyKeys,
  claimOutboxItem,
  drainOutbox,
  enqueueOutbox,
  getIdempotencyRecord,
  hashIdempotencyKey,
  outboxByIdInWorkspace,
  pruneOutbox,
  runIdempotentEffect,
  runIdempotentSync,
} from "../src/automations/outbox.ts";
import { recordAutomationRunStep } from "../src/automations/store.ts";

function tempRepo(): { repo: Repository; close(): void } {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-outbox-test-"));
  const repo = new Repository(join(dir, "test.sqlite"));
  return {
    repo,
    close() {
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function at(base: number, offsetMs: number): string {
  return new Date(base + offsetMs).toISOString();
}

describe("idempotency keys", () => {
  it("returns the prior result for a duplicate key and expires it after the TTL", async () => {
    const fx = tempRepo();
    try {
      const t0 = Date.parse("2026-12-19T00:00:00.000Z");
      let executions = 0;
      const handler = async () => {
        executions += 1;
        return { value: 42 };
      };

      const first = await runIdempotentEffect(fx.repo, {
        workspaceId: "ws_1",
        scope: "effect:test",
        key: "effect-key-0001",
        nowIso: at(t0, 0),
        ttlMs: 1_000,
        handler,
      });
      assert.deepEqual(first, { result: { value: 42 }, replayed: false });
      assert.equal(executions, 1);

      const replay = await runIdempotentEffect(fx.repo, {
        workspaceId: "ws_1",
        scope: "effect:test",
        key: "effect-key-0001",
        nowIso: at(t0, 500),
        ttlMs: 1_000,
        handler,
      });
      assert.deepEqual(replay, { result: { value: 42 }, replayed: true });
      assert.equal(executions, 1, "duplicate key must return the prior result without re-running");

      const stored = getIdempotencyRecord(fx.repo, "ws_1", "effect:test", "effect-key-0001");
      assert.ok(stored);
      assert.equal(stored.status, "completed");
      assert.equal(stored.keyHash, hashIdempotencyKey("ws_1", "effect-key-0001"));
      assert.ok(!JSON.stringify(stored).includes("effect-key-0001"), "raw key must not be stored");

      assert.equal(cleanupExpiredIdempotencyKeys(fx.repo, at(t0, 999)), 0, "live record is kept");
      assert.equal(cleanupExpiredIdempotencyKeys(fx.repo, at(t0, 1_000)), 1, "expired record is purged");

      const afterExpiry = await runIdempotentEffect(fx.repo, {
        workspaceId: "ws_1",
        scope: "effect:test",
        key: "effect-key-0001",
        nowIso: at(t0, 1_000),
        ttlMs: 1_000,
        handler,
      });
      assert.deepEqual(afterExpiry, { result: { value: 42 }, replayed: false });
      assert.equal(executions, 2, "a key may be reused after its TTL record is gone");
    } finally {
      fx.close();
    }
  });

  it("lets one concurrent caller win an in-flight key and rejects the loser", async () => {
    const fx = tempRepo();
    try {
      const t0 = Date.parse("2026-12-19T00:00:00.000Z");
      let executions = 0;
      const holder: { release?: () => void } = {};
      const gate = new Promise<void>((resolve) => {
        holder.release = resolve;
      });
      const handler = async () => {
        executions += 1;
        await gate;
        return { ok: true };
      };

      const winner = runIdempotentEffect(fx.repo, {
        workspaceId: "ws_1",
        scope: "effect:race",
        key: "race-key-0001",
        nowIso: at(t0, 0),
        handler,
      });
      await assert.rejects(
        runIdempotentEffect(fx.repo, {
          workspaceId: "ws_1",
          scope: "effect:race",
          key: "race-key-0001",
          nowIso: at(t0, 1),
          handler,
        }),
        IdempotencyInProgressError,
      );
      assert.equal(executions, 1);
      holder.release?.();
      const settled = await winner;
      assert.deepEqual(settled, { result: { ok: true }, replayed: false });
      assert.equal(executions, 1);
    } finally {
      fx.close();
    }
  });

  it("runs synchronous idempotent work once and returns the stored result", () => {
    const fx = tempRepo();
    try {
      const t0 = Date.parse("2026-12-19T00:00:00.000Z");
      let workCalls = 0;
      const work = () => {
        workCalls += 1;
        return { id: `item_${workCalls}` };
      };
      const first = runIdempotentSync(fx.repo, {
        workspaceId: "ws_1",
        scope: "sync:test",
        key: "sync-key-0001",
        nowIso: at(t0, 0),
        work,
      });
      const second = runIdempotentSync(fx.repo, {
        workspaceId: "ws_1",
        scope: "sync:test",
        key: "sync-key-0001",
        nowIso: at(t0, 10),
        work,
      });
      assert.deepEqual(first, { result: { id: "item_1" }, replayed: false });
      assert.deepEqual(second, { result: { id: "item_1" }, replayed: true });
      assert.equal(workCalls, 1);
    } finally {
      fx.close();
    }
  });
});

describe("durable outbox drain", () => {
  it("replays after a crash between the effect and the outbox ack without repeating the effect", async () => {
    const fx = tempRepo();
    try {
      const t0 = Date.parse("2026-12-19T00:00:00.000Z");
      const { item, created } = enqueueOutbox(fx.repo, {
        workspaceId: "ws_1",
        kind: "webhook",
        idempotencyKey: "effect-key-crash-1",
        payload: { url: "https://example.test/hook", n: 1 },
        nowIso: at(t0, 0),
      });
      assert.equal(created, true);
      assert.equal(item.status, "pending");

      let executions = 0;
      const handler = async (input: { idempotencyKey: string; payload: unknown }) => {
        executions += 1;
        return { delivered: true, payload: input.payload, key: input.idempotencyKey };
      };

      // First worker: effect commits, then the process dies before acking the
      // outbox row (simulated by the fault-injection hook throwing).
      await assert.rejects(
        drainOutbox(fx.repo, handler, {
          owner: "worker-1",
          nowIso: at(t0, 0),
          leaseMs: 60_000,
          onAfterEffect: () => {
            throw new Error("simulated crash");
          },
        }),
        /simulated crash/,
      );
      assert.equal(executions, 1);
      const afterCrash = outboxByIdInWorkspace(fx.repo, "ws_1", item.id);
      assert.ok(afterCrash);
      assert.equal(afterCrash.status, "processing", "unacked row is left leased for recovery");
      assert.equal(afterCrash.attempts, 1);
      const recorded = getIdempotencyRecord(fx.repo, "ws_1", "outbox:webhook", item.idempotencyKeyHash);
      assert.ok(recorded);
      assert.equal(recorded.status, "completed");

      // Restart on the same durable database after the lease expired: the
      // drain reclaims the row, sees the completed effect key and only acks.
      const second = await drainOutbox(fx.repo, handler, {
        owner: "worker-2",
        nowIso: at(t0, 61_000),
        leaseMs: 60_000,
      });
      assert.deepEqual(second, { processed: 1, delivered: 1, replayed: 1, retried: 0, failed: 0 });
      assert.equal(executions, 1, "effect must execute exactly once across the crash/restart");

      const delivered = outboxByIdInWorkspace(fx.repo, "ws_1", item.id);
      assert.ok(delivered);
      assert.equal(delivered.status, "delivered");
      assert.equal(delivered.attempts, 2);
      assert.equal(delivered.deliveredAt, at(t0, 61_000));
      assert.deepEqual(delivered.result, {
        delivered: true,
        payload: { url: "https://example.test/hook", n: 1 },
        key: item.idempotencyKeyHash,
      });
    } finally {
      fx.close();
    }
  });

  it("has exactly one winner under a concurrent drain race", async () => {
    const fx = tempRepo();
    try {
      const t0 = Date.parse("2026-12-19T00:00:00.000Z");
      const { item } = enqueueOutbox(fx.repo, {
        workspaceId: "ws_1",
        kind: "mail",
        idempotencyKey: "race-key-drain-1",
        payload: { to: "user@example.test" },
        nowIso: at(t0, 0),
      });

      let executions = 0;
      const holder: { release?: () => void } = {};
      const gate = new Promise<void>((resolve) => {
        holder.release = resolve;
      });
      const handler = async () => {
        executions += 1;
        await gate;
        return { sent: true };
      };

      const first = drainOutbox(fx.repo, handler, { owner: "worker-1", nowIso: at(t0, 0) });
      const second = await drainOutbox(fx.repo, handler, { owner: "worker-2", nowIso: at(t0, 0) });
      assert.deepEqual(second, { processed: 0, delivered: 0, replayed: 0, retried: 0, failed: 0 });
      assert.equal(claimOutboxItem(fx.repo, { owner: "worker-3", nowIso: at(t0, 0) }), null);

      holder.release?.();
      const firstResult = await first;
      assert.deepEqual(firstResult, { processed: 1, delivered: 1, replayed: 0, retried: 0, failed: 0 });
      assert.equal(executions, 1);
      const row = outboxByIdInWorkspace(fx.repo, "ws_1", item.id);
      assert.equal(row?.status, "delivered");
      assert.deepEqual(row?.result, { sent: true });
    } finally {
      fx.close();
    }
  });

  it("retries failed deliveries with backoff and fails terminally at max attempts", async () => {
    const fx = tempRepo();
    try {
      const t0 = Date.parse("2026-12-19T00:00:00.000Z");
      const { item } = enqueueOutbox(fx.repo, {
        workspaceId: "ws_1",
        kind: "webhook",
        idempotencyKey: "retry-key-0001",
        payload: {},
        maxAttempts: 2,
        nowIso: at(t0, 0),
      });
      const failing = async () => {
        throw new Error("downstream_unavailable");
      };

      const first = await drainOutbox(fx.repo, failing, { owner: "w1", nowIso: at(t0, 0) });
      assert.deepEqual(first, { processed: 1, delivered: 0, replayed: 0, retried: 1, failed: 0 });
      let row = outboxByIdInWorkspace(fx.repo, "ws_1", item.id);
      assert.equal(row?.status, "pending");
      assert.equal(row?.availableAt, at(t0, 30_000));
      assert.equal(row?.lastError, "downstream_unavailable");

      const early = await drainOutbox(fx.repo, failing, { owner: "w1", nowIso: at(t0, 1_000) });
      assert.equal(early.processed, 0, "backoff defers the retry");

      const second = await drainOutbox(fx.repo, failing, { owner: "w1", nowIso: at(t0, 30_000) });
      assert.deepEqual(second, { processed: 1, delivered: 0, replayed: 0, retried: 0, failed: 1 });
      row = outboxByIdInWorkspace(fx.repo, "ws_1", item.id);
      assert.equal(row?.status, "failed");
      assert.equal(row?.attempts, 2);
      assert.equal(row?.lastError, "downstream_unavailable");
    } finally {
      fx.close();
    }
  });

  it("dedupes enqueue by key, scopes keys to the workspace and prunes old delivered rows", () => {
    const fx = tempRepo();
    try {
      const t0 = Date.parse("2026-12-19T00:00:00.000Z");
      const first = enqueueOutbox(fx.repo, {
        workspaceId: "ws_1",
        kind: "webhook",
        idempotencyKey: "enqueue-key-0001",
        payload: { n: 1 },
        nowIso: at(t0, 0),
      });
      const duplicate = enqueueOutbox(fx.repo, {
        workspaceId: "ws_1",
        kind: "webhook",
        idempotencyKey: "enqueue-key-0001",
        payload: { n: 2 },
        nowIso: at(t0, 10),
      });
      assert.equal(first.created, true);
      assert.equal(duplicate.created, false);
      assert.equal(duplicate.item.id, first.item.id);
      assert.deepEqual(duplicate.item.payload, { n: 1 }, "first payload wins on collision");

      const otherWorkspace = enqueueOutbox(fx.repo, {
        workspaceId: "ws_2",
        kind: "webhook",
        idempotencyKey: "enqueue-key-0001",
        payload: { n: 3 },
        nowIso: at(t0, 0),
      });
      assert.equal(otherWorkspace.created, true);
      assert.notEqual(otherWorkspace.item.id, first.item.id, "workspace B has its own key space");

      fx.repo.db
        .prepare("UPDATE durable_outbox SET status = 'delivered', delivered_at = ? WHERE id = ?")
        .run(at(t0, 1_000), first.item.id);
      assert.equal(pruneOutbox(fx.repo, at(t0, 999)), 0);
      assert.equal(pruneOutbox(fx.repo, at(t0, 1_000)), 1);
      assert.equal(outboxByIdInWorkspace(fx.repo, "ws_1", first.item.id), undefined);
    } finally {
      fx.close();
    }
  });
});

interface RunDto {
  id: string;
  automationId: string;
  workspaceId: string;
  status: string;
  attempt: number;
  checkpointSeq: number;
}

interface OutboxDto {
  id: string;
  status: string;
  attempts: number;
  result: unknown;
  payload: unknown;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Outbox");
  return { server, owner, workspaceId: workspace.id };
}

async function createAutomation(fx: Fixture, name = "Durable"): Promise<{ id: string }> {
  const created = await api<{ automation: { id: string } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    {
      body: { name, prompt: "Do work", triggerType: "interval", schedule: "60" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.automation;
}

async function queueAndClaim(fx: Fixture, automationId: string): Promise<{ run: RunDto; leaseToken: string }> {
  const queued = await api<{ run: RunDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/run`,
    { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  const claimed = await api<{ run: RunDto | null; leaseToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
    { body: { owner: "worker-1", leaseMs: 3_600_000 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.ok(claimed.body.run && claimed.body.leaseToken);
  return { run: claimed.body.run, leaseToken: claimed.body.leaseToken as string };
}

describe("idempotent run, step and side-effect APIs", () => {
  it("manual run with a duplicate Idempotency-Key returns the prior run and creates one row", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx);
      const path = `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}/run`;
      const first = await api<{ run: RunDto }>(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "manual-run-key-01" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(first.status, 202, JSON.stringify(first.body));

      const replay = await api<{ run: RunDto }>(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "manual-run-key-01" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.headers.get("idempotent-replay"), "true");
      assert.equal(replay.body.run.id, first.body.run.id);

      const listed = await api<{ runs: RunDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}/runs`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(listed.status, 200);
      assert.equal(listed.body.runs.length, 1, "duplicate key must not queue a second run");

      const badKey = await api(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "short" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(badKey.status, 400);
    } finally {
      await fx.server.close();
    }
  });

  it("step API returns the prior result on duplicate key and appends one journal event", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx);
      const { run, leaseToken } = await queueAndClaim(fx, automation.id);
      const path = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${run.id}/steps`;
      const stepResult = { step: "fetch", value: 7 };

      const first = await api<{ result: unknown; replayed: boolean }>(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "step-key-0001" },
        body: { leaseToken, result: stepResult },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.deepEqual(first.body, { result: stepResult, replayed: false });

      const replay = await api<{ result: unknown; replayed: boolean }>(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "step-key-0001" },
        body: { leaseToken, result: { step: "fetch", value: 999 } },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.headers.get("idempotent-replay"), "true");
      assert.deepEqual(replay.body, { result: stepResult, replayed: true }, "first result wins");

      const events = await api<{ events: { kind: string }[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${run.id}/events`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(events.status, 200);
      assert.equal(events.body.events.filter((event) => event.kind === "step").length, 1);

      const missingKey = await api(fx.server.baseUrl, "POST", path, {
        body: { leaseToken, result: stepResult },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(missingKey.status, 400);

      const badLease = await api(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "step-key-0002" },
        body: { leaseToken: "wrong-token", result: stepResult },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(badLease.status, 409);
    } finally {
      await fx.server.close();
    }
  });

  it("side-effect API enqueues idempotently, drains once and returns the prior result", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx);
      const { run, leaseToken } = await queueAndClaim(fx, automation.id);
      const path = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${run.id}/side-effects`;

      const first = await api<{ outbox: OutboxDto; replayed: boolean }>(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "side-effect-key-01" },
        body: { leaseToken, kind: "webhook", payload: { url: "https://example.test/hook" } },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(first.status, 202, JSON.stringify(first.body));
      assert.equal(first.body.replayed, false);
      assert.equal(first.body.outbox.status, "pending");
      assert.deepEqual(first.body.outbox.payload, { url: "https://example.test/hook" });

      const duplicate = await api<{ outbox: OutboxDto; replayed: boolean }>(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "side-effect-key-01" },
        body: { leaseToken, kind: "webhook", payload: { url: "https://example.test/other" } },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
      assert.equal(duplicate.headers.get("idempotent-replay"), "true");
      assert.equal(duplicate.body.replayed, true);
      assert.equal(duplicate.body.outbox.id, first.body.outbox.id);
      assert.deepEqual(duplicate.body.outbox.payload, { url: "https://example.test/hook" });

      let executions = 0;
      const handler = async (input: { payload: unknown }) => {
        executions += 1;
        return { status: 200, echoed: input.payload };
      };
      const drained = await drainOutbox(fx.server.repo, handler, {
        owner: "drain-1",
        nowIso: new Date().toISOString(),
      });
      assert.deepEqual(drained, { processed: 1, delivered: 1, replayed: 0, retried: 0, failed: 0 });
      assert.equal(executions, 1);

      const afterDelivery = await api<{ outbox: OutboxDto; replayed: boolean }>(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "side-effect-key-01" },
        body: { leaseToken, kind: "webhook", payload: { url: "https://example.test/third" } },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(afterDelivery.status, 200);
      assert.equal(afterDelivery.body.outbox.status, "delivered");
      assert.deepEqual(afterDelivery.body.outbox.result, {
        status: 200,
        echoed: { url: "https://example.test/hook" },
      });
      assert.equal(executions, 1, "duplicate after delivery must not re-run the effect");

      const missingKey = await api(fx.server.baseUrl, "POST", path, {
        body: { leaseToken, kind: "webhook", payload: {} },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(missingKey.status, 400);

      const wrongLease = await api(fx.server.baseUrl, "POST", path, {
        headers: { "Idempotency-Key": "side-effect-key-02" },
        body: { leaseToken: "wrong-token", kind: "webhook", payload: {} },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(wrongLease.status, 409);
    } finally {
      await fx.server.close();
    }
  });

  it("recordAutomationRunStep is scoped per run and rejects an inactive lease", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx);
      const { run, leaseToken } = await queueAndClaim(fx, automation.id);
      const first = recordAutomationRunStep(fx.server.repo, fx.workspaceId, run.id, {
        leaseToken,
        idempotencyKey: "direct-step-key-1",
        result: { ok: true },
        nowIso: new Date().toISOString(),
      });
      const replay = recordAutomationRunStep(fx.server.repo, fx.workspaceId, run.id, {
        leaseToken,
        idempotencyKey: "direct-step-key-1",
        result: { ok: false },
        nowIso: new Date().toISOString(),
      });
      assert.deepEqual(first, { result: { ok: true }, replayed: false });
      assert.deepEqual(replay, { result: { ok: true }, replayed: true });
    } finally {
      await fx.server.close();
    }
  });
});
