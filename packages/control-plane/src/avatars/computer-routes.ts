/**
 * Per-Avatar computer registry routes (Wave 2). Registered from `routes.ts`.
 *
 * Each Avatar owns a workspace-scoped registry of computers (local worktree,
 * local dir, Docker container or remote host) with liveness heartbeat and
 * human takeover/release. Reads need `viewer`; mutations need `approver` plus
 * CSRF (cookie sessions). An Avatar belonging to another workspace is a 404,
 * and a computer from another workspace or Avatar is indistinguishable from a
 * missing one.
 */

import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import { badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { avatarById } from "./store.ts";
import { newId } from "../lib/crypto.ts";
import {
  COMPUTER_HEARTBEAT_STATUSES,
  COMPUTER_KINDS,
  avatarComputerById,
  computerDto,
  createAvatarComputer,
  deleteAvatarComputer,
  heartbeatAvatarComputer,
  listAvatarComputers,
  releaseAvatarComputer,
  takeoverAvatarComputer,
  type ComputerHeartbeatStatus,
  type ComputerKind,
} from "./computer-store.ts";

const MAX_LABEL_LENGTH = 120;
const MAX_ROOT_PATH_LENGTH = 1000;
const MAX_CAPABILITIES = 32;

const BASE = "/api/v1/workspaces/:wid/avatars/:aid/computers";

function bodyRecord(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : {};
}

function readKind(value: unknown): ComputerKind {
  if (value === undefined) return "worktree";
  if (typeof value !== "string" || !(COMPUTER_KINDS as readonly string[]).includes(value)) {
    throw badRequest(`Field "kind" must be one of ${COMPUTER_KINDS.join(", ")}`);
  }
  return value as ComputerKind;
}

/** Optional workspace-relative or absolute path; blank/null stores as null. */
function readRootPath(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw badRequest('Field "rootPath" must be a string or null');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_ROOT_PATH_LENGTH) {
    throw badRequest(`Field "rootPath" exceeds ${MAX_ROOT_PATH_LENGTH} characters`);
  }
  return trimmed;
}

/** Optional array of at most 32 non-empty capability names. */
function readCapabilities(value: unknown): string[] {
  if (value === undefined) return [];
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

/** An absent heartbeat status defaults to "ready"; anything else must be allowed. */
function readHeartbeatStatus(body: unknown): ComputerHeartbeatStatus {
  const record = bodyRecord(body);
  if (record.status === undefined) return "ready";
  const value = record.status;
  if (typeof value !== "string" || !(COMPUTER_HEARTBEAT_STATUSES as readonly string[]).includes(value)) {
    throw badRequest(`Field "status" must be one of ${COMPUTER_HEARTBEAT_STATUSES.join(", ")}`);
  }
  return value as ComputerHeartbeatStatus;
}

function requireAvatar(ctx: AppContext, workspaceId: string, avatarId: string): void {
  if (!avatarById(ctx.repo, workspaceId, avatarId)) {
    throw notFound("Avatar not found");
  }
}

export function registerAvatarComputerRoutes(router: Router, _ctx: AppContext): void {
  // ── list ──────────────────────────────────────────────────────────────────
  router.get(BASE, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const computers = listAvatarComputers(ctx.repo, workspaceId, avatarId).map(computerDto);
    return { body: { computers, count: computers.length } };
  });

  // ── register ──────────────────────────────────────────────────────────────
  router.post(BASE, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const body = bodyRecord(ctx.body);
    const label = requireString(ctx.body, "label", { maxLength: MAX_LABEL_LENGTH });
    const kind = readKind(body.kind);
    const rootPath = readRootPath(body.rootPath);
    const capabilities = readCapabilities(body.capabilities);
    const nowIso = ctx.now().toISOString();
    const row = createAvatarComputer(ctx.repo, {
      id: newId("cmp"),
      workspaceId,
      avatarId,
      label,
      kind,
      rootPath,
      capabilities,
      nowIso,
    });
    return { status: 201, body: { computer: computerDto(row) } };
  });

  // ── heartbeat ─────────────────────────────────────────────────────────────
  router.post(`${BASE}/:cid/heartbeat`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const status = readHeartbeatStatus(ctx.body);
    const row = heartbeatAvatarComputer(
      ctx.repo,
      workspaceId,
      avatarId,
      ctx.params.cid as string,
      { status, nowIso: ctx.now().toISOString() },
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── human takeover ────────────────────────────────────────────────────────
  router.post(`${BASE}/:cid/takeover`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const row = takeoverAvatarComputer(
      ctx.repo,
      workspaceId,
      avatarId,
      ctx.params.cid as string,
      { userId: identity.userId, nowIso: ctx.now().toISOString() },
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── release back to the Avatar ────────────────────────────────────────────
  router.post(`${BASE}/:cid/release`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    const row = releaseAvatarComputer(
      ctx.repo,
      workspaceId,
      avatarId,
      ctx.params.cid as string,
      ctx.now().toISOString(),
    );
    if (!row) throw notFound("Computer not found");
    return { body: { computer: computerDto(row) } };
  });

  // ── delete ────────────────────────────────────────────────────────────────
  router.delete(`${BASE}/:cid`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const avatarId = ctx.params.aid as string;
    requireAvatar(ctx, workspaceId, avatarId);
    if (!deleteAvatarComputer(ctx.repo, workspaceId, avatarId, ctx.params.cid as string)) {
      throw notFound("Computer not found");
    }
    return { body: { ok: true } };
  });
}
