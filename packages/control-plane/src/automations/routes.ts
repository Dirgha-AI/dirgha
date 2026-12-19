/**
 * Workspace automations: a saved prompt plus a schedule, and the queued runs
 * it produces.
 *
 * The workspace routes mirror the Issues slice in `state/routes.ts`: any
 * member may read, only approver-and-up may mutate, and cookie callers must
 * echo the CSRF token. The hook route is the one unauthenticated entry: the
 * automation id names the row and the per-automation token proves the caller,
 * compared in constant time against the stored SHA-256.
 */

import type { AppContext } from "../http/context.ts";
import type { Repository } from "../db/repository.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest, notFound, unauthorized } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole, safeEqualHex } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { avatarById } from "../avatars/store.ts";
import {
  nextRunAt,
  validateCatchUpPolicy,
  validateSchedule,
  type AutomationTriggerType,
  type CatchUpPolicy,
} from "./schedule.ts";
import {
  AutomationRunNotFoundError,
  CheckpointConflictError,
  CheckpointTooLargeError,
  LeaseConflictError,
  RUN_CHECKPOINT_MAX_BYTES,
  RUN_LEASE_DEFAULT_MS,
  RUN_LEASE_MAX_MS,
  RUN_LEASE_MIN_MS,
  RUN_MAX_RUNTIME_MAX_MS,
  RUN_MAX_RUNTIME_MIN_MS,
  RunValidationError,
  TIMER_IDEMPOTENCY_MAX_LENGTH,
  TimerConflictError,
  automationById,
  automationByIdUnscoped,
  automationDto,
  automationRunByIdInWorkspace,
  automationRunDto,
  automationTimerDto,
  cancelAutomationTimer,
  checkpointAutomationRun,
  claimAutomationRun,
  completeAutomationRun,
  countAutomations,
  createAutomation,
  createAutomationRun,
  createAutomationTimer,
  deleteAutomation,
  fireAutomationTimer,
  fireDueTimers,
  heartbeatAutomationRun,
  listAutomationRunEvents,
  listAutomationRuns,
  listAutomations,
  listAutomationTimers,
  updateAutomation,
} from "./store.ts";

const TRIGGER_TYPES = ["interval", "cron", "webhook"] as const;
const MAX_AUTOMATIONS_PER_WORKSPACE = 200;
const MAX_TIMEZONE_LENGTH = 100;

function triggerTypeOf(body: unknown): AutomationTriggerType {
  const value = requireString(body, "triggerType", { maxLength: 20 });
  if (!(TRIGGER_TYPES as readonly string[]).includes(value)) {
    throw badRequest(`Field "triggerType" must be one of ${TRIGGER_TYPES.join(", ")}`);
  }
  return value as AutomationTriggerType;
}

/** Validate a schedule against its trigger and normalise it for storage. */
function scheduleOf(body: unknown, triggerType: AutomationTriggerType, required: boolean): string | null {
  const schedule = optionalString(body, "schedule");
  if (triggerType === "webhook") {
    if (schedule !== undefined) throw badRequest('Automations with trigger "webhook" do not have a schedule');
    return null;
  }
  if (!schedule) {
    if (required) throw badRequest(`Field "schedule" is required for ${triggerType} triggers`);
    return null;
  }
  try {
    validateSchedule(triggerType, schedule);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : String(error));
  }
  return schedule;
}

/**
 * Resolve an optional `avatarId` field: undefined keeps the binding as it is,
 * null clears it, and a string must name an Avatar in this workspace.
 */
function avatarIdOf(body: unknown, repo: Repository, workspaceId: string): string | null | undefined {
  if (!isRecord(body) || body.avatarId === undefined) return undefined;
  const value = body.avatarId;
  if (value === null) return null;
  const avatarId = typeof value === "string" ? value.trim() : "";
  if (!avatarId || !avatarById(repo, workspaceId, avatarId)) {
    throw badRequest('Field "avatarId" must reference an Avatar in this workspace');
  }
  return avatarId;
}

