/**
 * Durable agents, threads, messages, memories and runs.
 *
 * Every object in this slice is a real SQLite row. The browser keeps no copy
 * of the conversation as authority: agents are seeded once per workspace,
 * threads survive refreshes and device changes, and memories are written back
 * to the bank with an Ed25519-signed `memory.write` trace entry.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { newId } from "../lib/crypto.ts";
import { appendSignedTrace } from "../workspaces/files.ts";
import type { AgentMemoryRow, AgentMessageRow, AgentRow, AgentRunRow, AgentThreadRow } from "../types.ts";
import type { Router } from "../http/router.ts";
import {
  DEFAULT_AGENT_ROLES,
  DEFAULT_MEMORY_CATEGORIES,
  DEFAULT_MEMORY_SCOPES,
} from "./defaults.ts";

function parseList(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function agentDto(row: AgentRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    role: row.role,
    systemPrompt: row.systemPrompt,
    model: row.model,
    status: row.status,
    lastActiveAt: row.lastActiveAt,
    createdAt: row.createdAt,
  };
}

export function threadDto(row: AgentThreadRow & { messageCount?: number }): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    agentId: row.agentId,
    title: row.title,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    messageCount: row.messageCount ?? 0,
  };
}

export function messageDto(row: AgentMessageRow): Record<string, unknown> {
  return {
    id: row.id,
    threadId: row.threadId,
    workspaceId: row.workspaceId,
    role: row.role,
    content: row.content,
    toolCalls: parseList(row.toolCallsJson),
    artifacts: parseList(row.artifactsJson),
    recalledMemoryIds: parseList(row.recalledMemoryIdsJson),
    traceId: row.traceId,
    model: row.model,
    createdAt: row.createdAt,
  };
}

export function memoryDto(row: AgentMemoryRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    agentId: row.agentId,
    scope: row.scope,
    category: row.category,
    content: row.content,
    sourceThreadId: row.sourceThreadId,
    pinned: row.pinned === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function runDto(row: AgentRunRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    agentId: row.agentId,
    threadId: row.threadId,
    goal: row.goal,
    steps: parseList(row.stepsJson),
    status: row.status,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  };
}

/** Resolve the agent for a turn, seeding the defaults when the workspace is new. */
export function resolveAgent(ctx: RequestContext, workspaceId: string, requestedId?: string): AgentRow | undefined {
  const agents = ctx.repo.ensureDefaultAgents(workspaceId, ctx.now().toISOString());
  if (requestedId) {
    const found = agents.find((agent) => agent.id === requestedId);
    if (found) return found;
  }
  return agents[0];
}

/**
 * Write one durable memory. Duplicate content in the same workspace is a
 * no-op so repeated "remember" phrases and repeated `<memory>` blocks cannot
 * inflate the bank. Every new write is traced and Ed25519 signed.
 */
export function saveDurableMemory(
  ctx: AppContext,
  workspaceId: string,
  input: {
    content: string;
    category?: string;
    scope?: string;
    agentId?: string | null;
    sourceThreadId?: string | null;
    pinned?: boolean;
    userId?: string | null;
  },
): { memory: AgentMemoryRow; created: boolean; traceId?: string } {
  const content = input.content.replace(/\s+/g, " ").trim().slice(0, 2000);
  if (!content) throw badRequest("Memory content is required");
  const category = input.category && DEFAULT_MEMORY_CATEGORIES.includes(input.category as never)
    ? input.category
    : "fact";
  const scope = input.scope && DEFAULT_MEMORY_SCOPES.includes(input.scope as never) ? input.scope : "workspace";
  const existing = ctx.repo.findMemoryByContent(workspaceId, content, category);
  if (existing) return { memory: existing, created: false };
  const nowIso = ctx.now().toISOString();
  const memory = ctx.repo.createMemory({
    id: newId("mem"),
    workspaceId,
    agentId: input.agentId ?? null,
    scope,
    category,
    content,
    sourceThreadId: input.sourceThreadId ?? null,
    pinned: input.pinned ? 1 : 0,
    createdAt: nowIso,
  });
  const traceId = appendSignedTrace(
    ctx,
    workspaceId,
    "memory.write",
    "INFO",
    content.slice(0, 240),
    {
      memoryId: memory.id,
      category: memory.category,
      scope: memory.scope,
      sourceThreadId: memory.sourceThreadId,
      agentId: memory.agentId,
      pinned: memory.pinned === 1,
    },
    input.userId ?? null,
  );
  return { memory, created: true, traceId };
}

