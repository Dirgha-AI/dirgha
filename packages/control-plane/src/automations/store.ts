/**
 * Automations persistence and the due-run scheduler.
 *
 * The tables belong to this slice, so the statements live here beside the row
 * mappers instead of widening the shared repository (`repo.db` is exposed for
 * exactly this). Every read that a caller can reach over HTTP is
 * workspace-scoped: an automation from another workspace is indistinguishable
 * from a missing one.
 *
 * The scheduler is intentionally small: `runDueAutomations` does one due check
 * inside a write transaction, and the timer is opt-in through
 * `DIRGHA_AUTOMATIONS_ENABLED=1`, unref'd so it never holds the process open.
 */

import type { AppContext } from "../http/context.ts";
import type { Repository } from "../db/repository.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { safeEqualHex } from "../http/guards.ts";
import {
  CATCH_UP_GRACE_MS,
  nextRunAt,
  type AutomationTriggerType,
  type CatchUpPolicy,
} from "./schedule.ts";

export type AutomationRunStatus = "queued" | "running" | "succeeded" | "failed" | "skipped";
export type AutomationRunTrigger = "schedule" | "manual" | "webhook";
export type AutomationTimerStatus = "pending" | "fired" | "cancelled";

export interface AutomationRow {
  id: string;
  workspaceId: string;
  name: string;
  prompt: string;
  triggerType: AutomationTriggerType;
  schedule: string | null;
  timezone: string | null;
  enabled: number;
  hookTokenHash: string | null;
  avatarId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
  catchUpPolicy: CatchUpPolicy;
}

export interface AutomationRunRow {
  id: string;
  automationId: string;
  workspaceId: string;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  runId: string | null;
  error: string | null;
  relayLegId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  attempt: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  nextAttemptAt: string | null;
  checkpointSeq: number;
  checkpoint: unknown;
  maxRuntimeMs: number;
  deadlineAt: string | null;
  scheduledFor: string | null;
  updatedAt: string;
}

export interface AutomationRunEventRow {
  id: string;
  runId: string;
  seq: number;
  kind: string;
  data: unknown;
  createdAt: string;
}

export interface AutomationTimerRow {
  id: string;
  workspaceId: string;
  automationId: string;
  fireAt: string;
  status: AutomationTimerStatus;
  firedAt: string | null;
  payload: unknown;
  idempotencyKey: string | null;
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

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function toAutomation(row: Row): AutomationRow {
  const rawPolicy = str(row.catch_up_policy);
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    prompt: str(row.prompt),
    triggerType: str(row.trigger_type) as AutomationTriggerType,
    schedule: nullableStr(row.schedule),
    timezone: nullableStr(row.timezone),
    enabled: num(row.enabled),
    hookTokenHash: nullableStr(row.hook_token_hash),
    avatarId: nullableStr(row.avatar_id),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    lastRunAt: nullableStr(row.last_run_at),
    nextRunAt: nullableStr(row.next_run_at),
    catchUpPolicy: rawPolicy === "skip" ? "skip" : "once",
  };
}

function toAutomationRun(row: Row): AutomationRunRow {
  const createdAt = str(row.created_at);
  return {
    id: str(row.id),
    automationId: str(row.automation_id),
    workspaceId: str(row.workspace_id),
    status: str(row.status) as AutomationRunStatus,
    trigger: str(row.trigger) as AutomationRunTrigger,
    runId: nullableStr(row.run_id),
    error: nullableStr(row.error),
    relayLegId: nullableStr(row.relay_leg_id),
    createdAt,
    startedAt: nullableStr(row.started_at),
    finishedAt: nullableStr(row.finished_at),
    attempt: num(row.attempt),
    maxAttempts: num(row.max_attempts),
    leaseOwner: nullableStr(row.lease_owner),
    leaseExpiresAt: nullableStr(row.lease_expires_at),
    heartbeatAt: nullableStr(row.heartbeat_at),
    nextAttemptAt: nullableStr(row.next_attempt_at),
    checkpointSeq: num(row.checkpoint_seq),
    checkpoint: parseJsonValue(row.checkpoint_json),
    maxRuntimeMs: row.max_runtime_ms === null || row.max_runtime_ms === undefined
      ? RUN_MAX_RUNTIME_DEFAULT_MS
      : num(row.max_runtime_ms),
    deadlineAt: nullableStr(row.deadline_at),
    scheduledFor: nullableStr(row.scheduled_for),
    updatedAt: nullableStr(row.updated_at) ?? createdAt,
  };
}

function toAutomationRunEvent(row: Row): AutomationRunEventRow {
  return {
    id: str(row.id),
    runId: str(row.run_id),
    seq: num(row.seq),
    kind: str(row.kind),
    data: parseJsonValue(row.data_json),
    createdAt: str(row.created_at),
  };
}

function toAutomationTimer(row: Row): AutomationTimerRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    automationId: str(row.automation_id),
    fireAt: str(row.fire_at),
    status: str(row.status) as AutomationTimerStatus,
    firedAt: nullableStr(row.fired_at),
    payload: parseJsonValue(row.payload_json),
    idempotencyKey: nullableStr(row.idempotency_key),
    createdBy: nullableStr(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

/** The public shape: the hook hash is never serialised, only the token once. */
export function automationDto(row: AutomationRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    prompt: row.prompt,
    triggerType: row.triggerType,
    schedule: row.schedule,
    timezone: row.timezone,
    enabled: row.enabled === 1,
    avatarId: row.avatarId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastRunAt: row.lastRunAt,
    nextRunAt: row.nextRunAt,
    catchUpPolicy: row.catchUpPolicy,
  };
}

