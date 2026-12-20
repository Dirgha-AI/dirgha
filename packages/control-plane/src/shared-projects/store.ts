/**
 * Shared project persistence: comments, steer messages, presence and audit.
 *
 * All reads are workspace-scoped. Rows use the shared `repo.db` handle beside
 * their mappers, following the Avatars slice pattern. Presence expiry is
 * enforced on read against the supplied clock, so a dead viewer disappears
 * without needing a background sweeper.
 */

import type { Repository } from "../db/repository.ts";
import { automationRunDto, type AutomationRunRow } from "../automations/store.ts";
import { newId } from "../lib/crypto.ts";

type Row = Record<string, unknown>;

export type SharedCommentTargetKind = "run" | "step";
export type SharedSteerStatus = "queued" | "delivered" | "cancelled";
export type SharedPresenceSurface = "desktop" | "web" | "cli" | "mobile";
export type SharedPresenceTargetKind = "project" | "run";

export const PRESENCE_SURFACES: readonly SharedPresenceSurface[] = ["desktop", "web", "cli", "mobile"] as const;
export const PRESENCE_TARGET_KINDS: readonly SharedPresenceTargetKind[] = ["project", "run"] as const;
export const STEER_STATUSES: readonly SharedSteerStatus[] = ["queued", "delivered", "cancelled"] as const;

export const PRESENCE_DEFAULT_TTL_SECONDS = 30;
export const PRESENCE_MIN_TTL_SECONDS = 1;
export const PRESENCE_MAX_TTL_SECONDS = 600;
export const COMMENT_BODY_MAX_LENGTH = 4000;
export const STEER_BODY_MAX_LENGTH = 4000;

export interface SharedCommentRow {
  id: string;
  workspaceId: string;
  runId: string;
  targetKind: SharedCommentTargetKind;
  stepId: string | null;
  replyTo: string | null;
  body: string;
  authorUserId: string;
  createdAt: string;
  updatedAt: string | null;
  editedAt: string | null;
  deletedAt: string | null;
  deletedBy: string | null;
}

export interface SharedCommentDto {
  id: string;
  workspaceId: string;
  runId: string;
  targetKind: SharedCommentTargetKind;
  stepId: string | null;
  replyTo: string | null;
  body: string;
  authorUserId: string;
  authorEmail: string;
  authorName: string;
  createdAt: string;
  updatedAt: string | null;
  editedAt: string | null;
  deleted: boolean;
  deletedAt: string | null;
  deletedBy: string | null;
}

export interface SharedSteerRow {
  id: string;
  workspaceId: string;
  runId: string;
  body: string;
  authorUserId: string;
  status: SharedSteerStatus;
  createdAt: string;
  deliveredAt: string | null;
  deliveredBy: string | null;
  cancelledAt: string | null;
}

export interface SharedSteerDto {
  id: string;
  workspaceId: string;
  runId: string;
  body: string;
  authorUserId: string;
  authorEmail: string;
  authorName: string;
  status: SharedSteerStatus;
  createdAt: string;
  deliveredAt: string | null;
  deliveredBy: string | null;
  cancelledAt: string | null;
}

export interface SharedPresenceRow {
  workspaceId: string;
  userId: string;
  surface: SharedPresenceSurface;
  targetKind: SharedPresenceTargetKind;
  targetId: string;
  lastSeenAt: string;
  expiresAt: string;
}

export interface SharedPresenceDto {
  workspaceId: string;
  userId: string;
  email: string;
  name: string;
  surface: SharedPresenceSurface;
  targetKind: SharedPresenceTargetKind;
  targetId: string | null;
  lastSeenAt: string;
  expiresAt: string;
  online: boolean;
}

export interface SharedAuditRow {
  id: string;
  workspaceId: string;
  actorUserId: string | null;
  actorEmail: string | null;
  action: string;
  targetKind: string;
  targetId: string | null;
  data: unknown;
  createdAt: string;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function toCommentRow(row: Row): SharedCommentRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    runId: str(row.run_id),
    targetKind: str(row.target_kind) === "step" ? "step" : "run",
    stepId: nullableStr(row.step_id),
    replyTo: nullableStr(row.reply_to),
    body: str(row.body),
    authorUserId: str(row.author_user_id),
    createdAt: str(row.created_at),
    updatedAt: nullableStr(row.updated_at),
    editedAt: nullableStr(row.edited_at),
    deletedAt: nullableStr(row.deleted_at),
    deletedBy: nullableStr(row.deleted_by),
  };
}

