/**
 * Avatar persistence (Wave 1 core slice).
 *
 * The `avatars` and `avatar_instruction_versions` tables belong to this slice,
 * so the statements live here beside the row mappers instead of widening the
 * shared repository (`repo.db` is exposed for exactly this). Every read a
 * caller can reach over HTTP is workspace-scoped: an avatar from another
 * workspace is indistinguishable from a missing one.
 *
 * Writes that touch both tables (create, instruction edits, default seeding)
 * run inside one `repo.transaction(...)` so an avatar can never exist without
 * its matching instruction version row.
 */

import type { Repository } from "../db/repository.ts";
import { newId } from "../lib/crypto.ts";
import { DEFAULT_AGENTS } from "../agents/defaults.ts";
import { parseRoleModels, type RoleModelMap } from "./role-models.ts";

export const THINKING_LEVELS = ["low", "medium", "high"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const AVATAR_STATUSES = ["idle", "working", "paused", "archived"] as const;
export type AvatarStatus = (typeof AVATAR_STATUSES)[number];

export const MEMORY_SCOPES = ["workspace", "agent"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

/** Warm Dirgha palette for the seeded default avatars, in DEFAULT_AGENTS order. */
export const DEFAULT_AVATAR_COLORS = ["terracotta", "plum", "warm-olive"] as const;

export interface AvatarRow {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  instructions: string;
  instructionsVersion: number;
  model: string;
  roleModels: RoleModelMap;
  thinkingLevel: ThinkingLevel;
  status: AvatarStatus;
  avatarColor: string;
  policyProfile: string;
  memoryScope: MemoryScope;
  budgetCents: number;
  spentCents: number;
  capabilities: string[];
  templateId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string | null;
}

export interface AvatarInstructionVersionRow {
  id: string;
  avatarId: string;
  workspaceId: string;
  version: number;
  instructions: string;
  changedBy: string | null;
  changeNote: string | null;
  createdAt: string;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

/** Parse `capabilities_json`, degrading to `[]` for anything malformed. */
export function parseCapabilities(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export function toAvatarRow(row: Row): AvatarRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    role: str(row.role),
    instructions: str(row.instructions),
    instructionsVersion: num(row.instructions_version),
    model: str(row.model),
    roleModels: parseRoleModels(row.role_models_json),
    thinkingLevel: str(row.thinking_level) as ThinkingLevel,
    status: str(row.status) as AvatarStatus,
    avatarColor: str(row.avatar_color),
    policyProfile: str(row.policy_profile),
    memoryScope: str(row.memory_scope) as MemoryScope,
    budgetCents: num(row.budget_cents),
    spentCents: num(row.spent_cents),
    capabilities: parseCapabilities(row.capabilities_json),
    templateId: nullableStr(row.template_id),
    createdBy: nullableStr(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    lastActiveAt: nullableStr(row.last_active_at),
  };
}

export function toVersionRow(row: Row): AvatarInstructionVersionRow {
  return {
    id: str(row.id),
    avatarId: str(row.avatar_id),
    workspaceId: str(row.workspace_id),
    version: num(row.version),
    instructions: str(row.instructions),
    changedBy: nullableStr(row.changed_by),
    changeNote: nullableStr(row.change_note),
    createdAt: str(row.created_at),
  };
}

/** Public avatar shape: camelCase and never a raw snake_case row. */
export function avatarDto(row: AvatarRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    role: row.role,
    instructions: row.instructions,
    instructionsVersion: row.instructionsVersion,
    model: row.model,
    roleModels: row.roleModels,
    thinkingLevel: row.thinkingLevel,
    status: row.status,
    avatarColor: row.avatarColor,
    policyProfile: row.policyProfile,
    memoryScope: row.memoryScope,
    budgetCents: row.budgetCents,
    spentCents: row.spentCents,
    capabilities: row.capabilities,
    templateId: row.templateId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastActiveAt: row.lastActiveAt,
  };
}

export function versionDto(row: AvatarInstructionVersionRow): Record<string, unknown> {
  return {
    id: row.id,
    avatarId: row.avatarId,
    version: row.version,
    instructions: row.instructions,
    changedBy: row.changedBy,
    changeNote: row.changeNote,
    createdAt: row.createdAt,
  };
}

// ── reads ──────────────────────────────────────────────────────────────────

export function countAvatars(repo: Repository, workspaceId: string): number {
  const row = repo.db
    .prepare("SELECT COUNT(*) AS total FROM avatars WHERE workspace_id = ?")
    .get(workspaceId) as Row | undefined;
  return num(row?.total);
}

/** Workspace-scoped lookup: another workspace's id reads as missing. */
export function avatarById(repo: Repository, workspaceId: string, id: string): AvatarRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM avatars WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toAvatarRow(row) : undefined;
}

export function listAvatars(repo: Repository, workspaceId: string): AvatarRow[] {
  const rows = repo.db
    .prepare("SELECT * FROM avatars WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(workspaceId) as Row[];
  return rows.map(toAvatarRow);
}

export function listAvatarVersions(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
): AvatarInstructionVersionRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM avatar_instruction_versions
        WHERE avatar_id = ? AND workspace_id = ?
        ORDER BY version DESC`,
    )
    .all(avatarId, workspaceId) as Row[];
  return rows.map(toVersionRow);
}

// ── writes ─────────────────────────────────────────────────────────────────

export interface CreateAvatarInput {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  instructions: string;
  model: string;
  roleModels?: RoleModelMap;
  thinkingLevel: ThinkingLevel;
  status: AvatarStatus;
  avatarColor: string;
  policyProfile: string;
  memoryScope: MemoryScope;
  budgetCents: number;
  spentCents: number;
  capabilities: string[];
  templateId: string | null;
  createdBy: string | null;
  createdAt: string;
  changeNote?: string | null;
}

/** Insert an avatar and its version-1 instruction row; caller owns the transaction. */
function insertAvatarTx(repo: Repository, input: CreateAvatarInput): AvatarRow {
  repo.db
    .prepare(
      `INSERT INTO avatars
         (id, workspace_id, name, role, instructions, instructions_version, model,
          role_models_json, thinking_level, status, avatar_color, policy_profile,
          memory_scope, budget_cents, spent_cents, capabilities_json, template_id,
          created_by, created_at, updated_at, last_active_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.name,
      input.role,
      input.instructions,
      input.model,
      JSON.stringify(input.roleModels ?? {}),
      input.thinkingLevel,
      input.status,
      input.avatarColor,
      input.policyProfile,
      input.memoryScope,
      input.budgetCents,
      input.spentCents,
      JSON.stringify(input.capabilities),
      input.templateId,
      input.createdBy,
      input.createdAt,
      input.createdAt,
    );
  repo.db
    .prepare(
      `INSERT INTO avatar_instruction_versions
         (id, avatar_id, workspace_id, version, instructions, changed_by, change_note, created_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
    )
    .run(
      newId("avv"),
      input.id,
      input.workspaceId,
      input.instructions,
      input.createdBy,
      input.changeNote ?? null,
      input.createdAt,
    );
  return avatarById(repo, input.workspaceId, input.id) as AvatarRow;
}

/** Insert Avatar + instruction version 1 atomically. */
export function createAvatar(repo: Repository, input: CreateAvatarInput): AvatarRow {
  return repo.transaction(() => insertAvatarTx(repo, input));
}

export interface AvatarPatch {
  name?: string;
  role?: string;
  instructions?: string;
  model?: string;
  roleModels?: RoleModelMap;
  thinkingLevel?: ThinkingLevel;
  status?: AvatarStatus;
  avatarColor?: string;
  policyProfile?: string;
  memoryScope?: MemoryScope;
  budgetCents?: number;
  capabilities?: string[];
  updatedAt: string;
  changedBy?: string | null;
  changeNote?: string | null;
}

/**
 * Apply a partial update in one transaction. A differing `instructions` value
 * bumps `instructions_version` and appends a history row; an identical value
 * is a no-op for versioning. Returns undefined when the avatar is missing in
 * the workspace.
 */
export function updateAvatar(
  repo: Repository,
  workspaceId: string,
  id: string,
  patch: AvatarPatch,
): AvatarRow | undefined {
  return repo.transaction(() => {
    const existing = avatarById(repo, workspaceId, id);
    if (!existing) return undefined;
    const instructionsChanged =
      patch.instructions !== undefined && patch.instructions !== existing.instructions;
    const nextVersion = instructionsChanged
      ? existing.instructionsVersion + 1
      : existing.instructionsVersion;
    const nextInstructions = instructionsChanged
      ? (patch.instructions as string)
      : existing.instructions;
    repo.db
      .prepare(
        `UPDATE avatars
            SET name = ?, role = ?, instructions = ?, instructions_version = ?, model = ?,
                role_models_json = ?, thinking_level = ?, status = ?, avatar_color = ?,
                policy_profile = ?, memory_scope = ?, budget_cents = ?,
                capabilities_json = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.role ?? existing.role,
        nextInstructions,
        nextVersion,
        patch.model ?? existing.model,
        JSON.stringify(patch.roleModels ?? existing.roleModels),
        patch.thinkingLevel ?? existing.thinkingLevel,
        patch.status ?? existing.status,
        patch.avatarColor ?? existing.avatarColor,
        patch.policyProfile ?? existing.policyProfile,
        patch.memoryScope ?? existing.memoryScope,
        patch.budgetCents ?? existing.budgetCents,
        JSON.stringify(patch.capabilities ?? existing.capabilities),
        patch.updatedAt,
        id,
        workspaceId,
      );
    if (instructionsChanged) {
      repo.db
        .prepare(
          `INSERT INTO avatar_instruction_versions
             (id, avatar_id, workspace_id, version, instructions, changed_by, change_note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId("avv"),
          id,
          workspaceId,
          nextVersion,
          nextInstructions,
          patch.changedBy ?? null,
          patch.changeNote ?? null,
          patch.updatedAt,
        );
    }
    return avatarById(repo, workspaceId, id);
  });
}

/** Delete one avatar in the workspace; instruction versions cascade. */
export function deleteAvatar(repo: Repository, workspaceId: string, id: string): boolean {
  const result = repo.db
    .prepare("DELETE FROM avatars WHERE id = ? AND workspace_id = ?")
    .run(id, workspaceId);
  return Number(result.changes) > 0;
}

export type AvatarUsageResult =
  | { ok: true; avatar: AvatarRow }
  | { ok: false; reason: "not_found" | "budget_exceeded" };

/**
 * Add metered spend to an avatar atomically. The lookup, budget check and
 * update run in one `BEGIN IMMEDIATE` transaction so concurrent usage reports
 * can never overshoot `budget_cents`. A budget of 0 means unlimited; a
 * positive budget rejects any charge that would push spend past the limit
 * without touching the row.
 */
export function recordAvatarUsage(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  cents: number,
  nowIso: string,
): AvatarUsageResult {
  return repo.transaction(() => {
    const existing = avatarById(repo, workspaceId, avatarId);
    if (!existing) return { ok: false, reason: "not_found" };
    if (existing.budgetCents > 0 && existing.spentCents + cents > existing.budgetCents) {
      return { ok: false, reason: "budget_exceeded" };
    }
    repo.db
      .prepare(
        `UPDATE avatars
            SET spent_cents = spent_cents + ?, last_active_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(cents, nowIso, nowIso, avatarId, workspaceId);
    return { ok: true, avatar: avatarById(repo, workspaceId, avatarId) as AvatarRow };
  });
}

/**
 * Record already-authorized metered usage on the avatar row without repeating
 * the budget check: the shared spend ledger enforced the caps atomically
 * before this row is touched. Used for ledger-backed usage commits only.
 */
export function applyMeteredUsage(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  cents: number,
  nowIso: string,
): { ok: true; avatar: AvatarRow } | { ok: false; reason: "not_found" } {
  return repo.transaction(() => {
    const existing = avatarById(repo, workspaceId, avatarId);
    if (!existing) return { ok: false, reason: "not_found" };
    repo.db
      .prepare(
        `UPDATE avatars
            SET spent_cents = spent_cents + ?, last_active_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(cents, nowIso, nowIso, avatarId, workspaceId);
    return { ok: true, avatar: avatarById(repo, workspaceId, avatarId) as AvatarRow };
  });
}

/**
 * Seed the three Dirgha-native agents as Avatars the first time a workspace is
 * read with zero avatar rows. The count is re-checked under the write lock so
 * two concurrent first reads cannot seed twice.
 */
export function ensureDefaultAvatars(repo: Repository, workspaceId: string, nowIso: string): AvatarRow[] {
  if (countAvatars(repo, workspaceId) === 0) {
    repo.transaction(() => {
      if (countAvatars(repo, workspaceId) > 0) return;
      DEFAULT_AGENTS.forEach((seed, index) => {
        insertAvatarTx(repo, {
          id: newId("avt"),
          workspaceId,
          name: seed.name,
          role: seed.role,
          instructions: seed.systemPrompt,
          model: seed.model,
          roleModels: {},
          thinkingLevel: "medium",
          status: "idle",
          avatarColor: DEFAULT_AVATAR_COLORS[index % DEFAULT_AVATAR_COLORS.length] as string,
          policyProfile: "standard",
          memoryScope: "workspace",
          budgetCents: 0,
          spentCents: 0,
          capabilities: [],
          templateId: null,
          createdBy: null,
          createdAt: nowIso,
          changeNote: null,
        });
      });
    });
  }
  return listAvatars(repo, workspaceId);
}