export function automationRunDto(row: AutomationRunRow): Record<string, unknown> {
  return {
    id: row.id,
    automationId: row.automationId,
    workspaceId: row.workspaceId,
    status: row.status,
    trigger: row.trigger,
    runId: row.runId,
    error: row.error,
    relayLegId: row.relayLegId,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    attempt: row.attempt,
    maxAttempts: row.maxAttempts,
    leaseOwner: row.leaseOwner,
    leaseExpiresAt: row.leaseExpiresAt,
    heartbeatAt: row.heartbeatAt,
    nextAttemptAt: row.nextAttemptAt,
    checkpointSeq: row.checkpointSeq,
    checkpoint: row.checkpoint,
    maxRuntimeMs: row.maxRuntimeMs,
    deadlineAt: row.deadlineAt,
    scheduledFor: row.scheduledFor,
    updatedAt: row.updatedAt,
  };
}

export function automationTimerDto(row: AutomationTimerRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    automationId: row.automationId,
    fireAt: row.fireAt,
    status: row.status,
    firedAt: row.firedAt,
    payload: row.payload,
    idempotencyKey: row.idempotencyKey,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ── automations ────────────────────────────────────────────────────────────

export function listAutomations(repo: Repository, workspaceId: string): AutomationRow[] {
  // Relay loops keep one hidden backing automation per loop (kind = 'relay');
  // it exists only so automation_runs can reference it and is never listed as
  // a user-visible routine.
  const rows = repo.db
    .prepare(
      "SELECT * FROM automations WHERE workspace_id = ? AND kind <> 'relay' ORDER BY created_at DESC, rowid DESC",
    )
    .all(workspaceId) as Row[];
  return rows.map(toAutomation);
}

export function countAutomations(repo: Repository, workspaceId: string): number {
  const row = repo.db
    .prepare("SELECT COUNT(*) AS total FROM automations WHERE workspace_id = ? AND kind <> 'relay'")
    .get(workspaceId) as Row;
  return num(row.total);
}

/** Workspace-scoped lookup: another workspace's row reads as missing. */
export function automationById(repo: Repository, workspaceId: string, id: string): AutomationRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM automations WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toAutomation(row) : undefined;
}

/** Unscoped lookup for the unauthenticated hook, which knows only its token. */
export function automationByIdUnscoped(repo: Repository, id: string): AutomationRow | undefined {
  const row = repo.db.prepare("SELECT * FROM automations WHERE id = ?").get(id) as Row | undefined;
  return row ? toAutomation(row) : undefined;
}

export interface CreateAutomationInput {
  id: string;
  workspaceId: string;
  name: string;
  prompt: string;
  triggerType: AutomationTriggerType;
  schedule: string | null;
  timezone: string | null;
  hookTokenHash: string | null;
  /** Avatar this routine runs as; null or omitted leaves it unbound. */
  avatarId?: string | null;
  /** Overdue occurrence policy; defaults to `once`. */
  catchUpPolicy?: CatchUpPolicy;
  createdBy: string;
  createdAt: string;
  nextRunAt: string | null;
}

