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

import type { AppContext, RequestContext } from "../http/context.ts";
import type { Repository } from "../db/repository.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole, safeEqualHex } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { decryptSecret, encryptSecret, newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { avatarById } from "../avatars/store.ts";
import { publishWorkspaceEvent } from "../shared-projects/events.ts";
import { ROLE_RANK } from "../types.ts";
import { commitRelayLegSpendForRun, releaseRelayLegSpendForRun } from "../avatars/relay-store.ts";
import { nextRunAt, validateCatchUpPolicy, validateSchedule, type AutomationTriggerType, type CatchUpPolicy } from "./schedule.ts";
import {
  EventError,
  INTERNAL_EVENT_TYPES,
  normalizeProviderEvent,
  verifyProviderWebhook,
} from "../../../integrations/src/events.mjs";
import {
  EVENT_PROVIDER_IDS,
  attachDeliveryRun,
  createEventTrigger,
  deleteEventTrigger,
  eventTriggerByAutomationProvider,
  eventTriggerById,
  eventTriggerByIdUnscoped,
  eventTriggerDto,
  listEventTriggers,
  recordEventDelivery,
  updateEventTriggerSecret,
  type EventProviderId,
} from "./event-triggers.ts";
import {
  SchedulerValidationError,
  schedulerSettingsDto,
  schedulerSettingsForWorkspace,
  updateSchedulerSettings,
  validateCapabilities,
  validatePriority,
} from "./scheduler.ts";
import {
  IdempotencyInProgressError,
  IdempotencyValidationError,
  OutboxLeaseConflictError,
  OutboxNotFoundError,
  OutboxValidationError,
  outboxDto,
  runIdempotentSync,
  validateIdempotencyKey,
} from "./outbox.ts";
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
  RUN_WAIT_MAX_MS,
  RUN_WAIT_MIN_MS,
  RunConflictError,
  RunValidationError,
  TIMER_IDEMPOTENCY_MAX_LENGTH,
  TimerConflictError,
  appendRunEvent,
  SignalConflictError,
  WaitNotFoundError,
  WaitResolvedError,
  automationById,
  automationByIdUnscoped,
  automationDto,
  automationRunByIdInWorkspace,
  automationRunDto,
  automationRunSignalDto,
  automationRunWaitDto,
  automationTimerDto,
  cancelAutomationRun,
  cancelAutomationTimer,
  checkpointAutomationRun,
  claimAutomationRun,
  claimFairAutomationRun,
  completeAutomationRun,
  countAutomations,
  createAutomationRunWait,
  createAutomationTimer,
  deliverAutomationRunSignal,
  createAutomation,
  createAutomationRun,
  deleteAutomation,
  enqueueAutomationRunSideEffect,
  fireAutomationTimer,
  fireDueTimers,
  heartbeatAutomationRun,
  listAutomationRunEvents,
  listAutomationRunSignals,
  listAutomationRunWaits,
  listAutomationRuns,
  listAutomationTimers,
  listAutomations,
  recordAutomationRunStep,
  updateAutomation,
} from "./store.ts";
import { enforceAutomationRunQuota } from "../workspaces/quotas.ts";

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

function eventProviderOf(body: unknown): EventProviderId {
  const provider = requireString(body, "provider", { maxLength: 40 });
  if (!(EVENT_PROVIDER_IDS as readonly string[]).includes(provider)) {
    throw badRequest(`Field "provider" must be one of ${EVENT_PROVIDER_IDS.join(", ")}`);
  }
  return provider as EventProviderId;
}

function eventTypesOf(body: unknown): string[] {
  if (!isRecord(body) || body.eventTypes === undefined) return [];
  const value = body.eventTypes;
  if (!Array.isArray(value)) throw badRequest('Field "eventTypes" must be an array of internal event types');
  const allowed = INTERNAL_EVENT_TYPES as readonly string[];
  for (const item of value) {
    if (typeof item !== "string" || !allowed.includes(item)) {
      throw badRequest(`Field "eventTypes" contains unsupported event type: ${String(item)}`);
    }
  }
  return [...new Set(value as string[])];
}

