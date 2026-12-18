/**
 * Durable automation runs: fenced leases, heartbeats, checkpoints, retries,
 * expired-lease reclaim, the append-only event journal and workspace isolation.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";
import { sha256Hex } from "../src/lib/crypto.ts";
import { runDueAutomations, startAutomationScheduler, stopAutomationScheduler } from "../src/automations/store.ts";
import {
  LeaseConflictError,
  claimAutomationRun,
  completeAutomationRun,
  heartbeatAutomationRun,
  sweepExpiredAutomationRuns,
} from "../src/automations/store.ts";
import type { AppContext } from "../src/http/context.ts";
import { Router } from "../src/http/router.ts";

interface RunDto {
  id: string;
  automationId: string;
  workspaceId: string;
  status: string;
  trigger: string;
  runId: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  attempt: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  nextAttemptAt: string | null;
  checkpointSeq: number;
  checkpoint: unknown;
  updatedAt: string;
}

interface RunEventDto {
  id: string;
  runId: string;
  seq: number;
  kind: string;
  data: Record<string, unknown>;
  createdAt: string;
}

interface AutomationDto {
  id: string;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Durable Runs");
  return { server, owner, workspaceId: workspace.id };
}

function appContext(server: TestServer, now: Date): AppContext {
  return {
    config: server.config,
    repo: server.repo,
    events: server.events,
    router: new Router(),
    now: () => now,
  };
}

async function createAutomation(
  fx: Fixture,
  body: Record<string, unknown> = { name: "Durable", prompt: "Do work", triggerType: "interval", schedule: "60" },
): Promise<{ automation: AutomationDto; hookToken?: string }> {
  const created = await api<{ automation: AutomationDto; hookToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(created.status, 201, `create returned ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body;
}

async function queueManualRun(fx: Fixture, automationId: string): Promise<RunDto> {
  const queued = await api<{ run: RunDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/run`,
    { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(queued.status, 202, `queue returned ${queued.status}: ${JSON.stringify(queued.body)}`);
  return queued.body.run;
}

async function claimViaApi(
  fx: Fixture,
  owner: string,
  leaseMs = 60_000,
  session: AuthSession = fx.owner,
): Promise<{ run: RunDto | null; leaseToken?: string }> {
  const claimed = await api<{ run: RunDto | null; leaseToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
    { body: { owner, leaseMs }, cookie: session.cookie, csrf: session.csrfToken },
  );
  assert.equal(claimed.status, 200, `claim returned ${claimed.status}: ${JSON.stringify(claimed.body)}`);
  return claimed.body;
}

async function getEvents(fx: Fixture, runId: string): Promise<{ run: RunDto; events: RunEventDto[] }> {
  const result = await api<{ run: RunDto; events: RunEventDto[] }>(
    fx.server.baseUrl,
    "GET",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/events`,
    { cookie: fx.owner.cookie },
  );
  assert.equal(result.status, 200, `events returned ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}

describe("durable automation run claiming", () => {
  it("claims the oldest eligible run once and never exposes the lease hash", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const first = await queueManualRun(fx, automation.id);
    const second = await queueManualRun(fx, automation.id);

    const claimed = await claimViaApi(fx, "worker-1");
    assert.ok(claimed.run);
    assert.equal(claimed.run.id, first.id, "claim must pick the oldest eligible run");
    assert.notEqual(claimed.run.id, second.id);
    assert.equal(claimed.run.status, "running");
    assert.equal(claimed.run.attempt, 1);
    assert.equal(claimed.run.maxAttempts, 3);
    assert.equal(claimed.run.leaseOwner, "worker-1");
    assert.ok(claimed.run.leaseExpiresAt);
    assert.ok(claimed.run.heartbeatAt);
    assert.equal(claimed.run.checkpointSeq, 0);
    assert.equal(claimed.run.checkpoint, null);
    assert.ok(claimed.run.updatedAt);
    assert.equal(typeof claimed.leaseToken, "string");
    assert.ok((claimed.leaseToken as string).length >= 32);

    const token = claimed.leaseToken as string;
    const tokenHash = sha256Hex(token);
    const runJson = JSON.stringify(claimed.run);
    assert.ok(!("leaseToken" in claimed.run), "run DTO must not carry the plaintext token");
    assert.ok(!("leaseTokenHash" in claimed.run), "run DTO must not carry the token hash");
    assert.ok(!runJson.includes(token), "run DTO must not echo the plaintext token");
    assert.ok(!runJson.includes(tokenHash), "run DTO must not echo the token hash");

    const secondClaim = await claimViaApi(fx, "worker-2");
    assert.ok(secondClaim.run);
    assert.equal(secondClaim.run.id, second.id, "the next claim takes the oldest remaining queued run");

    const empty = await claimViaApi(fx, "worker-3");
    assert.deepEqual(empty, { run: null }, "with only live leases left, a claim returns no run");

    const listed = await getEvents(fx, first.id);
    assert.equal(listed.events.length, 1);
    assert.equal(listed.events[0]?.kind, "claimed");
    assert.deepEqual(listed.events[0]?.data, {
      owner: "worker-1",
      attempt: 1,
      leaseExpiresAt: claimed.run.leaseExpiresAt,
    });
    const eventsJson = JSON.stringify(listed.events);
    assert.ok(!eventsJson.includes(token), "events must never contain the plaintext token");
    assert.ok(!eventsJson.includes(tokenHash), "events must never contain the token hash");

    await fx.server.close();
  });

  it("makes manual, webhook and schedule runs claimable", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const manual = await queueManualRun(fx, automation.id);

    const webhookAutomation = await createAutomation(fx, {
      name: "Webhook",
      prompt: "On hook",
      triggerType: "webhook",
    });
    const hookRun = await api<{ run: RunDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/automations/${webhookAutomation.automation.id}/hook`,
      { headers: { "x-dirgha-hook-token": webhookAutomation.hookToken as string } },
    );
    assert.equal(hookRun.status, 202);

    const scheduledAutomation = await createAutomation(fx, {
      name: "Scheduled",
      prompt: "On schedule",
      triggerType: "interval",
      schedule: "5",
    });
    const now = new Date();
    fx.server.repo.db
      .prepare("UPDATE automations SET next_run_at = ? WHERE id = ?")
      .run(new Date(now.getTime() - 60_000).toISOString(), scheduledAutomation.automation.id);
    assert.equal(runDueAutomations(appContext(fx.server, now), now), 1);
    const scheduleRow = fx.server.repo.db
      .prepare("SELECT id FROM automation_runs WHERE automation_id = ? AND \"trigger\" = 'schedule'")
      .get(scheduledAutomation.automation.id) as { id: string };

    const first = await claimViaApi(fx, "worker-manual");
    assert.equal(first.run?.id, manual.id);
    assert.equal(first.run?.trigger, "manual");
    const second = await claimViaApi(fx, "worker-webhook");
    assert.equal(second.run?.id, hookRun.body.run.id);
    assert.equal(second.run?.trigger, "webhook");
    const third = await claimViaApi(fx, "worker-schedule");
    assert.equal(third.run?.id, scheduleRow.id);
    assert.equal(third.run?.trigger, "schedule");

    await fx.server.close();
  });

  it("reclaims an expired running lease inline before claiming", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const t0 = Date.parse("2030-01-01T00:00:00.000Z");
    const first = claimAutomationRun(fx.server.repo, fx.workspaceId, {
      owner: "worker-1",
      leaseMs: 1000,
      nowIso: new Date(t0).toISOString(),
    });
    assert.ok(first);
    assert.equal(first.run.attempt, 1);

    const second = claimAutomationRun(fx.server.repo, fx.workspaceId, {
      owner: "worker-2",
      leaseMs: 60_000,
      nowIso: new Date(t0 + 1000).toISOString(),
    });
    assert.ok(second, "the expired run is reclaimed and becomes eligible in the same claim");
    assert.equal(second.run.id, queued.id);
    assert.equal(second.run.attempt, 2);
    assert.equal(second.run.leaseOwner, "worker-2");
    assert.notEqual(second.leaseToken, first.leaseToken);

    const listed = await getEvents(fx, queued.id);
    assert.deepEqual(
      listed.events.map((event) => event.kind),
      ["claimed", "lease_expired", "retry", "claimed"],
    );
    assert.deepEqual(
      listed.events.map((event) => event.seq),
      [1, 2, 3, 4],
    );

    await fx.server.close();
  });
});

describe("durable automation run heartbeat, checkpoint and completion", () => {
  it("extends the lease on heartbeat, records an event and rejects bad/expired/terminal leases", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const claimed = await claimViaApi(fx, "worker-1", 60_000);
    assert.ok(claimed.run && claimed.leaseToken);
    const token = claimed.leaseToken;
    const initialExpiry = claimed.run.leaseExpiresAt as string;

    const beat = await api<{ run: RunDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/heartbeat`,
      { body: { leaseToken: token, extendMs: 120_000 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(beat.status, 200);
    assert.ok(beat.body.run.leaseExpiresAt);
    assert.ok(
      Date.parse(beat.body.run.leaseExpiresAt as string) > Date.parse(initialExpiry),
      "heartbeat must extend the lease",
    );
    assert.ok(beat.body.run.heartbeatAt);

    const listed = await getEvents(fx, queued.id);
    assert.equal(listed.events.length, 2);
    assert.equal(listed.events[1]?.kind, "heartbeat");
    assert.equal(listed.events[1]?.data.leaseExpiresAt, beat.body.run.leaseExpiresAt);

    const wrong = await api<{ error: { code: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/heartbeat`,
      { body: { leaseToken: "not-the-token" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error.code, "lease_conflict");

    fx.server.repo.db
      .prepare("UPDATE automation_runs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), queued.id);
    const expired = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/heartbeat`,
      { body: { leaseToken: token }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(expired.status, 409, "an expired lease cannot heartbeat");

    fx.server.repo.db
      .prepare("UPDATE automation_runs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() + 120_000).toISOString(), queued.id);
    const completed = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/complete`,
      { body: { leaseToken: token, status: "succeeded" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(completed.status, 200);

    const terminal = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/heartbeat`,
      { body: { leaseToken: token }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(terminal.status, 409, "a terminal run cannot heartbeat");

    await fx.server.close();
  });

  it("stores checkpoints, rejects stale or invalid seq and oversize state, and journals data", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const claimed = await claimViaApi(fx, "worker-1");
    assert.ok(claimed.run && claimed.leaseToken);
    const token = claimed.leaseToken;
    const leaseBefore = claimed.run.leaseExpiresAt as string;

    const firstState = { step: "one", nested: { ok: true } };
    const cp1 = await api<{ run: RunDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/checkpoint`,
      { body: { leaseToken: token, seq: 1, state: firstState }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(cp1.status, 200);
    assert.equal(cp1.body.run.checkpointSeq, 1);
    assert.deepEqual(cp1.body.run.checkpoint, firstState);
    assert.equal(cp1.body.run.leaseExpiresAt, leaseBefore, "checkpoint must not extend the lease");

    const stale = await api<{ error: { code: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/checkpoint`,
      { body: { leaseToken: token, seq: 1, state: { step: "stale" } }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "checkpoint_conflict");

    for (const seq of [0, 1.5, 1_000_001]) {
      const invalid = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/checkpoint`,
        { body: { leaseToken: token, seq, state: {} }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(invalid.status, 400, `seq ${seq} should be rejected as invalid`);
    }

    const secondState = { step: "two", items: [1, 2, 3] };
    const cp2 = await api<{ run: RunDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/checkpoint`,
      { body: { leaseToken: token, seq: 2, state: secondState }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(cp2.status, 200);
    assert.equal(cp2.body.run.checkpointSeq, 2);
    assert.deepEqual(cp2.body.run.checkpoint, secondState);

    const oversize = await api<{ error: { code: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/checkpoint`,
      {
        body: { leaseToken: token, seq: 3, state: { blob: "x".repeat(70_000) } },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(oversize.status, 400);
    assert.equal(oversize.body.error.code, "checkpoint_too_large");

    const listed = await getEvents(fx, queued.id);
    assert.deepEqual(
      listed.events.map((event) => event.kind),
      ["claimed", "checkpoint", "checkpoint"],
    );
    assert.deepEqual(listed.events[0]?.seq, 1);
    assert.deepEqual(listed.events[1]?.data, { seq: 1, state: firstState });
    assert.deepEqual(listed.events[2]?.data, { seq: 2, state: secondState });

    await fx.server.close();
  });

  it("completes succeeded once, clears the lease and fences stale attempts", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const claimed = await claimViaApi(fx, "worker-1");
    assert.ok(claimed.run && claimed.leaseToken);

    const done = await api<{ run: RunDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/complete`,
      { body: { leaseToken: claimed.leaseToken, status: "succeeded" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(done.status, 200);
    assert.equal(done.body.run.status, "succeeded");
    assert.ok(done.body.run.finishedAt);
    assert.equal(done.body.run.leaseOwner, null);
    assert.equal(done.body.run.leaseExpiresAt, null);
    assert.equal(done.body.run.heartbeatAt, null);
    assert.equal(done.body.run.error, null);
    assert.equal(done.body.run.attempt, 1);

    const again = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/complete`,
      { body: { leaseToken: claimed.leaseToken, status: "succeeded" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(again.status, 409);

    const listed = await getEvents(fx, queued.id);
    assert.deepEqual(
      listed.events.map((event) => event.kind),
      ["claimed", "succeeded"],
    );
    assert.deepEqual(listed.events[1]?.data, {});

    await fx.server.close();
  });

  it("retries failed runs with exponential backoff until max_attempts is reached", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const repo = fx.server.repo;
    const t0 = Date.parse("2030-01-01T00:00:00.000Z");
    const at = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    const firstClaim = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-1",
      leaseMs: 60_000,
      nowIso: at(0),
    });
    assert.ok(firstClaim);
    assert.equal(firstClaim.run.attempt, 1);

    const retry1 = completeAutomationRun(repo, fx.workspaceId, queued.id, {
      leaseToken: firstClaim.leaseToken,
      status: "failed",
      error: "transient boom",
      errorClass: "transient",
      retryable: true,
      nowIso: at(10_000),
    });
    assert.equal(retry1.run.status, "queued");
    assert.equal(retry1.run.attempt, 1);
    assert.equal(retry1.run.nextAttemptAt, at(40_000), "attempt 1 default backoff is 30s");
    assert.equal(retry1.run.finishedAt, null);
    assert.equal(retry1.run.leaseOwner, null);
    assert.equal(retry1.run.leaseExpiresAt, null);
    assert.equal(retry1.run.error, "transient boom");
    assert.equal(retry1.event.kind, "retry");
    assert.deepEqual(retry1.event.data, {
      attempt: 1,
      nextAttemptAt: at(40_000),
      errorClass: "transient",
    });

    const early = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-2",
      leaseMs: 60_000,
      nowIso: at(39_999),
    });
    assert.equal(early, null, "a retry waits until next_attempt_at");

    const secondClaim = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-2",
      leaseMs: 60_000,
      nowIso: at(40_000),
    });
    assert.ok(secondClaim);
    assert.equal(secondClaim.run.attempt, 2);

    const retry2 = completeAutomationRun(repo, fx.workspaceId, queued.id, {
      leaseToken: secondClaim.leaseToken,
      status: "failed",
      error: "still failing",
      errorClass: "transient",
      retryable: true,
      nowIso: at(50_000),
    });
    assert.equal(retry2.run.status, "queued");
    assert.equal(retry2.run.attempt, 2);
    assert.equal(retry2.run.nextAttemptAt, at(110_000), "attempt 2 default backoff is 60s");

    const thirdClaim = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-3",
      leaseMs: 60_000,
      nowIso: at(110_000),
    });
    assert.ok(thirdClaim);
    assert.equal(thirdClaim.run.attempt, 3);
    assert.equal(thirdClaim.run.maxAttempts, 3);

    const terminal = completeAutomationRun(repo, fx.workspaceId, queued.id, {
      leaseToken: thirdClaim.leaseToken,
      status: "failed",
      error: "gave up",
      errorClass: "transient",
      retryable: true,
      nowIso: at(120_000),
    });
    assert.equal(terminal.run.status, "failed", "retryable at max_attempts is terminal");
    assert.ok(terminal.run.finishedAt);
    assert.equal(terminal.run.nextAttemptAt, null);
    assert.equal(terminal.run.leaseOwner, null);
    assert.equal(terminal.run.leaseExpiresAt, null);
    assert.equal(terminal.run.error, "gave up");
    assert.equal(terminal.event.kind, "failed");
    assert.deepEqual(terminal.event.data, { errorClass: "transient" });

    await fx.server.close();
  });

  it("honours explicit retryAfterMs, truncates error fields and caps the backoff", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const repo = fx.server.repo;
    const t0 = Date.parse("2030-01-01T00:00:00.000Z");
    const at = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    const firstClaim = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-1",
      leaseMs: 60_000,
      nowIso: at(0),
    });
    assert.ok(firstClaim);
    const retry = completeAutomationRun(repo, fx.workspaceId, queued.id, {
      leaseToken: firstClaim.leaseToken,
      status: "failed",
      error: "e".repeat(600),
      errorClass: "c".repeat(100),
      retryable: true,
      retryAfterMs: 7_000,
      nowIso: at(1_000),
    });
    assert.equal(retry.run.status, "queued");
    assert.equal(retry.run.nextAttemptAt, at(8_000));
    assert.equal(retry.run.error?.length, 500);
    assert.equal(((retry.event.data as Record<string, unknown>).errorClass as string).length, 80);

    const secondClaim = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-2",
      leaseMs: 60_000,
      nowIso: at(8_000),
    });
    assert.ok(secondClaim);
    assert.equal(secondClaim.run.attempt, 2);
    const capped = completeAutomationRun(repo, fx.workspaceId, queued.id, {
      leaseToken: secondClaim.leaseToken,
      status: "failed",
      retryable: true,
      retryAfterMs: 5_000_000,
      nowIso: at(9_000),
    });
    assert.equal(capped.run.status, "queued");
    assert.equal(capped.run.nextAttemptAt, at(9_000 + 3_600_000), "backoff is capped at one hour");

    await fx.server.close();
  });
});

describe("expired lease sweeping and fencing", () => {
  it("requeues expired leases with attempt retained and fails once max_attempts is reached", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const repo = fx.server.repo;
    const t0 = Date.parse("2030-01-01T00:00:00.000Z");
    const at = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    const firstClaim = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-1",
      leaseMs: 1000,
      nowIso: at(0),
    });
    assert.ok(firstClaim);
    assert.equal(firstClaim.run.attempt, 1);
    assert.equal(firstClaim.run.leaseExpiresAt, at(1000));
    const token1 = firstClaim.leaseToken;

    assert.deepEqual(sweepExpiredAutomationRuns(repo, at(500)), { requeued: 0, failed: 0 });
    assert.deepEqual(sweepExpiredAutomationRuns(repo, at(1000)), { requeued: 1, failed: 0 });

    const requeued = await getEvents(fx, queued.id);
    const requeuedRun = requeued.run;
    assert.equal(requeuedRun.status, "queued");
    assert.equal(requeuedRun.attempt, 1, "reclaim retains the attempt count");
    assert.equal(requeuedRun.leaseOwner, null);
    assert.equal(requeuedRun.leaseExpiresAt, null);
    assert.equal(requeuedRun.nextAttemptAt, at(1000));
    assert.deepEqual(requeued.events.map((event) => event.kind), ["claimed", "lease_expired", "retry"]);
    assert.deepEqual(requeued.events[1]?.data, { owner: "worker-1", attempt: 1 });
    assert.deepEqual(requeued.events[2]?.data, {
      attempt: 1,
      nextAttemptAt: at(1000),
      errorClass: "lease_expired",
    });

    const secondClaim = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-2",
      leaseMs: 1000,
      nowIso: at(1000),
    });
    assert.ok(secondClaim);
    assert.equal(secondClaim.run.attempt, 2);
    const token2 = secondClaim.leaseToken;

    assert.throws(
      () =>
        heartbeatAutomationRun(repo, fx.workspaceId, queued.id, {
          leaseToken: token1,
          nowIso: at(1001),
        }),
      LeaseConflictError,
    );
    assert.throws(
      () =>
        completeAutomationRun(repo, fx.workspaceId, queued.id, {
          leaseToken: token1,
          status: "succeeded",
          nowIso: at(1001),
        }),
      LeaseConflictError,
    );

    assert.deepEqual(sweepExpiredAutomationRuns(repo, at(2000)), { requeued: 1, failed: 0 });
    const thirdClaim = claimAutomationRun(repo, fx.workspaceId, {
      owner: "worker-3",
      leaseMs: 1000,
      nowIso: at(2000),
    });
    assert.ok(thirdClaim);
    assert.equal(thirdClaim.run.attempt, 3);

    assert.deepEqual(sweepExpiredAutomationRuns(repo, at(3000)), { requeued: 0, failed: 1 });
    const final = await getEvents(fx, queued.id);
    assert.equal(final.run.status, "failed");
    assert.equal(final.run.error, "lease_expired");
    assert.equal(final.run.finishedAt, at(3000));
    assert.equal(final.run.nextAttemptAt, null);
    assert.equal(final.run.leaseOwner, null);
    assert.equal(final.run.leaseExpiresAt, null);
    assert.deepEqual(
      final.events.map((event) => event.kind),
      ["claimed", "lease_expired", "retry", "claimed", "lease_expired", "retry", "claimed", "lease_expired", "failed"],
    );
    assert.deepEqual(final.events.at(-2)?.data, { owner: "worker-3", attempt: 3 });
    assert.deepEqual(final.events.at(-1)?.data, { errorClass: "lease_expired" });

    assert.notEqual(token1, secondClaim.leaseToken);
    assert.notEqual(token2, thirdClaim.leaseToken);
    await fx.server.close();
  });

  it("rejects the stale worker token with 409 on heartbeat, checkpoint and complete after a new claim", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const claimed = await claimViaApi(fx, "worker-1", 1000);
    assert.ok(claimed.run && claimed.leaseToken);
    const staleToken = claimed.leaseToken;

    const futureIso = new Date(Date.now() + 5000).toISOString();
    assert.deepEqual(sweepExpiredAutomationRuns(fx.server.repo, futureIso), { requeued: 1, failed: 0 });
    const replacement = claimAutomationRun(fx.server.repo, fx.workspaceId, {
      owner: "worker-2",
      leaseMs: 60_000,
      nowIso: futureIso,
    });
    assert.ok(replacement);
    assert.equal(replacement.run.attempt, 2);
    assert.notEqual(replacement.leaseToken, staleToken);

    const base = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}`;
    const heartbeat = await api<{ error: { code: string } }>(
      fx.server.baseUrl,
      "POST",
      `${base}/heartbeat`,
      { body: { leaseToken: staleToken }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(heartbeat.status, 409);
    assert.equal(heartbeat.body.error.code, "lease_conflict");

    const checkpoint = await api<{ error: { code: string } }>(
      fx.server.baseUrl,
      "POST",
      `${base}/checkpoint`,
      { body: { leaseToken: staleToken, seq: 1, state: { stale: true } }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(checkpoint.status, 409);
    assert.equal(checkpoint.body.error.code, "lease_conflict");

    const complete = await api<{ error: { code: string } }>(
      fx.server.baseUrl,
      "POST",
      `${base}/complete`,
      { body: { leaseToken: staleToken, status: "succeeded" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(complete.status, 409);
    assert.equal(complete.body.error.code, "lease_conflict");

    const liveHeartbeat = await api<{ run: RunDto }>(
      fx.server.baseUrl,
      "POST",
      `${base}/heartbeat`,
      { body: { leaseToken: replacement.leaseToken }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(liveHeartbeat.status, 200, "the replacement worker still holds the live lease");

    await fx.server.close();
  });

  it("sweeps expired leases from the scheduler tick", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const past = new Date(Date.now() - 60_000).toISOString();
    claimAutomationRun(fx.server.repo, fx.workspaceId, { owner: "worker-1", leaseMs: 1000, nowIso: past });

    const previous = process.env.DIRGHA_AUTOMATIONS_ENABLED;
    try {
      process.env.DIRGHA_AUTOMATIONS_ENABLED = "1";
      const scheduler = startAutomationScheduler(appContext(fx.server, new Date()), { intervalMs: 10 });
      assert.ok(scheduler);
      const deadline = Date.now() + 1500;
      let status = "running";
      while (Date.now() < deadline) {
        const row = fx.server.repo.db.prepare("SELECT status FROM automation_runs WHERE id = ?").get(queued.id) as {
          status: string;
        };
        status = row.status;
        if (status === "queued") break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      scheduler?.stop();
      assert.equal(status, "queued", "the scheduler tick must sweep expired leases before due runs");
    } finally {
      if (previous === undefined) delete process.env.DIRGHA_AUTOMATIONS_ENABLED;
      else process.env.DIRGHA_AUTOMATIONS_ENABLED = previous;
      stopAutomationScheduler();
      await fx.server.close();
    }
  });
});

describe("durable run events, validation and workspace isolation", () => {
  it("returns events in ascending seq order with the run DTO and enforces roles/CSRF", async () => {
    const fx = await fixture();
    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, viewer.user.email, "viewer");
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const claimed = await claimViaApi(fx, "worker-1");
    assert.ok(claimed.run && claimed.leaseToken);

    const beat = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/heartbeat`,
      { body: { leaseToken: claimed.leaseToken }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(beat.status, 200);
    const cp = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/checkpoint`,
      {
        body: { leaseToken: claimed.leaseToken, seq: 1, state: { progress: 50 } },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(cp.status, 200);
    const complete = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/complete`,
      { body: { leaseToken: claimed.leaseToken, status: "succeeded" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(complete.status, 200);

    const listed = await api<{ run: RunDto; events: RunEventDto[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/events`,
      { cookie: viewer.cookie },
    );
    assert.equal(listed.status, 200, "a viewer may read the run journal");
    assert.equal(listed.body.run.id, queued.id);
    assert.equal(listed.body.run.status, "succeeded");
    assert.deepEqual(
      listed.body.events.map((event) => event.kind),
      ["claimed", "heartbeat", "checkpoint", "succeeded"],
    );
    assert.deepEqual(
      listed.body.events.map((event) => event.seq),
      [1, 2, 3, 4],
    );
    assert.ok(
      listed.body.events.every((event, index) => index === 0 || event.seq > (listed.body.events[index - 1] as RunEventDto).seq),
      "event seq is strictly ascending",
    );
    assert.deepEqual(listed.body.events[2]?.data, { seq: 1, state: { progress: 50 } });

    const viewerClaim = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "viewer" }, cookie: viewer.cookie, csrf: viewer.csrfToken },
    );
    assert.equal(viewerClaim.status, 403);

    const viewerEventsMutation = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}/heartbeat`,
      { body: { leaseToken: claimed.leaseToken }, cookie: viewer.cookie, csrf: viewer.csrfToken },
    );
    assert.equal(viewerEventsMutation.status, 403);

    const noCsrf = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "worker" }, cookie: fx.owner.cookie },
    );
    assert.equal(noCsrf.status, 403);

    await fx.server.close();
  });

  it("validates claim, heartbeat, checkpoint and complete bodies and 404s unknown runs", async () => {
    const fx = await fixture();
    const claimPath = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`;
    const invalidClaims = [
      { body: {} },
      { body: { owner: "x".repeat(121) } },
      { body: { owner: "worker", leaseMs: 999 } },
      { body: { owner: "worker", leaseMs: 3_600_001 } },
      { body: { owner: "worker", leaseMs: 1000.5 } },
    ];
    for (const invalid of invalidClaims) {
      const result = await api(fx.server.baseUrl, "POST", claimPath, {
        ...invalid,
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(result.status, 400, JSON.stringify(invalid));
    }

    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);
    const claimed = await claimViaApi(fx, "worker-1");
    assert.ok(claimed.leaseToken);
    const base = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued.id}`;

    const badHeartbeat = await api(
      fx.server.baseUrl,
      "POST",
      `${base}/heartbeat`,
      { body: { leaseToken: claimed.leaseToken, extendMs: 999 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(badHeartbeat.status, 400);

    const missingState = await api(
      fx.server.baseUrl,
      "POST",
      `${base}/checkpoint`,
      { body: { leaseToken: claimed.leaseToken, seq: 1 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(missingState.status, 400);

    const badStatus = await api(
      fx.server.baseUrl,
      "POST",
      `${base}/complete`,
      { body: { leaseToken: claimed.leaseToken, status: "queued" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(badStatus.status, 400);

    const badRetry = await api(
      fx.server.baseUrl,
      "POST",
      `${base}/complete`,
      {
        body: { leaseToken: claimed.leaseToken, status: "failed", retryable: "yes" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(badRetry.status, 400);

    const badRetryAfter = await api(
      fx.server.baseUrl,
      "POST",
      `${base}/complete`,
      {
        body: { leaseToken: claimed.leaseToken, status: "failed", retryable: true, retryAfterMs: -1 },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(badRetryAfter.status, 400);

    const missing = "arun_missing";
    const missingBase = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${missing}`;
    const calls: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "POST", path: `${missingBase}/heartbeat`, body: { leaseToken: "token" } },
      { method: "POST", path: `${missingBase}/checkpoint`, body: { leaseToken: "token", seq: 1, state: {} } },
      { method: "POST", path: `${missingBase}/complete`, body: { leaseToken: "token", status: "succeeded" } },
      { method: "GET", path: `${missingBase}/events` },
    ];
    for (const call of calls) {
      const result = await api(fx.server.baseUrl, call.method, call.path, {
        body: call.body,
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(result.status, 404, `${call.method} ${call.path} returned ${result.status}`);
    }

    await fx.server.close();
  });

  it("isolates workspaces: another workspace cannot claim or address a run", async () => {
    const fx = await fixture();
    const { automation } = await createAutomation(fx);
    const queued = await queueManualRun(fx, automation.id);

    const outsider = await registerUser(fx.server, "outsider@example.com");
    const other = await createWorkspace(fx.server, outsider, "Other");

    const otherClaim = await api<{ run: RunDto | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${other.id}/automation-runs/claim`,
      { body: { owner: "outsider" }, cookie: outsider.cookie, csrf: outsider.csrfToken },
    );
    assert.equal(otherClaim.status, 200);
    assert.deepEqual(otherClaim.body, { run: null }, "workspace B sees none of workspace A's queued runs");

    const claimed = await claimViaApi(fx, "owner-worker");
    assert.ok(claimed.run && claimed.leaseToken);
    assert.equal(claimed.run.id, queued.id);

    const base = `/api/v1/workspaces/${other.id}/automation-runs/${queued.id}`;
    const calls: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "POST", path: `${base}/heartbeat`, body: { leaseToken: claimed.leaseToken } },
      {
        method: "POST",
        path: `${base}/checkpoint`,
        body: { leaseToken: claimed.leaseToken, seq: 1, state: {} },
      },
      { method: "POST", path: `${base}/complete`, body: { leaseToken: claimed.leaseToken, status: "succeeded" } },
      { method: "GET", path: `${base}/events` },
    ];
    for (const call of calls) {
      const result = await api(fx.server.baseUrl, call.method, call.path, {
        body: call.body,
        cookie: outsider.cookie,
        csrf: outsider.csrfToken,
      });
      assert.equal(result.status, 404, `${call.method} ${call.path} returned ${result.status}`);
    }

    const stillThere = await getEvents(fx, queued.id);
    assert.equal(stillThere.run.status, "running", "workspace B's attempts must not mutate workspace A's run");

    await fx.server.close();
  });
});
