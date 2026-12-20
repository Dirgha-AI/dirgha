/**
 * Per-Avatar connected-device registry persistence (Wave 2 + Wave 4).
 *
 * The `avatar_computers` table is created in `db/schema.ts` and belongs to
 * this slice, so the statements live here beside the row mapper instead of
 * widening the shared repository (`repo.db` is exposed for exactly this).
 * Every lookup is workspace- and Avatar-scoped: a computer from another
 * workspace or another Avatar is indistinguishable from a missing one.
 *
 * Wave 4 widens the record into a device registry: device kinds (laptop,
 * workstation, server, gpu, robot plus the legacy worktree/local/docker/remote
 * values), canonical states (online, offline, busy, revoked, plus the
 * takeover control state), structured capabilities (arch, gpu, tools), owner
 * scoping, leases and a sanitized connection reference. Connection references
 * never contain private key material; identity files are stored as path
 * references only.
 */

import type { Repository } from "../db/repository.ts";

/** Device kinds. The first four are the original Wave 2 work locations. */
export const COMPUTER_KINDS = [
  "worktree",
  "local",
  "docker",
  "remote",
  "laptop",
  "workstation",
  "server",
  "gpu",
  "robot",
] as const;
export type ComputerKind = (typeof COMPUTER_KINDS)[number];

/** Device kinds that describe a physical or remote machine. */
export const DEVICE_KINDS = ["laptop", "workstation", "server", "gpu", "robot"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

/** Values the table's CHECK constraint allows. */
export const COMPUTER_STATUSES = ["offline", "online", "busy", "takeover", "revoked"] as const;
export type ComputerStatus = (typeof COMPUTER_STATUSES)[number];

/** Statuses a heartbeat may set. `revoked` is terminal; `takeover` is human control. */
export const COMPUTER_HEARTBEAT_STATUSES = ["online", "busy", "offline"] as const;
export type ComputerHeartbeatStatus = (typeof COMPUTER_HEARTBEAT_STATUSES)[number];

/** Sanitized remote connection reference; never key material. */
export interface ComputerConnection {
  protocol: "ssh";
  host: string;
  port: number;
  user: string | null;
  identityFile: string | null;
  proxyJump: string | null;
  knownHostsFile: string | null;
  alias: string | null;
  source: string;
}

export interface AvatarComputerRow {
  id: string;
  workspaceId: string;
  avatarId: string;
  ownerId: string | null;
  label: string;
  kind: ComputerKind;
  status: ComputerStatus;
  rootPath: string | null;
  capabilities: string[];
  arch: string | null;
  gpu: string | null;
  tools: string[];
  lastSeenAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  takeoverBy: string | null;
  takeoverAt: string | null;
  revokedAt: string | null;
  connection: ComputerConnection | null;
  createdAt: string;
  updatedAt: string;
}

/** Store-level state conflicts surfaced as HTTP 409 by the routes. */
export type ComputerConflictCode = "revoked" | "lease_conflict" | "not_lease_owner";

export class ComputerConflictError extends Error {
  readonly code: ComputerConflictCode;
  constructor(code: ComputerConflictCode, message: string) {
    super(message);
    this.name = "ComputerConflictError";
    this.code = code;
  }
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

/** Parse `capabilities_json`, degrading to `[]` for anything malformed. */
export function parseComputerCapabilities(raw: unknown): string[] {
  return parseStringArray(raw);
}

/** Parse `tools_json`, degrading to `[]` for anything malformed. */
export function parseComputerTools(raw: unknown): string[] {
  return parseStringArray(raw);
}

/** Parse `connection_json`, dropping anything that is not a safe connection ref. */
export function parseComputerConnection(raw: unknown): ComputerConnection | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.protocol !== "ssh") return null;
  const host = typeof record.host === "string" ? record.host : "";
  if (!host) return null;
  const port = typeof record.port === "number" && Number.isInteger(record.port) ? record.port : 22;
  return {
    protocol: "ssh",
    host,
    port,
    user: nullableStr(record.user),
    identityFile: nullableStr(record.identityFile),
    proxyJump: nullableStr(record.proxyJump),
    knownHostsFile: nullableStr(record.knownHostsFile),
    alias: nullableStr(record.alias),
    source: typeof record.source === "string" ? record.source : "manual",
  };
}