export function createAutomation(repo: Repository, input: CreateAutomationInput): AutomationRow {
  repo.db
    .prepare(
      `INSERT INTO automations
         (id, workspace_id, name, prompt, trigger_type, schedule, timezone, enabled,
          hook_token_hash, avatar_id, catch_up_policy, created_by, created_at, updated_at, last_run_at, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      input.id,
      input.workspaceId,
      input.name,
      input.prompt,
      input.triggerType,
      input.schedule,
      input.timezone,
      input.hookTokenHash,
      input.avatarId ?? null,
      input.catchUpPolicy ?? "once",
      input.createdBy,
      input.createdAt,
      input.createdAt,
      input.nextRunAt,
    );
  return automationById(repo, input.workspaceId, input.id) as AutomationRow;
}

export interface AutomationPatch {
  name?: string;
  prompt?: string;
  enabled?: number;
  schedule?: string | null;
  nextRunAt?: string | null;
  /** undefined keeps the current binding; null clears it. */
  avatarId?: string | null;
  catchUpPolicy?: CatchUpPolicy;
  updatedAt: string;
}

export function updateAutomation(
  repo: Repository,
  workspaceId: string,
  id: string,
  patch: AutomationPatch,
): AutomationRow | undefined {
  const existing = automationById(repo, workspaceId, id);
  if (!existing) return undefined;
  repo.db
    .prepare(
      `UPDATE automations
          SET name = ?, prompt = ?, enabled = ?, schedule = ?, next_run_at = ?,
              avatar_id = ?, catch_up_policy = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(
      patch.name ?? existing.name,
      patch.prompt ?? existing.prompt,
      patch.enabled ?? existing.enabled,
      patch.schedule === undefined ? existing.schedule : patch.schedule,
      patch.nextRunAt === undefined ? existing.nextRunAt : patch.nextRunAt,
      patch.avatarId === undefined ? existing.avatarId : patch.avatarId,
      patch.catchUpPolicy === undefined ? existing.catchUpPolicy : patch.catchUpPolicy,
      patch.updatedAt,
      id,
      workspaceId,
    );
  return automationById(repo, workspaceId, id);
}

export function deleteAutomation(repo: Repository, workspaceId: string, id: string): boolean {
  const result = repo.db.prepare("DELETE FROM automations WHERE id = ? AND workspace_id = ?").run(id, workspaceId);
  return Number(result.changes) > 0;
}

// ── runs ───────────────────────────────────────────────────────────────────

export interface CreateAutomationRunInput {
  id: string;
  automationId: string;
  workspaceId: string;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  runId: string | null;
  error?: string | null;
  /** Relay leg this run executes, when the run belongs to a relay loop. */
  relayLegId?: string | null;
  /** The scheduled occurrence this run represents (schedule triggers only). */
  scheduledFor?: string | null;
  /** Per-run max runtime budget in ms; defaults to 15 minutes. */
  maxRuntimeMs?: number;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export function createAutomationRun(repo: Repository, input: CreateAutomationRunInput): AutomationRunRow {
  repo.db
    .prepare(
      `INSERT INTO automation_runs
         (id, automation_id, workspace_id, status, "trigger", run_id, error, relay_leg_id,
          scheduled_for, max_runtime_ms, created_at, started_at, finished_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.automationId,
      input.workspaceId,
      input.status,
      input.trigger,
      input.runId,
      input.error ?? null,
      input.relayLegId ?? null,
      input.scheduledFor ?? null,
      input.maxRuntimeMs ?? RUN_MAX_RUNTIME_DEFAULT_MS,
      input.createdAt,
      input.startedAt ?? null,
      input.finishedAt ?? null,
      input.createdAt,
    );
  return automationRunById(repo, input.id) as AutomationRunRow;
}

export function automationRunById(repo: Repository, id: string): AutomationRunRow | undefined {
  const row = repo.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(id) as Row | undefined;
  return row ? toAutomationRun(row) : undefined;
}

/** Workspace-scoped lookup: another workspace's run reads as missing. */
export function automationRunByIdInWorkspace(
  repo: Repository,
  workspaceId: string,
  id: string,
): AutomationRunRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM automation_runs WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toAutomationRun(row) : undefined;
}

/** Latest first, capped so one busy automation cannot flood a response. */
export function listAutomationRuns(repo: Repository, automationId: string, limit = 50): AutomationRunRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM automation_runs WHERE automation_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(automationId, Math.min(Math.max(limit, 1), 50)) as Row[];
  return rows.map(toAutomationRun);
}

// ── durable runs: leases, heartbeats, checkpoints, retries, events ─────────

export class AutomationRunNotFoundError extends Error {
  constructor(message = "Automation run not found") {
    super(message);
    this.name = "AutomationRunNotFoundError";
  }
}

export class LeaseConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaseConflictError";
  }
}

export class CheckpointConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckpointConflictError";
  }
}

export class CheckpointTooLargeError extends Error {
  constructor(message = "Checkpoint state exceeds 65536 bytes") {
    super(message);
    this.name = "CheckpointTooLargeError";
  }
}

export class RunValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunValidationError";
  }
}

export class TimerConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimerConflictError";
  }
}

export const RUN_CHECKPOINT_MAX_BYTES = 65_536;
export const RUN_LEASE_DEFAULT_MS = 60_000;
export const RUN_LEASE_MIN_MS = 1_000;
export const RUN_LEASE_MAX_MS = 3_600_000;
export const RUN_MAX_RUNTIME_DEFAULT_MS = 900_000;
export const RUN_MAX_RUNTIME_MIN_MS = 1_000;
export const RUN_MAX_RUNTIME_MAX_MS = 86_400_000;
export const RUN_ERROR_MAX_LENGTH = 500;
export const RUN_ERROR_CLASS_MAX_LENGTH = 80;
const RUN_RETRY_BASE_MS = 30_000;
const RUN_RETRY_MAX_MS = 3_600_000;
export const TIMER_PAYLOAD_MAX_BYTES = 65_536;
export const TIMER_IDEMPOTENCY_MAX_LENGTH = 200;

function validIsoNow(nowIso: string): number {
  const ms = Date.parse(nowIso);
  if (!Number.isFinite(ms)) throw new RunValidationError("nowIso must be an ISO date-time");
  return ms;
}

function serializeCheckpoint(state: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(state);
  } catch {
    throw new RunValidationError('Field "state" must be JSON-serializable');
  }
  if (serialized === undefined) {
    throw new RunValidationError('Field "state" must be JSON-serializable');
  }
  if (Buffer.byteLength(serialized, "utf8") > RUN_CHECKPOINT_MAX_BYTES) {
    throw new CheckpointTooLargeError();
  }
  return serialized;
}

export function appendRunEvent(
  repo: Repository,
  runId: string,
  workspaceId: string,
  kind: string,
  data: unknown,
  nowIso: string,
): AutomationRunEventRow {
  const next = repo.db
    .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM automation_run_events WHERE run_id = ?")
    .get(runId) as Row;
  const seq = num(next.next);
  const id = newId("arevt");
  const dataJson = JSON.stringify(data ?? {}) ?? "{}";
  repo.db
    .prepare(
      `INSERT INTO automation_run_events
         (id, run_id, workspace_id, seq, kind, data_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, runId, workspaceId, seq, kind, dataJson, nowIso);
  return {
    id,
    runId,
    seq,
    kind,
    data: parseJsonValue(dataJson),
    createdAt: nowIso,
  };
}

export function listAutomationRunEvents(
  repo: Repository,
  workspaceId: string,
  runId: string,
): AutomationRunEventRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM automation_run_events
        WHERE run_id = ? AND workspace_id = ?
        ORDER BY seq ASC`,
    )
    .all(runId, workspaceId) as Row[];
  return rows.map(toAutomationRunEvent);
}

function rawRunInWorkspace(repo: Repository, workspaceId: string, runId: string): Row | undefined {
  return repo.db
    .prepare("SELECT * FROM automation_runs WHERE id = ? AND workspace_id = ?")
    .get(runId, workspaceId) as Row | undefined;
}

function assertActiveLease(raw: Row, leaseToken: string, nowIso: string): AutomationRunRow {
  const run = toAutomationRun(raw);
  if (run.status !== "running") {
    throw new LeaseConflictError("Run is not running under an active lease");
  }
  const leaseTokenHash = nullableStr(raw.lease_token_hash);
  if (!leaseTokenHash) {
    throw new LeaseConflictError("Run has no active lease");
  }
  if (!safeEqualHex(sha256Hex(leaseToken), leaseTokenHash)) {
    throw new LeaseConflictError("Lease token does not match the active lease");
  }
  if (!run.leaseExpiresAt || run.leaseExpiresAt <= nowIso) {
    throw new LeaseConflictError("Lease has expired");
  }
  return run;
}

/**
 * Reclaim one expired running row inside the caller's transaction. Returns the
 * outcome or null when the row is no longer an expired running lease.
 */
function reclaimExpiredRunTx(repo: Repository, runId: string, nowIso: string): "requeued" | "failed" | null {
  const raw = repo.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(runId) as Row | undefined;
  if (!raw) return null;
  const run = toAutomationRun(raw);
  if (run.status !== "running" || !run.leaseExpiresAt || run.leaseExpiresAt > nowIso) return null;

  appendRunEvent(repo, run.id, run.workspaceId, "lease_expired", { owner: run.leaseOwner, attempt: run.attempt }, nowIso);

  if (run.attempt < run.maxAttempts) {
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET status = 'queued', next_attempt_at = ?, finished_at = NULL,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                deadline_at = NULL, heartbeat_at = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(nowIso, nowIso, run.id);
    appendRunEvent(
      repo,
      run.id,
      run.workspaceId,
      "retry",
      { attempt: run.attempt, nextAttemptAt: nowIso, errorClass: "lease_expired" },
      nowIso,
    );
    return "requeued";
  }

  repo.db
    .prepare(
      `UPDATE automation_runs
          SET status = 'failed', finished_at = ?, error = 'lease_expired',
              next_attempt_at = NULL, lease_owner = NULL, lease_token_hash = NULL,
              lease_expires_at = NULL, deadline_at = NULL, heartbeat_at = NULL, updated_at = ?
        WHERE id = ?`,
    )
    .run(nowIso, nowIso, run.id);
  appendRunEvent(repo, run.id, run.workspaceId, "failed", { errorClass: "lease_expired" }, nowIso);
  return "failed";
}

/**
 * Reclaim one running row whose max-runtime deadline has passed, inside the
 * caller's transaction. Mirrors lease reclamation: requeue while attempts
 * remain, otherwise fail terminally, always with reason `max_runtime_exceeded`.
 */
function reclaimDeadlineExceededRunTx(
  repo: Repository,
  runId: string,
  nowIso: string,
): "requeued" | "failed" | null {
  const raw = repo.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(runId) as Row | undefined;
  if (!raw) return null;
  const run = toAutomationRun(raw);
  if (run.status !== "running" || !run.deadlineAt || run.deadlineAt > nowIso) return null;

  appendRunEvent(
    repo,
    run.id,
    run.workspaceId,
    "deadline_exceeded",
    { owner: run.leaseOwner, attempt: run.attempt, deadlineAt: run.deadlineAt },
    nowIso,
  );

  if (run.attempt < run.maxAttempts) {
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET status = 'queued', next_attempt_at = ?, finished_at = NULL,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                deadline_at = NULL, heartbeat_at = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(nowIso, nowIso, run.id);
    appendRunEvent(
      repo,
      run.id,
      run.workspaceId,
      "retry",
      { attempt: run.attempt, nextAttemptAt: nowIso, errorClass: "max_runtime_exceeded" },
      nowIso,
    );
    return "requeued";
  }

  repo.db
    .prepare(
      `UPDATE automation_runs
          SET status = 'failed', finished_at = ?, error = 'max_runtime_exceeded',
              next_attempt_at = NULL, lease_owner = NULL, lease_token_hash = NULL,
              lease_expires_at = NULL, deadline_at = NULL, heartbeat_at = NULL, updated_at = ?
        WHERE id = ?`,
    )
    .run(nowIso, nowIso, run.id);
  appendRunEvent(repo, run.id, run.workspaceId, "failed", { errorClass: "max_runtime_exceeded" }, nowIso);
  return "failed";
}

export interface ClaimAutomationRunInput {
  owner: string;
  leaseMs: number;
  /** Per-run max runtime budget; omitted uses the run's stored budget. */
  maxRuntimeMs?: number;
  nowIso: string;
}

export interface ClaimAutomationRunResult {
  run: AutomationRunRow;
  leaseToken: string;
  event: AutomationRunEventRow;
}

export function claimAutomationRun(
  repo: Repository,
  workspaceId: string,
  input: ClaimAutomationRunInput,
): ClaimAutomationRunResult | null {
  const nowMs = validIsoNow(input.nowIso);
  if (!input.owner || input.owner.length > 120) {
    throw new RunValidationError('Field "owner" must be 1..120 characters');
  }
  if (!Number.isInteger(input.leaseMs) || input.leaseMs < RUN_LEASE_MIN_MS || input.leaseMs > RUN_LEASE_MAX_MS) {
    throw new RunValidationError("leaseMs must be an integer between 1000 and 3600000");
  }
  if (
    input.maxRuntimeMs !== undefined &&
    (!Number.isInteger(input.maxRuntimeMs) ||
      input.maxRuntimeMs < RUN_MAX_RUNTIME_MIN_MS ||
      input.maxRuntimeMs > RUN_MAX_RUNTIME_MAX_MS)
  ) {
    throw new RunValidationError(
      `maxRuntimeMs must be an integer between ${RUN_MAX_RUNTIME_MIN_MS} and ${RUN_MAX_RUNTIME_MAX_MS}`,
    );
  }

  return repo.transaction(() => {
    const deadlineMissed = repo.db
      .prepare(
        `SELECT id FROM automation_runs
          WHERE workspace_id = ? AND status = 'running'
            AND deadline_at IS NOT NULL AND deadline_at <= ?
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(workspaceId, input.nowIso) as Row[];
    for (const row of deadlineMissed) {
      reclaimDeadlineExceededRunTx(repo, str(row.id), input.nowIso);
    }

    const stale = repo.db
      .prepare(
        `SELECT id FROM automation_runs
          WHERE workspace_id = ? AND status = 'running'
            AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(workspaceId, input.nowIso) as Row[];
    for (const row of stale) {
      reclaimExpiredRunTx(repo, str(row.id), input.nowIso);
    }

    const raw = repo.db
      .prepare(
        `SELECT * FROM automation_runs
          WHERE workspace_id = ? AND status = 'queued'
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
          ORDER BY created_at ASC, rowid ASC
          LIMIT 1`,
      )
      .get(workspaceId, input.nowIso) as Row | undefined;
    if (!raw) return null;

    const run = toAutomationRun(raw);
    const leaseToken = randomToken(32);
    const leaseExpiresAt = new Date(nowMs + input.leaseMs).toISOString();
    const maxRuntimeMs = input.maxRuntimeMs ?? run.maxRuntimeMs ?? RUN_MAX_RUNTIME_DEFAULT_MS;
    const deadlineAt = new Date(nowMs + maxRuntimeMs).toISOString();
    const attempt = run.attempt + 1;
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET attempt = attempt + 1, status = 'running', lease_owner = ?,
                lease_token_hash = ?, lease_expires_at = ?, heartbeat_at = ?,
                max_runtime_ms = ?, deadline_at = ?,
                started_at = COALESCE(started_at, ?), error = NULL,
                next_attempt_at = NULL, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        input.owner,
        sha256Hex(leaseToken),
        leaseExpiresAt,
        input.nowIso,
        maxRuntimeMs,
        deadlineAt,
        input.nowIso,
        input.nowIso,
        run.id,
        workspaceId,
      );
    const event = appendRunEvent(
      repo,
      run.id,
      workspaceId,
      "claimed",
      { owner: input.owner, attempt, leaseExpiresAt },
      input.nowIso,
    );
    return { run: automationRunById(repo, run.id) as AutomationRunRow, leaseToken, event };
  });
}

export interface HeartbeatAutomationRunInput {
  leaseToken: string;
  extendMs?: number;
  nowIso: string;
}

export function heartbeatAutomationRun(
  repo: Repository,
  workspaceId: string,
  runId: string,
  input: HeartbeatAutomationRunInput,
): { run: AutomationRunRow; event: AutomationRunEventRow } {
  const nowMs = validIsoNow(input.nowIso);
  const extendMs = input.extendMs ?? RUN_LEASE_DEFAULT_MS;
  if (!Number.isInteger(extendMs) || extendMs < RUN_LEASE_MIN_MS || extendMs > RUN_LEASE_MAX_MS) {
    throw new RunValidationError("extendMs must be an integer between 1000 and 3600000");
  }

  return repo.transaction(() => {
    const raw = rawRunInWorkspace(repo, workspaceId, runId);
    if (!raw) throw new AutomationRunNotFoundError();
    assertActiveLease(raw, input.leaseToken, input.nowIso);
    const leaseExpiresAt = new Date(nowMs + extendMs).toISOString();
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(leaseExpiresAt, input.nowIso, input.nowIso, runId, workspaceId);
    const event = appendRunEvent(repo, runId, workspaceId, "heartbeat", { leaseExpiresAt }, input.nowIso);
    return { run: automationRunById(repo, runId) as AutomationRunRow, event };
  });
}

export interface CheckpointAutomationRunInput {
  leaseToken: string;
  seq: number;
  state: unknown;
  nowIso: string;
}

export function checkpointAutomationRun(
  repo: Repository,
  workspaceId: string,
  runId: string,
  input: CheckpointAutomationRunInput,
): { run: AutomationRunRow; event: AutomationRunEventRow } {
  validIsoNow(input.nowIso);
  if (!Number.isInteger(input.seq) || input.seq < 1 || input.seq > 1_000_000) {
    throw new RunValidationError('Field "seq" must be an integer between 1 and 1000000');
  }
  const serialized = serializeCheckpoint(input.state);

  return repo.transaction(() => {
    const raw = rawRunInWorkspace(repo, workspaceId, runId);
    if (!raw) throw new AutomationRunNotFoundError();
    const run = assertActiveLease(raw, input.leaseToken, input.nowIso);
    if (input.seq <= run.checkpointSeq) {
      throw new CheckpointConflictError(
        `Checkpoint seq ${input.seq} is not greater than the current seq ${run.checkpointSeq}`,
      );
    }
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET checkpoint_json = ?, checkpoint_seq = ?, heartbeat_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(serialized, input.seq, input.nowIso, input.nowIso, runId, workspaceId);
    const event = appendRunEvent(
      repo,
      runId,
      workspaceId,
      "checkpoint",
      { seq: input.seq, state: input.state },
      input.nowIso,
    );
    return { run: automationRunById(repo, runId) as AutomationRunRow, event };
  });
}

export interface CompleteAutomationRunInput {
  leaseToken: string;
  status: "succeeded" | "failed";
  error?: string;
  errorClass?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  nowIso: string;
}

export function completeAutomationRun(
  repo: Repository,
  workspaceId: string,
  runId: string,
  input: CompleteAutomationRunInput,
): { run: AutomationRunRow; event: AutomationRunEventRow } {
  const nowMs = validIsoNow(input.nowIso);
  if (input.status !== "succeeded" && input.status !== "failed") {
    throw new RunValidationError('Field "status" must be "succeeded" or "failed"');
  }

  return repo.transaction(() => {
    const raw = rawRunInWorkspace(repo, workspaceId, runId);
    if (!raw) throw new AutomationRunNotFoundError();
    const run = assertActiveLease(raw, input.leaseToken, input.nowIso);

    if (input.status === "succeeded") {
      repo.db
        .prepare(
          `UPDATE automation_runs
              SET status = 'succeeded', finished_at = ?, error = NULL,
                  next_attempt_at = NULL, lease_owner = NULL, lease_token_hash = NULL,
                  lease_expires_at = NULL, deadline_at = NULL, heartbeat_at = NULL, updated_at = ?
            WHERE id = ? AND workspace_id = ?`,
        )
        .run(input.nowIso, input.nowIso, runId, workspaceId);
      const event = appendRunEvent(repo, runId, workspaceId, "succeeded", {}, input.nowIso);
      return { run: automationRunById(repo, runId) as AutomationRunRow, event };
    }

    const error =
      typeof input.error === "string" && input.error.length > 0
        ? input.error.slice(0, RUN_ERROR_MAX_LENGTH)
        : null;
    const errorClass =
      typeof input.errorClass === "string" && input.errorClass.length > 0
        ? input.errorClass.slice(0, RUN_ERROR_CLASS_MAX_LENGTH)
        : null;
    const storedError = error ?? errorClass;

    if (input.retryable === true && run.attempt < run.maxAttempts) {
      const requested = input.retryAfterMs ?? RUN_RETRY_BASE_MS * 2 ** (run.attempt - 1);
      const backoffMs = Math.min(RUN_RETRY_MAX_MS, Math.max(0, requested));
      const nextAttemptAt = new Date(nowMs + backoffMs).toISOString();
      repo.db
        .prepare(
          `UPDATE automation_runs
              SET status = 'queued', error = ?, next_attempt_at = ?, finished_at = NULL,
                  lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                  deadline_at = NULL, heartbeat_at = NULL, updated_at = ?
            WHERE id = ? AND workspace_id = ?`,
        )
        .run(storedError, nextAttemptAt, input.nowIso, runId, workspaceId);
      const event = appendRunEvent(
        repo,
        runId,
        workspaceId,
        "retry",
        { attempt: run.attempt, nextAttemptAt, errorClass },
        input.nowIso,
      );
      return { run: automationRunById(repo, runId) as AutomationRunRow, event };
    }

    repo.db
      .prepare(
        `UPDATE automation_runs
            SET status = 'failed', error = ?, finished_at = ?, next_attempt_at = NULL,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                deadline_at = NULL, heartbeat_at = NULL, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(storedError, input.nowIso, input.nowIso, runId, workspaceId);
    const event = appendRunEvent(repo, runId, workspaceId, "failed", { errorClass }, input.nowIso);
    return { run: automationRunById(repo, runId) as AutomationRunRow, event };
  });
}

export function sweepExpiredAutomationRuns(repo: Repository, nowIso: string): { requeued: number; failed: number } {
  validIsoNow(nowIso);
  const candidates = repo.db
    .prepare(
      `SELECT id FROM automation_runs
        WHERE status = 'running'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at <= ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(nowIso) as Row[];

  let requeued = 0;
  let failed = 0;
  for (const candidate of candidates) {
    const outcome = repo.transaction(() => reclaimExpiredRunTx(repo, str(candidate.id), nowIso));
    if (outcome === "requeued") requeued += 1;
    else if (outcome === "failed") failed += 1;
  }
  return { requeued, failed };
}

/**
 * Enforce max-runtime deadlines on running rows: a running execution whose
 * `deadline_at <= nowIso` is requeued while attempts remain, otherwise failed
 * terminally, always with reason `max_runtime_exceeded`.
 */
export function sweepDeadlineExceededRuns(repo: Repository, nowIso: string): { requeued: number; failed: number } {
  validIsoNow(nowIso);
  const candidates = repo.db
    .prepare(
      `SELECT id FROM automation_runs
        WHERE status = 'running'
          AND deadline_at IS NOT NULL
          AND deadline_at <= ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(nowIso) as Row[];

  let requeued = 0;
  let failed = 0;
  for (const candidate of candidates) {
    const outcome = repo.transaction(() => reclaimDeadlineExceededRunTx(repo, str(candidate.id), nowIso));
    if (outcome === "requeued") requeued += 1;
    else if (outcome === "failed") failed += 1;
  }
  return { requeued, failed };
}

// ── durable timers ─────────────────────────────────────────────────────────

export interface CreateAutomationTimerInput {
  id: string;
  workspaceId: string;
  automationId: string;
  fireAt: string;
  payload?: unknown;
  idempotencyKey?: string | null;
  createdBy: string | null;
  nowIso: string;
}

export function automationTimerById(
  repo: Repository,
  workspaceId: string,
  id: string,
): AutomationTimerRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM automation_timers WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toAutomationTimer(row) : undefined;
}

export function listAutomationTimers(
  repo: Repository,
  workspaceId: string,
  options: { automationId?: string } = {},
): AutomationTimerRow[] {
  const rows = options.automationId
    ? (repo.db
        .prepare(
          `SELECT * FROM automation_timers
            WHERE workspace_id = ? AND automation_id = ?
            ORDER BY created_at DESC, rowid DESC`,
        )
        .all(workspaceId, options.automationId) as Row[])
    : (repo.db
        .prepare(
          `SELECT * FROM automation_timers
            WHERE workspace_id = ?
            ORDER BY created_at DESC, rowid DESC`,
        )
        .all(workspaceId) as Row[]);
  return rows.map(toAutomationTimer);
}

function serializeTimerPayload(payload: unknown): string {
  if (payload === undefined) return "{}";
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new RunValidationError('Field "payload" must be JSON-serializable');
  }
  if (serialized === undefined) throw new RunValidationError('Field "payload" must be JSON-serializable');
  if (Buffer.byteLength(serialized, "utf8") > TIMER_PAYLOAD_MAX_BYTES) {
    throw new RunValidationError(`Timer payload exceeds ${TIMER_PAYLOAD_MAX_BYTES} bytes`);
  }
  return serialized;
}