function toSteerRow(row: Row): SharedSteerRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    runId: str(row.run_id),
    body: str(row.body),
    authorUserId: str(row.author_user_id),
    status: str(row.status) as SharedSteerStatus,
    createdAt: str(row.created_at),
    deliveredAt: nullableStr(row.delivered_at),
    deliveredBy: nullableStr(row.delivered_by),
    cancelledAt: nullableStr(row.cancelled_at),
  };
}

function toPresenceRow(row: Row): SharedPresenceRow {
  return {
    workspaceId: str(row.workspace_id),
    userId: str(row.user_id),
    surface: str(row.surface) as SharedPresenceSurface,
    targetKind: str(row.target_kind) === "run" ? "run" : "project",
    targetId: str(row.target_id),
    lastSeenAt: str(row.last_seen_at),
    expiresAt: str(row.expires_at),
  };
}

function toAuditRow(row: Row): SharedAuditRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    actorUserId: nullableStr(row.actor_user_id),
    actorEmail: nullableStr(row.actor_email),
    action: str(row.action),
    targetKind: str(row.target_kind),
    targetId: nullableStr(row.target_id),
    data: parseJson(row.data_json),
    createdAt: str(row.created_at),
  };
}

export function sharedCommentDto(repo: Repository, row: SharedCommentRow): SharedCommentDto {
  const author = repo.userById(row.authorUserId);
  const deleted = row.deletedAt !== null;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    runId: row.runId,
    targetKind: row.targetKind,
    stepId: row.stepId,
    replyTo: row.replyTo,
    body: deleted ? "[deleted]" : row.body,
    authorUserId: row.authorUserId,
    authorEmail: author?.email ?? "",
    authorName: author?.name ?? "",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    editedAt: row.editedAt,
    deleted,
    deletedAt: row.deletedAt,
    deletedBy: row.deletedBy,
  };
}

export function sharedSteerDto(repo: Repository, row: SharedSteerRow): SharedSteerDto {
  const author = repo.userById(row.authorUserId);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    runId: row.runId,
    body: row.body,
    authorUserId: row.authorUserId,
    authorEmail: author?.email ?? "",
    authorName: author?.name ?? "",
    status: row.status,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt,
    deliveredBy: row.deliveredBy,
    cancelledAt: row.cancelledAt,
  };
}

export function sharedPresenceDto(repo: Repository, row: SharedPresenceRow): SharedPresenceDto {
  const user = repo.userById(row.userId);
  return {
    workspaceId: row.workspaceId,
    userId: row.userId,
    email: user?.email ?? "",
    name: user?.name ?? "",
    surface: row.surface,
    targetKind: row.targetKind,
    targetId: row.targetKind === "run" ? row.targetId : null,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    online: true,
  };
}

// ── comments ───────────────────────────────────────────────────────────────

export interface CreateSharedCommentInput {
  id: string;
  workspaceId: string;
  runId: string;
  targetKind: SharedCommentTargetKind;
  stepId: string | null;
  replyTo: string | null;
  body: string;
  authorUserId: string;
  createdAt: string;
}