function toComputerRow(row: Row): AvatarComputerRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    avatarId: str(row.avatar_id),
    ownerId: nullableStr(row.owner_id),
    label: str(row.label),
    kind: str(row.kind) as ComputerKind,
    status: str(row.status) as ComputerStatus,
    rootPath: nullableStr(row.root_path),
    capabilities: parseComputerCapabilities(row.capabilities_json),
    arch: nullableStr(row.arch),
    gpu: nullableStr(row.gpu),
    tools: parseComputerTools(row.tools_json),
    lastSeenAt: nullableStr(row.last_seen_at),
    leaseOwner: nullableStr(row.lease_owner),
    leaseExpiresAt: nullableStr(row.lease_expires_at),
    takeoverBy: nullableStr(row.takeover_by),
    takeoverAt: nullableStr(row.takeover_at),
    revokedAt: nullableStr(row.revoked_at),
    connection: parseComputerConnection(row.connection_json),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

/** Public shape: camelCase and never a raw snake_case row or key material. */
export function computerDto(row: AvatarComputerRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    avatarId: row.avatarId,
    ownerId: row.ownerId,
    label: row.label,
    kind: row.kind,
    status: row.status,
    rootPath: row.rootPath,
    capabilities: row.capabilities,
    arch: row.arch,
    gpu: row.gpu,
    tools: row.tools,
    lastSeenAt: row.lastSeenAt,
    leaseOwner: row.leaseOwner,
    leaseExpiresAt: row.leaseExpiresAt,
    takeoverBy: row.takeoverBy,
    takeoverAt: row.takeoverAt,
    revokedAt: row.revokedAt,
    connection: row.connection,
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
  ownerId?: string | null;
  label: string;
  kind: ComputerKind;
  rootPath: string | null;
  capabilities: string[];
  arch?: string | null;
  gpu?: string | null;
  tools?: string[];
  connection?: ComputerConnection | null;
  nowIso: string;
}

/**
 * Insert a newly registered device. It always starts `offline` with no
 * heartbeat, lease or takeover; the device marks itself live via heartbeat.
 */
