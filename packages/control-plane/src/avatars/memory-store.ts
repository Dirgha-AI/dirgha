/**
 * Avatar-scoped durable memory helpers.
 *
 * Avatars share the `agent_memories` bank with the legacy agents slice, but
 * every read and write here is pinned to one Avatar inside one workspace.
 * SQL, validation and scoped writes live in this module so the route handlers
 * stay thin and isolation cannot drift between endpoints.
 */

import type { AppContext } from "../http/context.ts";
import { isRecord } from "../http/context.ts";
import { badRequest } from "../http/errors.ts";
import { newId } from "../lib/crypto.ts";
import { appendSignedTrace } from "../workspaces/files.ts";
import { saveDurableMemory } from "../agents/routes.ts";
import { DEFAULT_MEMORY_CATEGORIES, DEFAULT_MEMORY_SCOPES } from "../agents/defaults.ts";
import type { Repository } from "../db/repository.ts";
import type { AgentMemoryRow } from "../types.ts";

const MAX_CONTENT_LENGTH = 2000;

export interface AvatarMemoryTarget {
  id: string;
  workspaceId: string;
  memoryScope: string;
}

export interface AvatarMemoryWriteResult {
  memory: AgentMemoryRow;
  created: boolean;
  traceId?: string;
}

interface AvatarScopeRow {
  id?: unknown;
  workspace_id?: unknown;
  memory_scope?: unknown;
}

interface IdRow {
  id?: unknown;
}

/** Resolve an Avatar inside a workspace, or undefined when it is absent. */
export function avatarMemoryTarget(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
): AvatarMemoryTarget | undefined {
  const row = repo.db
    .prepare("SELECT id, workspace_id, memory_scope FROM avatars WHERE id = ? AND workspace_id = ?")
    .get(avatarId, workspaceId) as AvatarScopeRow | undefined;
  if (!row || typeof row.id !== "string" || typeof row.workspace_id !== "string") return undefined;
  const rawScope = typeof row.memory_scope === "string" ? row.memory_scope.trim() : "";
  const memoryScope = (DEFAULT_MEMORY_SCOPES as readonly string[]).includes(rawScope) ? rawScope : "workspace";
  return { id: row.id, workspaceId: row.workspace_id, memoryScope };
}

function requireContent(value: unknown): string {
  if (typeof value !== "string") throw badRequest('Field "content" is required');
  const content = value.replace(/\s+/g, " ").trim();
  if (!content) throw badRequest('Field "content" is required');
  if (content.length > MAX_CONTENT_LENGTH) {
    throw badRequest(`Field "content" exceeds ${MAX_CONTENT_LENGTH} characters`);
  }
  return content;
}

export function validateAvatarMemoryCategory(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw badRequest(`Field "category" must be one of ${DEFAULT_MEMORY_CATEGORIES.join(", ")}`);
  }
  const category = raw.trim();
  if (!category) return undefined;
  if (category === "pinned") {
    throw badRequest('Field "category" cannot be "pinned"; use the boolean "pinned" field instead');
  }
  if (!(DEFAULT_MEMORY_CATEGORIES as readonly string[]).includes(category)) {
    throw badRequest(`Field "category" must be one of ${DEFAULT_MEMORY_CATEGORIES.join(", ")}`);
  }
  return category;
}

function optionalPinned(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") throw badRequest('Field "pinned" must be a boolean');
  return raw;
}

/** Same-Avatar duplicate lookup key, matching `saveDurableMemory` normalisation. */
function findAvatarMemoryByContent(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  content: string,
  category: string,
): AgentMemoryRow | undefined {
  const row = repo.db
    .prepare(
      `SELECT id FROM agent_memories
        WHERE workspace_id = ? AND agent_id = ?
          AND lower(trim(content)) = lower(trim(?)) AND category = ?
        LIMIT 1`,
    )
    .get(workspaceId, avatarId, content, category) as IdRow | undefined;
  if (!row || typeof row.id !== "string") return undefined;
  const memory = repo.memoryById(row.id);
  return memory && memory.workspaceId === workspaceId && memory.agentId === avatarId ? memory : undefined;
}

export function listAvatarMemories(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
): AgentMemoryRow[] {
  const rows = repo.db
    .prepare(
      `SELECT id FROM agent_memories
        WHERE workspace_id = ? AND agent_id = ?
        ORDER BY pinned DESC, updated_at DESC, created_at DESC, rowid DESC`,
    )
    .all(workspaceId, avatarId) as IdRow[];
  const memories: AgentMemoryRow[] = [];
  for (const row of rows) {
    if (typeof row.id !== "string") continue;
    const memory = repo.memoryById(row.id);
    if (memory && memory.workspaceId === workspaceId && memory.agentId === avatarId) memories.push(memory);
  }
  return memories;
}

