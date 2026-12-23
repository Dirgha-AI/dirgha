/**
 * Runner job leases over real HTTP: claim, heartbeat, result, and the fencing
 * properties that make the lease worth having.
 *
 * Each test boots the control-plane app against a throwaway SQLite file with
 * real sessions and CSRF tokens. Jobs are queued through the store (the queue
 * itself is out of this slice's scope), then driven through the routes a
 * runner calls.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";
import { enqueueRunnerJob } from "../src/runners/jobs.ts";

interface JobDto {
  id: string;
  workspaceId: string;
  runnerId: string | null;
  kind: string;
  status: string;
  payload: unknown;
  result: unknown;
  error: string | null;
  idempotencyKey: string;
  attempt: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  createdAt: string;
  finishedAt: string | null;
}

interface LeaseBody {
  job: JobDto | null;
  leaseToken: string | null;
}

interface ResultBody {
  job: JobDto;
  replayed: boolean;
}

interface ListBody {
  jobs: JobDto[];
  count: number;
}

interface ErrorBody {
  error: { code: string; message: string; details?: { reason?: string } };
}

interface RunnerRef {
  id: string;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
  runnerId: string;
}

const PAST = "2001-01-01T00:00:00.000Z";

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Runner jobs");
  const runnerId = await registerRunner(server, owner, workspace.id, "alpha-runner");
  return { server, owner, workspaceId: workspace.id, runnerId };
}

async function registerRunner(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  name: string,
): Promise<string> {
  const created = await api<{ runner: RunnerRef }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspaceId}/runners/register`,
    { body: { name, capabilities: ["code"] }, cookie: session.cookie, csrf: session.csrfToken },
  );
  assert.equal(created.status, 201, `register returned ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.runner.id;
}

/** Age the live lease so the next call sees it as expired. */
function expireLease(server: TestServer, jobId: string): void {
  server.repo.db.prepare("UPDATE runner_jobs SET lease_expires_at = ? WHERE id = ?").run(PAST, jobId);
}

function queueJob(server: TestServer, workspaceId: string, key: string): string {
  const queued = enqueueRunnerJob(server.repo, {
    workspaceId,
    kind: "scan",
    payload: { target: "packages/control-plane" },
    idempotencyKey: key,
    nowIso: new Date().toISOString(),
  });
  return queued.job.id;
}

