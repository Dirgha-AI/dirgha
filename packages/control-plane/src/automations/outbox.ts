/**
 * Durable side-effect outbox and idempotency keys.
 *
 * The outbox is an at-least-once delivery queue: enqueue a side effect in the
 * same transaction as the run state that produced it, then a drain worker
 * claims rows under a fenced lease, performs the effect and acknowledges it.
 * Exactly-once *effects* come from the idempotency ledger beside it: every
 * delivery runs through `runIdempotentEffect` under the row's stable key, and
 * the effect result is committed to `idempotency_keys` before the outbox row is
 * acknowledged. A crash between the effect commit and the outbox ack replays
 * the row, sees the completed key and returns the prior result without calling
 * the handler again.
 *
 * Raw caller idempotency keys are never stored: both tables keep the SHA-256
 * hash scoped to the workspace. Timestamps are caller-supplied ISO-8601 strings
 * so tests and replay tools can drive a fake clock deterministically.
 *
 * Backend parity: the schema and queries use portable SQL (composite keys,
 * UNIQUE, `INSERT ... ON CONFLICT DO NOTHING`, TEXT timestamps). A future
 * Postgres adapter (not implemented) would need `$n` bind translation and
 * `FOR UPDATE SKIP LOCKED` in the claim select; see
 * docs/architecture/OUTBOX-IDEMPOTENCY.md.
 */

import type { Repository } from "../db/repository.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { safeEqualHex } from "../http/guards.ts";

type Row = Record<string, unknown>;

export const IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 200;
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]+$/;
export const IDEMPOTENCY_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_DEFAULT_LEASE_MS = 60_000;

export const OUTBOX_PAYLOAD_MAX_BYTES = 65_536;
export const OUTBOX_DEFAULT_LEASE_MS = 60_000;
export const OUTBOX_MAX_LEASE_MS = 3_600_000;
export const OUTBOX_DEFAULT_MAX_ATTEMPTS = 5;
export const OUTBOX_MAX_ATTEMPTS = 50;
export const OUTBOX_RETRY_BASE_MS = 30_000;
export const OUTBOX_RETRY_MAX_MS = 3_600_000;
const OUTBOX_ERROR_MAX_LENGTH = 500;
const OUTBOX_KIND_MAX_LENGTH = 80;

export type IdempotencyStatus = "pending" | "completed";

export interface IdempotencyRecord {
  workspaceId: string;
  scope: string;
  keyHash: string;
  requestHash: string;
  status: IdempotencyStatus;
  leaseExpiresAt: string | null;
  response: unknown;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export type OutboxStatus = "pending" | "processing" | "delivered" | "failed";

export interface OutboxRow {
  id: string;
  workspaceId: string;
  runId: string | null;
  kind: string;
  idempotencyKeyHash: string;
  payload: unknown;
  payloadJson: string;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  availableAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  lastError: string | null;
  result: unknown;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
}

export class IdempotencyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyValidationError";
  }
}

export class IdempotencyInProgressError extends Error {
  constructor(message = "An operation with this idempotency key is already in progress") {
    super(message);
    this.name = "IdempotencyInProgressError";
  }
}

export class OutboxValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboxValidationError";
  }
}

export class OutboxNotFoundError extends Error {
  constructor(message = "Outbox item not found") {
    super(message);
    this.name = "OutboxNotFoundError";
  }
}

export class OutboxLeaseConflictError extends Error {
  constructor(message = "Outbox lease is no longer active") {
    super(message);
    this.name = "OutboxLeaseConflictError";
  }
}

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

function validIso(nowIso: string, field = "nowIso"): number {
  const ms = Date.parse(nowIso);
  if (!Number.isFinite(ms)) throw new IdempotencyValidationError(`${field} must be an ISO date-time`);
  return ms;
}

function normalizeTtl(ttlMs: number | undefined): number {
  if (ttlMs === undefined) return IDEMPOTENCY_DEFAULT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > IDEMPOTENCY_MAX_TTL_MS) {
    throw new IdempotencyValidationError(
      `ttlMs must be a positive number of milliseconds up to ${IDEMPOTENCY_MAX_TTL_MS}`,
    );
  }
  return Math.floor(ttlMs);
}

