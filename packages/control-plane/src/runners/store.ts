/**
 * Runner registry persistence.
 *
 * The `runners` table is created in `db/schema.ts` and belongs to this slice,
 * so the statements live here beside the row mapper instead of widening the
 * shared repository (`repo.db` is exposed for exactly this). Every lookup is
 * workspace-scoped: a runner from another workspace is indistinguishable from
 * a missing one.
 *
 * Name matching on register is an exact, case-sensitive match on the trimmed
 * name within one workspace. The table has no unique constraint on name, so
 * the register lookup + update/insert runs inside one `BEGIN IMMEDIATE`
 * transaction (`repo.transaction`), which keeps two registers in the same
 * process from creating duplicate rows.
 */

import type { Repository } from "../db/repository.ts";
import { newId } from "../lib/crypto.ts";

/** Values the table's CHECK constraint allows; routes only write the first three. */
export type RunnerStatus = "online" | "busy" | "offline" | "disabled";
/** Statuses a heartbeat may set. */
export type RunnerHeartbeatStatus = "online" | "busy" | "offline";

export interface RunnerRow {
  id: string;
  workspaceId: string;
  name: string;
  status: RunnerStatus;
  capabilities: string[];
  lastHeartbeatAt: string | null;
  createdBy: string | null;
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

function parseCapabilities(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    // A corrupt value reads as no capabilities rather than failing the list.
  }
  return [];
}

function toRunner(row: Row): RunnerRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    status: str(row.status) as RunnerStatus,
    capabilities: parseCapabilities(row.capabilities_json),
    lastHeartbeatAt: nullableStr(row.last_heartbeat_at),
    createdBy: nullableStr(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

/**
 * The public shape. `capabilities` is always a parsed JSON array; there is no
 * lease token or other secret on a runner row.
 */
export function runnerDto(row: RunnerRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    status: row.status,
    capabilities: row.capabilities,
    lastHeartbeatAt: row.lastHeartbeatAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Oldest first, with rowid as the tie-breaker for same-millisecond creates. */
export function listRunners(repo: Repository, workspaceId: string): RunnerRow[] {
  const rows = repo.db
    .prepare("SELECT * FROM runners WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(workspaceId) as Row[];
  return rows.map(toRunner);
}

/** Workspace-scoped lookup: another workspace's runner reads as missing. */
export function runnerById(repo: Repository, workspaceId: string, id: string): RunnerRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM runners WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toRunner(row) : undefined;
}

export interface RegisterRunnerInput {
  workspaceId: string;
  name: string;
  /**
   * Undefined means "not supplied": a new row stores `[]`, while an existing
   * runner keeps the capabilities it already had.
   */
  capabilities?: string[];
  createdBy: string;
  nowIso: string;
}

export interface RegisterRunnerResult {
  runner: RunnerRow;
  created: boolean;
}

/**
 * Upsert by (workspace_id, name). Re-registering an existing name updates its
 * capabilities, marks it online and stamps a fresh heartbeat; it keeps its id
 * and original created_by/created_at. Returns the row plus whether it was new.
 */
export function registerRunner(repo: Repository, input: RegisterRunnerInput): RegisterRunnerResult {
  return repo.transaction(() => {
    const raw = repo.db
      .prepare(
        `SELECT * FROM runners
          WHERE workspace_id = ? AND name = ?
          ORDER BY created_at ASC, rowid ASC
          LIMIT 1`,
      )
      .get(input.workspaceId, input.name) as Row | undefined;

    if (raw) {
      const existing = toRunner(raw);
      const capabilities = input.capabilities ?? existing.capabilities;
      repo.db
        .prepare(
          `UPDATE runners
              SET capabilities_json = ?, status = 'online', last_heartbeat_at = ?, updated_at = ?
            WHERE id = ? AND workspace_id = ?`,
        )
        .run(JSON.stringify(capabilities), input.nowIso, input.nowIso, existing.id, input.workspaceId);
      const runner = runnerById(repo, input.workspaceId, existing.id) as RunnerRow;
      return { runner, created: false };
    }

    const id = newId("rtr");
    const capabilities = input.capabilities ?? [];
    repo.db
      .prepare(
        `INSERT INTO runners
           (id, workspace_id, name, status, capabilities_json, last_heartbeat_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'online', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.name,
        JSON.stringify(capabilities),
        input.nowIso,
        input.createdBy,
        input.nowIso,
        input.nowIso,
      );
    const runner = runnerById(repo, input.workspaceId, id) as RunnerRow;
    return { runner, created: true };
  });
}

export interface HeartbeatRunnerInput {
  status: RunnerHeartbeatStatus;
  nowIso: string;
}

/**
 * Record a heartbeat: refresh `last_heartbeat_at` and `updated_at`, set the
 * status, and return the updated row. Undefined when the runner is unknown or
 * belongs to another workspace.
 */
export function heartbeatRunner(
  repo: Repository,
  workspaceId: string,
  id: string,
  input: HeartbeatRunnerInput,
): RunnerRow | undefined {
  return repo.transaction(() => {
    const existing = runnerById(repo, workspaceId, id);
    if (!existing) return undefined;
    repo.db
      .prepare(
        `UPDATE runners
            SET status = ?, last_heartbeat_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(input.status, input.nowIso, input.nowIso, existing.id, workspaceId);
    return runnerById(repo, workspaceId, existing.id);
  });
}

export function deleteRunner(repo: Repository, workspaceId: string, id: string): boolean {
  const result = repo.db
    .prepare("DELETE FROM runners WHERE id = ? AND workspace_id = ?")
    .run(id, workspaceId);
  return Number(result.changes) > 0;
}