describe("runner job leases", () => {
  it("leases a queued job, heartbeats it, and applies one result", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = `/api/v1/workspaces/${fx.workspaceId}/runners/${fx.runnerId}`;

    const jobId = queueJob(fx.server, fx.workspaceId, "job-happy");

    // Enqueuing the same idempotency key again is the same job, not a second one.
    const duplicateQueue = enqueueRunnerJob(fx.server.repo, {
      workspaceId: fx.workspaceId,
      kind: "scan",
      payload: { target: "elsewhere" },
      idempotencyKey: "job-happy",
      nowIso: new Date().toISOString(),
    });
    assert.equal(duplicateQueue.created, false);
    assert.equal(duplicateQueue.job.id, jobId);

    const claimed = await api<LeaseBody>(fx.server.baseUrl, "POST", `${base}/lease`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(claimed.status, 200, `lease returned ${claimed.status}: ${JSON.stringify(claimed.body)}`);
    assert.ok(claimed.body.job, "a queued job is claimable");
    const job = claimed.body.job as JobDto;
    const leaseToken = claimed.body.leaseToken as string;
    assert.equal(job.id, jobId);
    assert.equal(job.status, "leased");
    assert.equal(job.runnerId, fx.runnerId);
    assert.equal(job.attempt, 1);
    assert.equal(typeof leaseToken, "string");
    assert.ok(leaseToken.length > 20, "the lease token is an opaque secret");
    assert.equal("leaseTokenHash" in job, false, "the token hash never leaves the store");
    assert.ok(job.leaseExpiresAt, "the lease carries an expiry");

    // Nothing else is queued: a second claim finds no work.
    const nothing = await api<LeaseBody>(fx.server.baseUrl, "POST", `${base}/lease`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(nothing.status, 200);
    assert.equal(nothing.body.job, null);
    assert.equal(nothing.body.leaseToken, null);

    const heartbeat = await api<{ job: JobDto }>(fx.server.baseUrl, "POST", `${base}/jobs/${jobId}/heartbeat`, {
      body: { leaseToken, extendMs: 120_000 },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(heartbeat.status, 200, `heartbeat returned ${heartbeat.status}: ${JSON.stringify(heartbeat.body)}`);
    assert.ok(
      Date.parse(heartbeat.body.job.leaseExpiresAt ?? "") > Date.parse(job.leaseExpiresAt ?? ""),
      "the heartbeat extends the lease",
    );
    assert.equal(typeof heartbeat.body.job.heartbeatAt, "string");

    const applied = await api<ResultBody>(fx.server.baseUrl, "POST", `${base}/jobs/${jobId}/result`, {
      body: { leaseToken, status: "succeeded", result: { findings: 2 } },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(applied.status, 200, `result returned ${applied.status}: ${JSON.stringify(applied.body)}`);
    assert.equal(applied.body.replayed, false);
    assert.equal(applied.body.job.status, "succeeded");
    assert.deepEqual(applied.body.job.result, { findings: 2 });
    assert.equal(typeof applied.body.job.finishedAt, "string");

    const listed = await api<ListBody>(fx.server.baseUrl, "GET", `${base}/jobs`, { cookie: fx.owner.cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 1);
    assert.equal(listed.body.jobs[0]?.status, "succeeded");

    const filtered = await api<ListBody>(fx.server.baseUrl, "GET", `${base}/jobs?status=queued`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(filtered.status, 200);
    assert.equal(filtered.body.count, 0, "the filter matches stored state, not the query string");
  });

  it("lets another runner re-lease an expired lease and refuses the old runner's result", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const secondRunnerId = await registerRunner(fx.server, fx.owner, fx.workspaceId, "beta-runner");
    const jobId = queueJob(fx.server, fx.workspaceId, "job-expiry");

    const first = await api<LeaseBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/runners/${fx.runnerId}/lease`,
      { body: { leaseMs: 60_000 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(first.status, 200);
    const firstToken = first.body.leaseToken as string;
    assert.ok(firstToken);
    expireLease(fx.server, jobId);

    // The expired lease does not block the next claim, and it does not consume
    // a fresh lease: the takeover is attempt 2.
    const second = await api<LeaseBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/runners/${secondRunnerId}/lease`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(second.status, 200, `re-lease returned ${second.status}: ${JSON.stringify(second.body)}`);
    const secondJob = second.body.job as JobDto;
    assert.equal(secondJob.id, jobId, "the expired job is the one re-leased");
    assert.equal(secondJob.status, "leased");
    assert.equal(secondJob.runnerId, secondRunnerId);
    assert.equal(secondJob.attempt, 2);

    // The previous holder is fenced out: its token no longer names the lease.
    const late = await api<ErrorBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/runners/${fx.runnerId}/jobs/${jobId}/result`,
      { body: { leaseToken: firstToken, status: "succeeded", result: { stale: true } }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(late.status, 409, `late result returned ${late.status}: ${JSON.stringify(late.body)}`);
    assert.equal(late.body.error.code, "lease_conflict");
    assert.equal(late.body.error.details?.reason, "lease_token_mismatch");

    const lateHeartbeat = await api<ErrorBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/runners/${fx.runnerId}/jobs/${jobId}/heartbeat`,
      { body: { leaseToken: firstToken }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(lateHeartbeat.status, 409);
    assert.equal(lateHeartbeat.body.error.code, "lease_conflict");

    // The stale result was never applied: the winner still owns the job.
    const listed = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/runners/${secondRunnerId}/jobs`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(listed.body.count, 1);
    assert.equal(listed.body.jobs[0]?.status, "leased");
    assert.equal(listed.body.jobs[0]?.result, null, "the stale result is not stored");

    const applied = await api<ResultBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/runners/${secondRunnerId}/jobs/${jobId}/result`,
      { body: { leaseToken: second.body.leaseToken, status: "succeeded", result: { ok: true } }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(applied.status, 200);
    assert.equal(applied.body.job.status, "succeeded");
    assert.deepEqual(applied.body.job.result, { ok: true });
  });

  it("refuses a result from an expired lease even before anyone re-leases", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = `/api/v1/workspaces/${fx.workspaceId}/runners/${fx.runnerId}`;
    const jobId = queueJob(fx.server, fx.workspaceId, "job-late");

    const claimed = await api<LeaseBody>(fx.server.baseUrl, "POST", `${base}/lease`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(claimed.status, 200);
    const leaseToken = claimed.body.leaseToken as string;
    expireLease(fx.server, jobId);

    const late = await api<ErrorBody>(fx.server.baseUrl, "POST", `${base}/jobs/${jobId}/result`, {
      body: { leaseToken, status: "succeeded", result: { late: true } },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, "lease_conflict");
    assert.equal(late.body.error.details?.reason, "lease_expired");

    const stored = fx.server.repo.db.prepare("SELECT status, result_json, finished_at FROM runner_jobs WHERE id = ?").get(jobId) as {
      status: string;
      result_json: string | null;
      finished_at: string | null;
    };
    assert.equal(stored.status, "leased", "the expired lease keeps the row as it was");
    assert.equal(stored.result_json, null);
    assert.equal(stored.finished_at, null);
  });

  it("replays a duplicate result without applying it twice", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = `/api/v1/workspaces/${fx.workspaceId}/runners/${fx.runnerId}`;
    const jobId = queueJob(fx.server, fx.workspaceId, "job-duplicate");

    const claimed = await api<LeaseBody>(fx.server.baseUrl, "POST", `${base}/lease`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    const leaseToken = claimed.body.leaseToken as string;
    const body = { leaseToken, status: "succeeded", result: { value: 1 } };

    const first = await api<ResultBody>(fx.server.baseUrl, "POST", `${base}/jobs/${jobId}/result`, {
      body,
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.replayed, false);
    const finishedAt = first.body.job.finishedAt;

    const duplicate = await api<ResultBody>(fx.server.baseUrl, "POST", `${base}/jobs/${jobId}/result`, {
      body: { ...body, result: { value: 999 } },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(duplicate.status, 200, `duplicate returned ${duplicate.status}: ${JSON.stringify(duplicate.body)}`);
    assert.equal(duplicate.body.replayed, true);
    assert.equal(duplicate.body.job.status, "succeeded");
    assert.deepEqual(duplicate.body.job.result, { value: 1 }, "the stored outcome is returned, not the new body");
    assert.equal(duplicate.body.job.finishedAt, finishedAt, "the second submission rewrote nothing");

    const conflicting = await api<ErrorBody>(fx.server.baseUrl, "POST", `${base}/jobs/${jobId}/result`, {
      body: { leaseToken: "not-the-completing-token", status: "failed", error: "boom" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(conflicting.status, 409, "a different lease cannot rewrite a finished job");
    assert.equal(conflicting.body.error.code, "lease_conflict");
    assert.equal(conflicting.body.error.details?.reason, "job_already_finished");
  });

  it("keeps another workspace's jobs and runners invisible", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const jobId = queueJob(fx.server, fx.workspaceId, "job-scope");

    const otherWorkspace = await createWorkspace(fx.server, fx.owner, "Other workspace");
    const otherRunnerId = await registerRunner(fx.server, fx.owner, otherWorkspace.id, "outsider-runner");

    const otherLease = await api<LeaseBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${otherWorkspace.id}/runners/${otherRunnerId}/lease`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(otherLease.status, 200);
    assert.equal(otherLease.body.job, null, "the other workspace's queue is empty");

    const foreignRunner = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${otherWorkspace.id}/runners/${fx.runnerId}/jobs`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(foreignRunner.status, 404, "a runner from another workspace is not found");

    const claimed = await api<LeaseBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/runners/${fx.runnerId}/lease`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.job?.id, jobId);

    const foreignResult = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${otherWorkspace.id}/runners/${otherRunnerId}/jobs/${jobId}/result`,
      { body: { leaseToken: claimed.body.leaseToken, status: "succeeded" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(foreignResult.status, 404, "another workspace's job id is not found");

    const foreignHeartbeat = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${otherWorkspace.id}/runners/${otherRunnerId}/jobs/${jobId}/heartbeat`,
      { body: { leaseToken: claimed.body.leaseToken }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(foreignHeartbeat.status, 404);
  });

  it("refuses lease mutations below approver and serves reads to a viewer", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = `/api/v1/workspaces/${fx.workspaceId}/runners/${fx.runnerId}`;
    const jobId = queueJob(fx.server, fx.workspaceId, "job-rbac");

    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "viewer@example.com", "viewer");

    const viewerList = await api<ListBody>(fx.server.baseUrl, "GET", `${base}/jobs`, { cookie: viewer.cookie });
    assert.equal(viewerList.status, 200);
    assert.equal(viewerList.body.count, 0, "a queued job is not yet this runner's job");

    const viewerLease = await api(fx.server.baseUrl, "POST", `${base}/lease`, {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerLease.status, 403, "a viewer cannot claim work");

    const viewerHeartbeat = await api(fx.server.baseUrl, "POST", `${base}/jobs/${jobId}/heartbeat`, {
      body: { leaseToken: "whatever" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerHeartbeat.status, 403);

    const viewerResult = await api(fx.server.baseUrl, "POST", `${base}/jobs/${jobId}/result`, {
      body: { leaseToken: "whatever", status: "succeeded" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerResult.status, 403);

    // The mutation never happened: the job is still queued.
    const stored = fx.server.repo.db.prepare("SELECT status, attempt FROM runner_jobs WHERE id = ?").get(jobId) as {
      status: string;
      attempt: number;
    };
    assert.equal(stored.status, "queued");
    assert.equal(stored.attempt, 0);

    // CSRF is enforced on the mutations for cookie callers.
    const noCsrf = await api(fx.server.baseUrl, "POST", `${base}/lease`, { cookie: fx.owner.cookie });
    assert.equal(noCsrf.status, 403);
  });
});
