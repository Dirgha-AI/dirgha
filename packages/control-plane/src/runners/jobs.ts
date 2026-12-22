/**
 * Runner job leases (G-05).
 *
 * `runner_jobs` is created in `db/schema.ts` and belongs to this slice, so the
 * statements live here beside the row mapper. A job moves
 * `queued -> leased -> succeeded | failed` (or `cancelled`) and a result is
 * applied exactly once. The lease is a fence, the same one durable automation
 * runs use: owner, SHA-256 token hash, expiry.
 *
 * The fence rules, in order of the checks a result goes through:
 *
 *  - Only the current, unexpired lease token may apply a result. A token that
 *    no longer matches the row is a stale lease and is refused, never applied.
 *  - An expired lease cannot apply a result either; the job is reclaimable by
 *    the next runner that claims, so the late writer must lose.
 *  - Re-submitting the token of the lease that already completed the job is a
 *    duplicate delivery, not a second apply: it replays the stored outcome.
 *
 * `lease_token_hash` is kept when a job finishes, so the completing lease can
 * be recognised on replay; it is cleared when an expired lease is requeued,
 * because that lease carries no authority any more.
 */

import type { Repository } from "../db/repository.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { safeEqualHex } from "../http/guards.ts";

export type RunnerJobStatus = "queued" | "leased" | "succeeded" | "failed" | "cancelled";

const TERMINAL_STATUSES: readonly RunnerJobStatus[] = ["succeeded", "failed", "cancelled"];
const ALL_STATUSES: readonly RunnerJobStatus[] = ["queued", "leased", "succeeded", "failed", "cancelled"];

export const RUNNER_JOB_LEASE_DEFAULT_MS = 60_000;
export const RUNNER_JOB_LEASE_MIN_MS = 1_000;
export const RUNNER_JOB_LEASE_MAX_MS = 3_600_000;
export const RUNNER_JOB_KIND_MAX_LENGTH = 80;
export const RUNNER_JOB_PAYLOAD_MAX_BYTES = 65_536;
export const RUNNER_JOB_ERROR_MAX_LENGTH = 500;
export const RUNNER_JOB_IDEMPOTENCY_MAX_LENGTH = 200;
export const RUNNER_JOB_LIST_LIMIT = 50;

export interface RunnerJobRow {
  id: string;
  workspaceId: string;
  runnerId: string | null;
  kind: string;
  status: RunnerJobStatus;
  payload: unknown;
  result: unknown;
  error: string | null;
  idempotencyKey: string;
  attempt: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseTokenHash: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  availableAt: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    // A corrupt payload reads as null rather than failing the whole list.
    return null;
  }
}

function toRunnerJob(row: Row): RunnerJobRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    runnerId: nullableStr(row.runner_id),
    kind: str(row.kind),
    status: str(row.status) as RunnerJobStatus,
    payload: parseJsonValue(row.payload_json),
    result: parseJsonValue(row.result_json),
    error: nullableStr(row.error),
    idempotencyKey: str(row.idempotency_key),
    attempt: num(row.attempt),
    maxAttempts: num(row.max_attempts),
    leaseOwner: nullableStr(row.lease_owner),
    leaseTokenHash: nullableStr(row.lease_token_hash),
    leaseExpiresAt: nullableStr(row.lease_expires_at),
    heartbeatAt: nullableStr(row.heartbeat_at),
    availableAt: nullableStr(row.available_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    startedAt: nullableStr(row.started_at),
    finishedAt: nullableStr(row.finished_at),
  };
}

/** The public shape. The lease token hash never leaves the store. */
export function runnerJobDto(row: RunnerJobRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    runnerId: row.runnerId,
    kind: row.kind,
    status: row.status,
    payload: row.payload,
    result: row.result,
    error: row.error,
    idempotencyKey: row.idempotencyKey,
    attempt: row.attempt,
    maxAttempts: row.maxAttempts,
    leaseOwner: row.leaseOwner,
    leaseExpiresAt: row.leaseExpiresAt,
    heartbeatAt: row.heartbeatAt,
    availableAt: row.availableAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

export class RunnerJobNotFoundError extends Error {
  constructor(message = "Runner job not found") {
    super(message);
    this.name = "RunnerJobNotFoundError";
  }
}

export class RunnerJobValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerJobValidationError";
  }
}

/** Why a lease claim was refused; the route publishes it as `details.reason`. */
export type RunnerJobLeaseReason =
  | "lease_expired"
  | "lease_token_mismatch"
  | "job_not_leased"
  | "job_already_finished";

export class RunnerJobLeaseError extends Error {
  readonly reason: RunnerJobLeaseReason;

  constructor(reason: RunnerJobLeaseReason, message: string) {
    super(message);
    this.name = "RunnerJobLeaseError";
    this.reason = reason;
  }
}

