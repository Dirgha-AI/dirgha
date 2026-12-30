/**
 * Per-plan enforcement quotas: requests, runs, concurrency and stored bytes.
 *
 * The capacity quotas in `tenant-isolation.test.ts` bound stored rows; these
 * bound work. The difference is what a refusal means, so it is tested twice:
 * at the boundary arithmetic (exactly at the limit is allowed, one over is
 * refused) for every plan, and end to end on the paths that enforce it — the
 * authenticated request path, automation run admission (HTTP and scheduler) and
 * artifact publish. An unknown plan must land on the community numbers, never on
 * an unlimited tier, and a workspace with no usage must never be refused.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, mintTokenOrFail, registerUser, type AuthSession } from "./auth-helpers.ts";
import { ApiError } from "../src/http/errors.ts";
import type { AppContext } from "../src/http/context.ts";
import { Router } from "../src/http/router.ts";
import { runDueAutomations } from "../src/automations/store.ts";
import {
  checkPlanQuota,
  consumeWorkspaceRequest,
  enforceAutomationRunQuota,
  enforcePlanQuota,
  planQuotaLimitsForPlan,
  planQuotaSnapshot,
  planQuotaUsage,
  utcDayBounds,
  utcDayKey,
  workspaceStorageBytes,
  type PlanQuotaDimension,
} from "../src/workspaces/quotas.ts";

const PLANS = ["community", "pilot", "team", "enterprise"] as const;
const DIMENSIONS: readonly PlanQuotaDimension[] = [
  "requestsPerDay",
  "runsPerDay",
  "concurrentJobs",
  "storageBytes",
];

let server: TestServer;

before(async () => {
  server = await startTestServer();
});

after(async () => {
  await server.close();
});

let fixtureCount = 0;

interface Fixture {
  owner: AuthSession;
  workspaceId: string;
  nowIso: string;
}

/** A fresh workspace on a named plan, with the plan row set directly. */
async function fixture(plan: string): Promise<Fixture> {
  fixtureCount += 1;
  const owner = await registerUser(server, `quota-plan-${fixtureCount}@example.com`);
  const workspace = await createWorkspace(server, owner, `Quota ${plan} ${fixtureCount}`);
  const nowIso = new Date().toISOString();
  server.repo.ensureWorkspacePlan(workspace.id, nowIso);
  server.repo.db
    .prepare("UPDATE workspace_plans SET plan = ?, updated_at = ? WHERE workspace_id = ?")
    .run(plan, nowIso, workspace.id);
  return { owner, workspaceId: workspace.id, nowIso };
}

function isQuotaRefusal(error: unknown, dimension: PlanQuotaDimension): boolean {
  return (
    error instanceof ApiError &&
    error.status === 429 &&
    error.code === "plan_quota_exceeded" &&
    (error.details as { dimension?: string } | undefined)?.dimension === dimension
  );
}

/** One automation row so seeded runs satisfy the foreign key. */
function seedAutomation(workspaceId: string, nowIso: string): string {
  const id = `auto_seed_${Math.random().toString(36).slice(2, 10)}`;
  server.repo.db
    .prepare(
      `INSERT INTO automations
         (id, workspace_id, name, prompt, trigger_type, schedule, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, 'Seed', 'Seed prompt', 'interval', '60', 1, 'seed', ?, ?)`,
    )
    .run(id, workspaceId, nowIso, nowIso);
  return id;
}

/**
 * Insert `total` automation runs in one statement. A recursive CTE keeps the
 * enterprise allowance (tens of thousands of rows) affordable in a test.
 */
function seedRuns(
  workspaceId: string,
  automationId: string,
  total: number,
  status: string,
  createdAt: string,
): void {
  if (total <= 0) return;
  server.repo.db
    .prepare(
      `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?)
       INSERT INTO automation_runs
         (id, automation_id, workspace_id, status, "trigger", created_at)
       SELECT 'seed_' || ? || '_' || x, ?, ?, ?, 'schedule', ? FROM c`,
    )
    .run(total, workspaceId, automationId, workspaceId, status, createdAt);
}

function seedRequestCount(workspaceId: string, nowIso: string, count: number): void {
  server.repo.db
    .prepare(
      `INSERT INTO workspace_request_usage (workspace_id, day, request_count, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, day) DO UPDATE SET request_count = excluded.request_count`,
    )
    .run(workspaceId, utcDayKey(nowIso), count, nowIso);
}