function requireMasterKey(request: { config: { masterKey: string | null } }): string {
  if (!request.config.masterKey) {
    throw new ApiError(503, "master_key_unconfigured", "DIRGHA_MASTER_KEY is required to store webhook signing secrets");
  }
  return request.config.masterKey;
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

/**
 * Read and validate an optional `Idempotency-Key` header. The raw key never
 * leaves this function; callers store only its workspace-scoped SHA-256.
 */
function idempotencyKeyOf(request: RequestContext): string | null {
  const raw = request.req.headers["idempotency-key"];
  if (raw === undefined) return null;
  if (typeof raw !== "string") throw badRequest('Header "Idempotency-Key" must be sent once');
  const value = raw.trim();
  try {
    validateIdempotencyKey(value);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : String(error));
  }
  return value;
}

function mapDurableError(error: unknown): never {
  if (error instanceof AutomationRunNotFoundError) throw notFound("Automation run not found");
  if (error instanceof LeaseConflictError) throw new ApiError(409, "lease_conflict", error.message);
  if (error instanceof CheckpointConflictError) throw new ApiError(409, "checkpoint_conflict", error.message);
  if (error instanceof CheckpointTooLargeError) throw new ApiError(400, "checkpoint_too_large", error.message);
  if (error instanceof TimerConflictError) throw new ApiError(409, "timer_conflict", error.message);
  if (error instanceof WaitNotFoundError) throw new ApiError(404, "wait_not_found", error.message);
  if (error instanceof WaitResolvedError) {
    throw new ApiError(409, "wait_resolved", error.message, { status: error.waitStatus });
  }
  if (error instanceof SignalConflictError) throw new ApiError(409, "signal_conflict", error.message);
  if (error instanceof RunConflictError) throw new ApiError(409, "run_conflict", error.message);
  if (error instanceof IdempotencyInProgressError) {
    throw new ApiError(409, "idempotency_in_progress", error.message);
  }
  if (error instanceof IdempotencyValidationError) throw badRequest(error.message);
  if (error instanceof OutboxLeaseConflictError) throw new ApiError(409, "lease_conflict", error.message);
  if (error instanceof OutboxNotFoundError) throw notFound("Outbox item not found");
  if (error instanceof OutboxValidationError) throw badRequest(error.message);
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
    throw badRequest(`Field "maxRuntimeMs" must be an integer between ${RUN_MAX_RUNTIME_MIN_MS} and ${RUN_MAX_RUNTIME_MAX_MS}`);
  }
  return value;
}