function validIsoNow(nowIso: string): number {
  const ms = Date.parse(nowIso);
  if (!Number.isFinite(ms)) throw new RunnerJobValidationError("nowIso must be an ISO date-time");
  return ms;
}

function validateLeaseMs(value: number, field: string): number {
  if (!Number.isInteger(value) || value < RUNNER_JOB_LEASE_MIN_MS || value > RUNNER_JOB_LEASE_MAX_MS) {
    throw new RunnerJobValidationError(
      `${field} must be an integer between ${RUNNER_JOB_LEASE_MIN_MS} and ${RUNNER_JOB_LEASE_MAX_MS}`,
    );
  }
  return value;
}

function validateIdempotencyKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length === 0 || trimmed.length > RUNNER_JOB_IDEMPOTENCY_MAX_LENGTH) {
    throw new RunnerJobValidationError(
      `idempotencyKey must be 1..${RUNNER_JOB_IDEMPOTENCY_MAX_LENGTH} characters`,
    );
  }
  return trimmed;
}

function serializePayload(value: unknown, field: string): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new RunnerJobValidationError(`Field "${field}" must be JSON-serializable`);
  }
  if (serialized === undefined) {
    throw new RunnerJobValidationError(`Field "${field}" must be JSON-serializable`);
  }
  if (Buffer.byteLength(serialized, "utf8") > RUNNER_JOB_PAYLOAD_MAX_BYTES) {
    throw new RunnerJobValidationError(`Field "${field}" exceeds ${RUNNER_JOB_PAYLOAD_MAX_BYTES} bytes`);
  }
  return serialized;
}

function rawJobInWorkspace(repo: Repository, workspaceId: string, jobId: string): Row | undefined {
  return repo.db
    .prepare("SELECT * FROM runner_jobs WHERE id = ? AND workspace_id = ?")
    .get(jobId, workspaceId) as Row | undefined;
}

function jobById(repo: Repository, workspaceId: string, jobId: string): RunnerJobRow {
  return toRunnerJob(rawJobInWorkspace(repo, workspaceId, jobId) as Row);
}

export function runnerJobById(repo: Repository, workspaceId: string, jobId: string): RunnerJobRow | undefined {
  const raw = rawJobInWorkspace(repo, workspaceId, jobId);
  return raw ? toRunnerJob(raw) : undefined;
}

/** Newest first, capped so one busy runner cannot flood a response. */
export function listRunnerJobs(
  repo: Repository,
  workspaceId: string,
  runnerId: string,
  options: { status?: RunnerJobStatus; limit?: number } = {},
): RunnerJobRow[] {
  const limit = Math.min(Math.max(options.limit ?? RUNNER_JOB_LIST_LIMIT, 1), RUNNER_JOB_LIST_LIMIT);
  const status = options.status;
  if (status !== undefined && !ALL_STATUSES.includes(status)) {
    throw new RunnerJobValidationError(`status must be one of ${ALL_STATUSES.join(", ")}`);
  }
  const rows = status
    ? (repo.db
        .prepare(
          `SELECT * FROM runner_jobs
            WHERE workspace_id = ? AND runner_id = ? AND status = ?
            ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(workspaceId, runnerId, status, limit) as Row[])
    : (repo.db
        .prepare(
          `SELECT * FROM runner_jobs
            WHERE workspace_id = ? AND runner_id = ?
            ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(workspaceId, runnerId, limit) as Row[]);
  return rows.map(toRunnerJob);
}

/** Names a parseable status, for the list route's query string. */
export function runnerJobStatusOf(value: string): RunnerJobStatus {
  if (!(ALL_STATUSES as readonly string[]).includes(value)) {
    throw new RunnerJobValidationError(`status must be one of ${ALL_STATUSES.join(", ")}`);
  }
  return value as RunnerJobStatus;
}

export interface EnqueueRunnerJobInput {
  workspaceId: string;
  kind: string;
  payload?: unknown;
  idempotencyKey: string;
  maxAttempts?: number;
  availableAt?: string;
  nowIso: string;
}

export interface EnqueueRunnerJobResult {
  job: RunnerJobRow;
  created: boolean;
}

/**
 * Queue one job. A duplicate `idempotencyKey` in the same workspace returns the
 * existing row (and its stored outcome) instead of queueing a second job.
 */
export function enqueueRunnerJob(repo: Repository, input: EnqueueRunnerJobInput): EnqueueRunnerJobResult {
  validIsoNow(input.nowIso);
  const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
  const kind = input.kind.trim();
  if (kind.length === 0 || kind.length > RUNNER_JOB_KIND_MAX_LENGTH) {
    throw new RunnerJobValidationError(`kind must be 1..${RUNNER_JOB_KIND_MAX_LENGTH} characters`);
  }
  const payload = serializePayload(input.payload ?? {}, "payload");
  const maxAttempts = input.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new RunnerJobValidationError("maxAttempts must be an integer between 1 and 10");
  }
  const availableAt = input.availableAt ?? input.nowIso;
  if (!Number.isFinite(Date.parse(availableAt))) {
    throw new RunnerJobValidationError("availableAt must be an ISO date-time");
  }

  return repo.transaction(() => {
    const existing = repo.db
      .prepare("SELECT * FROM runner_jobs WHERE workspace_id = ? AND idempotency_key = ?")
      .get(input.workspaceId, idempotencyKey) as Row | undefined;
    if (existing) return { job: toRunnerJob(existing), created: false };

    const id = newId("rjb");
    repo.db
      .prepare(
        `INSERT INTO runner_jobs
           (id, workspace_id, runner_id, kind, status, payload_json, result_json, error,
            idempotency_key, attempt, max_attempts, lease_owner, lease_token_hash,
            lease_expires_at, heartbeat_at, available_at, created_at, updated_at,
            started_at, finished_at)
         VALUES (?, ?, NULL, ?, 'queued', ?, NULL, NULL, ?, 0, ?, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, NULL)`,
      )
      .run(id, input.workspaceId, kind, payload, idempotencyKey, maxAttempts, availableAt, input.nowIso, input.nowIso);
    return { job: jobById(repo, input.workspaceId, id), created: true };
  });
}