function leaseDurationOf(body: unknown, field: string): number {
  if (!isRecord(body) || body[field] === undefined) return RUN_LEASE_DEFAULT_MS;
  const value = body[field];
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < RUN_LEASE_MIN_MS ||
    value > RUN_LEASE_MAX_MS
  ) {
    throw badRequest(`Field "${field}" must be an integer between ${RUN_LEASE_MIN_MS} and ${RUN_LEASE_MAX_MS}`);
  }
  return value;
}

function catchUpPolicyOf(body: unknown): CatchUpPolicy | undefined {
  if (!isRecord(body) || body.catchUpPolicy === undefined) return undefined;
  try {
    return validateCatchUpPolicy(body.catchUpPolicy);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : String(error));
  }
}

function maxRuntimeOf(body: unknown): number | undefined {
  if (!isRecord(body) || body.maxRuntimeMs === undefined) return undefined;
  const value = body.maxRuntimeMs;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < RUN_MAX_RUNTIME_MIN_MS ||
    value > RUN_MAX_RUNTIME_MAX_MS
  ) {
    throw badRequest(
      `Field "maxRuntimeMs" must be an integer between ${RUN_MAX_RUNTIME_MIN_MS} and ${RUN_MAX_RUNTIME_MAX_MS}`,
    );
  }
  return value;
}

function timerFireAtOf(body: unknown): string {
  const fireAt = requireString(body, "fireAt", { maxLength: 64 });
  if (!Number.isFinite(Date.parse(fireAt))) throw badRequest('Field "fireAt" must be an ISO date-time');
  return new Date(Date.parse(fireAt)).toISOString();
}

function checkpointStateOf(body: unknown): unknown {
  if (!isRecord(body) || !("state" in body)) throw badRequest('Field "state" is required');
  const state = body.state;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(state);
  } catch {
    throw badRequest('Field "state" must be JSON-serializable');
  }
  if (serialized === undefined) throw badRequest('Field "state" must be JSON-serializable');
  if (Buffer.byteLength(serialized, "utf8") > RUN_CHECKPOINT_MAX_BYTES) {
    throw new ApiError(400, "checkpoint_too_large", `Checkpoint state exceeds ${RUN_CHECKPOINT_MAX_BYTES} bytes`);
  }
  return state;
}

function mapDurableError(error: unknown): never {
  if (error instanceof AutomationRunNotFoundError) throw notFound("Automation run not found");
  if (error instanceof LeaseConflictError) throw new ApiError(409, "lease_conflict", error.message);
  if (error instanceof CheckpointConflictError) throw new ApiError(409, "checkpoint_conflict", error.message);
  if (error instanceof CheckpointTooLargeError) throw new ApiError(400, "checkpoint_too_large", error.message);
  if (error instanceof TimerConflictError) throw new ApiError(409, "timer_conflict", error.message);
  if (error instanceof RunValidationError) throw badRequest(error.message);
  throw error;
}

function durable<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    mapDurableError(error);
  }
}

