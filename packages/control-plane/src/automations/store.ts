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
import type { ApprovalRow } from "../types.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { ApiError } from "../http/errors.ts";
import { safeEqualHex } from "../http/guards.ts";
import { enforceAutomationRunQuota } from "../workspaces/quotas.ts";
import { CATCH_UP_GRACE_MS, nextRunAt, type AutomationTriggerType, type CatchUpPolicy } from "./schedule.ts";
import {
  PRIORITY_DEFAULT,
  PRIORITY_MAX,
  STARVATION_STREAK_LIMIT,
  chooseWeightedWorkspace,
  effectivePriority,
  nextVirtualRuntime,
  parseCapabilitiesJson,
  requiredCapabilitiesMatch,
  schedulerSettings,
  updateSchedulerRuntime,
  validateCapabilities,
  validatePriority,
  type SchedulerCandidate,
} from "./scheduler.ts";
import {
  enqueueOutbox,
  hashIdempotencyKey,
  runIdempotentSync,
  validateIdempotencyKey,
  type OutboxRow,
} from "./outbox.ts";

export type AutomationRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "skipped"
  | "cancelled";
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
  priority: number;
  requiredCapabilities: string[];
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
  priority: number;
  requiredCapabilities: string[];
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
  resumeWithoutAttempt: boolean;
  waitResult: unknown;
}

export type AutomationRunWaitKind = "signal" | "approval";
export type AutomationRunWaitStatus = "waiting" | "resumed" | "expired" | "cancelled" | "refused";

export interface AutomationRunWaitRow {
  id: string;
  runId: string;
  workspaceId: string;
  signal: string;
  kind: AutomationRunWaitKind;
  approvalId: string | null;
  status: AutomationRunWaitStatus;
  resolution: string | null;
  payload: unknown;
  result: unknown;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
}

export type AutomationRunSignalOutcome = "resumed" | "terminated" | "expired";

export interface AutomationRunSignalRow {
  id: string;
  workspaceId: string;
  runId: string;
  waitId: string;
  signal: string;
  idempotencyKey: string;
  payload: unknown;
  outcome: AutomationRunSignalOutcome;
  createdAt: string;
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
    priority: num(row.priority ?? PRIORITY_DEFAULT),
    requiredCapabilities: parseCapabilitiesJson(row.required_capabilities_json),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    lastRunAt: nullableStr(row.last_run_at),
    nextRunAt: nullableStr(row.next_run_at),
    catchUpPolicy: (() => {
      const v = str(row.catch_up_policy);
      return v === "skip" ? "skip" : "once";
    })(),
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
    priority: num(row.priority ?? PRIORITY_DEFAULT),
    requiredCapabilities: parseCapabilitiesJson(row.required_capabilities_json),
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
    resumeWithoutAttempt: num(row.resume_without_attempt) === 1,
    waitResult: parseJsonValue(row.wait_result_json),
  };
}

function toAutomationRunWait(row: Row): AutomationRunWaitRow {
  return {
    id: str(row.id),
    runId: str(row.run_id),
    workspaceId: str(row.workspace_id),
    signal: str(row.signal),
    kind: str(row.kind) === "approval" ? "approval" : "signal",
    approvalId: nullableStr(row.approval_id),
    status: str(row.status) as AutomationRunWaitStatus,
    resolution: nullableStr(row.resolution),
    payload: parseJsonValue(row.payload_json),
    result: parseJsonValue(row.result_json),
    expiresAt: str(row.expires_at),
    createdAt: str(row.created_at),
    resolvedAt: nullableStr(row.resolved_at),
  };
}

function toAutomationRunSignal(row: Row): AutomationRunSignalRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    runId: str(row.run_id),
    waitId: str(row.wait_id),
    signal: str(row.signal),
    idempotencyKey: str(row.idempotency_key),
    payload: parseJsonValue(row.payload_json),
    outcome: str(row.outcome) as AutomationRunSignalOutcome,
    createdAt: str(row.created_at),
  };
}