/**
 * Requeue or fail every expired lease in one workspace inside the caller's
 * transaction. A reclaimed job keeps its attempt count, so the next claim
 * consumes another attempt and a job that ran out of attempts fails instead of
 * being leased forever.
 */
function reclaimExpiredJobsTx(repo: Repository, workspaceId: string, nowIso: string): void {
  const stale = repo.db
    .prepare(
      `SELECT * FROM runner_jobs
        WHERE workspace_id = ? AND status = 'leased'
          AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(workspaceId, nowIso) as Row[];

  for (const raw of stale) {
    const job = toRunnerJob(raw);
    if (job.attempt < job.maxAttempts) {
      repo.db
        .prepare(
          `UPDATE runner_jobs
              SET status = 'queued', lease_owner = NULL, lease_token_hash = NULL,
                  lease_expires_at = NULL, heartbeat_at = NULL, updated_at = ?
            WHERE id = ? AND workspace_id = ?`,
        )
        .run(nowIso, job.id, workspaceId);
      continue;
    }
    repo.db
      .prepare(
        `UPDATE runner_jobs
            SET status = 'failed', error = 'lease_expired', finished_at = ?,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                heartbeat_at = NULL, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(nowIso, nowIso, job.id, workspaceId);
  }
}

export interface LeaseRunnerJobInput {
  leaseMs?: number;
  nowIso: string;
}

export interface LeaseRunnerJobResult {
  job: RunnerJobRow;
  leaseToken: string;
}

/**
 * Claim the oldest queued job in the workspace for this runner, after
 * reclaiming expired leases. Returns null when nothing is eligible. The
 * caller must have checked that the runner belongs to the workspace.
 */
