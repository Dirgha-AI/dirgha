/**
 * Runner registry and job-lease routes. Registered from `routes.ts`; owned by
 * the runners registry worker.
 *
 * All routes are workspace-scoped under `/api/v1/workspaces/:wid`: any member
 * (viewer and up) may read the registry and a runner's jobs, only
 * approver-and-up may register, heartbeat or remove a runner and claim or
 * complete a job, and cookie callers must echo the CSRF token. Another
 * workspace's runner or job id is a 404, never a 403 leak.
 */

import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import { ApiError, badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import {
  deleteRunner,
  heartbeatRunner,
  listRunners,
  registerRunner,
  runnerById,
  runnerDto,
  type RunnerHeartbeatStatus,
} from "./store.ts";
import {
  RUNNER_JOB_LEASE_DEFAULT_MS,
  RunnerJobLeaseError,
  RunnerJobNotFoundError,
  RunnerJobValidationError,
  heartbeatRunnerJob,
  leaseRunnerJob,
  listRunnerJobs,
  recordRunnerJobResult,
  runnerJobDto,
  runnerJobStatusOf,
} from "./jobs.ts";

const MAX_RUNNER_NAME_LENGTH = 120;
const MAX_CAPABILITIES = 32;
const MAX_LEASE_TOKEN_LENGTH = 512;
const HEARTBEAT_STATUSES: readonly RunnerHeartbeatStatus[] = ["online", "busy", "offline"];
const JOB_RESULT_STATUSES = ["succeeded", "failed"] as const;

/**
 * Validate `capabilities` when present: a JSON array of at most 32 non-empty
 * strings. Returns undefined when the field was not supplied, so register can
 * preserve an existing runner's capabilities on upsert.
 */
function capabilitiesOf(body: unknown): string[] | undefined {
  if (!isRecord(body) || body.capabilities === undefined) return undefined;
  const value = body.capabilities;
  if (!Array.isArray(value)) {
    throw badRequest('Field "capabilities" must be an array of strings');
  }
  if (value.length > MAX_CAPABILITIES) {
    throw badRequest(`Field "capabilities" may contain at most ${MAX_CAPABILITIES} entries`);
  }
  const capabilities: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw badRequest('Field "capabilities" must be an array of non-empty strings');
    }
    capabilities.push(item.trim());
  }
  return capabilities;
}

/** An optional integer body field; the job store validates its range. */
function optionalInteger(body: unknown, field: string): number | undefined {
  if (!isRecord(body) || body[field] === undefined) return undefined;
  const value = body[field];
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw badRequest(`Field "${field}" must be an integer`);
  }
  return value;
}

/** A job result is terminal: only "succeeded" or "failed" is accepted. */
function jobResultStatusOf(body: unknown): "succeeded" | "failed" {
  const value = requireString(body, "status", { maxLength: 20 });
  if (!(JOB_RESULT_STATUSES as readonly string[]).includes(value)) {
    throw badRequest(`Field "status" must be one of ${JOB_RESULT_STATUSES.join(", ")}`);
  }
  return value as "succeeded" | "failed";
}

/**
 * Translate a job-store failure into its JSON API error. A lease conflict is
 * always `409 lease_conflict` with the precise reason in `details.reason`, so a
 * client can tell an expired lease from a superseded one.
 */
function jobApiError(error: unknown): ApiError {
  if (error instanceof RunnerJobNotFoundError) return notFound(error.message);
  if (error instanceof RunnerJobValidationError) return badRequest(error.message);
  if (error instanceof RunnerJobLeaseError) {
    return new ApiError(409, "lease_conflict", error.message, { reason: error.reason });
  }
  throw error;
}

/** An absent heartbeat status defaults to "online"; anything else must be allowed. */
function heartbeatStatusOf(body: unknown): RunnerHeartbeatStatus {
  const record = isRecord(body) ? body : {};
  if (record.status === undefined) return "online";
  const value = record.status;
  if (typeof value !== "string" || !(HEARTBEAT_STATUSES as readonly string[]).includes(value)) {
    throw badRequest(`Field "status" must be one of ${HEARTBEAT_STATUSES.join(", ")}`);
  }
  return value as RunnerHeartbeatStatus;
}