export function automationRunWaitDto(row: AutomationRunWaitRow): Record<string, unknown> {
  return {
    id: row.id,
    runId: row.runId,
    workspaceId: row.workspaceId,
    signal: row.signal,
    kind: row.kind,
    approvalId: row.approvalId,
    status: row.status,
    resolution: row.resolution,
    payload: row.payload,
    result: row.result,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

export function automationRunSignalDto(row: AutomationRunSignalRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    runId: row.runId,
    waitId: row.waitId,
    signal: row.signal,
    idempotencyKey: row.idempotencyKey,
    payload: row.payload,
    outcome: row.outcome,
    createdAt: row.createdAt,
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
    priority: row.priority,
    requiredCapabilities: row.requiredCapabilities,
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
    priority: row.priority,
    requiredCapabilities: row.requiredCapabilities,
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
    resumeWithoutAttempt: row.resumeWithoutAttempt,
    waitResult: row.waitResult,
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
  priority?: number;
  requiredCapabilities?: string[];
  createdBy: string;
  createdAt: string;
  nextRunAt: string | null;
}

export function createAutomation(repo: Repository, input: CreateAutomationInput): AutomationRow {
  const priority = validatePriority(input.priority ?? PRIORITY_DEFAULT);
  const requiredCapabilities = validateCapabilities(input.requiredCapabilities ?? [], "requiredCapabilities");
  repo.db
    .prepare(
      `INSERT INTO automations
         (id, workspace_id, name, prompt, trigger_type, schedule, timezone, enabled,
          hook_token_hash, avatar_id, catch_up_policy, priority, required_capabilities_json,
          created_by, created_at, updated_at, last_run_at, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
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
      priority,
      JSON.stringify(requiredCapabilities),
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
  priority?: number;
  requiredCapabilities?: string[];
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
  const priority =
    patch.priority === undefined ? existing.priority : validatePriority(patch.priority);
  const requiredCapabilities =
    patch.requiredCapabilities === undefined
      ? existing.requiredCapabilities
      : validateCapabilities(patch.requiredCapabilities, "requiredCapabilities");
  const catchUpPolicy =
    patch.catchUpPolicy === undefined ? existing.catchUpPolicy : patch.catchUpPolicy;
  repo.db
    .prepare(
      `UPDATE automations
          SET name = ?, prompt = ?, enabled = ?, schedule = ?, next_run_at = ?,
              avatar_id = ?, catch_up_policy = ?, priority = ?, required_capabilities_json = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(
      patch.name ?? existing.name,
      patch.prompt ?? existing.prompt,
      patch.enabled ?? existing.enabled,
      patch.schedule === undefined ? existing.schedule : patch.schedule,
      patch.nextRunAt === undefined ? existing.nextRunAt : patch.nextRunAt,
      patch.avatarId === undefined ? existing.avatarId : patch.avatarId,
      catchUpPolicy,
      priority,
      JSON.stringify(requiredCapabilities),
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
  priority?: number;
  requiredCapabilities?: string[];
  maxRuntimeMs?: number;
  scheduledFor?: string | null;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export function createAutomationRun(repo: Repository, input: CreateAutomationRunInput): AutomationRunRow {
  const priority = validatePriority(input.priority ?? PRIORITY_DEFAULT);
  const requiredCapabilities = validateCapabilities(input.requiredCapabilities ?? [], "requiredCapabilities");
  repo.db
    .prepare(
      `INSERT INTO automation_runs
         (id, automation_id, workspace_id, status, "trigger", run_id, error, relay_leg_id,
          priority, required_capabilities_json, scheduled_for, max_runtime_ms,
          created_at, started_at, finished_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      priority,
      JSON.stringify(requiredCapabilities),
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

export class WaitNotFoundError extends Error {
  constructor(message = "No matching wait for this run") {
    super(message);
    this.name = "WaitNotFoundError";
  }
}

export class TimerConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimerConflictError";
  }
}

export class WaitResolvedError extends Error {
  readonly waitStatus: string;
  constructor(message: string, waitStatus: string) {
    super(message);
    this.name = "WaitResolvedError";
    this.waitStatus = waitStatus;
  }
}

export class SignalConflictError extends Error {
  constructor(message = "Signal idempotency key was already used for a different signal") {
    super(message);
    this.name = "SignalConflictError";
  }
}

export class RunConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunConflictError";
  }
}

export const RUN_CHECKPOINT_MAX_BYTES = 65_536;
export const RUN_LEASE_DEFAULT_MS = 60_000;
export const RUN_LEASE_MIN_MS = 1_000;
export const RUN_LEASE_MAX_MS = 3_600_000;
export const RUN_ERROR_MAX_LENGTH = 500;
export const RUN_ERROR_CLASS_MAX_LENGTH = 80;
export const RUN_WAIT_DEFAULT_MS = 3_600_000;
export const RUN_WAIT_MIN_MS = 1_000;
export const RUN_WAIT_MAX_MS = 604_800_000;
export const RUN_MAX_RUNTIME_DEFAULT_MS = 900_000;
export const RUN_MAX_RUNTIME_MIN_MS = 1_000;
export const RUN_MAX_RUNTIME_MAX_MS = 86_400_000;
export const TIMER_PAYLOAD_MAX_BYTES = 65_536;
export const TIMER_IDEMPOTENCY_MAX_LENGTH = 200;
const RUN_RETRY_BASE_MS = 30_000;
const RUN_RETRY_MAX_MS = 3_600_000;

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
                heartbeat_at = NULL, resume_without_attempt = 0, updated_at = ?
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
              lease_expires_at = NULL, heartbeat_at = NULL, updated_at = ?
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
  maxRuntimeMs?: number;
  nowIso: string;
  /** Runner capabilities; jobs with required capabilities only match when all are declared. */
  capabilities?: string[];
  /** Registered runner id in the workspace; its stored capabilities take precedence. */
  runnerId?: string;
}

export interface ClaimAutomationRunResult {
  run: AutomationRunRow;
  leaseToken: string;
  event: AutomationRunEventRow;
}

function reclaimExpiredForWorkspaceTx(repo: Repository, workspaceId: string, nowIso: string): void {
  const stale = repo.db
    .prepare(
      `SELECT id FROM automation_runs
        WHERE workspace_id = ? AND status = 'running'
          AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(workspaceId, nowIso) as Row[];
  for (const row of stale) {
    reclaimExpiredRunTx(repo, str(row.id), nowIso);
  }
}

function countRunningForWorkspace(repo: Repository, workspaceId: string): number {
  const row = repo.db
    .prepare("SELECT COUNT(*) AS total FROM automation_runs WHERE workspace_id = ? AND status = 'running'")
    .get(workspaceId) as Row;
  return num(row.total);
}

function resolveClaimCapabilities(
  repo: Repository,
  workspaceId: string,
  input: ClaimAutomationRunInput,
): string[] {
  if (typeof input.runnerId === "string" && input.runnerId.length > 0) {
    if (input.runnerId.length > 120) {
      throw new RunValidationError('Field "runnerId" must be at most 120 characters');
    }
    const row = repo.db
      .prepare("SELECT capabilities_json FROM runners WHERE id = ? AND workspace_id = ?")
      .get(input.runnerId, workspaceId) as Row | undefined;
    if (row) return parseCapabilitiesJson(row.capabilities_json);
  }
  return validateCapabilities(input.capabilities ?? [], "capabilities");
}

function eligibleQueuedRows(repo: Repository, workspaceId: string, nowIso: string): Row[] {
  return repo.db
    .prepare(
      `SELECT rowid AS __rowid, * FROM automation_runs
        WHERE workspace_id = ? AND status = 'queued'
          AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        ORDER BY priority DESC, created_at ASC, rowid ASC`,
    )
    .all(workspaceId, nowIso) as Row[];
}

interface RunPick {
  raw: Row;
  priority: number;
  effectivePriority: number;
  createdAt: string;
  rowId: number;
  hasLowerPriorityQueued: boolean;
}

function compareRunPick(a: RunPick, b: RunPick): number {
  if (a.effectivePriority !== b.effectivePriority) return a.effectivePriority - b.effectivePriority;
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return b.rowId - a.rowId;
}

function pickRunForWorkspace(
  rows: readonly Row[],
  capabilities: readonly string[],
  nowMs: number,
  priorityStreak: number,
): RunPick | null {
  const eligible: RunPick[] = [];
  for (const raw of rows) {
    const run = toAutomationRun(raw);
    if (!requiredCapabilitiesMatch(run.requiredCapabilities, capabilities)) continue;
    eligible.push({
      raw,
      priority: run.priority,
      effectivePriority: effectivePriority(run.priority, run.createdAt, nowMs),
      createdAt: run.createdAt,
      rowId: num(raw.__rowid),
      hasLowerPriorityQueued: false,
    });
  }
  if (eligible.length === 0) return null;

  let best = eligible[0] as RunPick;
  for (const candidate of eligible) {
    if (compareRunPick(candidate, best) > 0) best = candidate;
  }

  // Starvation protection: after a bounded run of higher-priority claims, the
  // oldest queued lower-priority run is promoted ahead of the backlog.
  if (priorityStreak >= STARVATION_STREAK_LIMIT) {
    let oldestLower: RunPick | null = null;
    for (const candidate of eligible) {
      if (candidate.priority >= best.priority) continue;
      if (
        oldestLower === null ||
        candidate.createdAt < oldestLower.createdAt ||
        (candidate.createdAt === oldestLower.createdAt && candidate.rowId < oldestLower.rowId)
      ) {
        oldestLower = candidate;
      }
    }
    if (oldestLower !== null) {
      best = { ...oldestLower, effectivePriority: PRIORITY_MAX + 1 };
    }
  }

  return {
    ...best,
    hasLowerPriorityQueued: eligible.some((candidate) => candidate.priority < best.priority),
  };
}

function validateClaimInput(input: ClaimAutomationRunInput): number {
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
  if (input.capabilities !== undefined) validateCapabilities(input.capabilities, "capabilities");
  if (input.runnerId !== undefined && (typeof input.runnerId !== "string" || input.runnerId.length > 120)) {
    throw new RunValidationError('Field "runnerId" must be at most 120 characters');
  }
  return nowMs;
}

function claimSelectedRunTx(
  repo: Repository,
  raw: Row,
  workspaceId: string,
  input: ClaimAutomationRunInput,
  nowMs: number,
): ClaimAutomationRunResult {
  const run = toAutomationRun(raw);
  const leaseToken = randomToken(32);
  const leaseExpiresAt = new Date(nowMs + input.leaseMs).toISOString();
  const maxRuntimeMs = input.maxRuntimeMs ?? run.maxRuntimeMs ?? RUN_MAX_RUNTIME_DEFAULT_MS;
  const deadlineAt = new Date(nowMs + maxRuntimeMs).toISOString();
  const resumed = run.resumeWithoutAttempt;
  const attempt = resumed ? run.attempt : run.attempt + 1;
  repo.db
    .prepare(
      `UPDATE automation_runs
          SET attempt = ?, resume_without_attempt = 0, status = 'running', lease_owner = ?,
              lease_token_hash = ?, lease_expires_at = ?, heartbeat_at = ?,
              max_runtime_ms = ?, deadline_at = ?,
              started_at = COALESCE(started_at, ?), error = NULL,
              next_attempt_at = NULL, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(
      attempt,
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
    resumed
      ? { owner: input.owner, attempt, leaseExpiresAt, resumed: true }
      : { owner: input.owner, attempt, leaseExpiresAt },
    input.nowIso,
  );
  return { run: automationRunById(repo, run.id) as AutomationRunRow, leaseToken, event };
}

export function claimAutomationRun(
  repo: Repository,
  workspaceId: string,
  input: ClaimAutomationRunInput,
): ClaimAutomationRunResult | null {
  const nowMs = validateClaimInput(input);
  return repo.transaction(() => {
    reclaimExpiredForWorkspaceTx(repo, workspaceId, input.nowIso);
    const settings = schedulerSettings(repo, workspaceId);
    if (
      settings.maxConcurrentRuns > 0 &&
      countRunningForWorkspace(repo, workspaceId) >= settings.maxConcurrentRuns
    ) {
      return null;
    }
    const capabilities = resolveClaimCapabilities(repo, workspaceId, input);
    const rows = eligibleQueuedRows(repo, workspaceId, input.nowIso);
    const pick = pickRunForWorkspace(rows, capabilities, nowMs, settings.priorityStreak);
    if (!pick) return null;
    const result = claimSelectedRunTx(repo, pick.raw, workspaceId, input, nowMs);
    updateSchedulerRuntime(
      repo,
      workspaceId,
      {
        priorityStreak: pick.hasLowerPriorityQueued ? settings.priorityStreak + 1 : 0,
      },
      input.nowIso,
    );
    return result;
  });
}

interface FairCandidate extends SchedulerCandidate {
  raw: Row;
  weight: number;
  hasLowerPriorityQueued: boolean;
}

/**
 * Claim one run across several workspaces using priority + weighted fair
 * scheduling. Workspaces over their concurrency cap are skipped; ties on
 * effective priority go to the lowest weighted virtual runtime.
 */
export function claimFairAutomationRun(
  repo: Repository,
  workspaceIds: readonly string[],
  input: ClaimAutomationRunInput,
): ClaimAutomationRunResult | null {
  const nowMs = validateClaimInput(input);
  const uniqueWorkspaces = [...new Set(workspaceIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (uniqueWorkspaces.length === 0) return null;

  return repo.transaction(() => {
    const candidates: FairCandidate[] = [];
    for (const workspaceId of uniqueWorkspaces) {
      reclaimExpiredForWorkspaceTx(repo, workspaceId, input.nowIso);
      const settings = schedulerSettings(repo, workspaceId);
      if (
        settings.maxConcurrentRuns > 0 &&
        countRunningForWorkspace(repo, workspaceId) >= settings.maxConcurrentRuns
      ) {
        continue;
      }
      const capabilities = resolveClaimCapabilities(repo, workspaceId, input);
      const rows = eligibleQueuedRows(repo, workspaceId, input.nowIso);
      const pick = pickRunForWorkspace(rows, capabilities, nowMs, settings.priorityStreak);
      if (!pick) continue;
      candidates.push({
        workspaceId,
        priority: pick.priority,
        effectivePriority: pick.effectivePriority,
        virtualRuntime: settings.virtualRuntime,
        raw: pick.raw,
        weight: settings.weight,
        hasLowerPriorityQueued: pick.hasLowerPriorityQueued,
      });
    }
    const winner = chooseWeightedWorkspace(candidates);
    if (!winner) return null;

    const result = claimSelectedRunTx(repo, winner.raw, winner.workspaceId, input, nowMs);
    const settings = schedulerSettings(repo, winner.workspaceId);
    updateSchedulerRuntime(
      repo,
      winner.workspaceId,
      {
        virtualRuntime: nextVirtualRuntime(settings.virtualRuntime, settings.weight),
        priorityStreak: winner.hasLowerPriorityQueued ? settings.priorityStreak + 1 : 0,
      },
      input.nowIso,
    );
    return result;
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
                  lease_expires_at = NULL, heartbeat_at = NULL, resume_without_attempt = 0,
                  wait_result_json = NULL, updated_at = ?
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
                  heartbeat_at = NULL, resume_without_attempt = 0, wait_result_json = NULL, updated_at = ?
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
                heartbeat_at = NULL, resume_without_attempt = 0, wait_result_json = NULL, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(storedError, input.nowIso, input.nowIso, runId, workspaceId);
    const event = appendRunEvent(repo, runId, workspaceId, "failed", { errorClass }, input.nowIso);
    return { run: automationRunById(repo, runId) as AutomationRunRow, event };
  });
}

// ── idempotent run steps and side effects ──────────────────────────────────

export interface RecordAutomationRunStepInput {
  leaseToken: string;
  idempotencyKey: string;
  result: unknown;
  nowIso: string;
  ttlMs?: number;
}

/**
 * Memoize one step result for a run under the caller's idempotency key. The
 * first request appends a `step` event and stores the result; a duplicate key
 * returns the prior result without appending a second event. Scoped to the run
 * so two runs never share a key space.
 */
export function recordAutomationRunStep(
  repo: Repository,
  workspaceId: string,
  runId: string,
  input: RecordAutomationRunStepInput,
): { result: unknown; replayed: boolean } {
  validIsoNow(input.nowIso);
  validateIdempotencyKey(input.idempotencyKey);
  const raw = rawRunInWorkspace(repo, workspaceId, runId);
  if (!raw) throw new AutomationRunNotFoundError();
  assertActiveLease(raw, input.leaseToken, input.nowIso);

  let requestHash: string;
  try {
    requestHash = sha256Hex(JSON.stringify(input.result ?? null) ?? "null");
  } catch {
    throw new RunValidationError('Field "result" must be JSON-serializable');
  }

  return runIdempotentSync(repo, {
    workspaceId,
    scope: `run_step:${runId}`,
    key: input.idempotencyKey,
    requestFingerprint: requestHash,
    nowIso: input.nowIso,
    ttlMs: input.ttlMs,
    work: () => {
      appendRunEvent(
        repo,
        runId,
        workspaceId,
        "step",
        { keyHash: hashIdempotencyKey(workspaceId, input.idempotencyKey), result: input.result },
        input.nowIso,
      );
      return input.result;
    },
  });
}

export interface EnqueueRunSideEffectInput {
  leaseToken: string;
  kind: string;
  idempotencyKey: string;
  payload?: unknown;
  nowIso: string;
  maxAttempts?: number;
  availableAt?: string;
}

/**
 * Enqueue a durable side effect for a running run. Requires the active fenced
 * lease; a duplicate idempotency key returns the existing outbox row (and its
 * prior result once delivered) instead of creating a second effect.
 */
export function enqueueAutomationRunSideEffect(
  repo: Repository,
  workspaceId: string,
  runId: string,
  input: EnqueueRunSideEffectInput,
): { item: OutboxRow; created: boolean } {
  validIsoNow(input.nowIso);
  validateIdempotencyKey(input.idempotencyKey);
  return repo.transaction(() => {
    const raw = rawRunInWorkspace(repo, workspaceId, runId);
    if (!raw) throw new AutomationRunNotFoundError();
    assertActiveLease(raw, input.leaseToken, input.nowIso);
    return enqueueOutbox(repo, {
      workspaceId,
      runId,
      kind: input.kind,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload ?? {},
      nowIso: input.nowIso,
      maxAttempts: input.maxAttempts,
      availableAt: input.availableAt,
    });
  });
}

export function sweepExpiredAutomationRuns(repo: Repository, nowIso: string): { requeued: number; failed: number } {
  validIsoNow(nowIso);
  expireApprovalsAndWakeWaits(repo, nowIso);
  sweepExpiredWaits(repo, nowIso);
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

// ── durable waits and signals ──────────────────────────────────────────────

function serializeWaitJson(value: unknown, field: string): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value ?? {});
  } catch {
    throw new RunValidationError(`Field "${field}" must be JSON-serializable`);
  }
  if (serialized === undefined) {
    throw new RunValidationError(`Field "${field}" must be JSON-serializable`);
  }
  if (Buffer.byteLength(serialized, "utf8") > RUN_CHECKPOINT_MAX_BYTES) {
    throw new CheckpointTooLargeError(`${field} exceeds ${RUN_CHECKPOINT_MAX_BYTES} bytes`);
  }
  return serialized;
}

function waitResultJson(
  wait: Pick<AutomationRunWaitRow, "id" | "signal" | "kind" | "approvalId">,
  status: string,
  payload: unknown,
): string {
  return JSON.stringify({
    waitId: wait.id,
    signal: wait.signal,
    kind: wait.kind,
    approvalId: wait.approvalId,
    status,
    payload,
  });
}

export function automationRunWaitById(repo: Repository, id: string): AutomationRunWaitRow | undefined {
  const row = repo.db.prepare("SELECT * FROM automation_run_waits WHERE id = ?").get(id) as Row | undefined;
  return row ? toAutomationRunWait(row) : undefined;
}

export function listAutomationRunWaits(
  repo: Repository,
  workspaceId: string,
  runId: string,
): AutomationRunWaitRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM automation_run_waits
        WHERE workspace_id = ? AND run_id = ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(workspaceId, runId) as Row[];
  return rows.map(toAutomationRunWait);
}

export function listAutomationRunSignals(
  repo: Repository,
  workspaceId: string,
  runId: string,
): AutomationRunSignalRow[] {
  const rows = repo.db
    .prepare(
      `SELECT * FROM automation_run_signals
        WHERE workspace_id = ? AND run_id = ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(workspaceId, runId) as Row[];
  return rows.map(toAutomationRunSignal);
}

function signalByIdempotencyKey(
  repo: Repository,
  workspaceId: string,
  idempotencyKey: string,
): AutomationRunSignalRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM automation_run_signals WHERE workspace_id = ? AND idempotency_key = ?")
    .get(workspaceId, idempotencyKey) as Row | undefined;
  return row ? toAutomationRunSignal(row) : undefined;
}

export interface CreateAutomationRunWaitInput {
  leaseToken: string;
  signal?: string;
  kind?: AutomationRunWaitKind;
  approvalId?: string | null;
  expiresInMs?: number;
  payload?: unknown;
  nowIso: string;
}

export function createAutomationRunWait(
  repo: Repository,
  workspaceId: string,
  runId: string,
  input: CreateAutomationRunWaitInput,
): { run: AutomationRunRow; wait: AutomationRunWaitRow; event: AutomationRunEventRow } {
  const nowMs = validIsoNow(input.nowIso);
  const expiresInMs = input.expiresInMs ?? RUN_WAIT_DEFAULT_MS;
  if (!Number.isInteger(expiresInMs) || expiresInMs < RUN_WAIT_MIN_MS || expiresInMs > RUN_WAIT_MAX_MS) {
    throw new RunValidationError(
      `expiresInMs must be an integer between ${RUN_WAIT_MIN_MS} and ${RUN_WAIT_MAX_MS}`,
    );
  }
  const approvalId =
    typeof input.approvalId === "string" && input.approvalId.trim().length > 0 ? input.approvalId.trim() : null;
  const kind: AutomationRunWaitKind = input.kind ?? (approvalId ? "approval" : "signal");
  if (kind !== "signal" && kind !== "approval") {
    throw new RunValidationError('Field "kind" must be "signal" or "approval"');
  }
  let effectiveExpiryMs = nowMs + expiresInMs;
  if (kind === "approval") {
    if (!approvalId) throw new RunValidationError('Field "approvalId" is required for an approval wait');
    const approval = repo.approvalById(approvalId);
    if (!approval || approval.workspaceId !== workspaceId) {
      throw new RunValidationError("Approval was not found in this workspace");
    }
    if (approval.status !== "pending") {
      throw new RunValidationError(`Approval is already ${approval.status}`);
    }
    effectiveExpiryMs = Math.min(effectiveExpiryMs, Date.parse(approval.expiresAt));
    if (!Number.isFinite(effectiveExpiryMs) || effectiveExpiryMs <= nowMs) {
      throw new RunValidationError("Approval window has already closed");
    }
  } else if (approvalId) {
    throw new RunValidationError('Field "approvalId" is only valid when kind is "approval"');
  }
  const signal = (typeof input.signal === "string" ? input.signal.trim() : approvalId ? `approval:${approvalId}` : "");
  if (signal.length < 1 || signal.length > 200) {
    throw new RunValidationError('Field "signal" must be 1..200 characters');
  }
  const payloadJson = serializeWaitJson(input.payload ?? {}, "payload");
  const expiresAt = new Date(effectiveExpiryMs).toISOString();

  return repo.transaction(() => {
    const raw = rawRunInWorkspace(repo, workspaceId, runId);
    if (!raw) throw new AutomationRunNotFoundError();
    assertActiveLease(raw, input.leaseToken, input.nowIso);
    const existing = repo.db
      .prepare("SELECT id FROM automation_run_waits WHERE run_id = ? AND status = 'waiting'")
      .get(runId) as Row | undefined;
    if (existing) throw new RunConflictError("Run already has an active wait");

    const waitId = newId("await");
    repo.db
      .prepare(
        `INSERT INTO automation_run_waits
           (id, run_id, workspace_id, signal, kind, approval_id, status, payload_json, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?)`,
      )
      .run(waitId, runId, workspaceId, signal, kind, approvalId, payloadJson, expiresAt, input.nowIso);
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET status = 'waiting', error = NULL, next_attempt_at = NULL, finished_at = NULL,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                heartbeat_at = NULL, resume_without_attempt = 0, wait_result_json = NULL,
                updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(input.nowIso, runId, workspaceId);
    const event = appendRunEvent(
      repo,
      runId,
      workspaceId,
      "waiting",
      { waitId, signal, kind, approvalId, expiresAt },
      input.nowIso,
    );
    return {
      run: automationRunById(repo, runId) as AutomationRunRow,
      wait: automationRunWaitById(repo, waitId) as AutomationRunWaitRow,
      event,
    };
  });
}

export interface DeliverAutomationRunSignalInput {
  signal: string;
  idempotencyKey: string;
  payload?: unknown;
  nowIso: string;
}

export interface DeliverAutomationRunSignalResult {
  duplicate: boolean;
  outcome: AutomationRunSignalOutcome;
  run: AutomationRunRow;
  wait: AutomationRunWaitRow;
  signal: AutomationRunSignalRow;
}

export function deliverAutomationRunSignal(
  repo: Repository,
  workspaceId: string,
  runId: string,
  input: DeliverAutomationRunSignalInput,
): DeliverAutomationRunSignalResult {
  validIsoNow(input.nowIso);
  const signalName = typeof input.signal === "string" ? input.signal.trim() : "";
  if (signalName.length < 1 || signalName.length > 200) {
    throw new RunValidationError('Field "signal" must be 1..200 characters');
  }
  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  if (idempotencyKey.length < 1 || idempotencyKey.length > 200) {
    throw new RunValidationError('Field "idempotencyKey" must be 1..200 characters');
  }
  const payloadJson = serializeWaitJson(input.payload ?? {}, "payload");

  return repo.transaction(() => {
    const prior = signalByIdempotencyKey(repo, workspaceId, idempotencyKey);
    if (prior) {
      if (prior.runId !== runId || prior.signal !== signalName) {
        throw new SignalConflictError();
      }
      const run = automationRunByIdInWorkspace(repo, workspaceId, runId);
      const wait = automationRunWaitById(repo, prior.waitId);
      if (!run || !wait) throw new AutomationRunNotFoundError();
      return { duplicate: true, outcome: prior.outcome, run, wait, signal: prior };
    }

    const raw = rawRunInWorkspace(repo, workspaceId, runId);
    if (!raw) throw new AutomationRunNotFoundError();
    const activeRow = repo.db
      .prepare(
        `SELECT * FROM automation_run_waits
          WHERE run_id = ? AND workspace_id = ? AND status = 'waiting'
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(runId, workspaceId) as Row | undefined;
    if (!activeRow) {
      const priorWait = repo.db
        .prepare(
          `SELECT * FROM automation_run_waits
            WHERE run_id = ? AND workspace_id = ? AND signal = ?
            ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(runId, workspaceId, signalName) as Row | undefined;
      if (priorWait) {
        throw new WaitResolvedError(`Wait is already ${str(priorWait.status)}`, str(priorWait.status));
      }
      throw new WaitNotFoundError();
    }
    const active = toAutomationRunWait(activeRow);
    if (active.signal !== signalName) {
      throw new WaitNotFoundError(`Run is waiting on signal "${active.signal}"`);
    }

    const signalId = newId("asig");
    if (input.nowIso >= active.expiresAt) {
      const resultJson = waitResultJson(active, "expired", { decision: "expired" });
      repo.db
        .prepare(
          `UPDATE automation_run_waits
              SET status = 'expired', resolution = 'expired', resolved_at = ?, result_json = ?
            WHERE id = ?`,
        )
        .run(input.nowIso, resultJson, active.id);
      repo.db
        .prepare(
          `UPDATE automation_runs
              SET status = 'queued', error = NULL, next_attempt_at = NULL, finished_at = NULL,
                  lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                  heartbeat_at = NULL, resume_without_attempt = 1, wait_result_json = ?,
                  updated_at = ?
            WHERE id = ? AND workspace_id = ?`,
        )
        .run(resultJson, input.nowIso, runId, workspaceId);
      repo.db
        .prepare(
          `INSERT INTO automation_run_signals
             (id, workspace_id, run_id, wait_id, signal, idempotency_key, payload_json, outcome, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'expired', ?)`,
        )
        .run(signalId, workspaceId, runId, active.id, signalName, idempotencyKey, payloadJson, input.nowIso);
      appendRunEvent(
        repo,
        runId,
        workspaceId,
        "wait_expired",
        { waitId: active.id, signal: active.signal, kind: active.kind, approvalId: active.approvalId, expiresAt: active.expiresAt },
        input.nowIso,
      );
      return {
        duplicate: false,
        outcome: "expired",
        run: automationRunById(repo, runId) as AutomationRunRow,
        wait: automationRunWaitById(repo, active.id) as AutomationRunWaitRow,
        signal: signalByIdempotencyKey(repo, workspaceId, idempotencyKey) as AutomationRunSignalRow,
      };
    }

    const payload = parseJsonValue(payloadJson);
    const resultJson = waitResultJson(active, "resumed", payload);
    repo.db
      .prepare(
        `UPDATE automation_run_waits
            SET status = 'resumed', resolution = 'signal', resolved_at = ?, result_json = ?
          WHERE id = ?`,
      )
      .run(input.nowIso, resultJson, active.id);
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET status = 'queued', error = NULL, next_attempt_at = NULL, finished_at = NULL,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                heartbeat_at = NULL, resume_without_attempt = 1, wait_result_json = ?,
                updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(resultJson, input.nowIso, runId, workspaceId);
    repo.db
      .prepare(
        `INSERT INTO automation_run_signals
           (id, workspace_id, run_id, wait_id, signal, idempotency_key, payload_json, outcome, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'resumed', ?)`,
      )
      .run(signalId, workspaceId, runId, active.id, signalName, idempotencyKey, payloadJson, input.nowIso);
    appendRunEvent(
      repo,
      runId,
      workspaceId,
      "signaled",
      { waitId: active.id, signal: active.signal, idempotencyKey, resolution: "signal" },
      input.nowIso,
    );
    return {
      duplicate: false,
      outcome: "resumed",
      run: automationRunById(repo, runId) as AutomationRunRow,
      wait: automationRunWaitById(repo, active.id) as AutomationRunWaitRow,
      signal: signalByIdempotencyKey(repo, workspaceId, idempotencyKey) as AutomationRunSignalRow,
    };
  });
}

export function sweepExpiredWaits(repo: Repository, nowIso: string): { expired: number } {
  validIsoNow(nowIso);
  const candidates = repo.db
    .prepare(
      `SELECT id FROM automation_run_waits
        WHERE status = 'waiting' AND expires_at <= ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(nowIso) as Row[];
  let expired = 0;
  for (const candidate of candidates) {
    const didExpire = repo.transaction(() => {
      const row = repo.db.prepare("SELECT * FROM automation_run_waits WHERE id = ?").get(str(candidate.id)) as
        | Row
        | undefined;
      if (!row) return false;
      const wait = toAutomationRunWait(row);
      if (wait.status !== "waiting" || wait.expiresAt > nowIso) return false;
      const resultJson = waitResultJson(wait, "expired", { decision: "expired" });
      repo.db
        .prepare(
          `UPDATE automation_run_waits
              SET status = 'expired', resolution = 'expired', resolved_at = ?, result_json = ?
            WHERE id = ?`,
        )
        .run(nowIso, resultJson, wait.id);
      const raw = repo.db
        .prepare("SELECT * FROM automation_runs WHERE id = ? AND workspace_id = ?")
        .get(wait.runId, wait.workspaceId) as Row | undefined;
      if (raw && str(raw.status) === "waiting") {
        repo.db
          .prepare(
            `UPDATE automation_runs
                SET status = 'queued', error = NULL, next_attempt_at = NULL, finished_at = NULL,
                    lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                    heartbeat_at = NULL, resume_without_attempt = 1, wait_result_json = ?,
                    updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
          )
          .run(resultJson, nowIso, wait.runId, wait.workspaceId);
        appendRunEvent(
          repo,
          wait.runId,
          wait.workspaceId,
          "wait_expired",
          { waitId: wait.id, signal: wait.signal, kind: wait.kind, approvalId: wait.approvalId, expiresAt: wait.expiresAt },
          nowIso,
        );
      }
      return true;
    });
    if (didExpire) expired += 1;
  }
  return { expired };
}

function insertWakeSignal(
  repo: Repository,
  wait: AutomationRunWaitRow,
  idempotencyKey: string,
  payloadJson: string,
  outcome: AutomationRunSignalOutcome,
  nowIso: string,
): void {
  repo.db
    .prepare(
      `INSERT OR IGNORE INTO automation_run_signals
         (id, workspace_id, run_id, wait_id, signal, idempotency_key, payload_json, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(newId("asig"), wait.workspaceId, wait.runId, wait.id, wait.signal, idempotencyKey, payloadJson, outcome, nowIso);
}

/**
 * Wake runs bound to an approval: an approval resumes the run without burning
 * an attempt, a refusal terminates it per policy, and expiry wakes the run so
 * the executor observes the expired decision and can fail closed itself.
 */
export function wakeApprovalWaits(repo: Repository, approval: ApprovalRow, nowIso: string): number {
  validIsoNow(nowIso);
  const decision =
    approval.status === "approved"
      ? "approved"
      : approval.status === "refused"
        ? "refused"
        : approval.status === "expired" || approval.status === "expired_unowned"
          ? "expired"
          : null;
  if (!decision) return 0;
  const rows = repo.db
    .prepare(
      `SELECT id FROM automation_run_waits
        WHERE workspace_id = ? AND approval_id = ? AND status = 'waiting'
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(approval.workspaceId, approval.id) as Row[];
  let woken = 0;
  for (const row of rows) {
    const woke = repo.transaction(() => {
      const waitRow = repo.db.prepare("SELECT * FROM automation_run_waits WHERE id = ?").get(str(row.id)) as
        | Row
        | undefined;
      if (!waitRow) return false;
      const wait = toAutomationRunWait(waitRow);
      if (wait.status !== "waiting") return false;
      const rawRun = repo.db
        .prepare("SELECT * FROM automation_runs WHERE id = ? AND workspace_id = ?")
        .get(wait.runId, wait.workspaceId) as Row | undefined;
      if (!rawRun || str(rawRun.status) !== "waiting") return false;

      const resultPayload = {
        decision: decision === "approved" ? "approve" : decision === "refused" ? "refuse" : "expired",
        approvalId: approval.id,
        approvalStatus: approval.status,
        decidedAt: approval.decidedAt,
        decidedBy: approval.decidedBy,
      };
      const payloadJson = JSON.stringify(resultPayload);
      if (decision === "approved") {
        const resultJson = waitResultJson(wait, "resumed", resultPayload);
        repo.db
          .prepare(
            `UPDATE automation_run_waits
                SET status = 'resumed', resolution = 'approved', resolved_at = ?, result_json = ?
              WHERE id = ?`,
          )
          .run(nowIso, resultJson, wait.id);
        repo.db
          .prepare(
            `UPDATE automation_runs
                SET status = 'queued', error = NULL, next_attempt_at = NULL, finished_at = NULL,
                    lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                    heartbeat_at = NULL, resume_without_attempt = 1, wait_result_json = ?,
                    updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
          )
          .run(resultJson, nowIso, wait.runId, wait.workspaceId);
        insertWakeSignal(repo, wait, `approval:${approval.id}:approved`, payloadJson, "resumed", nowIso);
        appendRunEvent(
          repo,
          wait.runId,
          wait.workspaceId,
          "signaled",
          {
            waitId: wait.id,
            signal: wait.signal,
            kind: "approval",
            approvalId: approval.id,
            resolution: "approved",
            decision: "approve",
          },
          nowIso,
        );
        return true;
      }
      if (decision === "refused") {
        const resultJson = waitResultJson(wait, "refused", resultPayload);
        repo.db
          .prepare(
            `UPDATE automation_run_waits
                SET status = 'refused', resolution = 'refused', resolved_at = ?, result_json = ?
              WHERE id = ?`,
          )
          .run(nowIso, resultJson, wait.id);
        repo.db
          .prepare(
            `UPDATE automation_runs
                SET status = 'failed', error = 'approval_refused', finished_at = ?, next_attempt_at = NULL,
                    lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                    heartbeat_at = NULL, resume_without_attempt = 0, wait_result_json = ?,
                    updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
          )
          .run(nowIso, resultJson, nowIso, wait.runId, wait.workspaceId);
        insertWakeSignal(repo, wait, `approval:${approval.id}:refused`, payloadJson, "terminated", nowIso);
        appendRunEvent(
          repo,
          wait.runId,
          wait.workspaceId,
          "signaled",
          {
            waitId: wait.id,
            signal: wait.signal,
            kind: "approval",
            approvalId: approval.id,
            resolution: "refused",
            decision: "refuse",
          },
          nowIso,
        );
        appendRunEvent(
          repo,
          wait.runId,
          wait.workspaceId,
          "failed",
          { errorClass: "approval_refused", approvalId: approval.id },
          nowIso,
        );
        return true;
      }
      const resultJson = waitResultJson(wait, "expired", resultPayload);
      repo.db
        .prepare(
          `UPDATE automation_run_waits
              SET status = 'expired', resolution = 'approval_expired', resolved_at = ?, result_json = ?
            WHERE id = ?`,
        )
        .run(nowIso, resultJson, wait.id);
      repo.db
        .prepare(
          `UPDATE automation_runs
              SET status = 'queued', error = NULL, next_attempt_at = NULL, finished_at = NULL,
                  lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                  heartbeat_at = NULL, resume_without_attempt = 1, wait_result_json = ?,
                  updated_at = ?
            WHERE id = ? AND workspace_id = ?`,
        )
        .run(resultJson, nowIso, wait.runId, wait.workspaceId);
      insertWakeSignal(repo, wait, `approval:${approval.id}:expired`, payloadJson, "expired", nowIso);
      appendRunEvent(
        repo,
        wait.runId,
        wait.workspaceId,
        "wait_expired",
        {
          waitId: wait.id,
          signal: wait.signal,
          kind: "approval",
          approvalId: approval.id,
          expiresAt: wait.expiresAt,
          approvalStatus: approval.status,
        },
        nowIso,
      );
      return true;
    });
    if (woke) woken += 1;
  }
  return woken;
}

/** Expire pending approvals and wake any runs waiting on them in one call. */
export function expireApprovalsAndWakeWaits(repo: Repository, nowIso: string): string[] {
  validIsoNow(nowIso);
  const expired = repo.expireApprovals(nowIso);
  for (const id of expired) {
    const approval = repo.approvalById(id);
    if (approval) wakeApprovalWaits(repo, approval, nowIso);
  }
  return expired;
}

export interface CancelAutomationRunInput {
  reason?: string;
  nowIso: string;
}

export function cancelAutomationRun(
  repo: Repository,
  workspaceId: string,
  runId: string,
  input: CancelAutomationRunInput,
): { run: AutomationRunRow; event: AutomationRunEventRow | null; wait: AutomationRunWaitRow | null } {
  validIsoNow(input.nowIso);
  const reasonRaw = typeof input.reason === "string" ? input.reason.trim() : "";
  const reason = reasonRaw.length > 0 ? reasonRaw.slice(0, RUN_ERROR_MAX_LENGTH) : null;
  return repo.transaction(() => {
    const raw = rawRunInWorkspace(repo, workspaceId, runId);
    if (!raw) throw new AutomationRunNotFoundError();
    const run = toAutomationRun(raw);
    if (run.status === "cancelled") {
      return { run, event: null, wait: null };
    }
    if (run.status === "succeeded" || run.status === "failed" || run.status === "skipped") {
      throw new RunConflictError(`Run is already ${run.status}`);
    }
    const waitRow = repo.db
      .prepare("SELECT * FROM automation_run_waits WHERE run_id = ? AND workspace_id = ? AND status = 'waiting' LIMIT 1")
      .get(runId, workspaceId) as Row | undefined;
    let wait: AutomationRunWaitRow | null = null;
    if (waitRow) {
      wait = toAutomationRunWait(waitRow);
      const resultJson = waitResultJson(wait, "cancelled", { reason });
      repo.db
        .prepare(
          `UPDATE automation_run_waits
              SET status = 'cancelled', resolution = 'cancelled', resolved_at = ?, result_json = ?
            WHERE id = ?`,
        )
        .run(input.nowIso, resultJson, wait.id);
      appendRunEvent(
        repo,
        runId,
        workspaceId,
        "wait_cancelled",
        { waitId: wait.id, signal: wait.signal, reason },
        input.nowIso,
      );
    }
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET status = 'cancelled', error = ?, finished_at = ?, next_attempt_at = NULL,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                heartbeat_at = NULL, resume_without_attempt = 0, wait_result_json = NULL,
                updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(reason ?? "cancelled", input.nowIso, input.nowIso, runId, workspaceId);
    const event = appendRunEvent(
      repo,
      runId,
      workspaceId,
      "cancelled",
      { reason, waitId: wait?.id ?? null },
      input.nowIso,
    );
    return {
      run: automationRunById(repo, runId) as AutomationRunRow,
      event,
      wait: wait ? automationRunWaitById(repo, wait.id) ?? null : null,
    };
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
      let skippedForQuota = false;
      if (!existing) {
        try {
          enforceAutomationRunQuota(ctx.repo, fresh.workspaceId, nowIso);
          createAutomationRun(ctx.repo, {
            id: newId("arun"),
            automationId: fresh.id,
            workspaceId: fresh.workspaceId,
            status: "queued",
            trigger: "schedule",
            runId: null,
            priority: fresh.priority,
            requiredCapabilities: fresh.requiredCapabilities,
            scheduledFor: occurrence,
            createdAt: nowIso,
          });
        } catch (error) {
          // A workspace over its plan allowance does not get this occurrence,
          // and must not retry the same due time on every tick: the schedule
          // still advances, the skip is counted, and other workspaces keep
          // running. The HTTP entry points refuse the same way with a 429.
          if (!(error instanceof ApiError && error.code === "plan_quota_exceeded")) throw error;
          skippedForQuota = true;
          ctx.metrics?.incCounter("dirgha_automation_runs_skipped_total", { reason: "plan_quota" });
        }
      }
      if (skippedForQuota) {
        // No run happened, so `last_run_at` must not claim one did; only the
        // clock moves forward.
        ctx.repo.db
          .prepare("UPDATE automations SET next_run_at = ?, updated_at = ? WHERE id = ?")
          .run(next, nowIso, fresh.id);
        return false;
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