function seedStoredBytes(workspaceId: string, nowIso: string, bytes: number): void {
  server.repo.db
    .prepare(
      `INSERT INTO published_artifacts
         (id, workspace_id, slug, title, kind, language, code, created_by, created_at)
       VALUES (?, ?, ?, 'Seed artifact', 'text', 'text', CAST(zeroblob(?) AS BLOB), 'seed', ?)`,
    )
    .run(`art_seed_${workspaceId}`, workspaceId, `seed-${workspaceId}`, bytes, nowIso);
}

/** Current usage for one dimension, seeded to `limit - 1`, `limit` or `limit + 1`. */
function seedUsageFor(fx: Fixture, dimension: PlanQuotaDimension, used: number): void {
  const day = utcDayBounds(fx.nowIso);
  if (dimension === "requestsPerDay") {
    seedRequestCount(fx.workspaceId, fx.nowIso, used);
    return;
  }
  if (dimension === "storageBytes") {
    seedStoredBytes(fx.workspaceId, fx.nowIso, used);
    return;
  }
  const automationId = seedAutomation(fx.workspaceId, fx.nowIso);
  seedRuns(
    fx.workspaceId,
    automationId,
    used,
    dimension === "concurrentJobs" ? "running" : "skipped",
    day.start,
  );
}

test("every plan states finite enforcement limits, and an unknown plan gets community numbers", () => {
  const community = planQuotaLimitsForPlan("community");
  for (const dimension of DIMENSIONS) {
    assert.ok(Number.isSafeInteger(community[dimension]), `community ${dimension} is not an integer`);
    assert.ok(community[dimension] > 0, `community ${dimension} must admit work`);
  }

  for (let index = 1; index < PLANS.length; index += 1) {
    const lower = planQuotaLimitsForPlan(PLANS[index - 1] as string);
    const higher = planQuotaLimitsForPlan(PLANS[index] as string);
    for (const dimension of DIMENSIONS) {
      assert.ok(Number.isSafeInteger(higher[dimension]));
      assert.ok(
        higher[dimension] >= lower[dimension],
        `${PLANS[index]} ${dimension} must not be lower than ${PLANS[index - 1]}`,
      );
    }
  }

  // Large but finite: no plan is unlimited.
  const enterprise = planQuotaLimitsForPlan("enterprise");
  for (const dimension of DIMENSIONS) {
    assert.ok(Number.isFinite(enterprise[dimension]));
  }

  assert.deepEqual(
    planQuotaLimitsForPlan("not-a-real-plan"),
    community,
    "an unknown plan must fall back to the conservative community numbers",
  );
});

test("each plan's request allowance allows the limit and refuses one over", async () => {
  for (const plan of PLANS) {
    const limits = planQuotaLimitsForPlan(plan);
    const atLimit = await fixture(plan);
    seedUsageFor(atLimit, "requestsPerDay", limits.requestsPerDay - 1);
    const lastAllowed = consumeWorkspaceRequest(server.repo, atLimit.workspaceId, atLimit.nowIso);
    assert.equal(lastAllowed.allowed, true, `${plan}: the request at the limit must be allowed`);
    assert.equal(lastAllowed.used, limits.requestsPerDay - 1);
    assert.equal(planQuotaUsage(server.repo, atLimit.workspaceId, atLimit.nowIso).requestsPerDay, limits.requestsPerDay);

    const over = await fixture(plan);
    seedUsageFor(over, "requestsPerDay", limits.requestsPerDay);
    assert.throws(
      () => consumeWorkspaceRequest(server.repo, over.workspaceId, over.nowIso),
      (error: unknown) => isQuotaRefusal(error, "requestsPerDay"),
      `${plan}: one request over the allowance must be refused`,
    );
    // A refusal does not spend the allowance it refused.
    assert.equal(planQuotaUsage(server.repo, over.workspaceId, over.nowIso).requestsPerDay, limits.requestsPerDay);
  }
});

test("each plan's run allowance allows the limit and refuses one over", async () => {
  for (const plan of PLANS) {
    const limits = planQuotaLimitsForPlan(plan);
    const under = await fixture(plan);
    seedUsageFor(under, "runsPerDay", limits.runsPerDay - 1);
    assert.doesNotThrow(
      () => enforcePlanQuota(server.repo, under.workspaceId, "runsPerDay", under.nowIso),
      `${plan}: the run at the limit must be admitted`,
    );

    const over = await fixture(plan);
    seedUsageFor(over, "runsPerDay", limits.runsPerDay);
    assert.throws(
      () => enforcePlanQuota(server.repo, over.workspaceId, "runsPerDay", over.nowIso),
      (error: unknown) => isQuotaRefusal(error, "runsPerDay"),
      `${plan}: one run over the allowance must be refused`,
    );
  }
});

