/**
 * Runner registry routes (Wave 1). Registered from `routes.ts`; owned by the
 * runners registry worker.
 *
 * All routes are workspace-scoped under `/api/v1/workspaces/:wid`: any member
 * (viewer and up) may read the registry, only approver-and-up may register,
 * heartbeat or remove a runner, and cookie callers must echo the CSRF token.
 * Another workspace's runner id is a 404, never a 403 leak.
 */

import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import { badRequest, notFound } from "../http/errors.ts";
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

const MAX_RUNNER_NAME_LENGTH = 120;
const MAX_CAPABILITIES = 32;
const HEARTBEAT_STATUSES: readonly RunnerHeartbeatStatus[] = ["online", "busy", "offline"];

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
}
