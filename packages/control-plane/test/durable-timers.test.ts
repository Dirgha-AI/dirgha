/**
 * DI5: durable timers (set/cancel/fire across restarts), max-runtime deadlines
 * and explicit cron catch-up / clock-skew idempotency.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";
import { nextRunAt } from "../src/automations/schedule.ts";
import {
  claimAutomationRun,
  fireDueTimers,
  runAutomationTick,
  runDueAutomations,
  sweepDeadlineExceededRuns,
} from "../src/automations/store.ts";
import type { AppContext } from "../src/http/context.ts";
import { Router } from "../src/http/router.ts";

interface AutomationDto {
  id: string;
  catchUpPolicy: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

interface RunDto {
  id: string;
  automationId: string;
  status: string;
  trigger: string;
  error: string | null;
  attempt: number;
  maxAttempts: number;
  deadlineAt: string | null;
  maxRuntimeMs: number;
  scheduledFor: string | null;
  nextAttemptAt: string | null;
}

interface TimerDto {
  id: string;
  automationId: string;
  fireAt: string;
  status: string;
  firedAt: string | null;
  idempotencyKey: string | null;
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
  const workspace = await createWorkspace(server, owner, "Durable Timers");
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
  body: Record<string, unknown> = { name: "Timer target", prompt: "Do work", triggerType: "interval", schedule: "60" },
): Promise<AutomationDto> {
  const created = await api<{ automation: AutomationDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(created.status, 201, `create returned ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.automation;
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

async function setTimerViaApi(
  fx: Fixture,
  body: Record<string, unknown>,
): Promise<{ status: number; timer: TimerDto; created?: boolean }> {
  const result = await api<{ timer: TimerDto; created?: boolean }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-timers`,
    { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.ok(result.status === 200 || result.status === 201, `set timer returned ${result.status}: ${JSON.stringify(result.body)}`);
  return { status: result.status, timer: result.body.timer, created: result.body.created };
}

async function listTimerRuns(fx: Fixture, automationId: string): Promise<RunDto[]> {
  const result = await api<{ runs: RunDto[] }>(
    fx.server.baseUrl,
    "GET",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/runs`,
    { cookie: fx.owner.cookie },
  );
  assert.equal(result.status, 200);
  return result.body.runs;
}

describe("durable timers", () => {
  it("persists a timer across a server restart and fires it exactly once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-di5-timer-"));
    const dbPath = join(dir, "test.sqlite");
    let server = await startTestServer({ dbPath });
    try {
      const owner = await registerUser(server, "owner@example.com");
      const workspace = await createWorkspace(server, owner, "Timers");
      const fx: Fixture = { server, owner, workspaceId: workspace.id };
      const automation = await createAutomation(fx);
      const fireAt = new Date(Date.now() + 3_600_000).toISOString();

      const set = await setTimerViaApi(fx, {
        automationId: automation.id,
        fireAt,
        payload: { reason: "restart-test" },
        idempotencyKey: "timer-restart-1",
      });
      assert.equal(set.status, 201);
      assert.equal(set.timer.status, "pending");
      assert.equal(set.timer.fireAt, fireAt);
      assert.deepEqual(set.timer.payload, { reason: "restart-test" });

      // A repeated set with the same idempotency key returns the existing row.
      const duplicate = await setTimerViaApi(fx, {
        automationId: automation.id,
        fireAt,
        payload: { reason: "ignored" },
        idempotencyKey: "timer-restart-1",
      });
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.timer.id, set.timer.id);
      assert.equal(duplicate.created, false);

      const firstServerBase = fx.server.baseUrl;
      const ownerCookie = fx.owner.cookie;
      await server.close();

      // "Restart": a brand new server process opens the same SQLite file.
      server = await startTestServer({ dbPath });
      assert.notEqual(server.baseUrl, firstServerBase);
      const restartedOwner: AuthSession = { ...owner, cookie: ownerCookie };
      const restartedFx: Fixture = { server, owner: restartedOwner, workspaceId: workspace.id };

      const listed = await api<{ timers: TimerDto[] }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspace.id}/automation-timers`,
        { cookie: restartedOwner.cookie },
      );
      assert.equal(listed.status, 200);
      assert.equal(listed.body.timers.length, 1);
      assert.equal(listed.body.timers[0]?.id, set.timer.id);

      const justBefore = new Date(Date.parse(fireAt) - 1000).toISOString();
      assert.equal(fireDueTimers(server.repo, justBefore, workspace.id).fired, 0);
      assert.equal((await listTimerRuns(restartedFx, automation.id)).length, 0);

      const dueAt = new Date(Date.parse(fireAt) + 1000).toISOString();
      const fired = fireDueTimers(server.repo, dueAt, workspace.id);
      assert.equal(fired.fired, 1);
      assert.equal(fired.timers[0]?.id, set.timer.id);
      assert.equal(fired.timers[0]?.status, "fired");
      assert.equal(fired.timers[0]?.firedAt, dueAt);

      const runs = await listTimerRuns(restartedFx, automation.id);
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, "queued");
      assert.equal(runs[0]?.trigger, "schedule");

      // Duplicate tick for the same clock is a no-op.
      assert.equal(fireDueTimers(server.repo, dueAt, workspace.id).fired, 0);
      assert.equal((await listTimerRuns(restartedFx, automation.id)).length, 1);

      // The fired timer is visible through the HTTP fire pump too.
      const pump = await api<{ fired: number; timers: TimerDto[] }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspace.id}/automation-timers/fire`,
        { cookie: restartedOwner.cookie, csrf: restartedOwner.csrfToken },
      );
      assert.equal(pump.status, 200);
      assert.equal(pump.body.fired, 0);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels pending timers idempotently and refuses to cancel a fired timer", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx);
      const fireAt = new Date(Date.now() + 60_000).toISOString();
      const set = await setTimerViaApi(fx, { automationId: automation.id, fireAt });

      const cancelled = await api<{ timer: TimerDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-timers/${set.timer.id}/cancel`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.body.timer.status, "cancelled");

      const again = await api<{ timer: TimerDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-timers/${set.timer.id}/cancel`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(again.status, 200);
      assert.equal(again.body.timer.status, "cancelled");

      assert.equal(fireDueTimers(fx.server.repo, new Date(Date.now() + 120_000).toISOString()).fired, 0);
      assert.equal((await listTimerRuns(fx, automation.id)).length, 0);

      const firedRefused = await api<{ error: { code: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-timers/${set.timer.id}/fire`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(firedRefused.status, 409);

      const due = await setTimerViaApi(fx, { automationId: automation.id, fireAt: new Date(Date.now() - 1000).toISOString() });
      const fired = await api<{ timer: TimerDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-timers/${due.timer.id}/fire`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(fired.status, 200);
      assert.equal(fired.body.timer.status, "fired");

      const cancelFired = await api<{ error: { code: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-timers/${due.timer.id}/cancel`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(cancelFired.status, 409);
      assert.equal(cancelFired.body.error.code, "timer_conflict");
      assert.equal((await listTimerRuns(fx, automation.id)).length, 1);
    } finally {
      await fx.server.close();
    }
  });
});

describe("max-runtime deadlines", () => {
  it("sweeps an overdue running execution with fake clock: requeue then terminal fail", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx);
      const queued = await queueManualRun(fx, automation.id);
      const t0 = new Date("2026-12-19T10:00:00.000Z");

      const first = claimAutomationRun(fx.server.repo, fx.workspaceId, {
        owner: "runner-deadline",
        leaseMs: 60_000,
        maxRuntimeMs: 5_000,
        nowIso: t0.toISOString(),
      });
      assert.ok(first);
      assert.equal(first.run.id, queued.id);
      assert.equal(first.run.attempt, 1);
      assert.equal(first.run.maxRuntimeMs, 5_000);
      assert.equal(first.run.deadlineAt, "2026-12-19T10:00:05.000Z");

      assert.deepEqual(
        sweepDeadlineExceededRuns(fx.server.repo, new Date(t0.getTime() + 4_000).toISOString()),
        { requeued: 0, failed: 0 },
      );

      const atDeadline = new Date(t0.getTime() + 5_000);
      assert.deepEqual(sweepDeadlineExceededRuns(fx.server.repo, atDeadline.toISOString()), {
        requeued: 1,
        failed: 0,
      });
      let run = fx.server.repo.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(queued.id) as Record<
        string,
        unknown
      >;
      assert.equal(run.status, "queued");
      assert.equal(run.deadline_at, null);
      assert.equal(run.next_attempt_at, atDeadline.toISOString());

      const second = claimAutomationRun(fx.server.repo, fx.workspaceId, {
        owner: "runner-deadline",
        leaseMs: 60_000,
        maxRuntimeMs: 5_000,
        nowIso: atDeadline.toISOString(),
      });
      assert.equal(second?.run.attempt, 2);
      const secondDeadline = new Date(atDeadline.getTime() + 5_000);
      assert.deepEqual(sweepDeadlineExceededRuns(fx.server.repo, secondDeadline.toISOString()), {
        requeued: 1,
        failed: 0,
      });

      const third = claimAutomationRun(fx.server.repo, fx.workspaceId, {
        owner: "runner-deadline",
        leaseMs: 60_000,
        maxRuntimeMs: 5_000,
        nowIso: secondDeadline.toISOString(),
      });
      assert.equal(third?.run.attempt, 3);
      const thirdDeadline = new Date(secondDeadline.getTime() + 5_000);
      assert.deepEqual(sweepDeadlineExceededRuns(fx.server.repo, thirdDeadline.toISOString()), {
        requeued: 0,
        failed: 1,
      });
      run = fx.server.repo.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(queued.id) as Record<
        string,
        unknown
      >;
      assert.equal(run.status, "failed");
      assert.equal(run.error, "max_runtime_exceeded");
      assert.equal(run.deadline_at, null);
      assert.equal(run.finished_at, thirdDeadline.toISOString());

      const events = fx.server.repo.db
        .prepare("SELECT kind, data_json FROM automation_run_events WHERE run_id = ? ORDER BY seq ASC")
        .all(queued.id) as Array<{ kind: string; data_json: string }>;
      const kinds = events.map((event) => event.kind);
      assert.equal(kinds.filter((kind) => kind === "deadline_exceeded").length, 3);
      assert.equal(kinds.filter((kind) => kind === "retry").length, 2);
      const failedEvent = events.find((event) => event.kind === "failed");
      assert.ok(failedEvent);
      assert.equal(JSON.parse(failedEvent.data_json).errorClass, "max_runtime_exceeded");
      const retryEvent = events.find((event) => event.kind === "retry");
      assert.ok(retryEvent);
      assert.equal(JSON.parse(retryEvent.data_json).errorClass, "max_runtime_exceeded");
    } finally {
      await fx.server.close();
    }
  });

  it("validates maxRuntimeMs on claim and exposes the deadline on the run DTO", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx);
      await queueManualRun(fx, automation.id);

      const bad = await api<{ error: { message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
        { body: { owner: "runner", leaseMs: 60_000, maxRuntimeMs: 10 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(bad.status, 400);
      assert.match(bad.body.error.message, /maxRuntimeMs/);

      const claimed = await api<{ run: RunDto; leaseToken: string }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
        {
          body: { owner: "runner", leaseMs: 60_000, maxRuntimeMs: 30_000 },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(claimed.status, 200);
      assert.equal(claimed.body.run.maxRuntimeMs, 30_000);
      assert.ok(claimed.body.run.deadlineAt);
    } finally {
      await fx.server.close();
    }
  });
});

describe("cron catch-up and clock skew", () => {
  it("fires a missed cron occurrence once with the default once policy (no stampede)", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx, {
        name: "Every five",
        prompt: "x",
        triggerType: "cron",
        schedule: "*/5 * * * *",
      });
      assert.equal(automation.catchUpPolicy, "once");

      const occurrence = new Date(2026, 0, 5, 10, 0, 0);
      const now = new Date(2026, 0, 5, 11, 0, 0); // 12 missed occurrences
      fx.server.repo.db
        .prepare("UPDATE automations SET next_run_at = ? WHERE id = ?")
        .run(occurrence.toISOString(), automation.id);

      const ctx = appContext(fx.server, now);
      assert.equal(runDueAutomations(ctx, now), 1);
      assert.equal(runDueAutomations(ctx, now), 0, "duplicate tick for the same due time is a no-op");

      const runs = fx.server.repo.db
        .prepare("SELECT * FROM automation_runs WHERE automation_id = ?")
        .all(automation.id) as Array<Record<string, unknown>>;
      assert.equal(runs.length, 1, "a missed batch queues one catch-up run, not a stampede");
      assert.equal(runs[0]?.scheduled_for, occurrence.toISOString());

      const row = fx.server.repo.db
        .prepare("SELECT last_run_at, next_run_at FROM automations WHERE id = ?")
        .get(automation.id) as { last_run_at: string | null; next_run_at: string | null };
      assert.equal(row.last_run_at, now.toISOString());
      assert.equal(row.next_run_at, nextRunAt("cron", "*/5 * * * *", now)?.toISOString());
      assert.ok(row.next_run_at && row.next_run_at > now.toISOString());
    } finally {
      await fx.server.close();
    }
  });

  it("skips a missed batch under the explicit skip policy but runs a single due occurrence", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx, {
        name: "Skip missed",
        prompt: "x",
        triggerType: "cron",
        schedule: "*/5 * * * *",
        catchUpPolicy: "skip",
      });
      assert.equal(automation.catchUpPolicy, "skip");

      const occurrence = new Date(2026, 0, 5, 10, 0, 0);
      const now = new Date(2026, 0, 5, 11, 0, 0);
      fx.server.repo.db
        .prepare("UPDATE automations SET next_run_at = ? WHERE id = ?")
        .run(occurrence.toISOString(), automation.id);

      const ctx = appContext(fx.server, now);
      assert.equal(runDueAutomations(ctx, now), 0);
      let runs = fx.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM automation_runs WHERE automation_id = ?")
        .get(automation.id) as { total: number };
      assert.equal(runs.total, 0);
      const skipped = fx.server.repo.db
        .prepare("SELECT last_run_at, next_run_at FROM automations WHERE id = ?")
        .get(automation.id) as { last_run_at: string | null; next_run_at: string | null };
      assert.equal(skipped.last_run_at, null);
      assert.equal(skipped.next_run_at, nextRunAt("cron", "*/5 * * * *", now)?.toISOString());

      // A single due occurrence inside the skew grace window still runs.
      const due = new Date(2026, 0, 5, 11, 0, 0);
      const slightlyLate = new Date(2026, 0, 5, 11, 0, 30);
      fx.server.repo.db
        .prepare("UPDATE automations SET next_run_at = ? WHERE id = ?")
        .run(due.toISOString(), automation.id);
      assert.equal(runDueAutomations(appContext(fx.server, slightlyLate), slightlyLate), 1);
      runs = fx.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM automation_runs WHERE automation_id = ?")
        .get(automation.id) as { total: number };
      assert.equal(runs.total, 1);
    } finally {
      await fx.server.close();
    }
  });

  it("is idempotent under duplicate ticks and backward/forward clock skew", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx, {
        name: "Interval",
        prompt: "x",
        triggerType: "interval",
        schedule: "5",
      });
      const due = new Date(2026, 0, 5, 10, 5, 0);
      fx.server.repo.db
        .prepare("UPDATE automations SET next_run_at = ? WHERE id = ?")
        .run(due.toISOString(), automation.id);

      const early = new Date(due.getTime() - 1_000);
      assert.equal(runDueAutomations(appContext(fx.server, early), early), 0, "early skewed tick must wait");

      assert.equal(runDueAutomations(appContext(fx.server, due), due), 1);
      assert.equal(runDueAutomations(appContext(fx.server, due), due), 0, "same clock tick twice fires once");

      const skewedBehind = new Date(due.getTime() - 500);
      assert.equal(
        runDueAutomations(appContext(fx.server, skewedBehind), skewedBehind),
        0,
        "clock moving backwards must not duplicate a fired occurrence",
      );

      const skewedAhead = new Date(due.getTime() + 500);
      assert.equal(
        runDueAutomations(appContext(fx.server, skewedAhead), skewedAhead),
        0,
        "a slightly skewed second scheduler tick is still the same occurrence",
      );

      const runs = fx.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM automation_runs WHERE automation_id = ?")
        .get(automation.id) as { total: number };
      assert.equal(runs.total, 1);

      // A later due occurrence fires once, and its scheduled_for is recorded.
      const nextDue = new Date(due.getTime() + 5 * 60_000);
      const atNext = new Date(nextDue.getTime() + 250);
      assert.equal(runDueAutomations(appContext(fx.server, atNext), atNext), 1);
      const rows = fx.server.repo.db
        .prepare("SELECT scheduled_for FROM automation_runs WHERE automation_id = ? ORDER BY created_at ASC, rowid ASC")
        .all(automation.id) as Array<{ scheduled_for: string | null }>;
      assert.deepEqual(
        rows.map((row) => row.scheduled_for),
        [due.toISOString(), nextDue.toISOString()],
      );
    } finally {
      await fx.server.close();
    }
  });

  it("runs deadlines, timers and due schedules in one deterministic tick", async () => {
    const fx = await fixture();
    try {
      const automation = await createAutomation(fx, {
        name: "Tick target",
        prompt: "x",
        triggerType: "interval",
        schedule: "5",
      });
      const queued = await queueManualRun(fx, automation.id);
      const t0 = new Date("2026-12-19T10:00:00.000Z");
      const claim = claimAutomationRun(fx.server.repo, fx.workspaceId, {
        owner: "runner-tick",
        leaseMs: 60_000,
        maxRuntimeMs: 1_000,
        nowIso: t0.toISOString(),
      });
      assert.equal(claim?.run.id, queued.id);

      const fireAt = new Date(t0.getTime() + 2_000).toISOString();
      const created = await setTimerViaApi(fx, { automationId: automation.id, fireAt });
      assert.equal(created.status, 201);
      fx.server.repo.db
        .prepare("UPDATE automations SET next_run_at = ? WHERE id = ?")
        .run(new Date(t0.getTime() - 1_000).toISOString(), automation.id);

      const tickAt = new Date(t0.getTime() + 2_000);
      const result = runAutomationTick(appContext(fx.server, tickAt), tickAt);
      assert.equal(result.deadlineRequeued, 1);
      assert.equal(result.deadlineFailed, 0);
      assert.equal(result.timersFired, 1);
      assert.equal(result.runsCreated, 1);

      const statuses = fx.server.repo.db
        .prepare("SELECT status FROM automation_runs WHERE automation_id = ? ORDER BY rowid ASC")
        .all(automation.id) as Array<{ status: string }>;
      assert.equal(statuses.length, 3); // manual requeued + timer run + due schedule run
      assert.ok(statuses.every((row) => row.status === "queued"));

      const second = runAutomationTick(appContext(fx.server, tickAt), tickAt);
      assert.deepEqual(
        {
          deadlineRequeued: second.deadlineRequeued,
          timersFired: second.timersFired,
          runsCreated: second.runsCreated,
        },
        { deadlineRequeued: 0, timersFired: 0, runsCreated: 0 },
      );
    } finally {
      await fx.server.close();
    }
  });
});
