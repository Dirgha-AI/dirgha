/**
 * Settings state backed entirely by SQLite. No example rows, no sample counts.
 * A fresh workspace returns empty lists and zeros until the user creates data.
 */

import type { AppContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { newId } from "../lib/crypto.ts";
import type { DeviceRow, WorkspaceInstructionRow, WorkspaceIssueRow, WorkspaceSkillRow } from "../types.ts";
import type { Router } from "../http/router.ts";

const INSTRUCTION_SCOPES = ["workspace", "personal"] as const;
const ISSUE_STATUSES = ["todo", "in_progress", "in_review", "done", "cancelled"] as const;
const ISSUE_PRIORITIES = ["low", "medium", "high", "urgent"] as const;

function parseList(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function instructionDto(row: WorkspaceInstructionRow): Record<string, unknown> {
  return {
    workspaceId: row.workspaceId,
    scope: row.scope,
    content: row.content,
    updatedAt: row.updatedAt,
    tokenCount: Math.ceil(row.content.length / 4),
  };
}

export function skillDto(row: WorkspaceSkillRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    trigger: row.trigger,
    body: row.body,
    enabled: row.enabled === 1,
    createdAt: row.createdAt,
  };
}

export function issueDto(row: WorkspaceIssueRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    key: row.key,
    title: row.title,
    status: row.status,
    priority: row.priority,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function deviceDto(row: DeviceRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    hostname: row.hostname,
    platform: row.platform,
    repo: row.repo,
    branch: row.branch,
    models: parseList(row.modelsJson),
    lastSeenAt: row.lastSeenAt,
  };
}

export function registerStateRoutes(router: Router, _ctx: AppContext): void {
  // ── instructions ──────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/instructions", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const instructions = ctx.repo.listInstructions(ctx.params.wid as string).map(instructionDto);
    return { body: { instructions } };
  });

  router.put("/api/v1/workspaces/:wid/instructions", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const scope = optionalString(ctx.body, "scope") ?? "workspace";
    if (!(INSTRUCTION_SCOPES as readonly string[]).includes(scope)) {
      throw badRequest(`Field "scope" must be one of ${INSTRUCTION_SCOPES.join(", ")}`);
    }
    const content = optionalString(ctx.body, "content") ?? "";
    if (content.length > 8000) throw badRequest('Field "content" exceeds 8000 characters');
    const row = ctx.repo.saveInstruction(workspaceId, scope, content, ctx.now().toISOString());
    return { body: { instruction: instructionDto(row) } };
  });

  // ── skills ────────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/skills", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const skills = ctx.repo.listSkills(ctx.params.wid as string).map(skillDto);
    return { body: { skills } };
  });

  router.post("/api/v1/workspaces/:wid/skills", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const row = ctx.repo.createSkill({
      id: newId("skl"),
      workspaceId,
      name: requireString(ctx.body, "name", { maxLength: 120 }),
      trigger: requireString(ctx.body, "trigger", { maxLength: 200 }),
      body: requireString(ctx.body, "body", { maxLength: 8000 }),
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { skill: skillDto(row) } };
  });

  router.patch("/api/v1/workspaces/:wid/skills/:sid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const body = isRecord(ctx.body) ? ctx.body : {};
    const patch: { name?: string; trigger?: string; body?: string; enabled?: number } = {};
    if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim().slice(0, 120);
    if (typeof body.trigger === "string" && body.trigger.trim()) patch.trigger = body.trigger.trim().slice(0, 200);
    if (typeof body.body === "string" && body.body.trim()) patch.body = body.body.trim().slice(0, 8000);
    if (typeof body.enabled === "boolean") patch.enabled = body.enabled ? 1 : 0;
    const row = ctx.repo.updateSkill(workspaceId, ctx.params.sid as string, patch);
    if (!row) throw notFound("Skill not found");
    return { body: { skill: skillDto(row) } };
  });

  router.delete("/api/v1/workspaces/:wid/skills/:sid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    if (!ctx.repo.deleteSkill(workspaceId, ctx.params.sid as string)) throw notFound("Skill not found");
    return { body: { ok: true } };
  });

  // ── issues ────────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/issues", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const issues = ctx.repo.listIssues(ctx.params.wid as string).map(issueDto);
    const counts: Record<string, number> = { todo: 0, in_progress: 0, in_review: 0, done: 0, cancelled: 0 };
    for (const issue of issues) counts[String(issue.status)] = (counts[String(issue.status)] ?? 0) + 1;
    return { body: { issues, counts } };
  });

  router.post("/api/v1/workspaces/:wid/issues", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const status = optionalString(ctx.body, "status") ?? "todo";
    if (!(ISSUE_STATUSES as readonly string[]).includes(status)) {
      throw badRequest(`Field "status" must be one of ${ISSUE_STATUSES.join(", ")}`);
    }
    const priority = optionalString(ctx.body, "priority") ?? "medium";
    if (!(ISSUE_PRIORITIES as readonly string[]).includes(priority)) {
      throw badRequest(`Field "priority" must be one of ${ISSUE_PRIORITIES.join(", ")}`);
    }
    const key = optionalString(ctx.body, "key") ?? `DIR-${Date.now().toString(36).toUpperCase().slice(-4)}`;
    const row = ctx.repo.createIssue({
      id: newId("iss"),
      workspaceId,
      key: key.slice(0, 40),
      title: requireString(ctx.body, "title", { maxLength: 300 }),
      status,
      priority,
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { issue: issueDto(row) } };
  });

  router.patch("/api/v1/workspaces/:wid/issues/:iid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const body = isRecord(ctx.body) ? ctx.body : {};
    const patch: { title?: string; status?: string; priority?: string } = {};
    if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim().slice(0, 300);
    if (typeof body.status === "string" && (ISSUE_STATUSES as readonly string[]).includes(body.status)) patch.status = body.status;
    if (typeof body.priority === "string" && (ISSUE_PRIORITIES as readonly string[]).includes(body.priority)) patch.priority = body.priority;
    const row = ctx.repo.updateIssue(workspaceId, ctx.params.iid as string, patch, ctx.now().toISOString());
    if (!row) throw notFound("Issue not found");
    return { body: { issue: issueDto(row) } };
  });

  router.delete("/api/v1/workspaces/:wid/issues/:iid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    if (!ctx.repo.deleteIssue(workspaceId, ctx.params.iid as string)) throw notFound("Issue not found");
    return { body: { ok: true } };
  });

  // ── devices & live usage counts ───────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/devices", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const devices = ctx.repo.listDevices(ctx.params.wid as string).map(deviceDto);
    return { body: { devices } };
  });

  router.post("/api/v1/devices/register", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId", { maxLength: 120 });
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const models = isRecord(ctx.body) && Array.isArray(ctx.body.models) ? ctx.body.models : [];
    const row = ctx.repo.registerDevice({
      id: optionalString(ctx.body, "deviceId") ?? newId("dev"),
      workspaceId,
      userId: identity.userId,
      hostname: requireString(ctx.body, "hostname", { maxLength: 200 }),
      platform: requireString(ctx.body, "platform", { maxLength: 100 }),
      repo: optionalString(ctx.body, "repo") ?? null,
      branch: optionalString(ctx.body, "branch") ?? null,
      modelsJson: JSON.stringify(models.slice(0, 100)),
      lastSeenAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { device: deviceDto(row) } };
  });

  router.post("/api/v1/devices/heartbeat", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const deviceId = requireString(ctx.body, "deviceId", { maxLength: 120 });
    const device = ctx.repo.deviceById(deviceId);
    if (!device) throw notFound("Device not found");
    requireWorkspaceRole(ctx, identity, device.workspaceId, "approver");
    const updated = ctx.repo.heartbeatDevice(deviceId, ctx.now().toISOString());
    return { body: { device: updated ? deviceDto(updated) : null } };
  });

  router.get("/api/v1/workspaces/:wid/activity-stats", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    return { body: ctx.repo.activityStats(ctx.params.wid as string, identity.userId) };
  });
}
