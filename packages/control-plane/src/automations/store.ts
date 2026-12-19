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
import { nextRunAt, type AutomationTriggerType } from "./schedule.ts";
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

export type AutomationRunStatus = "queued" | "running" | "succeeded" | "failed" | "skipped";
export type AutomationRunTrigger = "schedule" | "manual" | "webhook";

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
          hook_token_hash, avatar_id, priority, required_capabilities_json,
          created_by, created_at, updated_at, last_run_at, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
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
  repo.db
    .prepare(
      `UPDATE automations
          SET name = ?, prompt = ?, enabled = ?, schedule = ?, next_run_at = ?,
              avatar_id = ?, priority = ?, required_capabilities_json = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(
      patch.name ?? existing.name,
      patch.prompt ?? existing.prompt,
      patch.enabled ?? existing.enabled,
      patch.schedule === undefined ? existing.schedule : patch.schedule,
      patch.nextRunAt === undefined ? existing.nextRunAt : patch.nextRunAt,
      patch.avatarId === undefined ? existing.avatarId : patch.avatarId,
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
          priority, required_capabilities_json, created_at, started_at, finished_at, updated_at)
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
      priority,
      JSON.stringify(requiredCapabilities),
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

export const RUN_CHECKPOINT_MAX_BYTES = 65_536;
export const RUN_LEASE_DEFAULT_MS = 60_000;
export const RUN_LEASE_MIN_MS = 1_000;
export const RUN_LEASE_MAX_MS = 3_600_000;
export const RUN_ERROR_MAX_LENGTH = 500;
export const RUN_ERROR_CLASS_MAX_LENGTH = 80;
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
                heartbeat_at = NULL, updated_at = ?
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

export interface ClaimAutomationRunInput {
  owner: string;
  leaseMs: number;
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
  const attempt = run.attempt + 1;
  repo.db
    .prepare(
      `UPDATE automation_runs
          SET attempt = attempt + 1, status = 'running', lease_owner = ?,
              lease_token_hash = ?, lease_expires_at = ?, heartbeat_at = ?,
              started_at = COALESCE(started_at, ?), error = NULL,
              next_attempt_at = NULL, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(
      input.owner,
      sha256Hex(leaseToken),
      leaseExpiresAt,
      input.nowIso,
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

/**
 * Cancel queued work. Running runs are not force-preempted because their
 * executor may hold side effects; queued low-priority work can be cancelled
 * explicitly and high-priority work is claimed ahead of it.
 */
export function cancelAutomationRun(
  repo: Repository,
  workspaceId: string,
  runId: string,
  nowIso: string,
): { run: AutomationRunRow; event: AutomationRunEventRow } {
  validIsoNow(nowIso);
  return repo.transaction(() => {
    const raw = rawRunInWorkspace(repo, workspaceId, runId);
    if (!raw) throw new AutomationRunNotFoundError();
    const run = toAutomationRun(raw);
    if (run.status !== "queued") {
      throw new RunValidationError("Only queued runs can be cancelled");
    }
    repo.db
      .prepare(
        `UPDATE automation_runs
            SET status = 'skipped', error = 'cancelled', finished_at = ?,
                next_attempt_at = NULL, lease_owner = NULL, lease_token_hash = NULL,
                lease_expires_at = NULL, heartbeat_at = NULL, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(nowIso, nowIso, runId, workspaceId);
    const event = appendRunEvent(repo, runId, workspaceId, "cancelled", { reason: "cancelled" }, nowIso);
    return { run: automationRunById(repo, runId) as AutomationRunRow, event };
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
                  lease_expires_at = NULL, heartbeat_at = NULL, updated_at = ?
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
                  heartbeat_at = NULL, updated_at = ?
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
                heartbeat_at = NULL, updated_at = ?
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

// ── scheduler ──────────────────────────────────────────────────────────────

export const AUTOMATION_SCHEDULER_INTERVAL_MS = 60_000;

/**
 * Queue one run for every enabled non-webhook automation whose `next_run_at`
 * is due, and advance its clock in the same transaction. The due row is
 * re-read under `BEGIN IMMEDIATE` and re-checked, so calling this twice for
 * the same due time (or from two ticks) creates exactly one run. Returns the
 * number of runs created.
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

      let next: string | null = null;
      try {
        next = nextRunAt(fresh.triggerType, fresh.schedule, now)?.toISOString() ?? null;
      } catch {
        // Stored rows are validated on write; a corrupt one stops scheduling
        // instead of spinning on the same due time forever.
        next = null;
      }

      createAutomationRun(ctx.repo, {
        id: newId("arun"),
        automationId: fresh.id,
        workspaceId: fresh.workspaceId,
        status: "queued",
        trigger: "schedule",
        runId: null,
        priority: fresh.priority,
        requiredCapabilities: fresh.requiredCapabilities,
        createdAt: nowIso,
      });
      ctx.repo.db
        .prepare("UPDATE automations SET last_run_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?")
        .run(nowIso, next, nowIso, fresh.id);
      return true;
    });
    if (queued) created += 1;
  }
  return created;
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
      const now = new Date();
      sweepExpiredAutomationRuns(ctx.repo, now.toISOString());
      runDueAutomations(ctx, now);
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
