/**
 * Shared projects / multiplayer routes (AV14).
 *
 * A workspace is the shared project surface. Any member can read the snapshot,
 * comments, presence and steer history; viewers and above may comment; only
 * approver-and-up may queue or deliver steer messages; only admins/owners may
 * read the audit log or delete another member's comment. Every mutation is
 * workspace-scoped, CSRF-protected for cookie sessions, journaled to the
 * workspace `events` table + SSE bus, and appended to the audit log.
 */

import type { AppContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { badRequest, conflict, forbidden, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { newId } from "../lib/crypto.ts";
import { ROLE_RANK } from "../types.ts";
import { appendRunEvent, automationRunByIdInWorkspace } from "../automations/store.ts";
import { listApprovals, toApprovalDto } from "../approvals/service.ts";
import { publishWorkspaceEvent } from "./events.ts";
import {
  COMMENT_BODY_MAX_LENGTH,
  PRESENCE_DEFAULT_TTL_SECONDS,
  PRESENCE_MAX_TTL_SECONDS,
  PRESENCE_MIN_TTL_SECONDS,
  PRESENCE_SURFACES,
  PRESENCE_TARGET_KINDS,
  STEER_BODY_MAX_LENGTH,
  STEER_STATUSES,
  appendSharedAudit,
  createSharedComment,
  createSharedSteer,
  heartbeatPresence,
  listActivePresence,
  listActiveRunSnapshots,
  listSharedAudit,
  listSharedComments,
  listSharedSteers,
  markSharedSteerDelivered,
  removePresence,
  sharedCommentById,
  sharedCommentDto,
  sharedPresenceDto,
  sharedSteerById,
  sharedSteerDto,
  softDeleteSharedComment,
  updateSharedComment,
  type SharedCommentRow,
  type SharedPresenceSurface,
  type SharedPresenceTargetKind,
  type SharedSteerStatus,
} from "./store.ts";

const BASE = "/api/v1/workspaces/:wid/shared-project";
const MAX_ID_LENGTH = 200;
const MAX_STEP_ID_LENGTH = 200;
const MAX_LIMIT = 500;

function bodyRecord(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : {};
}

function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw badRequest(`Query parameter "limit" must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return value;
}

function readPresenceSurface(value: unknown, fallback: SharedPresenceSurface): SharedPresenceSurface {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !(PRESENCE_SURFACES as readonly string[]).includes(value)) {
    throw badRequest(`Field "surface" must be one of ${PRESENCE_SURFACES.join(", ")}`);
  }
  return value as SharedPresenceSurface;
}

function readPresenceTargetKind(value: unknown, fallback: SharedPresenceTargetKind): SharedPresenceTargetKind {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !(PRESENCE_TARGET_KINDS as readonly string[]).includes(value)) {
    throw badRequest(`Field "targetKind" must be one of ${PRESENCE_TARGET_KINDS.join(", ")}`);
  }
  return value as SharedPresenceTargetKind;
}

function readSteerStatus(value: unknown): SharedSteerStatus | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !(STEER_STATUSES as readonly string[]).includes(value)) {
    throw badRequest(`Field "status" must be one of ${STEER_STATUSES.join(", ")}`);
  }
  return value as SharedSteerStatus;
}

function readTtlSeconds(value: unknown): number {
  if (value === undefined) return PRESENCE_DEFAULT_TTL_SECONDS;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < PRESENCE_MIN_TTL_SECONDS ||
    value > PRESENCE_MAX_TTL_SECONDS
  ) {
    throw badRequest(
      `Field "ttlSeconds" must be an integer between ${PRESENCE_MIN_TTL_SECONDS} and ${PRESENCE_MAX_TTL_SECONDS}`,
    );
  }
  return value;
}

export function registerSharedProjectRoutes(router: Router, _ctx: AppContext): void {
  // ── shared project snapshot (desktop/web read the same shape) ─────────────
  router.get(BASE, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    const role = requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const now = ctx.now();
    const nowIso = now.toISOString();
    const workspace = ctx.repo.workspaceById(workspaceId);
    if (!workspace) throw notFound("Workspace not found");

    const members = ctx.repo.listMembers(workspaceId).map((member) => {
      const user = ctx.repo.userById(member.userId);
      return {
        userId: member.userId,
        email: user?.email ?? "",
        name: user?.name ?? "",
        role: member.role,
        createdAt: member.createdAt,
      };
    });
    const activeRuns = listActiveRunSnapshots(ctx.repo, workspaceId);
    const pendingApprovals = listApprovals(ctx.repo, workspaceId, { status: "pending", limit: 50 }, now).map(
      (row) => toApprovalDto(row, now),
    );
    const recentComments = listSharedComments(ctx.repo, workspaceId, { limit: 50, order: "desc" }).map((row) =>
      sharedCommentDto(ctx.repo, row),
    );
    const presence = listActivePresence(ctx.repo, workspaceId, nowIso).map((row) =>
      sharedPresenceDto(ctx.repo, row),
    );
    return {
      body: {
        project: { id: workspace.id, name: workspace.name, slug: workspace.slug },
        caller: {
          userId: identity.userId,
          email: identity.email,
          name: identity.name,
          role,
        },
        members,
        activeRuns,
        pendingApprovals,
        recentComments,
        presence,
        counts: {
          members: members.length,
          activeRuns: activeRuns.length,
          pendingApprovals: pendingApprovals.length,
          recentComments: recentComments.length,
          presence: presence.length,
        },
        generatedAt: nowIso,
      },
    };
  });

  // ── comments ──────────────────────────────────────────────────────────────
  router.get(`${BASE}/comments`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const runId = ctx.query.runId?.trim() || undefined;
    if (runId) {
      const run = automationRunByIdInWorkspace(ctx.repo, workspaceId, runId);
      if (!run) throw notFound("Run not found");
    }
    const limit = parseLimit(ctx.query.limit, 200);
    const comments = listSharedComments(ctx.repo, workspaceId, { runId, limit, order: "asc" }).map((row) =>
      sharedCommentDto(ctx.repo, row),
    );
    return { body: { comments, count: comments.length } };
  });

  router.post(`${BASE}/comments`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const runId = requireString(ctx.body, "runId", { maxLength: MAX_ID_LENGTH });
    const run = automationRunByIdInWorkspace(ctx.repo, workspaceId, runId);
    if (!run) throw notFound("Run not found");

    const targetKindRaw = optionalString(ctx.body, "targetKind") ?? "run";
    if (targetKindRaw !== "run" && targetKindRaw !== "step") {
      throw badRequest('Field "targetKind" must be "run" or "step"');
    }
    let stepId: string | null = null;
    if (targetKindRaw === "step") {
      stepId = requireString(ctx.body, "stepId", { maxLength: MAX_STEP_ID_LENGTH });
    }
    const text = requireString(ctx.body, "body", { maxLength: COMMENT_BODY_MAX_LENGTH });
    let replyTo: string | null = null;
    const requestedParent = optionalString(ctx.body, "replyTo");
    if (requestedParent) {
      if (requestedParent.length > MAX_ID_LENGTH) {
        throw badRequest(`Field "replyTo" exceeds ${MAX_ID_LENGTH} characters`);
      }
      const parent = sharedCommentById(ctx.repo, workspaceId, requestedParent);
      if (!parent || parent.runId !== run.id) {
        throw badRequest('Field "replyTo" must name a comment on this run');
      }
      replyTo = parent.id;
    }

    const nowIso = ctx.now().toISOString();
    const row = createSharedComment(ctx.repo, {
      id: newId("spcmt"),
      workspaceId,
      runId: run.id,
      targetKind: targetKindRaw,
      stepId,
      replyTo,
      body: text,
      authorUserId: identity.userId,
      createdAt: nowIso,
    });
    const comment = sharedCommentDto(ctx.repo, row);
    publishWorkspaceEvent(ctx, "comment.created", workspaceId, comment);
    appendSharedAudit(ctx.repo, {
      workspaceId,
      actorUserId: identity.userId,
      actorEmail: identity.email,
      action: "comment.created",
      targetKind: "comment",
      targetId: row.id,
      data: { runId: run.id, targetKind: row.targetKind, stepId: row.stepId, replyTo: row.replyTo },
      createdAt: nowIso,
    });
    return { status: 201, body: { comment } };
  });

  router.patch(`${BASE}/comments/:cid`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const commentId = ctx.params.cid as string;
    const existing = sharedCommentById(ctx.repo, workspaceId, commentId);
    if (!existing) throw notFound("Comment not found");
    if (existing.deletedAt) throw conflict("Comment was deleted");
    if (existing.authorUserId !== identity.userId) {
      throw forbidden("Only the author may edit a comment");
    }
    const text = requireString(ctx.body, "body", { maxLength: COMMENT_BODY_MAX_LENGTH });
    const nowIso = ctx.now().toISOString();
    const row = updateSharedComment(ctx.repo, workspaceId, commentId, text, nowIso) as SharedCommentRow;
    const comment = sharedCommentDto(ctx.repo, row);
    publishWorkspaceEvent(ctx, "comment.updated", workspaceId, comment);
    appendSharedAudit(ctx.repo, {
      workspaceId,
      actorUserId: identity.userId,
      actorEmail: identity.email,
      action: "comment.updated",
      targetKind: "comment",
      targetId: row.id,
      data: { runId: row.runId },
      createdAt: nowIso,
    });
    return { body: { comment } };
  });

  router.delete(`${BASE}/comments/:cid`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    const role = requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const commentId = ctx.params.cid as string;
    const existing = sharedCommentById(ctx.repo, workspaceId, commentId);
    if (!existing) throw notFound("Comment not found");
    if (existing.deletedAt) {
      return { body: { comment: sharedCommentDto(ctx.repo, existing) } };
    }
    if (existing.authorUserId !== identity.userId && ROLE_RANK[role] < ROLE_RANK.admin) {
      throw forbidden("Only the author or an admin may delete a comment");
    }
    const nowIso = ctx.now().toISOString();
    const row = softDeleteSharedComment(ctx.repo, workspaceId, commentId, identity.userId, nowIso) as SharedCommentRow;
    const comment = sharedCommentDto(ctx.repo, row);
    publishWorkspaceEvent(ctx, "comment.deleted", workspaceId, comment);
    appendSharedAudit(ctx.repo, {
      workspaceId,
      actorUserId: identity.userId,
      actorEmail: identity.email,
      action: "comment.deleted",
      targetKind: "comment",
      targetId: row.id,
      data: { runId: row.runId, authorUserId: row.authorUserId },
      createdAt: nowIso,
    });
    return { body: { comment } };
  });

  // ── steer messages to active Avatar/relay runs ────────────────────────────
  router.get(`${BASE}/runs/:rid/steer`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const run = automationRunByIdInWorkspace(ctx.repo, workspaceId, ctx.params.rid as string);
    if (!run) throw notFound("Run not found");
    const status = readSteerStatus(ctx.query.status);
    const steers = listSharedSteers(ctx.repo, workspaceId, run.id, status).map((row) =>
      sharedSteerDto(ctx.repo, row),
    );
    return { body: { steers, count: steers.length } };
  });

  router.post(`${BASE}/runs/:rid/steer`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const run = automationRunByIdInWorkspace(ctx.repo, workspaceId, ctx.params.rid as string);
    if (!run) throw notFound("Run not found");
    if (run.status !== "queued" && run.status !== "running") {
      throw conflict("Steer messages can only be queued for an active run");
    }
    const text = requireString(ctx.body, "body", { maxLength: STEER_BODY_MAX_LENGTH });
    const nowIso = ctx.now().toISOString();
    const row = createSharedSteer(ctx.repo, {
      id: newId("spstr"),
      workspaceId,
      runId: run.id,
      body: text,
      authorUserId: identity.userId,
      createdAt: nowIso,
    });
    appendRunEvent(
      ctx.repo,
      run.id,
      workspaceId,
      "steer_queued",
      { steerId: row.id, body: row.body, authorUserId: row.authorUserId },
      nowIso,
    );
    const steer = sharedSteerDto(ctx.repo, row);
    publishWorkspaceEvent(ctx, "steer.queued", workspaceId, steer);
    appendSharedAudit(ctx.repo, {
      workspaceId,
      actorUserId: identity.userId,
      actorEmail: identity.email,
      action: "steer.queued",
      targetKind: "steer",
      targetId: row.id,
      data: { runId: run.id },
      createdAt: nowIso,
    });
    return { status: 201, body: { steer } };
  });

  router.post(`${BASE}/steer/:sid/deliver`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const steerId = ctx.params.sid as string;
    const existing = sharedSteerById(ctx.repo, workspaceId, steerId);
    if (!existing) throw notFound("Steer message not found");
    if (existing.status === "cancelled") throw conflict("Cancelled steer messages cannot be delivered");
    if (existing.status === "delivered") {
      return { body: { steer: sharedSteerDto(ctx.repo, existing) } };
    }
    const run = automationRunByIdInWorkspace(ctx.repo, workspaceId, existing.runId);
    if (!run) throw notFound("Run not found");
    if (run.status !== "queued" && run.status !== "running") {
      throw conflict("Run is no longer active");
    }
    const nowIso = ctx.now().toISOString();
    const row = markSharedSteerDelivered(ctx.repo, workspaceId, steerId, identity.userId, nowIso);
    if (!row) throw conflict("Steer message could not be delivered");
    appendRunEvent(
      ctx.repo,
      run.id,
      workspaceId,
      "steer_delivered",
      { steerId: row.id, deliveredBy: identity.userId },
      nowIso,
    );
    const steer = sharedSteerDto(ctx.repo, row);
    publishWorkspaceEvent(ctx, "steer.delivered", workspaceId, steer);
    appendSharedAudit(ctx.repo, {
      workspaceId,
      actorUserId: identity.userId,
      actorEmail: identity.email,
      action: "steer.delivered",
      targetKind: "steer",
      targetId: row.id,
      data: { runId: run.id, deliveredBy: identity.userId },
      createdAt: nowIso,
    });
    return { body: { steer } };
  });

  // ── presence ──────────────────────────────────────────────────────────────
  router.get(`${BASE}/presence`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const targetKind = readPresenceTargetKind(ctx.query.targetKind, "project");
    const targetId = ctx.query.targetId?.trim();
    if (targetKind === "run" && !targetId) {
      throw badRequest('Query parameter "targetId" is required for run presence');
    }
    const filter =
      ctx.query.targetKind === undefined && !targetId
        ? {}
        : { targetKind, targetId: targetKind === "run" ? targetId : "" };
    const viewers = listActivePresence(ctx.repo, workspaceId, ctx.now().toISOString(), filter).map((row) =>
      sharedPresenceDto(ctx.repo, row),
    );
    return { body: { viewers, count: viewers.length } };
  });

  router.post(`${BASE}/presence`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const body = bodyRecord(ctx.body);
    const surface = readPresenceSurface(body.surface, "web");
    const targetKind = readPresenceTargetKind(body.targetKind, "project");
    let targetId = "";
    if (targetKind === "run") {
      targetId = requireString(ctx.body, "targetId", { maxLength: MAX_ID_LENGTH });
      const run = automationRunByIdInWorkspace(ctx.repo, workspaceId, targetId);
      if (!run) throw notFound("Run not found");
    }
    const ttlSeconds = readTtlSeconds(body.ttlSeconds);
    const nowIso = ctx.now().toISOString();
    const { row, joined } = heartbeatPresence(ctx.repo, {
      workspaceId,
      userId: identity.userId,
      surface,
      targetKind,
      targetId,
      nowIso,
      ttlSeconds,
    });
    const presence = sharedPresenceDto(ctx.repo, row);
    publishWorkspaceEvent(ctx, "presence.updated", workspaceId, presence);
    if (joined) {
      appendSharedAudit(ctx.repo, {
        workspaceId,
        actorUserId: identity.userId,
        actorEmail: identity.email,
        action: "presence.joined",
        targetKind: "presence",
        targetId: targetKind === "run" ? targetId : workspaceId,
        data: { surface, targetKind, targetId: targetId || null, expiresAt: row.expiresAt },
        createdAt: nowIso,
      });
    }
    return { body: { presence, joined } };
  });

  router.delete(`${BASE}/presence`, async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const body = bodyRecord(ctx.body);
    const surfaceRaw = ctx.query.surface ?? body.surface;
    const targetKindRaw = ctx.query.targetKind ?? body.targetKind;
    const targetIdRaw = ctx.query.targetId ?? body.targetId;
    const surface = surfaceRaw === undefined ? undefined : readPresenceSurface(surfaceRaw, "web");
    const targetKind = targetKindRaw === undefined ? undefined : readPresenceTargetKind(targetKindRaw, "project");
    const targetId = typeof targetIdRaw === "string" ? targetIdRaw.trim() : undefined;
    const removed = removePresence(ctx.repo, workspaceId, identity.userId, {
      surface,
      targetKind,
      targetId: targetKind === "project" ? "" : targetId,
    });
    const nowIso = ctx.now().toISOString();
    for (const row of removed) {
      const presence = { ...sharedPresenceDto(ctx.repo, row), online: false };
      publishWorkspaceEvent(ctx, "presence.updated", workspaceId, presence);
      appendSharedAudit(ctx.repo, {
        workspaceId,
        actorUserId: identity.userId,
        actorEmail: identity.email,
        action: "presence.left",
        targetKind: "presence",
        targetId: row.targetKind === "run" ? row.targetId : workspaceId,
        data: { surface: row.surface, targetKind: row.targetKind, targetId: row.targetId || null },
        createdAt: nowIso,
      });
    }
    return { body: { removed: removed.length } };
  });

  // ── append-only audit log (admin/owner) ───────────────────────────────────
  router.get(`${BASE}/audit`, async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");
    const limit = parseLimit(ctx.query.limit, 100);
    const entries = listSharedAudit(ctx.repo, workspaceId, limit);
    return { body: { entries, count: entries.length } };
  });
}