function normalizeLease(leaseMs: number | undefined): number {
  if (leaseMs === undefined) return OUTBOX_DEFAULT_LEASE_MS;
  if (!Number.isFinite(leaseMs) || leaseMs < 1 || leaseMs > OUTBOX_MAX_LEASE_MS) {
    throw new OutboxValidationError(`leaseMs must be between 1 and ${OUTBOX_MAX_LEASE_MS}`);
  }
  return Math.floor(leaseMs);
}

export function validateIdempotencyKey(key: string): void {
  if (typeof key !== "string") throw new IdempotencyValidationError("Idempotency key must be a string");
  const value = key.trim();
  if (value.length < IDEMPOTENCY_KEY_MIN_LENGTH || value.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw new IdempotencyValidationError(
      `Idempotency-Key must be ${IDEMPOTENCY_KEY_MIN_LENGTH}-${IDEMPOTENCY_KEY_MAX_LENGTH} visible characters`,
    );
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new IdempotencyValidationError("Idempotency-Key must be visible ASCII without spaces");
  }
}

/** Scope the key hash to its workspace so two tenants never share a key space. */
export function hashIdempotencyKey(workspaceId: string, key: string): string {
  return sha256Hex(`${workspaceId}\n${key}`);
}

function serializeJson(value: unknown, label: string, maxBytes?: number): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value ?? null);
  } catch {
    throw new IdempotencyValidationError(`${label} must be JSON-serializable`);
  }
  if (serialized === undefined) throw new IdempotencyValidationError(`${label} must be JSON-serializable`);
  if (maxBytes !== undefined && Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw new IdempotencyValidationError(`${label} exceeds ${maxBytes} bytes`);
  }
  return serialized;
}