function timerFireAtOf(body: unknown): string {
  const fireAt = requireString(body, "fireAt", { maxLength: 64 });
  if (!Number.isFinite(Date.parse(fireAt))) throw badRequest('Field "fireAt" must be an ISO date-time');
  return new Date(Date.parse(fireAt)).toISOString();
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
      ...(catchUpPolicy !== undefined ? { catchUpPolicy } : {}),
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
      catchUpPolicy?: CatchUpPolicy;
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
    const catchUpPolicy = catchUpPolicyOf(body);
    if (catchUpPolicy !== undefined) patch.catchUpPolicy = catchUpPolicy;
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
    const idempotencyKey = idempotencyKeyOf(request);
    const createRows = () => {
      // Admitted by the plan's run allowance before any row is written; an
      // over-limit workspace gets 429 plan_quota_exceeded and nothing queued.
      enforceAutomationRunQuota(request.repo, workspaceId, nowIso);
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
    };

    if (!idempotencyKey) {
      const run = request.repo.transaction(createRows);
      const dto = automationRunDto(run);
      publishWorkspaceEvent(request, "run.updated", workspaceId, dto);
      return { status: 202, body: { run: dto } };
    }

    const result = durable(() =>
      runIdempotentSync(request.repo, {
        workspaceId,
        scope: "automation_run",
        key: idempotencyKey,
        requestFingerprint: sha256Hex(automation.id),
        nowIso,
        work: () => ({ runId: createRows().id }),
      }),
    );
    const run = automationRunByIdInWorkspace(request.repo, workspaceId, result.result.runId);
    if (!run) throw notFound("Automation run not found");
    const dto = automationRunDto(run);
    if (!result.replayed) {
      publishWorkspaceEvent(request, "run.updated", workspaceId, dto);
    }
    return {
      status: result.replayed ? 200 : 202,
      ...(result.replayed ? { headers: { "idempotent-replay": "true" } } : {}),
      body: { run: dto },
    };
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
    const nowIso = request.now().toISOString();
    const idempotencyKey = idempotencyKeyOf(request);
    const createHookRun = () => {
      // The hook is unauthenticated but still spends the workspace's plan
      // allowance: an external sender cannot start more work than the plan
      // admits, and the refusal is a 429 with a reset hint.
      enforceAutomationRunQuota(request.repo, automation.workspaceId, nowIso);
      return createAutomationRun(request.repo, {
        id: newId("arun"),
        automationId: automation.id,
        workspaceId: automation.workspaceId,
        status: "queued",
        trigger: "webhook",
        runId: null,
        priority: automation.priority,
        requiredCapabilities: automation.requiredCapabilities,
        createdAt: nowIso,
      });
    };
    if (!idempotencyKey) {
      const run = createHookRun();
      const dto = automationRunDto(run);
      publishWorkspaceEvent(request, "run.updated", automation.workspaceId, dto);
      return { status: 202, body: { run: dto } };
    }
    const result = durable(() =>
      runIdempotentSync(request.repo, {
        workspaceId: automation.workspaceId,
        scope: "automation_hook_run",
        key: idempotencyKey,
        requestFingerprint: sha256Hex(automation.id),
        nowIso,
        work: () => ({ runId: createHookRun().id }),
      }),
    );
    const run = automationRunByIdInWorkspace(request.repo, automation.workspaceId, result.result.runId);
    if (!run) throw notFound("Automation run not found");
    if (!result.replayed) {
      publishWorkspaceEvent(request, "run.updated", automation.workspaceId, automationRunDto(run));
    }
    return {
      status: result.replayed ? 200 : 202,
      ...(result.replayed ? { headers: { "idempotent-replay": "true" } } : {}),
      body: { run: automationRunDto(run) },
    };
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

  // ── connector event triggers: subscribe a webhook routine to provider events ──

  router.get("/api/v1/workspaces/:wid/automations/:aid/event-triggers", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const automation = automationById(request.repo, workspaceId, request.params.aid as string);
    if (!automation) throw notFound("Automation not found");
    const triggers = listEventTriggers(request.repo, workspaceId, automation.id).map(eventTriggerDto);
    return { body: { triggers } };
  });

  router.post("/api/v1/workspaces/:wid/automations/:aid/event-triggers", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const automation = automationById(request.repo, workspaceId, request.params.aid as string);
    if (!automation) throw notFound("Automation not found");
    if (automation.triggerType !== "webhook") {
      throw badRequest('Event triggers require an automation with triggerType "webhook"');
    }
    const provider = eventProviderOf(request.body);
    const eventTypes = eventTypesOf(request.body);
    if (eventTriggerByAutomationProvider(request.repo, automation.id, provider)) {
      throw conflict(`Automation already has a ${provider} event trigger`);
    }
    const masterKey = requireMasterKey(request);
    const signingSecret = randomToken(32);
    const nowIso = request.now().toISOString();
    const trigger = createEventTrigger(request.repo, {
      id: newId("aevt"),
      automationId: automation.id,
      workspaceId,
      provider,
      eventTypes,
      signingSecretCiphertext: encryptSecret(signingSecret, masterKey),
      signingSecretHash: sha256Hex(signingSecret),
      createdBy: identity.userId,
      createdAt: nowIso,
    });
    return {
      status: 201,
      body: {
        trigger: eventTriggerDto(trigger),
        signingSecret,
        webhookPath: `/api/v1/connectors/${provider}/events/${trigger.id}`,
      },
    };
  });

  router.post("/api/v1/workspaces/:wid/automations/:aid/event-triggers/:tid/rotate-secret", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const automation = automationById(request.repo, workspaceId, request.params.aid as string);
    if (!automation) throw notFound("Automation not found");
    const existing = eventTriggerById(request.repo, workspaceId, automation.id, request.params.tid as string);
    if (!existing) throw notFound("Event trigger not found");
    const masterKey = requireMasterKey(request);
    const signingSecret = randomToken(32);
    const trigger = updateEventTriggerSecret(
      request.repo,
      workspaceId,
      automation.id,
      existing.id,
      encryptSecret(signingSecret, masterKey),
      sha256Hex(signingSecret),
      request.now().toISOString(),
    );
    if (!trigger) throw notFound("Event trigger not found");
    return { body: { trigger: eventTriggerDto(trigger), signingSecret } };
  });

  router.delete("/api/v1/workspaces/:wid/automations/:aid/event-triggers/:tid", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const automation = automationById(request.repo, workspaceId, request.params.aid as string);
    if (!automation) throw notFound("Automation not found");
    if (!deleteEventTrigger(request.repo, workspaceId, automation.id, request.params.tid as string)) {
      throw notFound("Event trigger not found");
    }
    return { status: 204 };
  });

  // Unauthenticated by design: the provider's signature/token is the credential.
  // Unknown provider/trigger is 404; missing or invalid signature is 401. A
  // verified event is normalized to the internal event contract, filtered by
  // the trigger's subscription, deduped per trigger+provider event id, and
  // queued as exactly one run with the normalized event in its journal.
  router.post("/api/v1/connectors/:provider/events/:tid", async (request) => {
    const provider = request.params.provider as string;
    if (!(EVENT_PROVIDER_IDS as readonly string[]).includes(provider)) throw notFound("Connector not found");
    const trigger = eventTriggerByIdUnscoped(request.repo, request.params.tid as string);
    if (!trigger || trigger.provider !== provider) throw notFound("Event trigger not found");
    const automation = automationById(request.repo, trigger.workspaceId, trigger.automationId);
    if (!automation) throw notFound("Automation not found");
    const masterKey = requireMasterKey(request);
    let secret: string;
    try {
      secret = decryptSecret(trigger.signingSecretCiphertext, masterKey);
    } catch {
      throw new ApiError(503, "secret_unavailable", "webhook signing secret could not be decrypted");
    }
    const rawBody = typeof request.rawBody === "string"
      ? request.rawBody
      : JSON.stringify(request.body ?? {});
    const verdict = verifyProviderWebhook({
      providerId: provider,
      headers: request.req.headers,
      rawBody,
      secret,
    });
    if (!verdict.ok) {
      const status = verdict.code === "SIGNATURE_MISSING" || verdict.code === "SIGNATURE_INVALID" ? 401 : 503;
      throw new ApiError(status, verdict.code.toLowerCase(), verdict.reason ?? "webhook verification failed");
    }
    let event: ReturnType<typeof normalizeProviderEvent>;
    try {
      event = normalizeProviderEvent({ providerId: provider, headers: request.req.headers, rawBody });
    } catch (error) {
      if (error instanceof EventError) throw new ApiError(400, error.code.toLowerCase(), error.message);
      throw error;
    }
    if (trigger.enabled !== 1 || automation.enabled !== 1) {
      return { status: 202, body: { ok: true, status: "ignored", reason: "disabled", eventType: event.type } };
    }
    if (trigger.eventTypes.length > 0 && !trigger.eventTypes.includes(event.type)) {
      return {
        status: 202,
        body: { ok: true, status: "ignored", reason: "event_not_subscribed", eventType: event.type },
      };
    }
    const nowIso = request.now().toISOString();
    const outcome = request.repo.transaction(() => {
      enforceAutomationRunQuota(request.repo, trigger.workspaceId, nowIso);
      const inserted = recordEventDelivery(request.repo, {
        id: newId("aed"),
        triggerId: trigger.id,
        workspaceId: trigger.workspaceId,
        provider: trigger.provider,
        providerEventId: event.dedupeKey,
        internalEventType: event.type,
        payloadDigest: event.payloadDigest,
        receivedAt: nowIso,
      });
      if (!inserted) return { duplicate: true, run: null };
      const run = createAutomationRun(request.repo, {
        id: newId("arun"),
        automationId: automation.id,
        workspaceId: trigger.workspaceId,
        status: "queued",
        trigger: "webhook",
        runId: null,
        createdAt: nowIso,
      });
      attachDeliveryRun(request.repo, trigger.id, event.dedupeKey, run.id);
      appendRunEvent(
        request.repo,
        run.id,
        trigger.workspaceId,
        "event.received",
        {
          provider: event.provider,
          type: event.type,
          action: event.action,
          dedupeKey: event.dedupeKey,
          occurredAt: event.occurredAt,
          resource: event.resource,
          actor: event.actor,
          summary: event.summary,
          payloadDigest: event.payloadDigest,
        },
        nowIso,
      );
      request.repo.db
        .prepare("UPDATE automations SET last_run_at = ? WHERE id = ?")
        .run(nowIso, automation.id);
      return { duplicate: false, run };
    });
    if (outcome.duplicate || !outcome.run) {
      return { status: 200, body: { ok: true, status: "duplicate", event, run: null } };
    }
    request.events.publish({
      id: newId("evt"),
      workspaceId: trigger.workspaceId,
      type: "automation.event.triggered",
      payload: {
        automationId: automation.id,
        avatarId: automation.avatarId,
        triggerId: trigger.id,
        runId: outcome.run.id,
        event,
      },
      createdAt: nowIso,
    });
    return {
      status: 202,
      body: { ok: true, status: "accepted", event, run: automationRunDto(outcome.run) },
    };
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
    const maxRuntimeMs = maxRuntimeOf(request.body);
    const capabilities = capabilitiesFieldOf(request.body, "capabilities");
    const runnerId = runnerIdFieldOf(request.body);
    const result = durable(() =>
      claimAutomationRun(request.repo, workspaceId, {
        owner,
        leaseMs,
        nowIso: request.now().toISOString(),
        ...(maxRuntimeMs !== undefined ? { maxRuntimeMs } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...(runnerId !== undefined ? { runnerId } : {}),
      }),
    );
    if (!result) return { body: { run: null } };
    const dto = automationRunDto(result.run);
    publishWorkspaceEvent(request, "run.updated", workspaceId, dto);
    return { body: { run: dto, leaseToken: result.leaseToken } };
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
    const nowIso = request.now().toISOString();
    const { run } = durable(() =>
      completeAutomationRun(request.repo, workspaceId, request.params.rid as string, {
        leaseToken,
        status,
        error: record.error as string | undefined,
        errorClass: record.errorClass as string | undefined,
        retryable: record.retryable as boolean | undefined,
        retryAfterMs,
        nowIso,
      }),
    );
    if (run.relayLegId) {
      if (run.status === "succeeded") {
        commitRelayLegSpendForRun(request.repo, request.config, workspaceId, run.relayLegId, nowIso);
      } else if (run.status === "failed") {
        releaseRelayLegSpendForRun(
          request.repo,
          request.config,
          workspaceId,
          run.relayLegId,
          "relay_leg_failed",
          nowIso,
        );
      }
    }
    const dto = automationRunDto(run);
    publishWorkspaceEvent(request, "run.updated", workspaceId, dto);
    return { body: { run: dto } };
  });

  // Idempotent step memoization: a duplicate Idempotency-Key returns the prior
  // result without appending a second `step` event.
  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/steps", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const leaseToken = requireString(request.body, "leaseToken", { maxLength: 512 });
    const idempotencyKey = idempotencyKeyOf(request);
    if (!idempotencyKey) throw badRequest('Header "Idempotency-Key" is required');
    const body = request.body;
    if (!isRecord(body) || !("result" in body)) {
      throw badRequest('Field "result" is required');
    }
    const stepResult = body.result;
    const outcome = durable(() =>
      recordAutomationRunStep(request.repo, workspaceId, request.params.rid as string, {
        leaseToken,
        idempotencyKey,
        result: stepResult,
        nowIso: request.now().toISOString(),
      }),
    );
    const run = automationRunByIdInWorkspace(request.repo, workspaceId, request.params.rid as string);
    if (run) {
      publishWorkspaceEvent(request, "run.updated", workspaceId, automationRunDto(run));
    }
    return {
      status: 200,
      ...(outcome.replayed ? { headers: { "idempotent-replay": "true" } } : {}),
      body: { result: outcome.result, replayed: outcome.replayed },
    };
  });

  // Durable side-effect enqueue: writes the outbox row under the run's fenced
  // lease. A duplicate Idempotency-Key returns the existing row (and its prior
  // result once delivered) instead of enqueueing a second effect.
  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/side-effects", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const leaseToken = requireString(request.body, "leaseToken", { maxLength: 512 });
    const idempotencyKey = idempotencyKeyOf(request);
    if (!idempotencyKey) throw badRequest('Header "Idempotency-Key" is required');
    const kind = requireString(request.body, "kind", { maxLength: 80 });
    const payload = isRecord(request.body) ? request.body.payload ?? {} : {};
    const outcome = durable(() =>
      enqueueAutomationRunSideEffect(request.repo, workspaceId, request.params.rid as string, {
        leaseToken,
        kind,
        idempotencyKey,
        payload,
        nowIso: request.now().toISOString(),
      }),
    );
    return {
      status: outcome.created ? 202 : 200,
      ...(outcome.created ? {} : { headers: { "idempotent-replay": "true" } }),
      body: { outbox: outboxDto(outcome.item), replayed: !outcome.created },
    };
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

  // ── durable waits: park, signal, cancel and inspect ──────────────────────

  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/wait", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const body = isRecord(request.body) ? request.body : {};
    const leaseToken = requireString(body, "leaseToken", { maxLength: 512 });
    const signal = optionalString(body, "signal");
    const approvalId = optionalString(body, "approvalId");
    const kindRaw = optionalString(body, "kind");
    if (kindRaw !== undefined && kindRaw !== "signal" && kindRaw !== "approval") {
      throw badRequest('Field "kind" must be "signal" or "approval"');
    }
    if (!signal && !approvalId) throw badRequest('Field "signal" or "approvalId" is required');
    let expiresInMs: number | undefined;
    if (body.expiresInMs !== undefined) {
      const value = body.expiresInMs;
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < RUN_WAIT_MIN_MS ||
        value > RUN_WAIT_MAX_MS
      ) {
        throw badRequest(
          `Field "expiresInMs" must be an integer between ${RUN_WAIT_MIN_MS} and ${RUN_WAIT_MAX_MS}`,
        );
      }
      expiresInMs = value;
    }
    const result = durable(() =>
      createAutomationRunWait(request.repo, workspaceId, request.params.rid as string, {
        leaseToken,
        ...(signal !== undefined ? { signal } : {}),
        ...(approvalId !== undefined ? { approvalId } : {}),
        ...(kindRaw !== undefined ? { kind: kindRaw as "signal" | "approval" } : {}),
        ...(expiresInMs !== undefined ? { expiresInMs } : {}),
        ...(body.payload !== undefined ? { payload: body.payload } : {}),
        nowIso: request.now().toISOString(),
      }),
    );
    return {
      status: 201,
      body: {
        run: automationRunDto(result.run),
        wait: automationRunWaitDto(result.wait),
      },
    };
  });

  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/signal", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const body = isRecord(request.body) ? request.body : {};
    const signal = requireString(body, "signal", { maxLength: 200 });
    const idempotencyKey = requireString(body, "idempotencyKey", { maxLength: 200 });
    const result = durable(() =>
      deliverAutomationRunSignal(request.repo, workspaceId, request.params.rid as string, {
        signal,
        idempotencyKey,
        ...(body.payload !== undefined ? { payload: body.payload } : {}),
        nowIso: request.now().toISOString(),
      }),
    );
    if (result.outcome === "expired") {
      throw new ApiError(409, "wait_expired", "The wait deadline has passed", {
        runId: result.run.id,
        waitId: result.wait.id,
        status: result.wait.status,
      });
    }
    return {
      body: {
        delivered: !result.duplicate && result.outcome === "resumed",
        duplicate: result.duplicate,
        outcome: result.outcome,
        run: automationRunDto(result.run),
        wait: automationRunWaitDto(result.wait),
        signal: automationRunSignalDto(result.signal),
      },
    };
  });

  router.post("/api/v1/workspaces/:wid/automation-runs/:rid/cancel", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const body = isRecord(request.body) ? request.body : {};
    if (body.reason !== undefined && typeof body.reason !== "string") {
      throw badRequest('Field "reason" must be a string');
    }
    const result = durable(() =>
      cancelAutomationRun(request.repo, workspaceId, request.params.rid as string, {
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        nowIso: request.now().toISOString(),
      }),
    );
    return {
      body: {
        run: automationRunDto(result.run),
        wait: result.wait ? automationRunWaitDto(result.wait) : null,
      },
    };
  });

  router.get("/api/v1/workspaces/:wid/automation-runs/:rid/waits", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.wid as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const run = automationRunByIdInWorkspace(request.repo, workspaceId, request.params.rid as string);
    if (!run) throw notFound("Automation run not found");
    return {
      body: {
        run: automationRunDto(run),
        waits: listAutomationRunWaits(request.repo, workspaceId, run.id).map(automationRunWaitDto),
        signals: listAutomationRunSignals(request.repo, workspaceId, run.id).map(automationRunSignalDto),
      },
    };
  });

  // ── durable timers ────────────────────────────────────────────────────────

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
