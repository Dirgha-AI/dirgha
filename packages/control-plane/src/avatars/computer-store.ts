/**
 * Per-Avatar computer registry persistence (Wave 2).
 *
 * The `avatar_computers` table is created in `db/schema.ts` and belongs to
 * this slice, so the statements live here beside the row mapper instead of
 * widening the shared repository (`repo.db` is exposed for exactly this).
 * Every lookup is workspace- and Avatar-scoped: a computer from another
 * workspace or another Avatar is indistinguishable from a missing one.
 */

import type { Repository } from "../db/repository.ts";

export const COMPUTER_KINDS = ["worktree", "local", "docker", "remote"] as const;
export type ComputerKind = (typeof COMPUTER_KINDS)[number];

/** Values the table's CHECK constraint allows. */
export const COMPUTER_STATUSES = ["offline", "ready", "busy", "takeover"] as const;
export type ComputerStatus = (typeof COMPUTER_STATUSES)[number];

/** Statuses a heartbeat may set. */
export const COMPUTER_HEARTBEAT_STATUSES = ["ready", "busy", "offline"] as const;
export type ComputerHeartbeatStatus = (typeof COMPUTER_HEARTBEAT_STATUSES)[number];

export interface AvatarComputerRow {
  id: string;
  workspaceId: string;
  avatarId: string;
  label: string;
  kind: ComputerKind;
  status: ComputerStatus;
  rootPath: string | null;
  capabilities: string[];
  lastSeenAt: string | null;
  takeoverBy: string | null;
  takeoverAt: string | null;
  createdAt: string;
  updatedAt: string;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Parse `capabilities_json`, degrading to `[]` for anything malformed. */
export function parseComputerCapabilities(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function toComputerRow(row: Row): AvatarComputerRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    avatarId: str(row.avatar_id),
    label: str(row.label),
    kind: str(row.kind) as ComputerKind,
    status: str(row.status) as ComputerStatus,
    rootPath: nullableStr(row.root_path),
    capabilities: parseComputerCapabilities(row.capabilities_json),
    lastSeenAt: nullableStr(row.last_seen_at),
    takeoverBy: nullableStr(row.takeover_by),
    takeoverAt: nullableStr(row.takeover_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

/** Public shape: camelCase and never a raw snake_case row. */
export function computerDto(row: AvatarComputerRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    avatarId: row.avatarId,
    label: row.label,
    kind: row.kind,
    status: row.status,
    rootPath: row.rootPath,
    capabilities: row.capabilities,
    lastSeenAt: row.lastSeenAt,
    takeoverBy: row.takeoverBy,
    takeoverAt: row.takeoverAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ── reads ──────────────────────────────────────────────────────────────────

/** Oldest first, with rowid as the tie-breaker for same-millisecond creates. */
export function listAvatarComputers(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
): AvatarComputerRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM avatar_computers
        WHERE workspace_id = ? AND avatar_id = ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(workspaceId, avatarId) as Row[];
  return rows.map(toComputerRow);
}

/**
 * Workspace + Avatar scoped lookup: a computer belonging to another workspace
 * or another Avatar reads as missing.
 */
export function avatarComputerById(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  id: string,
): AvatarComputerRow | undefined {
  const row = repo.db
    .prepare(
      `SELECT * FROM avatar_computers
        WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
    )
    .get(id, workspaceId, avatarId) as Row | undefined;
  return row ? toComputerRow(row) : undefined;
}

// ── writes ─────────────────────────────────────────────────────────────────

export interface CreateAvatarComputerInput {
  id: string;
  workspaceId: string;
  avatarId: string;
  label: string;
  kind: ComputerKind;
  rootPath: string | null;
  capabilities: string[];
  nowIso: string;
}

/**
 * Insert a newly registered computer. It always starts `offline` with no
 * heartbeat and no takeover; the runner marks it live via heartbeat.
 */
export function createAvatarComputer(
  repo: Repository,
  input: CreateAvatarComputerInput,
): AvatarComputerRow {
  repo.db
    .prepare(
      `INSERT INTO avatar_computers
         (id, workspace_id, avatar_id, label, kind, status, root_path,
          capabilities_json, last_seen_at, takeover_by, takeover_at,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'offline', ?, ?, NULL, NULL, NULL, ?, ?)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.avatarId,
      input.label,
      input.kind,
      input.rootPath,
      JSON.stringify(input.capabilities),
      input.nowIso,
      input.nowIso,
    );
  return avatarComputerById(repo, input.workspaceId, input.avatarId, input.id) as AvatarComputerRow;
}

export interface HeartbeatAvatarComputerInput {
  status: ComputerHeartbeatStatus;
  nowIso: string;
}

/**
 * Record a heartbeat: refresh `last_seen_at` and `updated_at`, set the status.
 * Undefined when the computer is unknown or belongs to another workspace/Avatar.
 */
export function heartbeatAvatarComputer(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  id: string,
  input: HeartbeatAvatarComputerInput,
): AvatarComputerRow | undefined {
  return repo.transaction(() => {
    const existing = avatarComputerById(repo, workspaceId, avatarId, id);
    if (!existing) return undefined;
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET status = ?, last_seen_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(input.status, input.nowIso, input.nowIso, existing.id, workspaceId, avatarId);
    return avatarComputerById(repo, workspaceId, avatarId, existing.id);
  });
}

export interface TakeoverAvatarComputerInput {
  userId: string;
  nowIso: string;
}

/** Hand control to a human: status becomes `takeover`, recording who and when. */
export function takeoverAvatarComputer(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  id: string,
  input: TakeoverAvatarComputerInput,
): AvatarComputerRow | undefined {
  return repo.transaction(() => {
    const existing = avatarComputerById(repo, workspaceId, avatarId, id);
    if (!existing) return undefined;
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET status = 'takeover', takeover_by = ?, takeover_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(input.userId, input.nowIso, input.nowIso, existing.id, workspaceId, avatarId);
    return avatarComputerById(repo, workspaceId, avatarId, existing.id);
  });
}

/**
 * Return control to the Avatar: clear takeover fields and mark the computer
 * `ready`. `last_seen_at` is untouched because a release is not a heartbeat.
 */
export function releaseAvatarComputer(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  id: string,
  nowIso: string,
): AvatarComputerRow | undefined {
  return repo.transaction(() => {
    const existing = avatarComputerById(repo, workspaceId, avatarId, id);
    if (!existing) return undefined;
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET status = 'ready', takeover_by = NULL, takeover_at = NULL, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(nowIso, existing.id, workspaceId, avatarId);
    return avatarComputerById(repo, workspaceId, avatarId, existing.id);
  });
}

/** Delete one computer scoped to its workspace and Avatar. */
export function deleteAvatarComputer(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  id: string,
): boolean {
  const result = repo.db
    .prepare("DELETE FROM avatar_computers WHERE id = ? AND workspace_id = ? AND avatar_id = ?")
    .run(id, workspaceId, avatarId);
  return Number(result.changes) > 0;
}
