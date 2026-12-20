/**
 * Avatar teams, group chat, delegation tasks and Captain tool routes.
 * Registered from `routes.ts`; owned by the Avatar teams worker.
 *
 * Reads require workspace `viewer`; mutations require `approver` + CSRF.
 * Captain tool calls never mutate their target Avatar: they validate the
 * request and open a pending approval through the S2 approvals service.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest, forbidden, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { canonicalizeJcs, newId, sha256Hex } from "../lib/crypto.ts";
import { createApproval, publishApprovalEvent, toApprovalDto } from "../approvals/service.ts";
import type { Identity } from "../types.ts";
import {
  TEAM_BUDGET_APPROVAL_RULE_ID,
  TEAM_BUDGET_APPROVAL_TOOL,
} from "../spend/apply.ts";
import { scopeForTeam, syncScopeEnvelopeCaps } from "../spend/service.ts";
import * as store from "./team-store.ts";

const MEMBER_ROLES: readonly store.TeamMemberRole[] = ["captain", "specialist"];
const TASK_STATUSES: readonly store.TaskStatus[] = [
  "queued",
  "working",
  "waiting",
  "complete",
  "failed",
  "cancelled",
];
const CAPTAIN_TOOLS = ["set_child_instructions", "set_child_model", "archive_child"] as const;
const CAPTAIN_APPROVAL_TOOL = "avatar.captain";
const MAX_MESSAGE_LENGTH = 8000;
const MAX_TASK_TITLE = 200;
const MAX_TASK_DESCRIPTION = 8000;
const RECENT_MESSAGE_LIMIT = 100;

function workspaceIdOf(ctx: RequestContext): string {
  const wid = ctx.params.wid;
  if (!wid) throw badRequest("Workspace id is required");
  return wid;
}

function requireReader(ctx: RequestContext): { identity: Identity; wid: string } {
  const identity = requireIdentity(ctx);
  const wid = workspaceIdOf(ctx);
  requireWorkspaceRole(ctx, identity, wid, "viewer");
  return { identity, wid };
}

function requireWriter(ctx: RequestContext): { identity: Identity; wid: string } {
  const identity = requireIdentity(ctx);
  requireCsrf(ctx, identity);
  const wid = workspaceIdOf(ctx);
  requireWorkspaceRole(ctx, identity, wid, "approver");
  return { identity, wid };
}

function bodyRecord(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (!isRecord(body)) throw badRequest("Request body must be a JSON object");
  return body;
}

/** Optional string field; `undefined` when absent, validated when present. */
function optionalBoundedString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
  opts: { allowEmpty?: boolean } = {},
): string | undefined {
  if (!(field in body) || body[field] === undefined) return undefined;
  const value = body[field];
  if (typeof value !== "string") throw badRequest(`Field "${field}" must be a string`);
  const trimmed = value.trim();
  if (!opts.allowEmpty && trimmed.length === 0) {
    throw badRequest(`Field "${field}" must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw badRequest(`Field "${field}" exceeds ${maxLength} characters`);
  }
  return trimmed;
}

/**
 * Optional id field: `undefined` when absent, `null` for explicit null/empty,
 * otherwise the trimmed id string.
 */
function optionalNullableId(body: Record<string, unknown>, field: string): string | null | undefined {
  if (!(field in body) || body[field] === undefined) return undefined;
  const value = body[field];
  if (value === null) return null;
  if (typeof value !== "string") throw badRequest(`Field "${field}" must be a string or null`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 200) throw badRequest(`Field "${field}" exceeds 200 characters`);
  return trimmed;
}

function readTeamBudgetCents(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 100_000_000
  ) {
    throw badRequest('Field "budgetCents" must be an integer between 0 and 100000000');
  }
  return value;
}

function parseMemberRole(value: unknown): store.TeamMemberRole {
  if (typeof value !== "string" || !MEMBER_ROLES.includes(value as store.TeamMemberRole)) {
    throw badRequest(`Field "memberRole" must be one of ${MEMBER_ROLES.join(", ")}`);
  }
  return value as store.TeamMemberRole;
}

function parseTaskStatus(value: unknown, label = 'Field "status"'): store.TaskStatus {
  if (typeof value !== "string" || !TASK_STATUSES.includes(value as store.TaskStatus)) {
    throw badRequest(`${label} must be one of ${TASK_STATUSES.join(", ")}`);
  }
  return value as store.TaskStatus;
}

function requireTeam(ctx: RequestContext, wid: string, teamId: string): store.TeamDto {
  const team = store.getTeam(ctx.repo.db, wid, teamId);
  if (!team) throw notFound("Avatar team not found");
  return team;
}

export function registerAvatarTeamRoutes(router: Router, _ctx: AppContext): void {
  // ── teams ────────────────────────────────────────────────────────────────

  router.get("/api/v1/workspaces/:wid/avatar-teams", async (ctx) => {
    const { wid } = requireReader(ctx);
    const teams = store.listTeams(ctx.repo.db, wid);
    return { body: { teams, count: teams.length } };
  });

  router.post("/api/v1/workspaces/:wid/avatar-teams", async (ctx) => {
    const { identity, wid } = requireWriter(ctx);
    const body = bodyRecord(ctx.body);
    const name = requireString(body, "name", { maxLength: 120 });
    const description = optionalBoundedString(body, "description", 2000, { allowEmpty: true }) ?? "";
    const leadAvatarId = optionalNullableId(body, "leadAvatarId") ?? null;
    if (leadAvatarId !== null) {
      const lead = store.getAvatar(ctx.repo.db, wid, leadAvatarId);
      if (!lead) throw notFound("Lead Avatar not found in this workspace");
    }
    const budgetCents = body.budgetCents === undefined ? 0 : readTeamBudgetCents(body.budgetCents);
    const team = store.createTeam(ctx.repo, {
      id: newId("team"),
      workspaceId: wid,
      name,
      description,
      leadAvatarId,
      budgetCents,
      createdBy: identity.userId,
      nowIso: ctx.now().toISOString(),
    });
    return { status: 201, body: { team } };
  });

  router.get("/api/v1/workspaces/:wid/avatar-teams/:tid", async (ctx) => {
    const { wid } = requireReader(ctx);
    const tid = ctx.params.tid as string;
    const team = requireTeam(ctx, wid, tid);
    const members = store.listTeamMembers(ctx.repo.db, wid, tid);
    const messages = store.listRecentTeamMessages(ctx.repo.db, wid, tid, RECENT_MESSAGE_LIMIT);
    const tasks = store.listTasks(ctx.repo.db, wid, { teamId: tid });
    return { body: { team, members, messages, tasks } };
  });

  router.patch("/api/v1/workspaces/:wid/avatar-teams/:tid", async (ctx) => {
    const { identity, wid } = requireWriter(ctx);
    const tid = ctx.params.tid as string;
    const existing = requireTeam(ctx, wid, tid);
    const body = bodyRecord(ctx.body);
    const name = "name" in body && body.name !== undefined
      ? requireString(body, "name", { maxLength: 120 })
      : undefined;
    const description = optionalBoundedString(body, "description", 2000, { allowEmpty: true });
    const leadAvatarId = optionalNullableId(body, "leadAvatarId");
    if (typeof leadAvatarId === "string") {
      const lead = store.getAvatar(ctx.repo.db, wid, leadAvatarId);
      if (!lead) throw notFound("Lead Avatar not found in this workspace");
    }
    let budgetCents: number | undefined;
    if ("budgetCents" in body && body.budgetCents !== undefined) {
      const nextBudget = readTeamBudgetCents(body.budgetCents);
      if (existing.budgetCents > 0 && nextBudget > existing.budgetCents) {
        const approvalInput = { teamId: tid, additionalCents: nextBudget - existing.budgetCents };
        const hostDigest = sha256Hex(canonicalizeJcs(approvalInput));
        const now = ctx.now();
        const row = createApproval(
          ctx.repo,
          ctx.config,
          {
            workspaceId: wid,
            tool: TEAM_BUDGET_APPROVAL_TOOL,
            action: "raise_budget",
            target: tid,
            input: approvalInput,
            hostDigest,
            ruleId: TEAM_BUDGET_APPROVAL_RULE_ID,
            requestedBy: identity.userId,
          },
          now,
        );
        const approval = toApprovalDto(row, now);
        publishApprovalEvent(ctx, "approval.requested", wid, approval);
        return {
          status: 202,
          body: { status: "pending_approval", approvalId: row.id, approval },
        };
      }
      if (nextBudget !== existing.budgetCents) {
        const synced = syncScopeEnvelopeCaps({
          repo: ctx.repo,
          config: ctx.config,
          workspaceId: wid,
          scope: scopeForTeam(tid),
          budgetCents: nextBudget,
          reason: "team.budget.set",
          now: ctx.now(),
        });
        if (!synced.ok) {
          throw new ApiError(
            409,
            "conflict",
            `Team budget update rejected: ${synced.reasonCode ?? "cap_update_failed"}`,
            { reasonCode: synced.reasonCode, detail: synced.detail },
          );
        }
        budgetCents = nextBudget;
      }
    }
    const team = store.updateTeam(
      ctx.repo.db,
      wid,
      tid,
      {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(leadAvatarId !== undefined ? { leadAvatarId } : {}),
        ...(budgetCents !== undefined ? { budgetCents } : {}),
      },
      ctx.now().toISOString(),
    );
    if (!team) throw notFound("Avatar team not found");
    return { body: { team } };
  });

  router.delete("/api/v1/workspaces/:wid/avatar-teams/:tid", async (ctx) => {
    const { wid } = requireWriter(ctx);
    const tid = ctx.params.tid as string;
    requireTeam(ctx, wid, tid);
    store.deleteTeam(ctx.repo.db, wid, tid);
    return { body: { ok: true } };
  });

  // ── team members ─────────────────────────────────────────────────────────

  router.post("/api/v1/workspaces/:wid/avatar-teams/:tid/members", async (ctx) => {
    const { wid } = requireWriter(ctx);
    const tid = ctx.params.tid as string;
    requireTeam(ctx, wid, tid);
    const body = bodyRecord(ctx.body);
    const avatarId = requireString(body, "avatarId", { maxLength: 200 });
    const avatar = store.getAvatar(ctx.repo.db, wid, avatarId);
    if (!avatar) throw notFound("Avatar not found in this workspace");
    const memberRole = body.memberRole === undefined ? "specialist" : parseMemberRole(body.memberRole);
    const member = store.upsertTeamMember(ctx.repo.db, {
      workspaceId: wid,
      teamId: tid,
      avatarId,
      memberRole,
      nowIso: ctx.now().toISOString(),
    });
    return { status: 201, body: { member } };
  });

  router.delete("/api/v1/workspaces/:wid/avatar-teams/:tid/members/:aid", async (ctx) => {
    const { wid } = requireWriter(ctx);
    const tid = ctx.params.tid as string;
    const aid = ctx.params.aid as string;
    requireTeam(ctx, wid, tid);
    const removed = store.deleteTeamMember(ctx.repo.db, wid, tid, aid);
    if (!removed) throw notFound("Team member not found");
    return { body: { ok: true } };
  });

  // ── group chat + delegation ──────────────────────────────────────────────

  router.get("/api/v1/workspaces/:wid/avatar-teams/:tid/messages", async (ctx) => {
    const { wid } = requireReader(ctx);
    const tid = ctx.params.tid as string;
    requireTeam(ctx, wid, tid);
    const messages = store.listTeamMessages(ctx.repo.db, wid, tid);
    return { body: { messages } };
  });

  router.post("/api/v1/workspaces/:wid/avatar-teams/:tid/messages", async (ctx) => {
    const { identity, wid } = requireWriter(ctx);
    const tid = ctx.params.tid as string;
    requireTeam(ctx, wid, tid);
    const body = bodyRecord(ctx.body);
    const content = requireString(body, "content", { maxLength: MAX_MESSAGE_LENGTH });
    const senderAvatarId = optionalNullableId(body, "senderAvatarId") ?? null;
    if (senderAvatarId !== null) {
      const sender = store.getTeamMember(ctx.repo.db, wid, tid, senderAvatarId);
      if (!sender) throw badRequest('Field "senderAvatarId" must be a member of this team');
    }
    const members = store.listTeamMembers(ctx.repo.db, wid, tid);
    const mentions = store.parseMentions(
      content,
      members.map((member) => ({ avatarId: member.avatarId, name: member.avatar.name })),
      senderAvatarId,
    );
    const result = store.createMessageWithDelegations(ctx.repo, {
      messageId: newId("msg"),
      workspaceId: wid,
      teamId: tid,
      senderAvatarId,
      senderUserId: identity.userId,
      content,
      mentions,
      createdBy: identity.userId,
      nowIso: ctx.now().toISOString(),
    });
    return { status: 201, body: { message: result.message, delegatedTasks: result.delegatedTasks } };
  });

  // ── Captain tools ────────────────────────────────────────────────────────

  router.post("/api/v1/workspaces/:wid/avatar-teams/:tid/captain/list-fleet", async (ctx) => {
    const { wid } = requireReader(ctx);
    const tid = ctx.params.tid as string;
    const team = requireTeam(ctx, wid, tid);
    const body = bodyRecord(ctx.body);
    const actorAvatarId = optionalNullableId(body, "actorAvatarId");
    if (typeof actorAvatarId === "string") {
      const role = store.getTeamMemberRole(ctx.repo.db, wid, tid, actorAvatarId);
      if (role !== "captain" && team.leadAvatarId !== actorAvatarId) {
        throw forbidden("Only a team captain may inspect the fleet");
      }
    }
    const fleet = store.listFleet(ctx.repo.db, wid);
    return { body: { fleet } };
  });

  router.post("/api/v1/workspaces/:wid/avatar-teams/:tid/captain/act", async (ctx) => {
    const { identity, wid } = requireWriter(ctx);
    const tid = ctx.params.tid as string;
    const team = requireTeam(ctx, wid, tid);
    const body = bodyRecord(ctx.body);
    const actorAvatarId = requireString(body, "actorAvatarId", { maxLength: 200 });
    const tool = requireString(body, "tool", { maxLength: 100 });
    const targetAvatarId = requireString(body, "targetAvatarId", { maxLength: 200 });

    const actorRole = store.getTeamMemberRole(ctx.repo.db, wid, tid, actorAvatarId);
    if (actorRole !== "captain" && team.leadAvatarId !== actorAvatarId) {
      throw forbidden("Only a team captain may act on child Avatars");
    }
    if (!(CAPTAIN_TOOLS as readonly string[]).includes(tool)) {
      throw badRequest(`Field "tool" must be one of ${CAPTAIN_TOOLS.join(", ")}`);
    }
    const target = store.getAvatar(ctx.repo.db, wid, targetAvatarId);
    if (!target) throw notFound("Target Avatar not found in this workspace");
    if (targetAvatarId === actorAvatarId) {
      throw badRequest("A captain cannot target its own Avatar");
    }
    const targetRole = store.getTeamMemberRole(ctx.repo.db, wid, tid, targetAvatarId);
    if (!targetRole) {
      throw badRequest("targetAvatarId must be a member of this team");
    }

    // Captain tools are approval-gated: record the requested change as a
    // pending S2 approval bound to the canonical input digest. The target
    // Avatar is never mutated on this path.
    const payload = body.payload === undefined ? null : body.payload;
    const approvalInput = { tool, targetAvatarId, payload };
    const hostDigest = sha256Hex(canonicalizeJcs(approvalInput));
    const now = ctx.now();
    const row = createApproval(
      ctx.repo,
      ctx.config,
      {
        workspaceId: wid,
        tool: CAPTAIN_APPROVAL_TOOL,
        action: tool,
        target: targetAvatarId,
        input: approvalInput,
        hostDigest,
        requestedBy: identity.userId,
      },
      now,
    );
    const approval = toApprovalDto(row, now);
    publishApprovalEvent(ctx, "approval.requested", wid, approval);
    return {
      status: 202,
      body: { status: "pending_approval", approvalId: row.id, approval },
    };
  });

  // ── tasks ────────────────────────────────────────────────────────────────

  router.get("/api/v1/workspaces/:wid/avatar-tasks", async (ctx) => {
    const { wid } = requireReader(ctx);
    const avatarId = optionalString(ctx.query, "avatarId");
    const statusParam = optionalString(ctx.query, "status");
    const status = statusParam === undefined ? undefined : parseTaskStatus(statusParam, 'Query parameter "status"');
    const tasks = store.listTasks(ctx.repo.db, wid, {
      ...(avatarId !== undefined ? { avatarId } : {}),
      ...(status !== undefined ? { status } : {}),
    });
    return { body: { tasks, count: tasks.length } };
  });

  router.post("/api/v1/workspaces/:wid/avatar-tasks", async (ctx) => {
    const { identity, wid } = requireWriter(ctx);
    const body = bodyRecord(ctx.body);
    const title = requireString(body, "title", { maxLength: MAX_TASK_TITLE });
    const description = optionalBoundedString(body, "description", MAX_TASK_DESCRIPTION, { allowEmpty: true }) ?? "";
    const avatarId = optionalNullableId(body, "avatarId") ?? null;
    if (avatarId !== null) {
      const avatar = store.getAvatar(ctx.repo.db, wid, avatarId);
      if (!avatar) throw notFound("Avatar not found in this workspace");
    }
    const teamId = optionalNullableId(body, "teamId") ?? null;
    if (teamId !== null) {
      const team = store.getTeam(ctx.repo.db, wid, teamId);
      if (!team) throw notFound("Avatar team not found");
    }
    const status = body.status === undefined ? "queued" : parseTaskStatus(body.status);
    const nowIso = ctx.now().toISOString();
    const task = store.createTask(ctx.repo.db, {
      id: newId("task"),
      workspaceId: wid,
      teamId,
      avatarId,
      title,
      description,
      status,
      createdBy: identity.userId,
      creatorType: "user",
      sourceMessageId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: status === "complete" ? nowIso : null,
    });
    return { status: 201, body: { task } };
  });

  router.patch("/api/v1/workspaces/:wid/avatar-tasks/:tid", async (ctx) => {
    const { wid } = requireWriter(ctx);
    const taskId = ctx.params.tid as string;
    const existing = store.getTask(ctx.repo.db, wid, taskId);
    if (!existing) throw notFound("Avatar task not found");
    const body = bodyRecord(ctx.body);

    const status = "status" in body && body.status !== undefined ? parseTaskStatus(body.status) : undefined;
    const title = "title" in body && body.title !== undefined
      ? requireString(body, "title", { maxLength: MAX_TASK_TITLE })
      : undefined;
    const description = optionalBoundedString(body, "description", MAX_TASK_DESCRIPTION, { allowEmpty: true });
    let avatarId: string | null | undefined;
    if ("avatarId" in body) {
      avatarId = optionalNullableId(body, "avatarId");
      if (typeof avatarId === "string") {
        const avatar = store.getAvatar(ctx.repo.db, wid, avatarId);
        if (!avatar) throw notFound("Avatar not found in this workspace");
      }
    }

    const nowIso = ctx.now().toISOString();
    const nextStatus = status ?? existing.status;
    const completedAt =
      nextStatus === "complete"
        ? existing.status === "complete" && existing.completedAt !== null
          ? existing.completedAt
          : nowIso
        : null;
    const task = store.updateTask(ctx.repo.db, wid, taskId, {
      ...(status !== undefined ? { status } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(avatarId !== undefined ? { avatarId } : {}),
      completedAt,
      updatedAt: nowIso,
    });
    return { body: { task } };
  });
}