function toIdempotencyRecord(row: Row): IdempotencyRecord {
  return {
    workspaceId: str(row.workspace_id),
    scope: str(row.scope),
    keyHash: str(row.key_hash),
    requestHash: str(row.request_hash),
    status: str(row.status) as IdempotencyStatus,
    leaseExpiresAt: nullableStr(row.lease_expires_at),
    response: parseJsonValue(row.response_json),
    expiresAt: str(row.expires_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toOutbox(row: Row): OutboxRow {
  const payloadJson = str(row.payload_json) || "{}";
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    runId: nullableStr(row.run_id),
    kind: str(row.kind),
    idempotencyKeyHash: str(row.idempotency_key_hash),
    payload: parseJsonValue(payloadJson),
    payloadJson,
    status: str(row.status) as OutboxStatus,
    attempts: num(row.attempts),
    maxAttempts: num(row.max_attempts),
    availableAt: str(row.available_at),
    leaseOwner: nullableStr(row.lease_owner),
    leaseExpiresAt: nullableStr(row.lease_expires_at),
    lastError: nullableStr(row.last_error),
    result: parseJsonValue(row.result_json),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    deliveredAt: nullableStr(row.delivered_at),
  };
}

export function outboxDto(row: OutboxRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    runId: row.runId,
    kind: row.kind,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    availableAt: row.availableAt,
    lastError: row.lastError,
    payload: row.payload,
    result: row.result,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deliveredAt: row.deliveredAt,
  };
}

// ── idempotency keys ───────────────────────────────────────────────────────

function selectIdempotencyRow(
  repo: Repository,
  workspaceId: string,
  scope: string,
  keyHash: string,
): Row | undefined {
  return repo.db
    .prepare("SELECT * FROM idempotency_keys WHERE workspace_id = ? AND scope = ? AND key_hash = ?")
    .get(workspaceId, scope, keyHash) as Row | undefined;
}

/** Read-only lookup by raw key: returns the stored record (or undefined). */
export function getIdempotencyRecord(
  repo: Repository,
  workspaceId: string,
  scope: string,
  key: string,
): IdempotencyRecord | undefined {
  validateIdempotencyKey(key);
  const row = selectIdempotencyRow(repo, workspaceId, scope, hashIdempotencyKey(workspaceId, key));
  return row ? toIdempotencyRecord(row) : undefined;
}

export interface IdempotentResult<T> {
  result: T;
  replayed: boolean;
}

export interface RunIdempotentSyncInput<T> {
  workspaceId: string;
  scope: string;
  key: string;
  requestFingerprint?: string;
  nowIso: string;
  ttlMs?: number;
  work: () => T;
}

/**
 * Transactional idempotency for synchronous operations (queue a run, record a
 * step). The work and the completed key row commit together, so a crash before
 * commit leaves neither behind and a replay returns the stored result.
 */
export function runIdempotentSync<T>(
  repo: Repository,
  input: RunIdempotentSyncInput<T>,
): IdempotentResult<T> {
  const nowMs = validIso(input.nowIso);
  const ttlMs = normalizeTtl(input.ttlMs);
  validateIdempotencyKey(input.key);
  const keyHash = hashIdempotencyKey(input.workspaceId, input.key);
  const requestHash = input.requestFingerprint ?? sha256Hex("");

  return repo.transaction(() => {
    const existing = selectIdempotencyRow(repo, input.workspaceId, input.scope, keyHash);
    if (existing) {
      const record = toIdempotencyRecord(existing);
      const expired = record.expiresAt <= input.nowIso;
      if (record.status === "completed" && !expired) {
        return { result: record.response as T, replayed: true };
      }
      if (
        record.status === "pending" &&
        !expired &&
        record.leaseExpiresAt !== null &&
        record.leaseExpiresAt > input.nowIso
      ) {
        throw new IdempotencyInProgressError();
      }
      repo.db
        .prepare("DELETE FROM idempotency_keys WHERE workspace_id = ? AND scope = ? AND key_hash = ?")
        .run(input.workspaceId, input.scope, keyHash);
    }

    const result = input.work();
    const serialized = serializeJson(result, "Idempotent result");
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    repo.db
      .prepare(
        `INSERT INTO idempotency_keys
           (workspace_id, scope, key_hash, request_hash, status, lease_expires_at,
            response_json, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'completed', NULL, ?, ?, ?, ?)`,
      )
      .run(
        input.workspaceId,
        input.scope,
        keyHash,
        requestHash,
        serialized,
        expiresAt,
        input.nowIso,
        input.nowIso,
      );
    return { result, replayed: false };
  });
}

export interface RunIdempotentEffectInput<T> {
  workspaceId: string;
  scope: string;
  key: string;
  requestFingerprint?: string;
  nowIso: string;
  ttlMs?: number;
  leaseMs?: number;
  handler: () => T | Promise<T>;
}

/**
 * Idempotency for asynchronous side effects. Reserves a pending key under a
 * lease (one winner; a concurrent caller gets `IdempotencyInProgressError`),
 * runs the handler, then stores the result. On replay it returns the stored
 * result without invoking the handler. A failed handler releases the pending
 * row so the effect can be retried; a crashed handler's pending row can be
 * taken over once its lease expires.
 */
export async function runIdempotentEffect<T>(
  repo: Repository,
  input: RunIdempotentEffectInput<T>,
): Promise<IdempotentResult<T>> {
  const nowMs = validIso(input.nowIso);
  const ttlMs = normalizeTtl(input.ttlMs);
  const leaseMs = normalizeLease(input.leaseMs);
  validateIdempotencyKey(input.key);
  const keyHash = hashIdempotencyKey(input.workspaceId, input.key);
  const requestHash = input.requestFingerprint ?? sha256Hex("");
  const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
  const pendingExpiresAt = new Date(nowMs + ttlMs).toISOString();

  const reservation = repo.transaction((): { kind: "replay"; result: T } | { kind: "run" } => {
    const existing = selectIdempotencyRow(repo, input.workspaceId, input.scope, keyHash);
    if (existing) {
      const record = toIdempotencyRecord(existing);
      const expired = record.expiresAt <= input.nowIso;
      if (record.status === "completed" && !expired) {
        return { kind: "replay", result: record.response as T };
      }
      if (record.status === "pending" && !expired) {
        if (record.leaseExpiresAt !== null && record.leaseExpiresAt > input.nowIso) {
          throw new IdempotencyInProgressError();
        }
        // The prior worker died before completing; take over its lease.
        repo.db
          .prepare(
            `UPDATE idempotency_keys
                SET request_hash = ?, lease_expires_at = ?, expires_at = ?, updated_at = ?
              WHERE workspace_id = ? AND scope = ? AND key_hash = ? AND status = 'pending'`,
          )
          .run(
            requestHash,
            leaseExpiresAt,
            pendingExpiresAt,
            input.nowIso,
            input.workspaceId,
            input.scope,
            keyHash,
          );
        return { kind: "run" };
      }
      repo.db
        .prepare("DELETE FROM idempotency_keys WHERE workspace_id = ? AND scope = ? AND key_hash = ?")
        .run(input.workspaceId, input.scope, keyHash);
    }

    repo.db
      .prepare(
        `INSERT INTO idempotency_keys
           (workspace_id, scope, key_hash, request_hash, status, lease_expires_at,
            response_json, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, NULL, ?, ?, ?)`,
      )
      .run(
        input.workspaceId,
        input.scope,
        keyHash,
        requestHash,
        leaseExpiresAt,
        pendingExpiresAt,
        input.nowIso,
        input.nowIso,
      );
    return { kind: "run" };
  });

  if (reservation.kind === "replay") return { result: reservation.result, replayed: true };

  let result: T;
  try {
    result = await input.handler();
  } catch (error) {
    try {
      repo.db
        .prepare(
          `DELETE FROM idempotency_keys
            WHERE workspace_id = ? AND scope = ? AND key_hash = ? AND status = 'pending'`,
        )
        .run(input.workspaceId, input.scope, keyHash);
    } catch {
      // Best-effort release; the lease still bounds a leaked pending row.
    }
    throw error;
  }

  const serialized = serializeJson(result, "Idempotent result");
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  repo.db
    .prepare(
      `UPDATE idempotency_keys
          SET status = 'completed', response_json = ?, lease_expires_at = NULL,
              expires_at = ?, updated_at = ?
        WHERE workspace_id = ? AND scope = ? AND key_hash = ? AND status = 'pending'`,
    )
    .run(serialized, expiresAt, input.nowIso, input.workspaceId, input.scope, keyHash);
  return { result, replayed: false };
}

/**
 * Delete expired idempotency records. Completed rows are removed once
 * `expires_at <= nowIso`; pending rows only once both their lease and TTL have
 * lapsed, so an in-flight effect is never purged. Safe to run on a schedule.
 */
export function cleanupExpiredIdempotencyKeys(repo: Repository, nowIso: string): number {
  validIso(nowIso);
  const result = repo.db
    .prepare(
      `DELETE FROM idempotency_keys
        WHERE expires_at <= ?
          AND (status = 'completed' OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
    )
    .run(nowIso, nowIso);
  return Number(result.changes);
}

// ── durable outbox ─────────────────────────────────────────────────────────

function outboxById(repo: Repository, id: string): OutboxRow | undefined {
  const row = repo.db.prepare("SELECT * FROM durable_outbox WHERE id = ?").get(id) as Row | undefined;
  return row ? toOutbox(row) : undefined;
}

/** Workspace-scoped lookup: another workspace's item reads as missing. */
export function outboxByIdInWorkspace(
  repo: Repository,
  workspaceId: string,
  id: string,
): OutboxRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM durable_outbox WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return row ? toOutbox(row) : undefined;
}

export interface EnqueueOutboxInput {
  id?: string;
  workspaceId: string;
  runId?: string | null;
  kind: string;
  idempotencyKey: string;
  payload?: unknown;
  availableAt?: string;
  maxAttempts?: number;
  nowIso: string;
}

/**
 * Insert one side effect into the outbox. The unique (workspace, key hash)
 * constraint makes this idempotent: a duplicate key returns the existing row
 * with `created: false` and the first payload wins.
 */
export function enqueueOutbox(
  repo: Repository,
  input: EnqueueOutboxInput,
): { item: OutboxRow; created: boolean } {
  validIso(input.nowIso);
  validateIdempotencyKey(input.idempotencyKey);
  const kind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (kind.length === 0 || kind.length > OUTBOX_KIND_MAX_LENGTH) {
    throw new OutboxValidationError(`Field "kind" must be 1-${OUTBOX_KIND_MAX_LENGTH} characters`);
  }
  const maxAttempts = input.maxAttempts ?? OUTBOX_DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > OUTBOX_MAX_ATTEMPTS) {
    throw new OutboxValidationError(`maxAttempts must be an integer between 1 and ${OUTBOX_MAX_ATTEMPTS}`);
  }
  const availableAt = input.availableAt ?? input.nowIso;
  validIso(availableAt, "availableAt");
  const payloadJson = serializeJson(input.payload ?? {}, "Outbox payload", OUTBOX_PAYLOAD_MAX_BYTES);
  const keyHash = hashIdempotencyKey(input.workspaceId, input.idempotencyKey);
  const id = input.id ?? newId("obx");

  const inserted = repo.db
    .prepare(
      `INSERT INTO durable_outbox
         (id, workspace_id, run_id, kind, idempotency_key_hash, payload_json, status,
          attempts, max_attempts, available_at, lease_owner, lease_token_hash,
          lease_expires_at, last_error, result_json, created_at, updated_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)
       ON CONFLICT(workspace_id, idempotency_key_hash) DO NOTHING`,
    )
    .run(
      id,
      input.workspaceId,
      input.runId ?? null,
      kind,
      keyHash,
      payloadJson,
      maxAttempts,
      availableAt,
      input.nowIso,
      input.nowIso,
    );
  if (Number(inserted.changes) > 0) {
    return { item: outboxById(repo, id) as OutboxRow, created: true };
  }

  const existing = repo.db
    .prepare("SELECT * FROM durable_outbox WHERE workspace_id = ? AND idempotency_key_hash = ?")
    .get(input.workspaceId, keyHash) as Row;
  return { item: toOutbox(existing), created: false };
}

export interface ClaimOutboxInput {
  owner: string;
  leaseMs?: number;
  nowIso: string;
  workspaceId?: string;
  kind?: string;
}

export interface ClaimedOutboxItem {
  item: OutboxRow;
  leaseToken: string;
}

/**
 * Claim the oldest due outbox row under a fenced lease. Expired processing
 * leases are reclaimed in the same transaction first; two concurrent callers
 * serialize on the write transaction and only one observes the pending row.
 */
export function claimOutboxItem(repo: Repository, input: ClaimOutboxInput): ClaimedOutboxItem | null {
  const nowMs = validIso(input.nowIso);
  const leaseMs = normalizeLease(input.leaseMs);
  if (typeof input.owner !== "string" || input.owner.trim().length === 0 || input.owner.length > 120) {
    throw new OutboxValidationError('Field "owner" must be 1-120 characters');
  }

  return repo.transaction(() => {
    const stale = repo.db
      .prepare(
        `SELECT * FROM durable_outbox
          WHERE status = 'processing'
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at <= ?`,
      )
      .all(input.nowIso) as Row[];
    for (const raw of stale) {
      const row = toOutbox(raw);
      if (row.attempts >= row.maxAttempts) {
        repo.db
          .prepare(
            `UPDATE durable_outbox
                SET status = 'failed', last_error = 'lease_expired',
                    lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                    updated_at = ?
              WHERE id = ? AND status = 'processing'`,
          )
          .run(input.nowIso, row.id);
      } else {
        repo.db
          .prepare(
            `UPDATE durable_outbox
                SET status = 'pending', lease_owner = NULL, lease_token_hash = NULL,
                    lease_expires_at = NULL, updated_at = ?
              WHERE id = ? AND status = 'processing'`,
          )
          .run(input.nowIso, row.id);
      }
    }

    let sql = "SELECT * FROM durable_outbox WHERE status = 'pending' AND available_at <= ?";
    const params: string[] = [input.nowIso];
    if (input.workspaceId) {
      sql += " AND workspace_id = ?";
      params.push(input.workspaceId);
    }
    if (input.kind) {
      sql += " AND kind = ?";
      params.push(input.kind);
    }
    sql += " ORDER BY available_at ASC, created_at ASC, rowid ASC LIMIT 1";
    const raw = repo.db.prepare(sql).get(...params) as Row | undefined;
    if (!raw) return null;

    const row = toOutbox(raw);
    const leaseToken = randomToken(32);
    const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
    const updated = repo.db
      .prepare(
        `UPDATE durable_outbox
            SET status = 'processing', attempts = attempts + 1,
                lease_owner = ?, lease_token_hash = ?, lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .run(input.owner, sha256Hex(leaseToken), leaseExpiresAt, input.nowIso, row.id);
    if (Number(updated.changes) === 0) return null;
    return { item: outboxById(repo, row.id) as OutboxRow, leaseToken };
  });
}