test("each plan's concurrency level allows the limit and refuses one more in flight", async () => {
  for (const plan of PLANS) {
    const limits = planQuotaLimitsForPlan(plan);
    const under = await fixture(plan);
    seedUsageFor(under, "concurrentJobs", limits.concurrentJobs - 1);
    assert.doesNotThrow(() =>
      enforcePlanQuota(server.repo, under.workspaceId, "concurrentJobs", under.nowIso),
    );

    const over = await fixture(plan);
    seedUsageFor(over, "concurrentJobs", limits.concurrentJobs);
    assert.throws(
      () => enforceAutomationRunQuota(server.repo, over.workspaceId, over.nowIso),
      (error: unknown) => isQuotaRefusal(error, "concurrentJobs"),
      `${plan}: one more job in flight than the plan allows must be refused`,
    );
  }
});

test("each plan's storage allowance allows the exact limit and refuses the byte that crosses it", async () => {
  for (const plan of PLANS) {
    const limits = planQuotaLimitsForPlan(plan);
    const fx = await fixture(plan);

    const exact = enforcePlanQuota(server.repo, fx.workspaceId, "storageBytes", fx.nowIso, {
      requested: limits.storageBytes,
    });
    assert.equal(exact.allowed, true, `${plan}: storing exactly the limit must be allowed`);
    assert.equal(exact.remaining, limits.storageBytes);

    assert.throws(
      () =>
        enforcePlanQuota(server.repo, fx.workspaceId, "storageBytes", fx.nowIso, {
          requested: limits.storageBytes + 1,
        }),
      (error: unknown) => isQuotaRefusal(error, "storageBytes"),
      `${plan}: one byte over the storage limit must be refused`,
    );
  }
});

test("stored bytes are measured from real payloads, in bytes, for the workspace only", async () => {
  const mine = await fixture("community");
  const other = await fixture("community");
  assert.equal(workspaceStorageBytes(server.repo, mine.workspaceId), 0);

  const payload = "x".repeat(1_234);
  server.repo.createPublishedArtifact({
    id: "art_bytes_mine",
    workspaceId: mine.workspaceId,
    slug: "bytes-mine",
    title: "Bytes",
    kind: "text",
    language: "text",
    code: payload,
    createdBy: mine.owner.user.id,
    createdAt: mine.nowIso,
  });
  assert.equal(workspaceStorageBytes(server.repo, mine.workspaceId), 1_234);
  assert.equal(workspaceStorageBytes(server.repo, other.workspaceId), 0, "another workspace's bytes are not counted");
});

test("a refusal states the reset instant and a Retry-After hint for a daily limit", async () => {
  const fx = await fixture("community");
  const limits = planQuotaLimitsForPlan("community");
  seedUsageFor(fx, "requestsPerDay", limits.requestsPerDay);

  try {
    enforcePlanQuota(server.repo, fx.workspaceId, "requestsPerDay", fx.nowIso);
    assert.fail("the refusal must throw");
  } catch (error) {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 429);
    assert.equal(error.code, "plan_quota_exceeded");
    const details = error.details as {
      dimension: string;
      limit: number;
      used: number;
      resetsAt: string | null;
      retryAfterSeconds: number | null;
    };
    const day = utcDayBounds(fx.nowIso);
    assert.equal(details.resetsAt, day.end, "the reset instant is the end of the UTC day");
    assert.ok(typeof details.retryAfterSeconds === "number" && details.retryAfterSeconds > 0);
    assert.equal(details.limit, limits.requestsPerDay);
    assert.equal(details.used, limits.requestsPerDay);
    assert.equal(error.headers?.["retry-after"], String(details.retryAfterSeconds));
  }

  // A level, not a rate: waiting is not what frees it, and the refusal says so.
  const full = await fixture("community");
  seedUsageFor(full, "concurrentJobs", planQuotaLimitsForPlan("community").concurrentJobs);
  assert.throws(
    () => enforcePlanQuota(server.repo, full.workspaceId, "concurrentJobs", full.nowIso),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      const details = error.details as { resetsAt: string | null; retryAfterSeconds: number | null };
      assert.equal(details.resetsAt, null);
      assert.equal(details.retryAfterSeconds, null);
      assert.equal(error.headers, undefined, "a level refusal must not invent a Retry-After");
      return true;
    },
  );
});