export function leaseRunnerJob(
  repo: Repository,
  workspaceId: string,
  runnerId: string,
  input: LeaseRunnerJobInput,
): LeaseRunnerJobResult | null {
  const nowMs = validIsoNow(input.nowIso);
  const leaseMs = validateLeaseMs(input.leaseMs ?? RUNNER_JOB_LEASE_DEFAULT_MS, "leaseMs");

  return repo.transaction(() => {
    reclaimExpiredJobsTx(repo, workspaceId, input.nowIso);

    const raw = repo.db
      .prepare(
        `SELECT * FROM runner_jobs
          WHERE workspace_id = ? AND status = 'queued'
            AND (available_at IS NULL OR available_at <= ?)
          ORDER BY available_at ASC, created_at ASC, rowid ASC
          LIMIT 1`,
      )
      .get(workspaceId, input.nowIso) as Row | undefined;
    if (!raw) return null;

    const job = toRunnerJob(raw);
    const leaseToken = randomToken(32);
    const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
    repo.db
      .prepare(
        `UPDATE runner_jobs
            SET status = 'leased', runner_id = ?, lease_owner = ?, lease_token_hash = ?,
                lease_expires_at = ?, heartbeat_at = ?, attempt = ?, error = NULL,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        runnerId,
        runnerId,
        sha256Hex(leaseToken),
        leaseExpiresAt,
        input.nowIso,
        job.attempt + 1,
        input.nowIso,
        input.nowIso,
        job.id,
        workspaceId,
      );
    return { job: jobById(repo, workspaceId, job.id), leaseToken };
  });
}

export interface HeartbeatRunnerJobInput {
  leaseToken: string;
  extendMs?: number;
  nowIso: string;
}

/**
 * Extend the lease of a job this runner still holds. Refused (`lease_expired`,
 * `lease_token_mismatch` or `job_not_leased`) once the lease is no longer the
 * current one.
 */
export function heartbeatRunnerJob(
  repo: Repository,
  workspaceId: string,
  runnerId: string,
  jobId: string,
  input: HeartbeatRunnerJobInput,
): RunnerJobRow {
  const nowMs = validIsoNow(input.nowIso);
  const extendMs = validateLeaseMs(input.extendMs ?? RUNNER_JOB_LEASE_DEFAULT_MS, "extendMs");

  return repo.transaction(() => {
    const raw = rawJobInWorkspace(repo, workspaceId, jobId);
    if (!raw) throw new RunnerJobNotFoundError();
    const job = assertActiveJobLease(toRunnerJob(raw), runnerId, input.leaseToken, input.nowIso);
    const leaseExpiresAt = new Date(nowMs + extendMs).toISOString();
    repo.db
      .prepare(
        `UPDATE runner_jobs SET lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(leaseExpiresAt, input.nowIso, input.nowIso, job.id, workspaceId);
    return jobById(repo, workspaceId, job.id);
  });
}

/**
 * The fence, shared by heartbeat and result: the row must be leased, held by
 * this runner, under this exact token, and the lease must not have expired.
 */
function assertActiveJobLease(
  job: RunnerJobRow,
  runnerId: string,
  leaseToken: string,
  nowIso: string,
): RunnerJobRow {
  if (TERMINAL_STATUSES.includes(job.status)) {
    throw new RunnerJobLeaseError("job_already_finished", "Job is already finished");
  }
  if (job.status !== "leased") {
    throw new RunnerJobLeaseError("job_not_leased", "Job is not leased");
  }
  if (!job.leaseTokenHash || !safeEqualHex(sha256Hex(leaseToken), job.leaseTokenHash)) {
    throw new RunnerJobLeaseError("lease_token_mismatch", "Lease token does not match the current lease");
  }
  if (job.runnerId !== runnerId) {
    throw new RunnerJobLeaseError("lease_token_mismatch", "Job is leased to another runner");
  }
  if (!job.leaseExpiresAt || job.leaseExpiresAt <= nowIso) {
    throw new RunnerJobLeaseError("lease_expired", "Lease has expired");
  }
  return job;
}

export interface RecordRunnerJobResultInput {
  leaseToken: string;
  status: "succeeded" | "failed";
  result?: unknown;
  error?: string;
  nowIso: string;
}

export interface RecordRunnerJobResult {
  job: RunnerJobRow;
  replayed: boolean;
}

/**
 * Apply the outcome of a leased job. Exactly one application per lease: a
 * result under a stale or superseded token is refused with `lease_conflict`,
 * and a repeat of the completing lease's token returns the stored outcome
 * (`replayed: true`) without touching the row.
 */
export function recordRunnerJobResult(
  repo: Repository,
  workspaceId: string,
  runnerId: string,
  jobId: string,
  input: RecordRunnerJobResultInput,
): RecordRunnerJobResult {
  validIsoNow(input.nowIso);
  if (input.status !== "succeeded" && input.status !== "failed") {
    throw new RunnerJobValidationError('Field "status" must be "succeeded" or "failed"');
  }
  const resultJson = input.status === "succeeded" ? serializePayload(input.result ?? {}, "result") : null;
  const error =
    typeof input.error === "string" && input.error.length > 0
      ? input.error.slice(0, RUNNER_JOB_ERROR_MAX_LENGTH)
      : null;

  return repo.transaction(() => {
    const raw = rawJobInWorkspace(repo, workspaceId, jobId);
    if (!raw) throw new RunnerJobNotFoundError();
    const job = toRunnerJob(raw);

    if (TERMINAL_STATUSES.includes(job.status)) {
      const sameLease =
        job.runnerId === runnerId &&
        job.leaseTokenHash !== null &&
        safeEqualHex(sha256Hex(input.leaseToken), job.leaseTokenHash);
      if (sameLease && job.status === input.status) {
        return { job, replayed: true };
      }
      throw new RunnerJobLeaseError(
        "job_already_finished",
        "Job is already finished; only the completing lease may replay it",
      );
    }

    assertActiveJobLease(job, runnerId, input.leaseToken, input.nowIso);

    repo.db
      .prepare(
        `UPDATE runner_jobs
            SET status = ?, result_json = ?, error = ?, lease_expires_at = NULL,
                heartbeat_at = NULL, finished_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(input.status, resultJson, error, input.nowIso, input.nowIso, job.id, workspaceId);
    return { job: jobById(repo, workspaceId, job.id), replayed: false };
  });
}
