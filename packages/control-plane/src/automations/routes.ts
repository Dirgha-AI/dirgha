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
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { badRequest, notFound, unauthorized } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole, safeEqualHex } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { nextRunAt, validateSchedule, type AutomationTriggerType } from "./schedule.ts";
import {
  automationById,
  automationByIdUnscoped,
  automationDto,
  automationRunDto,
  countAutomations,
  createAutomation,
  createAutomationRun,
  deleteAutomation,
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
    const now = request.now();
    const patch: {
      name?: string;
      prompt?: string;
      enabled?: number;
      schedule?: string | null;
      nextRunAt?: string | null;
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
}