test("a workspace at zero usage is not affected by any enforcement dimension", async () => {
  const fx = await fixture("community");
  const limits = planQuotaLimitsForPlan("community");
  const usage = planQuotaUsage(server.repo, fx.workspaceId, fx.nowIso);
  for (const dimension of DIMENSIONS) {
    assert.equal(usage[dimension], 0, `${dimension} must start at zero usage`);
    const check = checkPlanQuota(server.repo, fx.workspaceId, dimension, fx.nowIso);
    assert.equal(check.allowed, true, `${dimension} must allow a first use`);
    assert.equal(check.remaining, limits[dimension]);
  }
  assert.deepEqual(planQuotaSnapshot(server.repo, fx.workspaceId, fx.nowIso).overLimit, []);
  assert.doesNotThrow(() => consumeWorkspaceRequest(server.repo, fx.workspaceId, fx.nowIso));
});

test("the request path refuses a workspace over its allowance with 429 and Retry-After", async () => {
  const fx = await fixture("community");
  const { token } = await mintTokenOrFail(server, fx.owner, fx.workspaceId, "quota probe", "viewer");
  const limits = planQuotaLimitsForPlan("community");
  seedRequestCount(fx.workspaceId, fx.nowIso, limits.requestsPerDay);

  const refused = await api(server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/automations`, {
    token,
  });
  assert.equal(refused.status, 429, `expected a refusal: ${JSON.stringify(refused.body)}`);
  const body = refused.body as { error: { code: string; details: { dimension: string; resetsAt: string } } };
  assert.equal(body.error.code, "plan_quota_exceeded");
  assert.equal(body.error.details.dimension, "requestsPerDay");
  assert.ok(body.error.details.resetsAt.endsWith("Z"));
  assert.match(refused.headers.get("retry-after") ?? "", /^\d+$/);

  // The workspace can still read why it is refused, and that read spends nothing.
  const status = await api<{
    quota: { plan: string; overLimit: string[]; usage: { requestsPerDay: number } };
  }>(server.baseUrl, "GET", `/api/v1/billing/status?workspaceId=${encodeURIComponent(fx.workspaceId)}`, {
    token,
  });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(status.body.quota.plan, "community");
  assert.equal(status.body.quota.usage.requestsPerDay, limits.requestsPerDay);
  assert.deepEqual(status.body.quota.overLimit, ["requestsPerDay"]);
});

test("an admitted request spends exactly one unit of the allowance", async () => {
  const fx = await fixture("community");
  const { token } = await mintTokenOrFail(server, fx.owner, fx.workspaceId, "quota counter", "viewer");
  const before = planQuotaUsage(server.repo, fx.workspaceId, fx.nowIso).requestsPerDay;
  const listed = await api(server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/automations`, {
    token,
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const afterOne = planQuotaUsage(server.repo, fx.workspaceId, new Date().toISOString()).requestsPerDay;
  assert.equal(afterOne, before + 1, "one request must spend one unit");
});

test("the manual automation trigger refuses over-limit runs and queues nothing", async () => {
  const fx = await fixture("community");
  const created = await api<{ automation: { id: string } }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    {
      body: { name: "Quota routine", prompt: "Do work", triggerType: "interval", schedule: "60" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const automationId = created.body.automation.id;

  const limits = planQuotaLimitsForPlan("community");
  seedUsageFor(fx, "runsPerDay", limits.runsPerDay);

  const refused = await api<{ error: { code: string } }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/run`,
    { body: {}, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "plan_quota_exceeded");

  const queued = server.repo.db
    .prepare(
      `SELECT COUNT(*) AS total FROM automation_runs
        WHERE automation_id = ? AND "trigger" = 'manual'`,
    )
    .get(automationId) as { total: number };
  assert.equal(queued.total, 0, "a refused trigger must not queue a run");
});

test("artifact publish refuses when stored bytes would cross the plan limit", async () => {
  const fx = await fixture("community");
  const limits = planQuotaLimitsForPlan("community");
  seedStoredBytes(fx.workspaceId, fx.nowIso, limits.storageBytes);

  const refused = await api<{ error: { code: string; details: { dimension: string } } }>(
    server.baseUrl,
    "POST",
    "/api/v1/artifacts/publish",
    {
      body: { workspaceId: fx.workspaceId, title: "Too large", code: "<p>one byte too many</p>" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "plan_quota_exceeded");
  assert.equal(refused.body.error.details.dimension, "storageBytes");
});

test("the scheduler skips an over-allowance run, advances the schedule and leaves other workspaces alone", async () => {
  const blocked = await fixture("community");
  const healthy = await fixture("community");
  const limits = planQuotaLimitsForPlan("community");

  const dueAt = new Date(Date.now() - 60_000).toISOString();
  const nowIso = new Date().toISOString();
  const insert = server.repo.db.prepare(
    `INSERT INTO automations
       (id, workspace_id, name, prompt, trigger_type, schedule, enabled, created_by, created_at, updated_at, next_run_at)
     VALUES (?, ?, ?, 'Prompt', 'interval', '60', 1, ?, ?, ?, ?)`,
  );
  insert.run("auto_blocked", blocked.workspaceId, "Blocked", blocked.owner.user.id, nowIso, nowIso, dueAt);
  insert.run("auto_healthy", healthy.workspaceId, "Healthy", healthy.owner.user.id, nowIso, nowIso, dueAt);
  seedRuns(blocked.workspaceId, "auto_blocked", limits.runsPerDay, "skipped", nowIso);

  const ctx: AppContext = {
    config: server.config,
    repo: server.repo,
    events: server.events,
    router: new Router(),
    now: () => new Date(),
  };
  const created = runDueAutomations(ctx, new Date());
  assert.equal(created, 1, "only the workspace under its allowance queues a run");

  const blockedRow = server.repo.db
    .prepare("SELECT next_run_at FROM automations WHERE id = 'auto_blocked'")
    .get() as { next_run_at: string | null };
  assert.ok(blockedRow.next_run_at !== null, "a skipped occurrence must still advance the schedule");
  assert.ok(
    Date.parse(blockedRow.next_run_at) > Date.now() - 1_000,
    "the advanced time must be in the future, so the tick does not spin on the same occurrence",
  );

  const healthyRuns = server.repo.db
    .prepare("SELECT COUNT(*) AS total FROM automation_runs WHERE automation_id = 'auto_healthy'")
    .get() as { total: number };
  assert.equal(healthyRuns.total, 1, "another workspace's due run is still queued");
});

test("connector event-triggered runs refuse over-limit events without consuming the delivery", async () => {
  const fx = await fixture("community");
  const created = await api<{ automation: { id: string } }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    {
      body: { name: "Event quota routine", prompt: "Handle the event", triggerType: "webhook" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const automationId = created.body.automation.id;
  const trigger = await api<{ trigger: { id: string }; signingSecret: string }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/event-triggers`,
    {
      body: { provider: "gitlab", eventTypes: ["merge_request.opened"] },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(trigger.status, 201, JSON.stringify(trigger.body));

  const limits = planQuotaLimitsForPlan("community");
  seedUsageFor(fx, "runsPerDay", limits.runsPerDay);

  const refused = await api<{ error: { code: string; details: { dimension: string } } }>(
    server.baseUrl,
    "POST",
    `/api/v1/connectors/gitlab/events/${trigger.body.trigger.id}`,
    {
      body: {
        object_kind: "merge_request",
        user: { id: 3, name: "Riya Rao", username: "riya" },
        project: { id: 42, name: "widgets" },
        object_attributes: {
          id: 101,
          iid: 7,
          action: "open",
          title: "Add connector adapters",
          url: "https://gitlab.example/acme/widgets/-/merge_requests/7",
          updated_at: "2026-12-19T10:00:00Z",
        },
      },
      headers: {
        "x-gitlab-event": "Merge Request Hook",
        "x-gitlab-event-uuid": "evt-quota-gitlab-mr-1",
        "x-gitlab-token": trigger.body.signingSecret,
      },
    },
  );
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "plan_quota_exceeded");
  assert.equal(refused.body.error.details.dimension, "runsPerDay");

  const queued = server.repo.db
    .prepare(
      `SELECT COUNT(*) AS total FROM automation_runs
        WHERE automation_id = ? AND "trigger" = 'webhook'`,
    )
    .get(automationId) as { total: number };
  assert.equal(queued.total, 0, "a refused event must not queue a run");
  const deliveries = server.repo.db
    .prepare("SELECT COUNT(*) AS total FROM automation_event_deliveries WHERE trigger_id = ?")
    .get(trigger.body.trigger.id) as { total: number };
  assert.equal(deliveries.total, 0, "a refused event must not be consumed as a delivery");
});