export function createSharedComment(repo: Repository, input: CreateSharedCommentInput): SharedCommentRow {
  repo.db
    .prepare(
      `INSERT INTO shared_project_comments
         (id, workspace_id, run_id, target_kind, step_id, reply_to, body,
          author_user_id, created_at, updated_at, edited_at, deleted_at, deleted_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.runId,
      input.targetKind,
      input.stepId,
      input.replyTo,
      input.body,
      input.authorUserId,
      input.createdAt,
    );
  return sharedCommentById(repo, input.workspaceId, input.id) as SharedCommentRow;
}

export function sharedCommentById(
  repo: Repository,
  workspaceId: string,
  id: string,
): SharedCommentRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM shared_project_comments WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toCommentRow(row) : undefined;
}

export function listSharedComments(
  repo: Repository,
  workspaceId: string,
  opts: { runId?: string; limit?: number; order?: "asc" | "desc" } = {},
): SharedCommentRow[] {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const order = opts.order === "asc" ? "ASC" : "DESC";
  if (opts.runId) {
    const rows = repo.db
      .prepare(
        `SELECT * FROM shared_project_comments
          WHERE workspace_id = ? AND run_id = ?
          ORDER BY created_at ${order}, rowid ${order} LIMIT ?`,
      )
      .all(workspaceId, opts.runId, limit) as Row[];
    return rows.map(toCommentRow);
  }
  const rows = repo.db
    .prepare(
      `SELECT * FROM shared_project_comments
        WHERE workspace_id = ?
        ORDER BY created_at ${order}, rowid ${order} LIMIT ?`,
    )
    .all(workspaceId, limit) as Row[];
  return rows.map(toCommentRow);
}

export function updateSharedComment(
  repo: Repository,
  workspaceId: string,
  id: string,
  body: string,
  nowIso: string,
): SharedCommentRow | undefined {
  repo.db
    .prepare(
      `UPDATE shared_project_comments
          SET body = ?, updated_at = ?, edited_at = ?
        WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .run(body, nowIso, nowIso, id, workspaceId);
  return sharedCommentById(repo, workspaceId, id);
}

export function softDeleteSharedComment(
  repo: Repository,
  workspaceId: string,
  id: string,
  byUserId: string,
  nowIso: string,
): SharedCommentRow | undefined {
  repo.db
    .prepare(
      `UPDATE shared_project_comments
          SET deleted_at = ?, deleted_by = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    )
    .run(nowIso, byUserId, nowIso, id, workspaceId);
  return sharedCommentById(repo, workspaceId, id);
}

// ── steer messages ─────────────────────────────────────────────────────────

export interface CreateSharedSteerInput {
  id: string;
  workspaceId: string;
  runId: string;
  body: string;
  authorUserId: string;
  createdAt: string;
}

export function createSharedSteer(repo: Repository, input: CreateSharedSteerInput): SharedSteerRow {
  repo.db
    .prepare(
      `INSERT INTO shared_project_steers
         (id, workspace_id, run_id, body, author_user_id, status, created_at,
          delivered_at, delivered_by, cancelled_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, NULL)`,
    )
    .run(input.id, input.workspaceId, input.runId, input.body, input.authorUserId, input.createdAt);
  return sharedSteerById(repo, input.workspaceId, input.id) as SharedSteerRow;
}

export function sharedSteerById(repo: Repository, workspaceId: string, id: string): SharedSteerRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM shared_project_steers WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toSteerRow(row) : undefined;
}

export function listSharedSteers(
  repo: Repository,
  workspaceId: string,
  runId: string,
  status?: SharedSteerStatus,
): SharedSteerRow[] {
  if (status) {
    const rows = repo.db
      .prepare(
        `SELECT * FROM shared_project_steers
          WHERE workspace_id = ? AND run_id = ? AND status = ?
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(workspaceId, runId, status) as Row[];
    return rows.map(toSteerRow);
  }
  const rows = repo.db
    .prepare(
      `SELECT * FROM shared_project_steers
        WHERE workspace_id = ? AND run_id = ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(workspaceId, runId) as Row[];
  return rows.map(toSteerRow);
}

export function markSharedSteerDelivered(
  repo: Repository,
  workspaceId: string,
  id: string,
  byUserId: string,
  nowIso: string,
): SharedSteerRow | undefined {
  repo.db
    .prepare(
      `UPDATE shared_project_steers
          SET status = 'delivered', delivered_at = ?, delivered_by = ?
        WHERE id = ? AND workspace_id = ? AND status = 'queued'`,
    )
    .run(nowIso, byUserId, id, workspaceId);
  return sharedSteerById(repo, workspaceId, id);
}

// ── presence ───────────────────────────────────────────────────────────────

export interface HeartbeatPresenceInput {
  workspaceId: string;
  userId: string;
  surface: SharedPresenceSurface;
  targetKind: SharedPresenceTargetKind;
  targetId: string;
  nowIso: string;
  ttlSeconds: number;
}

export function heartbeatPresence(
  repo: Repository,
  input: HeartbeatPresenceInput,
): { row: SharedPresenceRow; joined: boolean } {
  const existing = repo.db
    .prepare(
      `SELECT * FROM shared_project_presence
        WHERE workspace_id = ? AND user_id = ? AND surface = ? AND target_kind = ? AND target_id = ?`,
    )
    .get(input.workspaceId, input.userId, input.surface, input.targetKind, input.targetId) as Row | undefined;
  const nowMs = Date.parse(input.nowIso);
  const expiresAt = new Date(nowMs + input.ttlSeconds * 1000).toISOString();
  const joined = !existing || str(existing.expires_at) <= input.nowIso;
  repo.db
    .prepare(
      `INSERT INTO shared_project_presence
         (workspace_id, user_id, surface, target_kind, target_id, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, user_id, surface, target_kind, target_id)
       DO UPDATE SET last_seen_at = excluded.last_seen_at, expires_at = excluded.expires_at`,
    )
    .run(
      input.workspaceId,
      input.userId,
      input.surface,
      input.targetKind,
      input.targetId,
      input.nowIso,
      expiresAt,
    );
  return {
    row: {
      workspaceId: input.workspaceId,
      userId: input.userId,
      surface: input.surface,
      targetKind: input.targetKind,
      targetId: input.targetId,
      lastSeenAt: input.nowIso,
      expiresAt,
    },
    joined,
  };
}

export function listActivePresence(
  repo: Repository,
  workspaceId: string,
  nowIso: string,
  filter: { targetKind?: SharedPresenceTargetKind; targetId?: string } = {},
): SharedPresenceRow[] {
  const clauses = ["workspace_id = ?", "expires_at > ?"];
  const params: string[] = [workspaceId, nowIso];
  if (filter.targetKind) {
    clauses.push("target_kind = ?");
    params.push(filter.targetKind);
  }
  if (filter.targetId !== undefined) {
    clauses.push("target_id = ?");
    params.push(filter.targetId);
  }
  const rows = repo.db
    .prepare(
      `SELECT * FROM shared_project_presence
        WHERE ${clauses.join(" AND ")}
        ORDER BY last_seen_at DESC, user_id ASC`,
    )
    .all(...params) as Row[];
  return rows.map(toPresenceRow);
}

export function removePresence(
  repo: Repository,
  workspaceId: string,
  userId: string,
  filter: { surface?: SharedPresenceSurface; targetKind?: SharedPresenceTargetKind; targetId?: string } = {},
): SharedPresenceRow[] {
  const clauses = ["workspace_id = ?", "user_id = ?"];
  const params: string[] = [workspaceId, userId];
  if (filter.surface) {
    clauses.push("surface = ?");
    params.push(filter.surface);
  }
  if (filter.targetKind) {
    clauses.push("target_kind = ?");
    params.push(filter.targetKind);
  }
  if (filter.targetId !== undefined) {
    clauses.push("target_id = ?");
    params.push(filter.targetId);
  }
  const rows = repo.db
    .prepare(`SELECT * FROM shared_project_presence WHERE ${clauses.join(" AND ")}`)
    .all(...params) as Row[];
  if (rows.length === 0) return [];
  repo.db.prepare(`DELETE FROM shared_project_presence WHERE ${clauses.join(" AND ")}`).run(...params);
  return rows.map(toPresenceRow);
}

// ── audit ──────────────────────────────────────────────────────────────────

export interface AppendSharedAuditInput {
  workspaceId: string;
  actorUserId: string | null;
  actorEmail: string | null;
  action: string;
  targetKind: string;
  targetId: string | null;
  data: unknown;
  createdAt: string;
}

export function appendSharedAudit(repo: Repository, input: AppendSharedAuditInput): SharedAuditRow {
  const id = newId("spaud");
  repo.db
    .prepare(
      `INSERT INTO shared_project_audit
         (id, workspace_id, actor_user_id, actor_email, action, target_kind, target_id, data_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.workspaceId,
      input.actorUserId,
      input.actorEmail,
      input.action,
      input.targetKind,
      input.targetId,
      JSON.stringify(input.data ?? {}),
      input.createdAt,
    );
  return {
    id,
    workspaceId: input.workspaceId,
    actorUserId: input.actorUserId,
    actorEmail: input.actorEmail,
    action: input.action,
    targetKind: input.targetKind,
    targetId: input.targetId,
    data: input.data ?? {},
    createdAt: input.createdAt,
  };
}

export function listSharedAudit(repo: Repository, workspaceId: string, limit = 100): SharedAuditRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM shared_project_audit
        WHERE workspace_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Row[];
  return rows.map(toAuditRow);
}

// ── snapshot helpers ───────────────────────────────────────────────────────

export interface ActiveRunSnapshot {
  id: string;
  automationId: string;
  automationName: string | null;
  avatarId: string | null;
  avatarName: string | null;
  relayId: string | null;
  relayName: string | null;
  run: ReturnType<typeof automationRunDto>;
}

interface ActiveRunRow extends Row {
  automation_name?: unknown;
  avatar_id?: unknown;
  avatar_name?: unknown;
  relay_id?: unknown;
  relay_name?: unknown;
}

export function listActiveRunSnapshots(repo: Repository, workspaceId: string, limit = 50): ActiveRunSnapshot[] {
  const rows = repo.db
    .prepare(
      `SELECT ar.*,
              a.name AS automation_name,
              a.avatar_id AS avatar_id,
              av.name AS avatar_name,
              rl.id AS relay_id,
              rl.name AS relay_name
         FROM automation_runs ar
         JOIN automations a ON a.id = ar.automation_id
         LEFT JOIN avatars av ON av.id = a.avatar_id
         LEFT JOIN avatar_relay_legs leg ON leg.id = ar.relay_leg_id
         LEFT JOIN avatar_relays rl ON rl.id = leg.relay_id
        WHERE ar.workspace_id = ? AND ar.status IN ('queued','running')
        ORDER BY ar.created_at DESC, ar.rowid DESC
        LIMIT ?`,
    )
    .all(workspaceId, Math.min(Math.max(limit, 1), 100)) as ActiveRunRow[];

  return rows.map((row) => {
    const runRow: AutomationRunRow = {
      id: str(row.id),
      automationId: str(row.automation_id),
      workspaceId: str(row.workspace_id),
      status: str(row.status) as AutomationRunRow["status"],
      trigger: str(row.trigger) as AutomationRunRow["trigger"],
      runId: nullableStr(row.run_id),
      error: nullableStr(row.error),
      relayLegId: nullableStr(row.relay_leg_id),
      priority: Number(row.priority ?? 1),
      requiredCapabilities: (() => {
        const caps = parseJson(row.required_capabilities_json);
        return Array.isArray(caps) ? caps.filter((c): c is string => typeof c === "string") : [];
      })(),
      createdAt: str(row.created_at),
      startedAt: nullableStr(row.started_at),
      finishedAt: nullableStr(row.finished_at),
      attempt: Number(row.attempt ?? 0),
      maxAttempts: Number(row.max_attempts ?? 3),
      leaseOwner: nullableStr(row.lease_owner),
      leaseExpiresAt: nullableStr(row.lease_expires_at),
      heartbeatAt: nullableStr(row.heartbeat_at),
      nextAttemptAt: nullableStr(row.next_attempt_at),
      checkpointSeq: Number(row.checkpoint_seq ?? 0),
      checkpoint: parseJson(row.checkpoint_json),
      maxRuntimeMs: row.max_runtime_ms === null || row.max_runtime_ms === undefined
        ? 900_000
        : Number(row.max_runtime_ms),
      deadlineAt: nullableStr(row.deadline_at),
      scheduledFor: nullableStr(row.scheduled_for),
      updatedAt: nullableStr(row.updated_at) ?? str(row.created_at),
      resumeWithoutAttempt: Number(row.resume_without_attempt ?? 0) === 1,
      waitResult: parseJson(row.wait_result_json),
    };
    return {
      id: runRow.id,
      automationId: runRow.automationId,
      automationName: nullableStr(row.automation_name),
      avatarId: nullableStr(row.avatar_id),
      avatarName: nullableStr(row.avatar_name),
      relayId: nullableStr(row.relay_id),
      relayName: nullableStr(row.relay_name),
      run: automationRunDto(runRow),
    };
  });
}