export function createAvatarComputer(
  repo: Repository,
  input: CreateAvatarComputerInput,
): AvatarComputerRow {
  repo.db
    .prepare(
      `INSERT INTO avatar_computers
         (id, workspace_id, avatar_id, owner_id, label, kind, status, root_path,
          capabilities_json, arch, gpu, tools_json, last_seen_at, lease_owner,
          lease_expires_at, takeover_by, takeover_at, revoked_at, connection_json,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'offline', ?, ?, ?, ?, ?, NULL, NULL, NULL,
               NULL, NULL, NULL, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.avatarId,
      input.ownerId ?? null,
      input.label,
      input.kind,
      input.rootPath,
      JSON.stringify(input.capabilities),
      input.arch ?? null,
      input.gpu ?? null,
      JSON.stringify(input.tools ?? []),
      input.connection ? JSON.stringify(input.connection) : null,
      input.nowIso,
      input.nowIso,
    );
  return avatarComputerById(repo, input.workspaceId, input.avatarId, input.id) as AvatarComputerRow;
}

export interface HeartbeatAvatarComputerInput {
  status: ComputerHeartbeatStatus;
  nowIso: string;
  /** Optional lease holder renewing its lease with the heartbeat. */
  leaseOwner?: string | null;
}

function assertNotRevoked(existing: AvatarComputerRow): void {
  if (existing.status === "revoked" || existing.revokedAt !== null) {
    throw new ComputerConflictError("revoked", "Computer has been revoked");
  }
}

function leaseActive(existing: AvatarComputerRow, nowIso: string): boolean {
  if (!existing.leaseOwner || !existing.leaseExpiresAt) return false;
  const expires = Date.parse(existing.leaseExpiresAt);
  return Number.isFinite(expires) && expires > Date.parse(nowIso);
}

/**
 * Record a heartbeat: refresh `last_seen_at` and `updated_at`, set the status.
 * When `leaseOwner` is supplied and a different owner holds an unexpired
 * lease, the heartbeat is refused. Revoked devices refuse all heartbeats.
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
    assertNotRevoked(existing);
    const incomingOwner = input.leaseOwner ?? null;
    if (
      incomingOwner !== null &&
      existing.leaseOwner !== null &&
      existing.leaseOwner !== incomingOwner &&
      leaseActive(existing, input.nowIso)
    ) {
      throw new ComputerConflictError("lease_conflict", "Computer is leased to another owner");
    }
    const leaseOwner = incomingOwner !== null ? incomingOwner : existing.leaseOwner;
    const leaseExpiresAt =
      incomingOwner !== null && existing.leaseExpiresAt && existing.leaseOwner === incomingOwner
        ? existing.leaseExpiresAt
        : existing.leaseExpiresAt;
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET status = ?, last_seen_at = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(
        input.status,
        input.nowIso,
        leaseOwner,
        leaseExpiresAt,
        input.nowIso,
        existing.id,
        workspaceId,
        avatarId,
      );
    return avatarComputerById(repo, workspaceId, avatarId, existing.id);
  });
}

export interface TakeoverAvatarComputerInput {
  userId: string;
  nowIso: string;
  ttlMs?: number;
}

/**
 * Hand control to a human: status becomes `takeover`, recording who and when.
 * The takeover also holds a lease until released or expired.
 */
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
    assertNotRevoked(existing);
    const ttlMs = input.ttlMs ?? 15 * 60 * 1000;
    const leaseExpiresAt = new Date(Date.parse(input.nowIso) + ttlMs).toISOString();
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET status = 'takeover', takeover_by = ?, takeover_at = ?, lease_owner = ?,
                lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(
        input.userId,
        input.nowIso,
        input.userId,
        leaseExpiresAt,
        input.nowIso,
        existing.id,
        workspaceId,
        avatarId,
      );
    return avatarComputerById(repo, workspaceId, avatarId, existing.id);
  });
}

export interface AcquireLeaseInput {
  owner: string;
  ttlMs?: number;
  nowIso: string;
}

/**
 * Acquire or renew a lease. An active lease held by another owner is refused
 * with `lease_conflict`; an expired lease is reclaimed. Acquiring a lease marks
 * the device `busy`.
 */
export function acquireAvatarComputerLease(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  id: string,
  input: AcquireLeaseInput,
): AvatarComputerRow | undefined {
  return repo.transaction(() => {
    const existing = avatarComputerById(repo, workspaceId, avatarId, id);
    if (!existing) return undefined;
    assertNotRevoked(existing);
    if (
      existing.leaseOwner !== null &&
      existing.leaseOwner !== input.owner &&
      leaseActive(existing, input.nowIso)
    ) {
      throw new ComputerConflictError("lease_conflict", "Computer is leased to another owner");
    }
    const ttlMs = input.ttlMs ?? 10 * 60 * 1000;
    const leaseExpiresAt = new Date(Date.parse(input.nowIso) + ttlMs).toISOString();
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET lease_owner = ?, lease_expires_at = ?, status = 'busy', updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(input.owner, leaseExpiresAt, input.nowIso, existing.id, workspaceId, avatarId);
    return avatarComputerById(repo, workspaceId, avatarId, existing.id);
  });
}

export interface ReleaseLeaseInput {
  owner?: string | null;
  nowIso: string;
}

/**
 * Release a lease. When an active lease exists, a supplied owner must match;
 * an approver without an owner may force-release. Status returns to `online`
 * when it was `busy`.
 */
export function releaseAvatarComputerLease(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  id: string,
  input: ReleaseLeaseInput,
): AvatarComputerRow | undefined {
  return repo.transaction(() => {
    const existing = avatarComputerById(repo, workspaceId, avatarId, id);
    if (!existing) return undefined;
    assertNotRevoked(existing);
    if (
      input.owner &&
      existing.leaseOwner !== null &&
      existing.leaseOwner !== input.owner &&
      leaseActive(existing, input.nowIso)
    ) {
      throw new ComputerConflictError("not_lease_owner", "Lease belongs to another owner");
    }
    const nextStatus = existing.status === "busy" ? "online" : existing.status;
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET lease_owner = NULL, lease_expires_at = NULL, status = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(nextStatus, input.nowIso, existing.id, workspaceId, avatarId);
    return avatarComputerById(repo, workspaceId, avatarId, existing.id);
  });
}

/**
 * Return control to the Avatar: clear takeover and lease fields and mark the
 * device `online`. `last_seen_at` is untouched because a release is not a
 * heartbeat. Revoked devices cannot be released.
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
    assertNotRevoked(existing);
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET status = 'online', takeover_by = NULL, takeover_at = NULL,
                lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(nowIso, existing.id, workspaceId, avatarId);
    return avatarComputerById(repo, workspaceId, avatarId, existing.id);
  });
}

/**
 * Revoke a device. Terminal: clears leases/takeover, records `revoked_at`, and
 * refuses later heartbeats, leases and takeovers. Idempotent.
 */
export function revokeAvatarComputer(
  repo: Repository,
  workspaceId: string,
  avatarId: string,
  id: string,
  nowIso: string,
): AvatarComputerRow | undefined {
  return repo.transaction(() => {
    const existing = avatarComputerById(repo, workspaceId, avatarId, id);
    if (!existing) return undefined;
    if (existing.status === "revoked") return existing;
    repo.db
      .prepare(
        `UPDATE avatar_computers
            SET status = 'revoked', revoked_at = ?, takeover_by = NULL, takeover_at = NULL,
                lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND avatar_id = ?`,
      )
      .run(nowIso, nowIso, existing.id, workspaceId, avatarId);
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