function assertOutboxLease(raw: Row, leaseToken: string, nowIso: string): OutboxRow {
  const row = toOutbox(raw);
  if (row.status !== "processing") throw new OutboxLeaseConflictError();
  const tokenHash = nullableStr(raw.lease_token_hash);
  if (!tokenHash || !safeEqualHex(sha256Hex(leaseToken), tokenHash)) {
    throw new OutboxLeaseConflictError("Outbox lease token does not match");
  }
  if (!row.leaseExpiresAt || row.leaseExpiresAt <= nowIso) {
    throw new OutboxLeaseConflictError("Outbox lease has expired");
  }
  return row;
}

export interface MarkOutboxDeliveredInput {
  id: string;
  leaseToken: string;
  result?: unknown;
  nowIso: string;
}

export function markOutboxDelivered(repo: Repository, input: MarkOutboxDeliveredInput): OutboxRow {
  validIso(input.nowIso);
  const resultJson =
    input.result === undefined ? null : serializeJson(input.result, "Outbox result", OUTBOX_PAYLOAD_MAX_BYTES);
  return repo.transaction(() => {
    const raw = repo.db.prepare("SELECT * FROM durable_outbox WHERE id = ?").get(input.id) as Row | undefined;
    if (!raw) throw new OutboxNotFoundError();
    assertOutboxLease(raw, input.leaseToken, input.nowIso);
    repo.db
      .prepare(
        `UPDATE durable_outbox
            SET status = 'delivered', result_json = ?, delivered_at = ?,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                last_error = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(resultJson, input.nowIso, input.nowIso, input.id);
    return outboxById(repo, input.id) as OutboxRow;
  });
}

export interface FailOutboxDeliveryInput {
  id: string;
  leaseToken: string;
  error: string;
  nowIso: string;
  retryAfterMs?: number;
}

export function failOutboxDelivery(
  repo: Repository,
  input: FailOutboxDeliveryInput,
): { item: OutboxRow; retried: boolean } {
  const nowMs = validIso(input.nowIso);
  return repo.transaction(() => {
    const raw = repo.db.prepare("SELECT * FROM durable_outbox WHERE id = ?").get(input.id) as Row | undefined;
    if (!raw) throw new OutboxNotFoundError();
    const row = assertOutboxLease(raw, input.leaseToken, input.nowIso);
    const error = (input.error || "outbox_delivery_failed").slice(0, OUTBOX_ERROR_MAX_LENGTH);

    if (row.attempts < row.maxAttempts) {
      const requested = input.retryAfterMs ?? OUTBOX_RETRY_BASE_MS * 2 ** Math.max(0, row.attempts - 1);
      const backoffMs = Math.min(OUTBOX_RETRY_MAX_MS, Math.max(0, requested));
      const availableAt = new Date(nowMs + backoffMs).toISOString();
      repo.db
        .prepare(
          `UPDATE durable_outbox
              SET status = 'pending', available_at = ?, last_error = ?,
                  lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(availableAt, error, input.nowIso, input.id);
      return { item: outboxById(repo, input.id) as OutboxRow, retried: true };
    }

    repo.db
      .prepare(
        `UPDATE durable_outbox
            SET status = 'failed', last_error = ?,
                lease_owner = NULL, lease_token_hash = NULL, lease_expires_at = NULL,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(error, input.nowIso, input.id);
    return { item: outboxById(repo, input.id) as OutboxRow, retried: false };
  });
}

export interface OutboxDeliveryInput {
  id: string;
  workspaceId: string;
  runId: string | null;
  kind: string;
  /** Stable SHA-256 key the handler can forward to an external provider. */
  idempotencyKey: string;
  payload: unknown;
  attempt: number;
}

export type OutboxHandler = (input: OutboxDeliveryInput) => unknown | Promise<unknown>;

export interface DrainOutboxOptions {
  owner: string;
  nowIso: string;
  leaseMs?: number;
  maxItems?: number;
  workspaceId?: string;
  kind?: string;
  ttlMs?: number;
  /**
   * Fault-injection seam called after the effect result is recorded but before
   * the outbox row is acknowledged. Throwing here simulates a process crash
   * between the side effect and its delivery checkpoint.
   */
  onAfterEffect?: (item: OutboxRow, result: unknown, replayed: boolean) => void;
}

export interface DrainOutboxResult {
  processed: number;
  delivered: number;
  replayed: number;
  retried: number;
  failed: number;
}

export async function drainOutbox(
  repo: Repository,
  handler: OutboxHandler,
  options: DrainOutboxOptions,
): Promise<DrainOutboxResult> {
  validIso(options.nowIso);
  const maxItems = options.maxItems ?? 100;
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw new OutboxValidationError("maxItems must be a positive integer");
  }
  const stats: DrainOutboxResult = { processed: 0, delivered: 0, replayed: 0, retried: 0, failed: 0 };

  for (let i = 0; i < maxItems; i += 1) {
    const claimed = claimOutboxItem(repo, {
      owner: options.owner,
      leaseMs: options.leaseMs,
      nowIso: options.nowIso,
      workspaceId: options.workspaceId,
      kind: options.kind,
    });
    if (!claimed) break;
    stats.processed += 1;
    const { item, leaseToken } = claimed;

    let effect: IdempotentResult<unknown>;
    try {
      effect = await runIdempotentEffect(repo, {
        workspaceId: item.workspaceId,
        scope: `outbox:${item.kind}`,
        key: item.idempotencyKeyHash,
        requestFingerprint: sha256Hex(item.payloadJson),
        nowIso: options.nowIso,
        ttlMs: options.ttlMs,
        leaseMs: options.leaseMs,
        handler: () =>
          handler({
            id: item.id,
            workspaceId: item.workspaceId,
            runId: item.runId,
            kind: item.kind,
            idempotencyKey: item.idempotencyKeyHash,
            payload: item.payload,
            attempt: item.attempts,
          }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "");
      try {
        const outcome = failOutboxDelivery(repo, {
          id: item.id,
          leaseToken,
          error: message || "handler_failed",
          nowIso: options.nowIso,
        });
        if (outcome.retried) stats.retried += 1;
        else stats.failed += 1;
      } catch (failError) {
        if (!(failError instanceof OutboxLeaseConflictError)) throw failError;
      }
      continue;
    }

    // Simulated crash point: effect is durable, outbox ack is not. Let the
    // error escape so the row stays in `processing` until its lease expires.
    options.onAfterEffect?.(item, effect.result, effect.replayed);

    try {
      markOutboxDelivered(repo, {
        id: item.id,
        leaseToken,
        result: effect.result,
        nowIso: options.nowIso,
      });
    } catch (error) {
      if (error instanceof OutboxLeaseConflictError) continue;
      throw error;
    }
    stats.delivered += 1;
    if (effect.replayed) stats.replayed += 1;
  }
  return stats;
}

export interface OutboxDrainerOptions extends Omit<DrainOutboxOptions, "nowIso"> {
  intervalMs?: number;
  now?: () => Date;
  onError?: (error: unknown) => void;
}

export interface OutboxDrainerHandle {
  drainOnce(): Promise<DrainOutboxResult>;
  stop(): void;
}

/**
 * Small interval drain worker around `drainOutbox`. It never overlaps runs,
 * unrefs its timer and stops cleanly; an optional env gate is left to the host
 * so tests and embedding processes decide when to start it.
 */
export function startOutboxDrainer(
  repo: Repository,
  handler: OutboxHandler,
  options: OutboxDrainerOptions,
): OutboxDrainerHandle {
  const { intervalMs: requestedInterval, now = () => new Date(), onError, ...drainOptions } = options;
  const intervalMs =
    typeof requestedInterval === "number" && Number.isFinite(requestedInterval) && requestedInterval > 0
      ? Math.floor(requestedInterval)
      : 5_000;
  let stopped = false;
  let inFlight = false;

  const drainOnce = async (): Promise<DrainOutboxResult> => {
    if (inFlight) return { processed: 0, delivered: 0, replayed: 0, retried: 0, failed: 0 };
    inFlight = true;
    try {
      return await drainOutbox(repo, handler, { ...drainOptions, nowIso: now().toISOString() });
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    if (stopped) return;
    void drainOnce().catch((error: unknown) => {
      if (onError) onError(error);
    });
  }, intervalMs);
  timer.unref?.();

  return {
    drainOnce,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Delete delivered/failed outbox rows older than the retention cutoff. */
export function pruneOutbox(repo: Repository, olderThanIso: string): number {
  validIso(olderThanIso, "olderThanIso");
  const result = repo.db
    .prepare(
      `DELETE FROM durable_outbox
        WHERE status IN ('delivered', 'failed')
          AND COALESCE(delivered_at, updated_at) <= ?`,
    )
    .run(olderThanIso);
  return Number(result.changes);
}
