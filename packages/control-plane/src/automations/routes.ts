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
import { ApiError, badRequest, forbidden, notFound, unauthorized } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole, safeEqualHex } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { avatarById } from "../avatars/store.ts";
import { ROLE_RANK } from "../types.ts";
import { nextRunAt, validateSchedule, type AutomationTriggerType } from "./schedule.ts";
import {
  SchedulerValidationError,
  schedulerSettingsDto,
  schedulerSettingsForWorkspace,
  updateSchedulerSettings,
  validateCapabilities,
  validatePriority,
} from "./scheduler.ts";
import {
  AutomationRunNotFoundError,
  CheckpointConflictError,
  CheckpointTooLargeError,
  LeaseConflictError,
  RUN_CHECKPOINT_MAX_BYTES,
  RUN_LEASE_DEFAULT_MS,
  RUN_LEASE_MAX_MS,
  RUN_LEASE_MIN_MS,
  RunValidationError,
  automationById,
  automationByIdUnscoped,
  automationDto,
  automationRunByIdInWorkspace,
  automationRunDto,
  cancelAutomationRun,
  checkpointAutomationRun,
  claimAutomationRun,
  claimFairAutomationRun,
  completeAutomationRun,
  countAutomations,
  createAutomation,
  createAutomationRun,
  deleteAutomation,
  heartbeatAutomationRun,
  listAutomationRunEvents,
  listAutomationRuns,
  listAutomations,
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
  if (error instanceof RunValidationError) throw badRequest(error.message);
  if (error instanceof SchedulerValidationError) throw badRequest(error.message);
  throw error;
}

function priorityFieldOf(body: unknown): number | undefined {
  if (!isRecord(body) || body.priority === undefined) return undefined;
  try {
    return validatePriority(body.priority);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : String(error));
  }
}

function capabilitiesFieldOf(body: unknown, field: string): string[] | undefined {
  if (!isRecord(body) || body[field] === undefined) return undefined;
  try {
    return validateCapabilities(body[field], field);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : String(error));
  }
}

function runnerIdFieldOf(body: unknown): string | undefined {
  if (!isRecord(body) || body.runnerId === undefined) return undefined;
  const value = body.runnerId;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest('Field "runnerId" must be a non-empty string');
  }
  const trimmed = value.trim();
  if (trimmed.length > 120) throw badRequest('Field "runnerId" exceeds 120 characters');
  return trimmed;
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
    const priority = priorityFieldOf(request.body);
    const requiredCapabilities = capabilitiesFieldOf(request.body, "requiredCapabilities");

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
      ...(priority !== undefined ? { priority } : {}),
      ...(requiredCapabilities !== undefined ? { requiredCapabilities } : {}),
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
    const now = request.now();
    const patch: {
      name?: string;
      prompt?: string;
      enabled?: number;
      schedule?: string | null;
      nextRunAt?: string | null;
      avatarId?: string | null;
      priority?: number;
      requiredCapabilities?: string[];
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
    const priority = priorityFieldOf(body);
    if (priority !== undefined) patch.priority = priority;
    const requiredCapabilities = capabilitiesFieldOf(body, "requiredCapabilities");
    if (requiredCapabilities !== undefined) patch.requiredCapabilities = requiredCapabilities;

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
    const priorityOverride = priorityFieldOf(request.body);
    const capabilitiesOverride = capabilitiesFieldOf(request.body, "requiredCapabilities");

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
        priority: priorityOverride ?? automation.priority,
        requiredCapabilities: capabilitiesOverride ?? automation.requiredCapabilities,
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
      priority: automation.priority,
      requiredCapabilities: automation.requiredCapabilities,
      createdAt: request.now().toISOString(),
    });
    return { status: 202, body: { run: automationRunDto(run) } };
  });

  // ── scheduler settings and cancellation ──────────────────────────────────

  router.get("/api/v1/workspaces/:wid/scheduler", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const settings = durable(() => schedulerSettingsForWorkspace(request.repo, workspaceId));
    return { body: { settings: schedulerSettingsDto(settings) } };
  });

  router.put("/api/v1/workspaces/:wid/scheduler", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const body = isRecord(request.body) ? request.body : {};
    const settings = durable(() =>
      updateSchedulerSettings(request.repo, workspaceId, {
        ...(body.weight !== undefined ? { weight: body.weight as number } : {}),
        ...(body.maxConcurrentRuns !== undefined ? { maxConcurrentRuns: body.maxConcurrentRuns as number } : {}),
        nowIso: request.now().toISOString(),
      }),
    );
    return { body: { settings: schedulerSettingsDto(settings) } };
  });

  // ── durable runs: claim, heartbeat, checkpoint, complete, events ─────────

  // Cross-workspace fair claim: a session may claim across workspaces where it
  // holds approver+, while a workspace-bound token sees only its own workspace.
  router.post("/api/v1/automation-runs/claim", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    let workspaceIds: string[];
    if (identity.kind === "token") {
      if (!identity.workspaceId || !identity.role || ROLE_RANK[identity.role] < ROLE_RANK.approver) {
        throw forbidden("Requires role approver or higher");
      }
      workspaceIds = [identity.workspaceId];
    } else {
      workspaceIds = request.repo
        .listWorkspacesForUser(identity.userId)
        .filter((workspace) => ROLE_RANK[workspace.role] >= ROLE_RANK.approver)
        .map((workspace) => workspace.id);
    }
    const owner = requireString(request.body, "owner", { maxLength: 120 });
    const leaseMs = leaseDurationOf(request.body, "leaseMs");
    const capabilities = capabilitiesFieldOf(request.body, "capabilities");
    const runnerId = runnerIdFieldOf(request.body);
    const result = durable(() =>
      claimFairAutomationRun(request.repo, workspaceIds, {
        owner,
        leaseMs,
        nowIso: request.now().toISOString(),
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...(runnerId !== undefined ? { runnerId } : {}),
      }),
    );
    if (!result) return { body: { run: null } };
    return { body: { run: automationRunDto(result.run), leaseToken: result.leaseToken } };
  });

  router.post("/api/v1/workspaces/:wid/automation-runs/claim", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const owner = requireString(request.body, "owner", { maxLength: 120 });
    const leaseMs = leaseDurationOf(request.body, "leaseMs");
    const capabilities = capabilitiesFieldOf(request.body, "capabilities");
    const runnerId = runnerIdFieldOf(request.body);
    const result = durable(() =>
      claimAutomationRun(request.repo, workspaceId, {
        owner,
        leaseMs,
        nowIso: request.now().toISOString(),
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...(runnerId !== undefined ? { runnerId } : {}),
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

  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/cancel", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const { run } = durable(() =>
      cancelAutomationRun(request.repo, workspaceId, request.params.rid as string, request.now().toISOString()),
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
}