function validateCategory(raw: string | undefined, fallback = "fact"): string {
  if (!raw) return fallback;
  if (raw === "pinned") return raw;
  if (!(DEFAULT_MEMORY_CATEGORIES as readonly string[]).includes(raw)) {
    throw badRequest(`Field "category" must be one of ${DEFAULT_MEMORY_CATEGORIES.join(", ")}`);
  }
  return raw;
}

export function registerAgentRoutes(router: Router, _ctx: AppContext): void {
  // ── agents ────────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/agents", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const agents = ctx.repo.ensureDefaultAgents(ctx.params.wid as string, ctx.now().toISOString());
    return { body: { agents: agents.map(agentDto) } };
  });

  router.post("/api/v1/workspaces/:wid/agents", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");
    ctx.repo.ensureDefaultAgents(workspaceId, ctx.now().toISOString());
    const name = requireString(ctx.body, "name", { maxLength: 120 });
    const role = optionalString(ctx.body, "role") ?? "general";
    if (!(DEFAULT_AGENT_ROLES as readonly string[]).includes(role)) {
      throw badRequest(`Field "role" must be one of ${DEFAULT_AGENT_ROLES.join(", ")}`);
    }
    const systemPrompt = requireString(ctx.body, "systemPrompt", { maxLength: 8000 });
    const model = optionalString(ctx.body, "model") ?? "nvidia/nemotron-3.5-lightning:free";
    const row = ctx.repo.createAgent({
      id: newId("agt"),
      workspaceId,
      name,
      role,
      systemPrompt,
      model,
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { agent: agentDto(row) } };
  });

  router.patch("/api/v1/workspaces/:wid/agents/:aid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");
    const body = isRecord(ctx.body) ? ctx.body : {};
    const role = typeof body.role === "string" ? body.role : undefined;
    if (role && !(DEFAULT_AGENT_ROLES as readonly string[]).includes(role)) {
      throw badRequest(`Field "role" must be one of ${DEFAULT_AGENT_ROLES.join(", ")}`);
    }
    const patch: {
      name?: string;
      role?: string;
      systemPrompt?: string;
      model?: string;
      status?: string;
    } = {};
    if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim().slice(0, 120);
    if (role) patch.role = role;
    if (typeof body.systemPrompt === "string" && body.systemPrompt.trim()) {
      patch.systemPrompt = body.systemPrompt.trim().slice(0, 8000);
    }
    if (typeof body.model === "string" && body.model.trim()) patch.model = body.model.trim().slice(0, 200);
    if (typeof body.status === "string" && ["idle", "active", "archived"].includes(body.status)) {
      patch.status = body.status;
    }
    const row = ctx.repo.updateAgent(workspaceId, ctx.params.aid as string, patch);
    if (!row) throw notFound("Agent not found");
    return { body: { agent: agentDto(row) } };
  });

  router.delete("/api/v1/workspaces/:wid/agents/:aid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");
    if (!ctx.repo.deleteAgent(workspaceId, ctx.params.aid as string)) throw notFound("Agent not found");
    return { body: { ok: true } };
  });

  // ── threads ───────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/threads", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const threads = ctx.repo.listThreads(ctx.params.wid as string);
    return { body: { threads: threads.map(threadDto) } };
  });

  router.post("/api/v1/workspaces/:wid/threads", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const agent = resolveAgent(ctx, workspaceId, optionalString(ctx.body, "agentId"));
    if (!agent) throw notFound("No agent available for this workspace");
    const title = optionalString(ctx.body, "title") ?? "New thread";
    const row = ctx.repo.createThread({
      id: newId("thr"),
      workspaceId,
      agentId: agent.id,
      title: title.slice(0, 160),
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { thread: threadDto(row) } };
  });

  router.patch("/api/v1/workspaces/:wid/threads/:tid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const title = requireString(ctx.body, "title", { maxLength: 160 });
    const renamed = ctx.repo.renameThread(workspaceId, ctx.params.tid as string, title, ctx.now().toISOString());
    if (!renamed) throw notFound("Thread not found");
    const thread = ctx.repo.threadById(ctx.params.tid as string);
    if (!thread) throw notFound("Thread not found");
    return { body: { thread: threadDto(thread) } };
  });

  router.delete("/api/v1/workspaces/:wid/threads/:tid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    if (!ctx.repo.deleteThread(workspaceId, ctx.params.tid as string)) throw notFound("Thread not found");
    return { body: { ok: true } };
  });

  router.get("/api/v1/workspaces/:wid/threads/:tid/messages", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const thread = ctx.repo.threadById(ctx.params.tid as string);
    if (!thread || thread.workspaceId !== ctx.params.wid) throw notFound("Thread not found");
    const messages = ctx.repo.listThreadMessages(thread.id, 200).map(messageDto);
    return { body: { thread: threadDto(thread), messages } };
  });

  // ── memories ──────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/memories", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const q = ctx.query.q?.trim().slice(0, 200) || undefined;
    const scope = ctx.query.scope?.trim() || undefined;
    let category = ctx.query.category?.trim() || undefined;
    if (category) category = validateCategory(category);
    // `pinned` is exposed as a category filter in the UI.
    const memories = ctx.repo
      .listMemories(ctx.params.wid as string, { q, scope, category, limit: 200 })
      .map(memoryDto);
    return { body: { memories, count: memories.length } };
  });

  router.post("/api/v1/workspaces/:wid/memories", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const content = requireString(ctx.body, "content", { maxLength: 2000 });
    const category = validateCategory(optionalString(ctx.body, "category"), "fact");
    if (category === "pinned") throw badRequest('Field "category" cannot be "pinned" when creating a memory');
    const scope = optionalString(ctx.body, "scope") ?? "workspace";
    if (!(DEFAULT_MEMORY_SCOPES as readonly string[]).includes(scope)) {
      throw badRequest(`Field "scope" must be one of ${DEFAULT_MEMORY_SCOPES.join(", ")}`);
    }
    const result = saveDurableMemory(ctx, workspaceId, {
      content,
      category,
      scope,
      agentId: optionalString(ctx.body, "agentId") ?? null,
      sourceThreadId: optionalString(ctx.body, "sourceThreadId") ?? null,
      pinned: isRecord(ctx.body) && ctx.body.pinned === true,
      userId: identity.userId,
    });
    return { status: 201, body: { memory: memoryDto(result.memory), created: result.created, traceId: result.traceId } };
  });

  router.patch("/api/v1/workspaces/:wid/memories/:mid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    const body = isRecord(ctx.body) ? ctx.body : {};
    const patch: { content?: string; category?: string; scope?: string; pinned?: number; agentId?: string | null } = {};
    if (typeof body.content === "string" && body.content.trim()) patch.content = body.content.trim().slice(0, 2000);
    if (typeof body.category === "string") patch.category = validateCategory(body.category, "fact");
    if (patch.category === "pinned") throw badRequest('Field "category" cannot be "pinned" when editing a memory');
    if (typeof body.scope === "string" && (DEFAULT_MEMORY_SCOPES as readonly string[]).includes(body.scope)) {
      patch.scope = body.scope;
    }
    if (typeof body.pinned === "boolean") patch.pinned = body.pinned ? 1 : 0;
    if (body.agentId === null) patch.agentId = null;
    else if (typeof body.agentId === "string") patch.agentId = body.agentId;
    const row = ctx.repo.updateMemory(workspaceId, ctx.params.mid as string, patch);
    if (!row) throw notFound("Memory not found");
    return { body: { memory: memoryDto(row) } };
  });

  router.delete("/api/v1/workspaces/:wid/memories/:mid", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.params.wid as string;
    requireWorkspaceRole(ctx, identity, workspaceId, "approver");
    if (!ctx.repo.deleteMemory(workspaceId, ctx.params.mid as string)) throw notFound("Memory not found");
    return { body: { ok: true } };
  });

  // ── run log ───────────────────────────────────────────────────────────────
  router.get("/api/v1/workspaces/:wid/runs", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireWorkspaceRole(ctx, identity, ctx.params.wid as string, "viewer");
    const runs = ctx.repo.listRuns(ctx.params.wid as string, 100).map(runDto);
    return { body: { runs, count: runs.length } };
  });
}