/**
 * Persist a one-shot timer. The same workspace-scoped `idempotencyKey` returns
 * the existing row (created=false) instead of inserting a duplicate, so a
 * retried set call cannot schedule the same wake-up twice.
 */
export function createAutomationTimer(
  repo: Repository,
  input: CreateAutomationTimerInput,
): { timer: AutomationTimerRow; created: boolean } {
  validIsoNow(input.nowIso);
  const fireMs = Date.parse(input.fireAt);
  if (!Number.isFinite(fireMs)) throw new RunValidationError("fireAt must be an ISO date-time");
  const fireAt = new Date(fireMs).toISOString();
  const automation = automationById(repo, input.workspaceId, input.automationId);
  if (!automation) throw new AutomationRunNotFoundError("Automation not found");
  const payloadJson = serializeTimerPayload(input.payload);
  let idempotencyKey: string | null = null;
  if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
    if (typeof input.idempotencyKey !== "string") {
      throw new RunValidationError('Field "idempotencyKey" must be a string');
    }
    const trimmed = input.idempotencyKey.trim();
    if (trimmed.length > TIMER_IDEMPOTENCY_MAX_LENGTH) {
      throw new RunValidationError(`Field "idempotencyKey" exceeds ${TIMER_IDEMPOTENCY_MAX_LENGTH} characters`);
    }
    idempotencyKey = trimmed.length > 0 ? trimmed : null;
  }

  return repo.transaction(() => {
    if (idempotencyKey !== null) {
      const existing = repo.db
        .prepare("SELECT * FROM automation_timers WHERE workspace_id = ? AND idempotency_key = ?")
        .get(input.workspaceId, idempotencyKey) as Row | undefined;
      if (existing) return { timer: toAutomationTimer(existing), created: false };
    }
    repo.db
      .prepare(
        `INSERT INTO automation_timers
           (id, workspace_id, automation_id, fire_at, status, fired_at, payload_json,
            idempotency_key, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.automationId,
        fireAt,
        payloadJson,
        idempotencyKey,
        input.createdBy,
        input.nowIso,
        input.nowIso,
      );
    return {
      timer: automationTimerById(repo, input.workspaceId, input.id) as AutomationTimerRow,
      created: true,
    };
  });
}

/** Cancel a pending timer. Cancelling an already-cancelled timer is a no-op. */
export function cancelAutomationTimer(
  repo: Repository,
  workspaceId: string,
  id: string,
  nowIso: string,
): AutomationTimerRow | undefined {
  validIsoNow(nowIso);
  return repo.transaction(() => {
    const timer = automationTimerById(repo, workspaceId, id);
    if (!timer) return undefined;
    if (timer.status === "cancelled") return timer;
    if (timer.status === "fired") throw new TimerConflictError("Timer has already fired");
    repo.db
      .prepare("UPDATE automation_timers SET status = 'cancelled', updated_at = ? WHERE id = ? AND workspace_id = ?")
      .run(nowIso, id, workspaceId);
    return automationTimerById(repo, workspaceId, id);
  });
}

/** Fire one pending timer row inside the caller's transaction (idempotent). */
function fireTimerTx(
  repo: Repository,
  workspaceId: string,
  timerId: string,
  nowIso: string,
): AutomationTimerRow | null {
  const timer = automationTimerById(repo, workspaceId, timerId);
  if (!timer || timer.status !== "pending") return null;
  const automation = automationByIdUnscoped(repo, timer.automationId);
  if (!automation) return null;
  const runId = newId("arun");
  createAutomationRun(repo, {
    id: runId,
    automationId: timer.automationId,
    workspaceId: timer.workspaceId,
    status: "queued",
    trigger: "schedule",
    runId: null,
    createdAt: nowIso,
    scheduledFor: null,
  });
  appendRunEvent(
    repo,
    runId,
    timer.workspaceId,
    "timer_fired",
    { timerId: timer.id, fireAt: timer.fireAt, payload: timer.payload },
    nowIso,
  );
  const changed = repo.db
    .prepare(
      `UPDATE automation_timers
          SET status = 'fired', fired_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND status = 'pending'`,
    )
    .run(nowIso, nowIso, timer.id, timer.workspaceId);
  if (Number(changed.changes) !== 1) throw new TimerConflictError("Timer state changed while firing");
  return automationTimerById(repo, timer.workspaceId, timer.id) as AutomationTimerRow;
}

/**
 * Fire every pending timer whose `fire_at <= nowIso` (optionally scoped to one
 * workspace). Each row is re-read and flipped inside a transaction, so two
 * ticks for the same time produce one run and one `fired` transition.
 */
export function fireDueTimers(
  repo: Repository,
  nowIso: string,
  workspaceId?: string,
): { fired: number; timers: AutomationTimerRow[] } {
  validIsoNow(nowIso);
  const rows = workspaceId
    ? (repo.db
        .prepare(
          `SELECT id FROM automation_timers
            WHERE workspace_id = ? AND status = 'pending' AND fire_at <= ?
            ORDER BY fire_at ASC, created_at ASC, rowid ASC`,
        )
        .all(workspaceId, nowIso) as Row[])
    : (repo.db
        .prepare(
          `SELECT id FROM automation_timers
            WHERE status = 'pending' AND fire_at <= ?
            ORDER BY fire_at ASC, created_at ASC, rowid ASC`,
        )
        .all(nowIso) as Row[]);
  const timers: AutomationTimerRow[] = [];
  for (const row of rows) {
    const fired = repo.transaction(() => {
      const raw = repo.db.prepare("SELECT workspace_id FROM automation_timers WHERE id = ?").get(str(row.id)) as
        | Row
        | undefined;
      if (!raw) return null;
      const timer = fireTimerTx(repo, str(raw.workspace_id), str(row.id), nowIso);
      return timer;
    });
    if (fired) timers.push(fired);
  }
  return { fired: timers.length, timers };
}

/** Force-fire one pending timer immediately, regardless of its `fire_at`. */
export function fireAutomationTimer(
  repo: Repository,
  workspaceId: string,
  id: string,
  nowIso: string,
): AutomationTimerRow | undefined {
  validIsoNow(nowIso);
  return repo.transaction(() => {
    const timer = automationTimerById(repo, workspaceId, id);
    if (!timer) return undefined;
    if (timer.status === "cancelled") throw new TimerConflictError("Timer is cancelled");
    if (timer.status === "fired") return timer;
    return fireTimerTx(repo, workspaceId, id, nowIso) ?? timer;
  });
}

// ── scheduler ──────────────────────────────────────────────────────────────

export const AUTOMATION_SCHEDULER_INTERVAL_MS = 60_000;

/**
 * Queue at most one run for every enabled non-webhook automation whose
 * `next_run_at` is due, and advance its clock in the same transaction.
 *
 * Catch-up policy (explicit, never a stampede):
 *  - `once` (default): any overdue occurrence queues exactly one run for the
 *    missed `next_run_at`, then jumps to the next occurrence strictly after
 *    `now`; the run records `scheduled_for` so a duplicate tick is idempotent.
 *  - `skip`: if more than one occurrence is overdue beyond `CATCH_UP_GRACE_MS`
 *    (a missed batch), drop the batch and resume at the next future
 *    occurrence; a single due occurrence inside the grace window still runs.
 *
 * The due row is re-read inside the transaction and re-checked, so a duplicate
 * tick, two skewed schedulers, or a clock that jumps backwards cannot create a
 * second run for the same occurrence.
 */
export function runDueAutomations(ctx: AppContext, now: Date): number {
  const nowIso = now.toISOString();
  const due = ctx.repo.db
    .prepare(
      `SELECT id FROM automations
        WHERE enabled = 1 AND trigger_type <> 'webhook'
          AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC`,
    )
    .all(nowIso) as Row[];

  let created = 0;
  for (const row of due) {
    const id = str(row.id);
    const queued = ctx.repo.transaction(() => {
      const fresh = automationByIdUnscoped(ctx.repo, id);
      if (!fresh || fresh.enabled !== 1 || fresh.triggerType === "webhook") return false;
      if (!fresh.nextRunAt || fresh.nextRunAt > nowIso) return false;

      const occurrence = fresh.nextRunAt;
      let next: string | null = null;
      let missedMultiple = false;
      try {
        next = nextRunAt(fresh.triggerType, fresh.schedule, now)?.toISOString() ?? null;
        const following = nextRunAt(fresh.triggerType, fresh.schedule, new Date(occurrence));
        missedMultiple =
          following !== null && following.getTime() <= now.getTime() - CATCH_UP_GRACE_MS;
      } catch {
        // Stored rows are validated on write; a corrupt one stops scheduling
        // instead of spinning on the same due time forever.
        next = null;
      }

      if (fresh.catchUpPolicy === "skip" && missedMultiple) {
        ctx.repo.db
          .prepare("UPDATE automations SET next_run_at = ?, updated_at = ? WHERE id = ?")
          .run(next, nowIso, fresh.id);
        return false;
      }

      // A run for this exact occurrence may already exist if a previous tick
      // committed the run but not the clock (or a manual repair replayed it).
      const existing = ctx.repo.db
        .prepare("SELECT id FROM automation_runs WHERE automation_id = ? AND scheduled_for = ? LIMIT 1")
        .get(fresh.id, occurrence) as Row | undefined;
      if (!existing) {
        createAutomationRun(ctx.repo, {
          id: newId("arun"),
          automationId: fresh.id,
          workspaceId: fresh.workspaceId,
          status: "queued",
          trigger: "schedule",
          runId: null,
          scheduledFor: occurrence,
          createdAt: nowIso,
        });
      }
      ctx.repo.db
        .prepare("UPDATE automations SET last_run_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?")
        .run(nowIso, next, nowIso, fresh.id);
      return !existing;
    });
    if (queued) created += 1;
  }
  return created;
}

export interface AutomationTickResult {
  deadlineRequeued: number;
  deadlineFailed: number;
  leaseRequeued: number;
  leaseFailed: number;
  timersFired: number;
  runsCreated: number;
}

/**
 * One deterministic scheduler tick for a supplied clock: enforce deadlines,
 * reclaim expired leases, fire due durable timers, then queue due schedules.
 */
export function runAutomationTick(ctx: AppContext, now: Date): AutomationTickResult {
  const nowIso = now.toISOString();
  const deadlines = sweepDeadlineExceededRuns(ctx.repo, nowIso);
  const leases = sweepExpiredAutomationRuns(ctx.repo, nowIso);
  const timers = fireDueTimers(ctx.repo, nowIso);
  const runsCreated = runDueAutomations(ctx, now);
  return {
    deadlineRequeued: deadlines.requeued,
    deadlineFailed: deadlines.failed,
    leaseRequeued: leases.requeued,
    leaseFailed: leases.failed,
    timersFired: timers.fired,
    runsCreated,
  };
}

let schedulerTimer: NodeJS.Timeout | null = null;

export function automationsSchedulerEnabled(): boolean {
  return process.env.DIRGHA_AUTOMATIONS_ENABLED === "1";
}

export interface AutomationSchedulerHandle {
  intervalMs: number;
  stop(): void;
}

/**
 * Start the 60s due-run tick, but only when `DIRGHA_AUTOMATIONS_ENABLED=1`.
 * The timer is module-local and unref'd; `createApp` has no shutdown hook, so
 * the server (or a test) stops it through the returned handle.
 */
export function startAutomationScheduler(
  ctx: AppContext,
  options: { intervalMs?: number } = {},
): AutomationSchedulerHandle | null {
  if (!automationsSchedulerEnabled()) return null;
  const intervalMs = options.intervalMs ?? AUTOMATION_SCHEDULER_INTERVAL_MS;
  if (schedulerTimer !== null) return { intervalMs, stop: stopAutomationScheduler };
  schedulerTimer = setInterval(() => {
    try {
      runAutomationTick(ctx, new Date());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[automations] due-run sweep failed: ${message}\n`);
    }
  }, intervalMs);
  schedulerTimer.unref?.();
  return { intervalMs, stop: stopAutomationScheduler };
}

/** Idempotent: stopping twice is a no-op. */
export function stopAutomationScheduler(): void {
  if (schedulerTimer === null) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
}