export function registerAutomationRoutes(router: Router, _ctx: AppContext): void {
  router.get("/api/v1/workspaces/:wid/automations", async (request) => {
    const identity = requireIdentity(request);
    requireWorkspaceRole(request, identity, request.params.wid as string, "viewer");
    const automations = listAutomations(request.repo, request.params.wid as string).map(automationDto);
    return { body: { automations } };
  });

  router.post("/api/v1/workspaces/:wid/automations", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");

    const name = requireString(request.body, "name", { maxLength: 200 });
    const prompt = requireString(request.body, "prompt", { maxLength: 8000 });
    const triggerType = triggerTypeOf(request.body);
    const schedule = scheduleOf(request.body, triggerType, true);
    const timezone = optionalString(request.body, "timezone")?.slice(0, MAX_TIMEZONE_LENGTH) ?? null;
    const avatarId = avatarIdOf(request.body, request.repo, workspaceId);
    const catchUpPolicy = catchUpPolicyOf(request.body);

    if (countAutomations(request.repo, workspaceId) >= MAX_AUTOMATIONS_PER_WORKSPACE) {
      throw badRequest(`A workspace can have at most ${MAX_AUTOMATIONS_PER_WORKSPACE} automations`);
    }

    const now = request.now();
    const nowIso = now.toISOString();
    // The plaintext token exists only in this response; the row keeps its hash.
    const hookToken = triggerType === "webhook" ? randomToken(32) : null;
    const row = createAutomation(request.repo, {
      id: newId("auto"),
      workspaceId,
      name,
      prompt,
      triggerType,
      schedule,
      timezone,
      hookTokenHash: hookToken ? sha256Hex(hookToken) : null,
      avatarId: avatarId ?? null,
      ...(catchUpPolicy !== undefined ? { catchUpPolicy } : {}),
      createdBy: identity.userId,
      createdAt: nowIso,
      nextRunAt: nextRunAt(triggerType, schedule, now)?.toISOString() ?? null,
    });
    return {
      status: 201,
      body: hookToken ? { automation: automationDto(row), hookToken } : { automation: automationDto(row) },
    };
  });

  router.get("/api/v1/workspaces/:wid/automations/:aid", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const row = automationById(request.repo, workspaceId, request.params.aid as string);
    if (!row) throw notFound("Automation not found");
    const runs = listAutomationRuns(request.repo, row.id).map(automationRunDto);
    return { body: { automation: automationDto(row), runs } };
  });

  router.patch("/api/v1/workspaces/:wid/automations/:aid", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const existing = automationById(request.repo, workspaceId, request.params.aid as string);
    if (!existing) throw notFound("Automation not found");

    const body = isRecord(request.body) ? request.body : {};
    const avatarId = avatarIdOf(body, request.repo, workspaceId);
    const catchUpPolicy = catchUpPolicyOf(body);
    const now = request.now();
    const patch: {
      name?: string;
      prompt?: string;
      enabled?: number;
      schedule?: string | null;
      nextRunAt?: string | null;
      avatarId?: string | null;
      catchUpPolicy?: CatchUpPolicy;
      updatedAt: string;
    } = { updatedAt: now.toISOString() };

    if (body.name !== undefined) patch.name = requireString(body, "name", { maxLength: 200 });
    if (body.prompt !== undefined) patch.prompt = requireString(body, "prompt", { maxLength: 8000 });
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") throw badRequest('Field "enabled" must be a boolean');
      patch.enabled = body.enabled ? 1 : 0;
    }
    if (body.schedule !== undefined) {
      if (existing.triggerType === "webhook") {
        throw badRequest('Automations with trigger "webhook" do not have a schedule');
      }
      const schedule = optionalString(body, "schedule");
      if (!schedule) throw badRequest('Field "schedule" must be a non-empty string');
      try {
        validateSchedule(existing.triggerType, schedule);
      } catch (error) {
        throw badRequest(error instanceof Error ? error.message : String(error));
      }
      patch.schedule = schedule;
    }

    // A disabled automation has no next run; a schedule change moves it.
    if (patch.enabled !== undefined || patch.schedule !== undefined) {
      const enabled = patch.enabled ?? existing.enabled;
      const schedule = patch.schedule === undefined ? existing.schedule : patch.schedule;
      patch.nextRunAt = enabled === 1 ? nextRunAt(existing.triggerType, schedule, now)?.toISOString() ?? null : null;
    }

    if (avatarId !== undefined) patch.avatarId = avatarId;
    if (catchUpPolicy !== undefined) patch.catchUpPolicy = catchUpPolicy;

    const row = updateAutomation(request.repo, workspaceId, existing.id, patch);
    if (!row) throw notFound("Automation not found");
    return { body: { automation: automationDto(row) } };
  });

  router.delete("/api/v1/workspaces/:wid/automations/:aid", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    if (!deleteAutomation(request.repo, workspaceId, request.params.aid as string)) {
      throw notFound("Automation not found");
    }
    return { status: 204 };
  });

  router.post("/api/v1/workspaces/:wid/automations/:aid/run", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const automation = automationById(request.repo, workspaceId, request.params.aid as string);
    if (!automation) throw notFound("Automation not found");

    const nowIso = request.now().toISOString();
    const run = request.repo.transaction(() => {
      // Queue the durable run-log row through the existing helper, then clear
      // the completion stamp it defaults to: a queued run has not finished.
      const agentRun = request.repo.createRun({
        id: newId("run"),
        workspaceId,
        agentId: "automation",
        threadId: automation.id,
        goal: automation.prompt,
        status: "queued",
        createdAt: nowIso,
      });
      request.repo.db.prepare("UPDATE agent_runs SET completed_at = NULL WHERE id = ?").run(agentRun.id);
      return createAutomationRun(request.repo, {
        id: newId("arun"),
        automationId: automation.id,
        workspaceId,
        status: "queued",
        trigger: "manual",
        runId: agentRun.id,
        createdAt: nowIso,
      });
    });
    return { status: 202, body: { run: automationRunDto(run) } };
  });

  router.get("/api/v1/workspaces/:wid/automations/:aid/runs", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const automation = automationById(request.repo, workspaceId, request.params.aid as string);
    if (!automation) throw notFound("Automation not found");
    const runs = listAutomationRuns(request.repo, automation.id).map(automationRunDto);
    return { body: { runs } };
  });

  // Unauthenticated by design: the token is the credential. An unknown id and
  // a non-webhook automation are both 404; a known webhook with the wrong
  // token is 401. The comparison is constant-time over the SHA-256 digests.
  router.post("/api/v1/automations/:aid/hook", async (request) => {
    const automation = automationByIdUnscoped(request.repo, request.params.aid as string);
    if (!automation || automation.triggerType !== "webhook") throw notFound("Automation not found");
    const header = request.req.headers["x-dirgha-hook-token"];
    const token = typeof header === "string" ? header.trim() : "";
    if (!token || !automation.hookTokenHash || !safeEqualHex(sha256Hex(token), automation.hookTokenHash)) {
      throw unauthorized("Invalid hook token");
    }
    const run = createAutomationRun(request.repo, {
      id: newId("arun"),
      automationId: automation.id,
      workspaceId: automation.workspaceId,
      status: "queued",
      trigger: "webhook",
      runId: null,
      createdAt: request.now().toISOString(),
    });
    return { status: 202, body: { run: automationRunDto(run) } };
  });

  // ── durable runs: claim, heartbeat, checkpoint, complete, events ─────────

  router.post("/api/v1/workspaces/:wid/automation-runs/claim", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const owner = requireString(request.body, "owner", { maxLength: 120 });
    const leaseMs = leaseDurationOf(request.body, "leaseMs");
    const maxRuntimeMs = maxRuntimeOf(request.body);
    const result = durable(() =>
      claimAutomationRun(request.repo, workspaceId, {
        owner,
        leaseMs,
        ...(maxRuntimeMs !== undefined ? { maxRuntimeMs } : {}),
        nowIso: request.now().toISOString(),
      }),
    );
    if (!result) return { body: { run: null } };
    return { body: { run: automationRunDto(result.run), leaseToken: result.leaseToken } };
  });

  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/heartbeat", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const leaseToken = requireString(request.body, "leaseToken", { maxLength: 512 });
    const extendMs = leaseDurationOf(request.body, "extendMs");
    const { run } = durable(() =>
      heartbeatAutomationRun(request.repo, workspaceId, request.params.rid as string, {
        leaseToken,
        extendMs,
        nowIso: request.now().toISOString(),
      }),
    );
    return { body: { run: automationRunDto(run) } };
  });

  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/checkpoint", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const leaseToken = requireString(request.body, "leaseToken", { maxLength: 512 });
    const record = isRecord(request.body) ? request.body : {};
    const seq = record.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1 || seq > 1_000_000) {
      throw badRequest('Field "seq" must be an integer between 1 and 1000000');
    }
    const state = checkpointStateOf(request.body);
    const { run } = durable(() =>
      checkpointAutomationRun(request.repo, workspaceId, request.params.rid as string, {
        leaseToken,
        seq,
        state,
        nowIso: request.now().toISOString(),
      }),
    );
    return { body: { run: automationRunDto(run) } };
  });

  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/complete", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const leaseToken = requireString(request.body, "leaseToken", { maxLength: 512 });
    const record = isRecord(request.body) ? request.body : {};
    const status = record.status;
    if (status !== "succeeded" && status !== "failed") {
      throw badRequest('Field "status" must be "succeeded" or "failed"');
    }
    if (record.error !== undefined && typeof record.error !== "string") {
      throw badRequest('Field "error" must be a string');
    }
    if (record.errorClass !== undefined && typeof record.errorClass !== "string") {
      throw badRequest('Field "errorClass" must be a string');
    }
    if (record.retryable !== undefined && typeof record.retryable !== "boolean") {
      throw badRequest('Field "retryable" must be a boolean');
    }
    let retryAfterMs: number | undefined;
    if (record.retryAfterMs !== undefined) {
      const value = record.retryAfterMs;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw badRequest('Field "retryAfterMs" must be a non-negative number');
      }
      retryAfterMs = value;
    }
    const { run } = durable(() =>
      completeAutomationRun(request.repo, workspaceId, request.params.rid as string, {
        leaseToken,
        status,
        error: record.error as string | undefined,
        errorClass: record.errorClass as string | undefined,
        retryable: record.retryable as boolean | undefined,
        retryAfterMs,
        nowIso: request.now().toISOString(),
      }),
    );
    return { body: { run: automationRunDto(run) } };
  });

  router.get("/api/v1/workspaces/:wid/automation-runs/:rid/events", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const run = automationRunByIdInWorkspace(request.repo, workspaceId, request.params.rid as string);
    if (!run) throw notFound("Automation run not found");
    const events = listAutomationRunEvents(request.repo, workspaceId, run.id);
    return { body: { run: automationRunDto(run), events } };
  });

  // ── durable timers: set, cancel, fire ────────────────────────────────────

  router.get("/api/v1/workspaces/:wid/automation-timers", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const automationId = request.query.automationId;
    const timers = listAutomationTimers(
      request.repo,
      workspaceId,
      automationId ? { automationId } : {},
    ).map(automationTimerDto);
    return { body: { timers } };
  });

  router.post("/api/v1/workspaces/:wid/automation-timers", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const automationId = requireString(request.body, "automationId", { maxLength: 120 });
    const automation = automationById(request.repo, workspaceId, automationId);
    if (!automation) throw notFound("Automation not found");
    const fireAt = timerFireAtOf(request.body);
    const record = isRecord(request.body) ? request.body : {};
    if (
      record.idempotencyKey !== undefined &&
      record.idempotencyKey !== null &&
      (typeof record.idempotencyKey !== "string" ||
        record.idempotencyKey.trim().length > TIMER_IDEMPOTENCY_MAX_LENGTH)
    ) {
      throw badRequest(
        `Field "idempotencyKey" must be a string up to ${TIMER_IDEMPOTENCY_MAX_LENGTH} characters`,
      );
    }
    const idempotencyKey =
      typeof record.idempotencyKey === "string" ? record.idempotencyKey.trim() : null;
    const result = durable(() =>
      createAutomationTimer(request.repo, {
        id: newId("atmr"),
        workspaceId,
        automationId: automation.id,
        fireAt,
        payload: record.payload,
        idempotencyKey,
        createdBy: identity.userId,
        nowIso: request.now().toISOString(),
      }),
    );
    return {
      status: result.created ? 201 : 200,
      body: { timer: automationTimerDto(result.timer), created: result.created },
    };
  });

  router.post("/api/v1/workspaces/:wid/automation-timers/fire", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const result = durable(() => fireDueTimers(request.repo, request.now().toISOString(), workspaceId));
    return {
      body: { fired: result.fired, timers: result.timers.map(automationTimerDto) },
    };
  });

  router.post("/api/v1/workspaces/:wid/automation-timers/:tid/cancel", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const timer = durable(() =>
      cancelAutomationTimer(
        request.repo,
        workspaceId,
        request.params.tid as string,
        request.now().toISOString(),
      ),
    );
    if (!timer) throw notFound("Automation timer not found");
    return { body: { timer: automationTimerDto(timer) } };
  });

  router.post("/api/v1/workspaces/:wid/automation-timers/:tid/fire", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const timer = durable(() =>
      fireAutomationTimer(
        request.repo,
        workspaceId,
        request.params.tid as string,
        request.now().toISOString(),
      ),
    );
    if (!timer) throw notFound("Automation timer not found");
    return { body: { timer: automationTimerDto(timer) } };
  });
}