export function getAvatarMemory(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  memoryId: string,
): AgentMemoryRow | undefined {
  const row = repo.db
    .prepare("SELECT id FROM agent_memories WHERE id = ? AND workspace_id = ? AND agent_id = ?")
    .get(memoryId, workspaceId, avatarId) as IdRow | undefined;
  if (!row || typeof row.id !== "string") return undefined;
  const memory = repo.memoryById(row.id);
  if (!memory || memory.workspaceId !== workspaceId || memory.agentId !== avatarId) return undefined;
  return memory;
}

/**
 * Write one durable memory for an Avatar.
 *
 * The common path reuses `saveDurableMemory` so the row is created with
 * `agent_id = avatar.id`, `scope = avatar.memoryScope`, and the Ed25519-signed
 * `memory.write` trace. `saveDurableMemory` dedupes across the whole workspace,
 * so a same-text row owned by another Avatar would otherwise be returned to the
 * wrong caller; in that one case we write this Avatar's own scoped row with the
 * same trace shape instead.
 */
export function createAvatarMemory(
  ctx: AppContext,
  workspaceId: string,
  avatar: AvatarMemoryTarget,
  body: unknown,
  userId: string | null,
): AvatarMemoryWriteResult {
  const record = isRecord(body) ? body : {};
  const content = requireContent(record.content);
  const category = validateAvatarMemoryCategory(record.category) ?? "fact";
  const pinned = optionalPinned(record.pinned) ?? false;

  const duplicate = findAvatarMemoryByContent(ctx.repo, workspaceId, avatar.id, content, category);
  if (duplicate) return { memory: duplicate, created: false };

  const workspaceDuplicate = ctx.repo.findMemoryByContent(workspaceId, content, category);
  if (!workspaceDuplicate) {
    return saveDurableMemory(ctx, workspaceId, {
      content,
      category,
      scope: avatar.memoryScope,
      agentId: avatar.id,
      pinned,
      userId,
    });
  }

  const nowIso = ctx.now().toISOString();
  const memory = ctx.repo.createMemory({
    id: newId("mem"),
    workspaceId,
    agentId: avatar.id,
    scope: avatar.memoryScope,
    category,
    content,
    sourceThreadId: null,
    pinned: pinned ? 1 : 0,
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
    userId,
  );
  return { memory, created: true, traceId };
}

/**
 * Update only a memory owned by this Avatar in this workspace. The legacy
 * `repo.updateMemory` does not filter on `agent_id`, so the scoped UPDATE is
 * issued directly here; scope and ownership are never writable through PATCH.
 */
export function updateAvatarMemory(
  ctx: AppContext,
  workspaceId: string,
  avatarId: string,
  memoryId: string,
  body: unknown,
): AgentMemoryRow | undefined {
  const record = isRecord(body) ? body : {};
  const content = record.content === undefined ? undefined : requireContent(record.content);
  const category = validateAvatarMemoryCategory(record.category);
  const pinned = optionalPinned(record.pinned);

  const existing = getAvatarMemory(ctx.repo, workspaceId, avatarId, memoryId);
  if (!existing) return undefined;
  if (content === undefined && category === undefined && pinned === undefined) return existing;

  const nextContent = content ?? existing.content;
  const nextCategory = category ?? existing.category;
  const nextPinned = pinned === undefined ? existing.pinned : pinned ? 1 : 0;
  const updatedAt = ctx.now().toISOString();
  const result = ctx.repo.db
    .prepare(
      `UPDATE agent_memories
          SET content = ?, category = ?, pinned = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND agent_id = ?`,
    )
    .run(nextContent, nextCategory, nextPinned, updatedAt, memoryId, workspaceId, avatarId);
  if (Number(result.changes) === 0) return undefined;
  return getAvatarMemory(ctx.repo, workspaceId, avatarId, memoryId);
}

/** Delete only a memory owned by this Avatar in this workspace. */
export function deleteAvatarMemory(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  memoryId: string,
): boolean {
  const result = repo.db
    .prepare("DELETE FROM agent_memories WHERE id = ? AND workspace_id = ? AND agent_id = ?")
    .run(memoryId, workspaceId, avatarId);
  return Number(result.changes) > 0;
}