export function registerRunnerRoutes(router: Router, _ctx: AppContext): void {
  router.get("/api/v1/workspaces/:wid/runners", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const runners = listRunners(request.repo, workspaceId).map(runnerDto);
    return { body: { runners, count: runners.length } };
  });

  router.post("/api/v1/workspaces/:wid/runners/register", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");

    const name = requireString(request.body, "name", { maxLength: MAX_RUNNER_NAME_LENGTH });
    const capabilities = capabilitiesOf(request.body);
    const result = registerRunner(request.repo, {
      workspaceId,
      name,
      capabilities,
      createdBy: identity.userId,
      nowIso: request.now().toISOString(),
    });
    return { status: 201, body: { runner: runnerDto(result.runner), created: result.created } };
  });

  router.get("/api/v1/workspaces/:wid/runners/:rid", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const runner = runnerById(request.repo, workspaceId, request.params.rid as string);
    if (!runner) throw notFound("Runner not found");
    return { body: { runner: runnerDto(runner) } };
  });

  router.post("/api/v1/workspaces/:wid/runners/:rid/heartbeat", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");

    const status = heartbeatStatusOf(request.body);
    const runner = heartbeatRunner(request.repo, workspaceId, request.params.rid as string, {
      status,
      nowIso: request.now().toISOString(),
    });
    if (!runner) throw notFound("Runner not found");
    return { body: { runner: runnerDto(runner) } };
  });

  router.delete("/api/v1/workspaces/:wid/runners/:rid", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    if (!deleteRunner(request.repo, workspaceId, request.params.rid as string)) {
      throw notFound("Runner not found");
    }
    return { body: { ok: true } };
  });

  // ── job leases ───────────────────────────────────────────────────────────
  // A runner claims one queued job, holds it under a fenced lease, extends
  // that lease while it works, and reports the outcome once. Claiming,
  // heartbeating and reporting are mutations (approver + CSRF); listing a
  // runner's jobs is a read (viewer).

  router.get("/api/v1/workspaces/:wid/runners/:rid/jobs", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const runnerId = request.params.rid as string;
    if (!runnerById(request.repo, workspaceId, runnerId)) throw notFound("Runner not found");
    try {
      const status = request.query.status ? runnerJobStatusOf(request.query.status) : undefined;
      const jobs = listRunnerJobs(request.repo, workspaceId, runnerId, { status }).map(runnerJobDto);
      return { body: { jobs, count: jobs.length } };
    } catch (error) {
      throw jobApiError(error);
    }
  });

  router.post("/api/v1/workspaces/:wid/runners/:rid/lease", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const runnerId = request.params.rid as string;
    if (!runnerById(request.repo, workspaceId, runnerId)) throw notFound("Runner not found");
    try {
      const result = leaseRunnerJob(request.repo, workspaceId, runnerId, {
        leaseMs: optionalInteger(request.body, "leaseMs") ?? RUNNER_JOB_LEASE_DEFAULT_MS,
        nowIso: request.now().toISOString(),
      });
      if (!result) return { body: { job: null, leaseToken: null } };
      return { body: { job: runnerJobDto(result.job), leaseToken: result.leaseToken } };
    } catch (error) {
      throw jobApiError(error);
    }
  });

  router.post("/api/v1/workspaces/:wid/runners/:rid/jobs/:jid/heartbeat", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const runnerId = request.params.rid as string;
    if (!runnerById(request.repo, workspaceId, runnerId)) throw notFound("Runner not found");
    const leaseToken = requireString(request.body, "leaseToken", { maxLength: MAX_LEASE_TOKEN_LENGTH });
    try {
      const job = heartbeatRunnerJob(request.repo, workspaceId, runnerId, request.params.jid as string, {
        leaseToken,
        extendMs: optionalInteger(request.body, "extendMs"),
        nowIso: request.now().toISOString(),
      });
      return { body: { job: runnerJobDto(job) } };
    } catch (error) {
      throw jobApiError(error);
    }
  });

  router.post("/api/v1/workspaces/:wid/runners/:rid/jobs/:jid/result", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const runnerId = request.params.rid as string;
    if (!runnerById(request.repo, workspaceId, runnerId)) throw notFound("Runner not found");
    const leaseToken = requireString(request.body, "leaseToken", { maxLength: MAX_LEASE_TOKEN_LENGTH });
    const status = jobResultStatusOf(request.body);
    const body = isRecord(request.body) ? request.body : {};
    try {
      const result = recordRunnerJobResult(request.repo, workspaceId, runnerId, request.params.jid as string, {
        leaseToken,
        status,
        result: body.result,
        error: typeof body.error === "string" ? body.error : undefined,
        nowIso: request.now().toISOString(),
      });
      return { body: { job: runnerJobDto(result.job), replayed: result.replayed } };
    } catch (error) {
      throw jobApiError(error);
    }
  });
}
