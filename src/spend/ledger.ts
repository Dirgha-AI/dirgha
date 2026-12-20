/**
 * Shared Spend Authority — durable local spend ledger.
 *
 * Backed by Node's built-in SQLite (`node:sqlite`, loaded lazily so the
 * experimental module is not imported until a ledger is opened). Every
 * mutation runs in a single `BEGIN IMMEDIATE` transaction: reservation
 * creation, state transitions, hash-chained journal entries, signed audit
 * events, and signed receipts commit or roll back together.
 *
 * Dry-run mode uses an in-memory database seeded read-only from the live
 * file when it exists. It performs zero file writes and discards all state
 * when closed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  SpendValidationError,
  SPEND_EXPORT_SCHEMA,
  SPEND_RECEIPT_SCHEMA,
  type AuthorizeInput,
  type AuthorizeResult,
  type CommitInput,
  type CommitResult,
  type CreateEnvelopeInput,
  type EnvelopeStatus,
  type EntryKind,
  type ReleaseInput,
  type ReleaseResult,
  type ReservationStatus,
  type SpendAuditEvent,
  type SpendCurrency,
  type SpendEnvelope,
  type SpendEnvelopeBalance,
  type SpendEntry,
  type SpendExport,
  type SpendReceipt,
  type SpendRemaining,
  type SpendReservation,
  type SpendScopeKind,
  type SpendSigner,
  type UpdateEnvelopeCapsInput,
  type EnvelopeCapsUpdateResult,
} from "./types.ts";
import {
  auditCore,
  computeAuditHash,
  computeEntryHash,
  expectedIssuerFor,
  publicKeyPemFromPrivate,
  signSpendPayload,
} from "./crypto.ts";
import {
  computePolicyVersionHash,
  computeReserveKey,
  isNonEmptyString,
  isNonNegativeSafeInt,
  isPositiveSafeInt,
  isRecord,
  isScopeKind,
  isSpendCurrency,
  normalizeAllowlist,
  normalizeExpiresAt,
  safeAdd,
  storedPolicyError,
  utcDayBucket,
  validateActionDigest,
  validateCap,
} from "./policy.ts";

type SqliteDatabase = import("node:sqlite").DatabaseSync;
interface SqliteModule {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => SqliteDatabase;
}

let sqliteModule: SqliteModule | undefined;
function sqlite(): SqliteModule {
  if (!sqliteModule) {
    sqliteModule = createRequire(import.meta.url)("node:sqlite") as SqliteModule;
  }
  return sqliteModule;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS spend_envelopes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  per_tx_cap INTEGER NOT NULL,
  day_cap INTEGER NOT NULL,
  lifetime_cap INTEGER NOT NULL,
  cumulative_cap INTEGER NOT NULL,
  payee_allowlist_json TEXT,
  expires_at TEXT,
  policy_version_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata_json TEXT
);
CREATE TABLE IF NOT EXISTS spend_reservations (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES spend_envelopes(id),
  idempotency_key TEXT NOT NULL,
  reserve_key TEXT NOT NULL UNIQUE,
  action_id TEXT NOT NULL,
  action_digest TEXT NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL,
  payee TEXT,
  purpose TEXT,
  status TEXT NOT NULL,
  day_bucket TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settlement_ref TEXT,
  tx_hash TEXT,
  release_reason TEXT,
  committed_at TEXT,
  released_at TEXT,
  UNIQUE(envelope_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS spend_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  envelope_id TEXT NOT NULL,
  reservation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL,
  day_bucket TEXT NOT NULL,
  at TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS spend_receipts (
  id TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL,
  envelope_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  UNIQUE(reservation_id, kind)
);
CREATE TABLE IF NOT EXISTS spend_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  envelope_id TEXT,
  reservation_id TEXT,
  data_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  kid TEXT NOT NULL,
  issuer TEXT NOT NULL,
  signature TEXT NOT NULL
);
`;

const TABLE_COLUMNS: Array<{ name: string; columns: string[] }> = [
  {
    name: "spend_envelopes",
    columns: [
      "id",
      "workspace_id",
      "scope_kind",
      "scope_id",
      "currency",
      "per_tx_cap",
      "day_cap",
      "lifetime_cap",
      "cumulative_cap",
      "payee_allowlist_json",
      "expires_at",
      "policy_version_hash",
      "status",
      "created_at",
      "metadata_json",
    ],
  },
  {
    name: "spend_reservations",
    columns: [
      "id",
      "envelope_id",
      "idempotency_key",
      "reserve_key",
      "action_id",
      "action_digest",
      "amount",
      "currency",
      "payee",
      "purpose",
      "status",
      "day_bucket",
      "created_at",
      "updated_at",
      "settlement_ref",
      "tx_hash",
      "release_reason",
      "committed_at",
      "released_at",
    ],
  },
  {
    name: "spend_entries",
    columns: [
      "seq",
      "id",
      "envelope_id",
      "reservation_id",
      "kind",
      "amount",
      "currency",
      "day_bucket",
      "at",
      "prev_hash",
      "hash",
    ],
  },
  {
    name: "spend_receipts",
    columns: ["id", "reservation_id", "envelope_id", "kind", "receipt_json", "issued_at"],
  },
  {
    name: "spend_audit",
    columns: [
      "seq",
      "id",
      "at",
      "kind",
      "envelope_id",
      "reservation_id",
      "data_json",
      "prev_hash",
      "hash",
      "kid",
      "issuer",
      "signature",
    ],
  },
];

export interface OpenSpendLedgerOptions {
  /** Ledger database path. Required for live mode; optional for dry-run. */
  path?: string;
  /** When true, use an in-memory snapshot and never write files. */
  dryRun?: boolean;
  signer: SpendSigner;
  /** Injectable clock for tests (UTC day rollover, expiry). */
  now?: () => Date;
}

export interface SpendTotals {
  envelopes: number;
  reservations: number;
  reserved: number;
  spent: number;
  released: number;
  entries: number;
  receipts: number;
  auditEvents: number;
}

export interface SpendStatus {
  mode: "live" | "dry-run";
  dryRun: boolean;
  ledgerPath: string | null;
  envelopes: SpendEnvelopeBalance[];
  totals: SpendTotals;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("unexpected non-object SQLite row");
  return value;
}

function rowString(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value === "string") return value;
  throw new Error(`SQLite column ${key} is not a string`);
}

function rowNullableString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  throw new Error(`SQLite column ${key} is not a nullable string`);
}

function rowNumber(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new Error(`SQLite column ${key} is not a number`);
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (value === null) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function normalizeOptionalText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class SpendLedger {
  readonly mode: "live" | "dry-run";
  readonly ledgerPath: string | null;
  readonly publicKeyPem: string;
  readonly issuer: string;
  private readonly db: SqliteDatabase;
  private readonly signer: SpendSigner;
  private readonly now: () => Date;

  private constructor(
    db: SqliteDatabase,
    mode: "live" | "dry-run",
    ledgerPath: string | null,
    signer: SpendSigner,
    now: () => Date,
  ) {
    this.db = db;
    this.mode = mode;
    this.ledgerPath = ledgerPath;
    this.signer = signer;
    this.publicKeyPem = signer.publicKeyPem ?? publicKeyPemFromPrivate(signer.privateKeyPem);
    this.issuer = expectedIssuerFor(this.publicKeyPem);
    this.now = now;
  }

  static open(options: OpenSpendLedgerOptions): SpendLedger {
    if (!isNonEmptyString(options.signer?.privateKeyPem)) {
      throw new SpendValidationError("INVALID_SIGNER", "spend ledger requires a private key PEM");
    }
    if (!isNonEmptyString(options.signer?.kid)) {
      throw new SpendValidationError("INVALID_SIGNER", "spend ledger requires a non-empty signer kid");
    }
    const dryRun = options.dryRun === true;
    const requestedPath = options.path;
    if (!dryRun && !isNonEmptyString(requestedPath)) {
      throw new SpendValidationError("INVALID_PATH", "live spend ledger requires a database path");
    }
    let resolvedPath: string | null = null;
    if (isNonEmptyString(requestedPath) && requestedPath !== ":memory:") {
      resolvedPath = resolve(requestedPath);
    }
    if (!dryRun && resolvedPath !== null) {
      mkdirSync(dirname(resolvedPath), { recursive: true, mode: 0o700 });
    }

    const dbPath = dryRun ? ":memory:" : requestedPath === ":memory:" ? ":memory:" : resolvedPath!;
    const sqliteApi = sqlite();
    const db = new sqliteApi.DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    if (!dryRun && dbPath !== ":memory:") {
      db.exec("PRAGMA synchronous = FULL");
    }
    db.exec(SCHEMA_SQL);

    if (dryRun && resolvedPath !== null && existsSync(resolvedPath)) {
      seedFromSource(db, resolvedPath);
    }

    return new SpendLedger(
      db,
      dryRun ? "dry-run" : "live",
      resolvedPath,
      options.signer,
      options.now ?? (() => new Date()),
    );
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }

  // ── Envelopes ──────────────────────────────────────────────────────────

  createEnvelope(input: CreateEnvelopeInput): SpendEnvelope {
    if (!isRecord(input)) {
      throw new SpendValidationError("INVALID_ENVELOPE", "envelope input must be an object");
    }
    if (!isNonEmptyString(input.workspaceId)) {
      throw new SpendValidationError("INVALID_WORKSPACE", "workspaceId must be a non-empty string");
    }
    if (!isRecord(input.scope) || !isScopeKind(input.scope.kind) || !isNonEmptyString(input.scope.id)) {
      throw new SpendValidationError(
        "INVALID_SCOPE",
        "scope must be { kind: avatar|team|swarm|relay|scan|session|inbox, id: string }",
      );
    }
    if (!isSpendCurrency(input.currency)) {
      throw new SpendValidationError("INVALID_CURRENCY", "currency must be usd_cents|micro_usdc|sats");
    }
    const perTxCap = validateCap("perTxCap", input.perTxCap);
    const dayCap = validateCap("dayCap", input.dayCap);
    const lifetimeCap = validateCap("lifetimeCap", input.lifetimeCap);
    const cumulativeCap = validateCap("cumulativeCap", input.cumulativeCap);
    const payeeAllowlist = normalizeAllowlist(input.payeeAllowlist);
    const expiresAt = normalizeExpiresAt(input.expiresAt);
    let metadata: Record<string, unknown> | null = null;
    if (input.metadata !== undefined && input.metadata !== null) {
      if (!isRecord(input.metadata)) {
        throw new SpendValidationError("INVALID_METADATA", "metadata must be an object or null");
      }
      metadata = input.metadata;
    }
    if (input.id !== undefined && !isNonEmptyString(input.id)) {
      throw new SpendValidationError("INVALID_ID", "envelope id must be a non-empty string");
    }
    const id = input.id ?? `env_${randomUUID()}`;
    const workspaceId = input.workspaceId.trim();
    const scope = { kind: input.scope.kind, id: input.scope.id.trim() };
    const policyVersionHash = computePolicyVersionHash({
      workspaceId,
      scope,
      currency: input.currency,
      perTxCap,
      dayCap,
      lifetimeCap,
      cumulativeCap,
      payeeAllowlist,
      expiresAt,
    });
    const at = this.now();
    const createdAt = at.toISOString();
    const envelope: SpendEnvelope = {
      id,
      workspaceId,
      scope,
      currency: input.currency,
      perTxCap,
      dayCap,
      lifetimeCap,
      cumulativeCap,
      payeeAllowlist,
      expiresAt,
      policyVersionHash,
      status: "active",
      createdAt,
      metadata,
    };
    return this.tx(() => {
      const existing = this.db.prepare("SELECT id FROM spend_envelopes WHERE id = ?").get(id);
      if (existing) {
        throw new SpendValidationError("DUPLICATE_ENVELOPE", `envelope ${id} already exists`);
      }
      this.db
        .prepare(
          `INSERT INTO spend_envelopes (
             id, workspace_id, scope_kind, scope_id, currency, per_tx_cap, day_cap,
             lifetime_cap, cumulative_cap, payee_allowlist_json, expires_at,
             policy_version_hash, status, created_at, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          envelope.id,
          envelope.workspaceId,
          envelope.scope.kind,
          envelope.scope.id,
          envelope.currency,
          envelope.perTxCap,
          envelope.dayCap,
          envelope.lifetimeCap,
          envelope.cumulativeCap,
          envelope.payeeAllowlist === null ? null : JSON.stringify(envelope.payeeAllowlist),
          envelope.expiresAt,
          envelope.policyVersionHash,
          envelope.status,
          envelope.createdAt,
          envelope.metadata === null ? null : JSON.stringify(envelope.metadata),
        );
      this.appendAudit(
        "envelope.created",
        envelope.id,
        null,
        {
          envelopeId: envelope.id,
          workspaceId: envelope.workspaceId,
          scopeKind: envelope.scope.kind,
          scopeId: envelope.scope.id,
          currency: envelope.currency,
          perTxCap: envelope.perTxCap,
          dayCap: envelope.dayCap,
          lifetimeCap: envelope.lifetimeCap,
          cumulativeCap: envelope.cumulativeCap,
          payeeAllowlist: envelope.payeeAllowlist,
          expiresAt: envelope.expiresAt,
          policyVersionHash: envelope.policyVersionHash,
        },
        createdAt,
      );
      return envelope;
    });
  }

  getEnvelope(envelopeId: string): SpendEnvelope | null {
    const row = this.db.prepare("SELECT * FROM spend_envelopes WHERE id = ?").get(envelopeId);
    return row ? this.mapEnvelope(asRecord(row)) : null;
  }

  // ── Authorize / reserve ────────────────────────────────────────────────

  authorize(input: AuthorizeInput): AuthorizeResult {
    const dryRun = this.mode === "dry-run";
    const deny = (
      reasonCode: string,
      detail?: string,
      envelopeId = input?.envelopeId ?? "",
      policyVersionHash: string | null = null,
      remaining: SpendRemaining | null = null,
      status: "denied" | "conflict" = "denied",
    ): AuthorizeResult => ({
      status,
      reasonCode: reasonCode as never,
      envelopeId,
      policyVersionHash,
      remaining,
      ...(detail === undefined ? {} : { detail }),
      dryRun,
    });

    if (!isRecord(input)) return deny("INVALID_REQUEST", "authorize input must be an object");
    if (!isNonEmptyString(input.envelopeId)) return deny("INVALID_REQUEST", "envelopeId is required");
    if (!isNonEmptyString(input.idempotencyKey)) return deny("INVALID_REQUEST", "idempotencyKey is required");
    if (!isNonEmptyString(input.actionId)) return deny("INVALID_REQUEST", "actionId is required");
    if (!validateActionDigest(input.actionDigest)) {
      return deny("INVALID_REQUEST", "actionDigest must be sha256:<64 hex>");
    }
    if (!isPositiveSafeInt(input.amount)) {
      return deny("INVALID_AMOUNT", "amount must be a positive safe integer");
    }
    const envelopeId = input.envelopeId.trim();
    const idempotencyKey = input.idempotencyKey.trim();
    const actionId = input.actionId.trim();
    const actionDigest = input.actionDigest;
    const amount = input.amount;
    const payee = normalizeOptionalText(input.payee);
    const purpose = normalizeOptionalText(input.purpose);
    const reserveKey = computeReserveKey(actionDigest, idempotencyKey);
    const at = this.now();
    const atIso = at.toISOString();
    const dayBucket = utcDayBucket(at);

    return this.tx(() => {
      const envelope = this.getEnvelope(envelopeId);
      if (!envelope) return deny("ENVELOPE_NOT_FOUND", undefined, envelopeId);

      const policyError = storedPolicyError(envelope);
      if (policyError !== null) {
        return deny("POLICY_INVALID", policyError, envelopeId, envelope.policyVersionHash, null);
      }

      const existingRow = this.db
        .prepare("SELECT * FROM spend_reservations WHERE envelope_id = ? AND idempotency_key = ?")
        .get(envelopeId, idempotencyKey);
      if (existingRow) {
        const existing = this.mapReservation(asRecord(existingRow));
        const sameRequest =
          existing.actionId === actionId &&
          existing.actionDigest === actionDigest &&
          existing.amount === amount &&
          existing.payee === payee &&
          existing.purpose === purpose;
        if (!sameRequest) {
          return deny(
            "IDEMPOTENCY_CONFLICT",
            "idempotencyKey was already used for a different action",
            envelopeId,
            envelope.policyVersionHash,
            this.computeBalance(envelope, dayBucket).remaining,
            "conflict",
          );
        }
        const reserveReceipt = this.getReceipt(existing.id, "reserve");
        return {
          status: "allowed",
          reservationId: existing.id,
          reservationStatus: existing.status,
          idempotencyKey,
          reserveKey: existing.reserveKey,
          envelopeId,
          amount: existing.amount,
          currency: existing.currency,
          dayBucket: existing.dayBucket,
          policyVersionHash: envelope.policyVersionHash,
          receiptId: reserveReceipt?.receiptId ?? "",
          remaining: this.computeBalance(envelope, dayBucket).remaining,
          idempotent: true,
          dryRun,
        };
      }

      const collision = this.db
        .prepare("SELECT id FROM spend_reservations WHERE reserve_key = ?")
        .get(reserveKey);
      if (collision) {
        return deny(
          "IDEMPOTENCY_CONFLICT",
          "reserve key already exists for another reservation",
          envelopeId,
          envelope.policyVersionHash,
          this.computeBalance(envelope, dayBucket).remaining,
          "conflict",
        );
      }

      if (envelope.status !== "active") {
        return deny("ENVELOPE_INACTIVE", `envelope status is ${envelope.status}`, envelopeId, envelope.policyVersionHash);
      }
      if (envelope.expiresAt !== null) {
        const expiresMs = Date.parse(envelope.expiresAt);
        if (!Number.isFinite(expiresMs) || at.getTime() >= expiresMs) {
          return deny("ENVELOPE_EXPIRED", undefined, envelopeId, envelope.policyVersionHash);
        }
      }
      if (envelope.payeeAllowlist !== null) {
        if (payee === null || !envelope.payeeAllowlist.includes(payee)) {
          return deny("PAYEE_NOT_ALLOWED", undefined, envelopeId, envelope.policyVersionHash);
        }
      }

      const usage = this.usageSums(envelopeId, dayBucket);
      if (usage === null) {
        return deny("CAP_OVERFLOW", "ledger usage exceeds safe integer range", envelopeId, envelope.policyVersionHash);
      }
      const currentRemaining = this.remainingFor(envelope, usage.dayUsed, usage.lifetimeUsed, usage.cumulativeUsed);

      if (amount > envelope.perTxCap) {
        return deny("CAP_PER_TX", undefined, envelopeId, envelope.policyVersionHash, currentRemaining);
      }
      const nextDay = safeAdd(usage.dayUsed, amount);
      const nextLifetime = safeAdd(usage.lifetimeUsed, amount);
      const nextCumulative = safeAdd(usage.cumulativeUsed, amount);
      if (nextDay === null || nextLifetime === null || nextCumulative === null) {
        return deny("CAP_OVERFLOW", undefined, envelopeId, envelope.policyVersionHash, currentRemaining);
      }
      if (nextDay > envelope.dayCap) {
        return deny("CAP_DAY", undefined, envelopeId, envelope.policyVersionHash, currentRemaining);
      }
      if (nextLifetime > envelope.lifetimeCap) {
        return deny("CAP_LIFETIME", undefined, envelopeId, envelope.policyVersionHash, currentRemaining);
      }
      if (nextCumulative > envelope.cumulativeCap) {
        return deny("CAP_CUMULATIVE", undefined, envelopeId, envelope.policyVersionHash, currentRemaining);
      }

      const reservationId = `res_${randomUUID()}`;
      const reservation: SpendReservation = {
        id: reservationId,
        envelopeId,
        idempotencyKey,
        reserveKey,
        actionId,
        actionDigest,
        amount,
        currency: envelope.currency,
        payee,
        purpose,
        status: "in_flight",
        dayBucket,
        createdAt: atIso,
        updatedAt: atIso,
        settlementRef: null,
        txHash: null,
        releaseReason: null,
        committedAt: null,
        releasedAt: null,
      };
      this.insertReservation(reservation);
      const entry = this.appendEntry({
        envelopeId,
        reservationId,
        kind: "reserve",
        amount,
        currency: envelope.currency,
        dayBucket,
        at: atIso,
      });
      this.appendAudit(
        "reservation.reserved",
        envelopeId,
        reservationId,
        {
          envelopeId,
          reservationId,
          amount,
          currency: envelope.currency,
          dayBucket,
          actionId,
          actionDigest,
          idempotencyKey,
          reserveKey,
          payee,
          purpose,
          entrySeq: entry.seq,
          entryHash: entry.hash,
        },
        atIso,
      );
      this.insertReceipt(
        this.createReceipt(reservation, entry, "reserve", atIso, {
          status: "in_flight",
          settlementRef: null,
          txHash: null,
          releaseReason: null,
        }),
      );
      return {
        status: "allowed",
        reservationId,
        reservationStatus: "in_flight",
        idempotencyKey,
        reserveKey,
        envelopeId,
        amount,
        currency: envelope.currency,
        dayBucket,
        policyVersionHash: envelope.policyVersionHash,
        receiptId: this.getReceipt(reservationId, "reserve")!.receiptId,
        remaining: this.remainingFor(envelope, nextDay, nextLifetime, nextCumulative),
        idempotent: false,
        dryRun,
      };
    });
  }

  // ── Commit ─────────────────────────────────────────────────────────────

  commit(input: CommitInput): CommitResult {
    const dryRun = this.mode === "dry-run";
    const denied = (
      status: "denied" | "conflict",
      reasonCode: string,
      reservationId: string,
      detail?: string,
    ): CommitResult => ({
      status,
      reasonCode: reasonCode as never,
      reservationId,
      ...(detail === undefined ? {} : { detail }),
      dryRun,
    });
    if (!isRecord(input) || !isNonEmptyString(input.reservationId)) {
      return denied("denied", "INVALID_REQUEST", input?.reservationId ?? "");
    }
    if (!isNonEmptyString(input.settlementRef)) {
      return denied("denied", "INVALID_REQUEST", input.reservationId, "settlementRef is required");
    }
    const reservationId = input.reservationId.trim();
    const settlementRef = input.settlementRef.trim();
    const txHash = normalizeOptionalText(input.txHash);
    const atIso = this.now().toISOString();

    return this.tx(() => {
      const reservation = this.getReservation(reservationId);
      if (!reservation) return denied("denied", "RESERVATION_NOT_FOUND", reservationId);
      const envelope = this.getEnvelope(reservation.envelopeId);
      if (!envelope) return denied("denied", "INVARIANT_VIOLATION", reservationId, "reservation envelope missing");

      if (reservation.status === "committed") {
        if (reservation.settlementRef === settlementRef && (reservation.txHash ?? null) === txHash) {
          const receipt = this.getReceipt(reservationId, "commit");
          if (!receipt) {
            return denied("denied", "INVARIANT_VIOLATION", reservationId, "commit receipt missing");
          }
          const dayBucket = utcDayBucket(this.now());
          return {
            status: "committed",
            reservationId,
            envelopeId: reservation.envelopeId,
            settlementRef,
            txHash,
            receipt,
            remaining: this.computeBalance(envelope, dayBucket).remaining,
            idempotent: true,
            dryRun,
          };
        }
        return denied(
          "conflict",
          "SETTLEMENT_CONFLICT",
          reservationId,
          "reservation was already committed with a different settlement reference",
        );
      }
      if (reservation.status === "released") {
        return denied("denied", "RESERVATION_RELEASED", reservationId);
      }

      const updated: SpendReservation = {
        ...reservation,
        status: "committed",
        settlementRef,
        txHash,
        committedAt: atIso,
        updatedAt: atIso,
      };
      const result = this.db
        .prepare(
          `UPDATE spend_reservations
              SET status = ?, settlement_ref = ?, tx_hash = ?, committed_at = ?, updated_at = ?
            WHERE id = ? AND status = 'in_flight'`,
        )
        .run("committed", settlementRef, txHash, atIso, atIso, reservationId);
      if (Number(result.changes) !== 1) {
        return denied("conflict", "SETTLEMENT_CONFLICT", reservationId, "reservation state changed");
      }
      const entry = this.appendEntry({
        envelopeId: reservation.envelopeId,
        reservationId,
        kind: "commit",
        amount: reservation.amount,
        currency: reservation.currency,
        dayBucket: reservation.dayBucket,
        at: atIso,
      });
      this.appendAudit(
        "reservation.committed",
        reservation.envelopeId,
        reservationId,
        {
          envelopeId: reservation.envelopeId,
          reservationId,
          settlementRef,
          txHash,
          amount: reservation.amount,
          currency: reservation.currency,
          entrySeq: entry.seq,
          entryHash: entry.hash,
        },
        atIso,
      );
      const receipt = this.createReceipt(updated, entry, "commit", atIso, {
        status: "committed",
        settlementRef,
        txHash,
        releaseReason: null,
      });
      this.insertReceipt(receipt);
      const dayBucket = utcDayBucket(this.now());
      return {
        status: "committed",
        reservationId,
        envelopeId: reservation.envelopeId,
        settlementRef,
        txHash,
        receipt,
        remaining: this.computeBalance(envelope, dayBucket).remaining,
        idempotent: false,
        dryRun,
      };
    });
  }

  // ── Release ────────────────────────────────────────────────────────────

  release(input: ReleaseInput): ReleaseResult {
    const dryRun = this.mode === "dry-run";
    const denied = (
      status: "denied" | "conflict",
      reasonCode: string,
      reservationId: string,
      detail?: string,
    ): ReleaseResult => ({
      status,
      reasonCode: reasonCode as never,
      reservationId,
      ...(detail === undefined ? {} : { detail }),
      dryRun,
    });
    if (!isRecord(input) || !isNonEmptyString(input.reservationId)) {
      return denied("denied", "INVALID_REQUEST", input?.reservationId ?? "");
    }
    if (!isNonEmptyString(input.reason)) {
      return denied("denied", "INVALID_REQUEST", input.reservationId, "release reason is required");
    }
    const reservationId = input.reservationId.trim();
    const reason = input.reason.trim();
    const atIso = this.now().toISOString();

    return this.tx(() => {
      const reservation = this.getReservation(reservationId);
      if (!reservation) return denied("denied", "RESERVATION_NOT_FOUND", reservationId);
      const envelope = this.getEnvelope(reservation.envelopeId);
      if (!envelope) return denied("denied", "INVARIANT_VIOLATION", reservationId, "reservation envelope missing");

      if (reservation.status === "released") {
        if (reservation.releaseReason === reason) {
          const receipt = this.getReceipt(reservationId, "release");
          if (!receipt) {
            return denied("denied", "INVARIANT_VIOLATION", reservationId, "release receipt missing");
          }
          const dayBucket = utcDayBucket(this.now());
          return {
            status: "released",
            reservationId,
            envelopeId: reservation.envelopeId,
            reason,
            receipt,
            remaining: this.computeBalance(envelope, dayBucket).remaining,
            idempotent: true,
            dryRun,
          };
        }
        return denied(
          "conflict",
          "RELEASE_CONFLICT",
          reservationId,
          "reservation was already released with a different reason",
        );
      }
      if (reservation.status === "committed") {
        return denied("denied", "ALREADY_COMMITTED", reservationId);
      }

      const updated: SpendReservation = {
        ...reservation,
        status: "released",
        releaseReason: reason,
        releasedAt: atIso,
        updatedAt: atIso,
      };
      const result = this.db
        .prepare(
          `UPDATE spend_reservations
              SET status = ?, release_reason = ?, released_at = ?, updated_at = ?
            WHERE id = ? AND status = 'in_flight'`,
        )
        .run("released", reason, atIso, atIso, reservationId);
      if (Number(result.changes) !== 1) {
        return denied("conflict", "RELEASE_CONFLICT", reservationId, "reservation state changed");
      }
      const entry = this.appendEntry({
        envelopeId: reservation.envelopeId,
        reservationId,
        kind: "release",
        amount: reservation.amount,
        currency: reservation.currency,
        dayBucket: reservation.dayBucket,
        at: atIso,
      });
      this.appendAudit(
        "reservation.released",
        reservation.envelopeId,
        reservationId,
        {
          envelopeId: reservation.envelopeId,
          reservationId,
          reason,
          amount: reservation.amount,
          currency: reservation.currency,
          entrySeq: entry.seq,
          entryHash: entry.hash,
        },
        atIso,
      );
      const receipt = this.createReceipt(updated, entry, "release", atIso, {
        status: "released",
        settlementRef: null,
        txHash: null,
        releaseReason: reason,
      });
      this.insertReceipt(receipt);
      const dayBucket = utcDayBucket(this.now());
      return {
        status: "released",
        reservationId,
        envelopeId: reservation.envelopeId,
        reason,
        receipt,
        remaining: this.computeBalance(envelope, dayBucket).remaining,
        idempotent: false,
        dryRun,
      };
    });
  }

  // ── Envelope cap updates (approval-gated raises / syncs) ────────────────

  /**
   * Update one envelope's caps and policy version hash atomically, appending a
   * signed `envelope.caps_updated` audit event to the hash chain. Caps may
   * never be lowered below amounts already reserved/committed/authorized, so
   * conservation and historical receipts remain verifiable. When `approvalId`
   * is supplied the update is apply-once: replaying the same approval returns
   * `conflict` / `APPROVAL_ALREADY_APPLIED` without mutating anything.
   */
  updateEnvelopeCaps(input: UpdateEnvelopeCapsInput): EnvelopeCapsUpdateResult {
    const dryRun = this.mode === "dry-run";
    const denied = (
      status: "denied" | "conflict",
      reasonCode: string,
      envelopeId: string,
      detail?: string,
    ): EnvelopeCapsUpdateResult => ({
      status,
      reasonCode: reasonCode as never,
      envelopeId,
      ...(detail === undefined ? {} : { detail }),
      dryRun,
    });
    if (!isRecord(input) || !isNonEmptyString(input.envelopeId)) {
      return denied("denied", "INVALID_REQUEST", input?.envelopeId ?? "", "envelopeId is required");
    }
    if (!isNonEmptyString(input.reason)) {
      return denied("denied", "INVALID_REQUEST", input.envelopeId, "reason is required");
    }
    if (input.approvalId !== undefined && input.approvalId !== null && !isNonEmptyString(input.approvalId)) {
      return denied("denied", "INVALID_REQUEST", input.envelopeId, "approvalId must be a non-empty string");
    }
    const envelopeId = input.envelopeId.trim();
    const reason = input.reason.trim();
    const approvalId =
      input.approvalId === undefined || input.approvalId === null ? null : input.approvalId.trim();
    if (
      input.perTxCap === undefined &&
      input.dayCap === undefined &&
      input.lifetimeCap === undefined &&
      input.cumulativeCap === undefined
    ) {
      return denied("denied", "INVALID_CAP_UPDATE", envelopeId, "at least one cap is required");
    }
    const atIso = this.now().toISOString();
    return this.tx(() => {
      const envelope = this.getEnvelope(envelopeId);
      if (!envelope) return denied("denied", "ENVELOPE_NOT_FOUND", envelopeId);
      if (approvalId !== null) {
        const rows = this.db
          .prepare("SELECT data_json FROM spend_audit WHERE kind = 'envelope.caps_updated' AND envelope_id = ?")
          .all(envelopeId) as unknown[];
        for (const raw of rows) {
          const data = parseJson<Record<string, unknown> | null>(
            rowNullableString(asRecord(raw), "data_json"),
            null,
          );
          if (data && data.approvalId === approvalId) {
            return denied(
              "conflict",
              "APPROVAL_ALREADY_APPLIED",
              envelopeId,
              `approval ${approvalId} already updated this envelope`,
            );
          }
        }
      }
      let perTxCap: number;
      let dayCap: number;
      let lifetimeCap: number;
      let cumulativeCap: number;
      try {
        perTxCap = input.perTxCap === undefined ? envelope.perTxCap : validateCap("perTxCap", input.perTxCap);
        dayCap = input.dayCap === undefined ? envelope.dayCap : validateCap("dayCap", input.dayCap);
        lifetimeCap =
          input.lifetimeCap === undefined ? envelope.lifetimeCap : validateCap("lifetimeCap", input.lifetimeCap);
        cumulativeCap =
          input.cumulativeCap === undefined
            ? envelope.cumulativeCap
            : validateCap("cumulativeCap", input.cumulativeCap);
      } catch (error) {
        return denied(
          "denied",
          "INVALID_CAP_UPDATE",
          envelopeId,
          error instanceof Error ? error.message : String(error),
        );
      }
      const dayBucket = utcDayBucket(this.now());
      const usage = this.usageSums(envelopeId, dayBucket);
      if (usage === null) return denied("denied", "CAP_OVERFLOW", envelopeId);
      const maxRow = asRecord(
        this.db
          .prepare("SELECT COALESCE(MAX(amount), 0) AS max_amount FROM spend_reservations WHERE envelope_id = ?")
          .get(envelopeId),
      );
      const maxAmount = rowNumber(maxRow, "max_amount");
      if (perTxCap < maxAmount) {
        return denied("denied", "CAP_BELOW_USED", envelopeId, "perTxCap is below an existing reservation amount");
      }
      if (dayCap < usage.dayUsed) {
        return denied("denied", "CAP_BELOW_USED", envelopeId, "dayCap is below today's usage");
      }
      if (lifetimeCap < usage.lifetimeUsed) {
        return denied("denied", "CAP_BELOW_USED", envelopeId, "lifetimeCap is below reserved + spent");
      }
      if (cumulativeCap < usage.cumulativeUsed) {
        return denied("denied", "CAP_BELOW_USED", envelopeId, "cumulativeCap is below total authorized");
      }
      const policyVersionHash = computePolicyVersionHash({
        workspaceId: envelope.workspaceId,
        scope: envelope.scope,
        currency: envelope.currency,
        perTxCap,
        dayCap,
        lifetimeCap,
        cumulativeCap,
        payeeAllowlist: envelope.payeeAllowlist,
        expiresAt: envelope.expiresAt,
      });
      const previous = {
        perTxCap: envelope.perTxCap,
        dayCap: envelope.dayCap,
        lifetimeCap: envelope.lifetimeCap,
        cumulativeCap: envelope.cumulativeCap,
        policyVersionHash: envelope.policyVersionHash,
      };
      const next = { perTxCap, dayCap, lifetimeCap, cumulativeCap, policyVersionHash };
      const updated = this.db
        .prepare(
          `UPDATE spend_envelopes
              SET per_tx_cap = ?, day_cap = ?, lifetime_cap = ?, cumulative_cap = ?, policy_version_hash = ?
            WHERE id = ?`,
        )
        .run(perTxCap, dayCap, lifetimeCap, cumulativeCap, policyVersionHash, envelopeId);
      if (Number(updated.changes) !== 1) {
        return denied("denied", "INVARIANT_VIOLATION", envelopeId, "envelope update failed");
      }
      const auditEvent = this.appendAudit(
        "envelope.caps_updated",
        envelopeId,
        null,
        { envelopeId, reason, approvalId, previous, next },
        atIso,
      );
      return {
        status: "updated",
        envelope: this.getEnvelope(envelopeId) as SpendEnvelope,
        previousPolicyVersionHash: envelope.policyVersionHash,
        auditEvent,
        idempotent: false,
        dryRun,
      };
    });
  }

  // ── Status / export ────────────────────────────────────────────────────

  getEnvelopeBalance(envelopeId: string): SpendEnvelopeBalance | null {
    const envelope = this.getEnvelope(envelopeId);
    if (!envelope) return null;
    return this.computeBalance(envelope, utcDayBucket(this.now()));
  }

  status(): SpendStatus {
    const dayBucket = utcDayBucket(this.now());
    const envelopeRows = this.db.prepare("SELECT * FROM spend_envelopes ORDER BY rowid").all();
    const envelopes = (envelopeRows as unknown[]).map((row) =>
      this.computeBalance(this.mapEnvelope(asRecord(row)), dayBucket),
    );
    const reservations = (this.db.prepare("SELECT * FROM spend_reservations").all() as unknown[]).map((row) =>
      this.mapReservation(asRecord(row)),
    );
    const sumByStatus = (status: ReservationStatus): number => {
      let total = 0;
      for (const reservation of reservations) {
        if (reservation.status !== status) continue;
        const next = safeAdd(total, reservation.amount);
        if (next === null) throw new Error("ledger totals overflow safe integer range");
        total = next;
      }
      return total;
    };
    return {
      mode: this.mode,
      dryRun: this.mode === "dry-run",
      ledgerPath: this.ledgerPath,
      envelopes,
      totals: {
        envelopes: envelopes.length,
        reservations: reservations.length,
        reserved: sumByStatus("in_flight"),
        spent: sumByStatus("committed"),
        released: sumByStatus("released"),
        entries: rowNumber(asRecord(this.db.prepare("SELECT COUNT(*) AS n FROM spend_entries").get()), "n"),
        receipts: rowNumber(asRecord(this.db.prepare("SELECT COUNT(*) AS n FROM spend_receipts").get()), "n"),
        auditEvents: rowNumber(asRecord(this.db.prepare("SELECT COUNT(*) AS n FROM spend_audit").get()), "n"),
      },
    };
  }

  exportState(): SpendExport {
    const envelopes = (this.db.prepare("SELECT * FROM spend_envelopes ORDER BY rowid").all() as unknown[]).map(
      (row) => this.mapEnvelope(asRecord(row)),
    );
    const reservations = (this.db.prepare("SELECT * FROM spend_reservations ORDER BY rowid").all() as unknown[]).map(
      (row) => this.mapReservation(asRecord(row)),
    );
    const entries = (this.db.prepare("SELECT * FROM spend_entries ORDER BY seq").all() as unknown[]).map((row) =>
      this.mapEntry(asRecord(row)),
    );
    const receipts = (this.db.prepare("SELECT * FROM spend_receipts ORDER BY rowid").all() as unknown[]).map(
      (row) => this.mapReceipt(asRecord(row)),
    );
    const audit = (this.db.prepare("SELECT * FROM spend_audit ORDER BY seq").all() as unknown[]).map((row) =>
      this.mapAudit(asRecord(row)),
    );
    return {
      schema: SPEND_EXPORT_SCHEMA,
      exportedAt: this.now().toISOString(),
      dryRun: this.mode === "dry-run",
      issuer: {
        kid: this.signer.kid,
        publicKeyFingerprint: this.issuer,
        publicKeyPem: this.publicKeyPem,
      },
      envelopes,
      reservations,
      entries,
      receipts,
      audit,
    };
  }

  // ── Internal: balances / queries ───────────────────────────────────────

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Transaction may already be rolled back by SQLite.
      }
      throw error;
    }
  }

  private usageSums(
    envelopeId: string,
    dayBucket: string,
  ): { dayUsed: number; lifetimeUsed: number; cumulativeUsed: number } | null {
    const dayRow = asRecord(
      this.db
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM spend_reservations
            WHERE envelope_id = ? AND day_bucket = ? AND status IN ('in_flight', 'committed')`,
        )
        .get(envelopeId, dayBucket),
    );
    const lifetimeRow = asRecord(
      this.db
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM spend_reservations
            WHERE envelope_id = ? AND status IN ('in_flight', 'committed')`,
        )
        .get(envelopeId),
    );
    const cumulativeRow = asRecord(
      this.db
        .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM spend_reservations WHERE envelope_id = ?")
        .get(envelopeId),
    );
    const dayUsed = rowNumber(dayRow, "total");
    const lifetimeUsed = rowNumber(lifetimeRow, "total");
    const cumulativeUsed = rowNumber(cumulativeRow, "total");
    if (
      !isNonNegativeSafeInt(dayUsed) ||
      !isNonNegativeSafeInt(lifetimeUsed) ||
      !isNonNegativeSafeInt(cumulativeUsed)
    ) {
      return null;
    }
    return { dayUsed, lifetimeUsed, cumulativeUsed };
  }

  private remainingFor(
    envelope: SpendEnvelope,
    dayUsed: number,
    lifetimeUsed: number,
    cumulativeUsed: number,
  ): SpendRemaining {
    const day = Math.max(0, envelope.dayCap - dayUsed);
    const lifetime = Math.max(0, envelope.lifetimeCap - lifetimeUsed);
    const cumulative = Math.max(0, envelope.cumulativeCap - cumulativeUsed);
    return {
      perTx: envelope.perTxCap,
      day,
      lifetime,
      cumulative,
      spendable: Math.min(envelope.perTxCap, day, lifetime, cumulative),
    };
  }

  private computeBalance(envelope: SpendEnvelope, dayBucket: string): SpendEnvelopeBalance {
    const rows = this.db
      .prepare(
        `SELECT status, day_bucket, amount FROM spend_reservations WHERE envelope_id = ?`,
      )
      .all(envelope.id) as unknown[];
    let reserved = 0;
    let spent = 0;
    let released = 0;
    let cumulativeUsed = 0;
    let dayReserved = 0;
    let daySpent = 0;
    for (const raw of rows) {
      const row = asRecord(raw);
      const status = rowString(row, "status") as ReservationStatus;
      const bucket = rowString(row, "day_bucket");
      const amount = rowNumber(row, "amount");
      cumulativeUsed = this.addOrThrow(cumulativeUsed, amount);
      if (status === "in_flight") {
        reserved = this.addOrThrow(reserved, amount);
        if (bucket === dayBucket) dayReserved = this.addOrThrow(dayReserved, amount);
      } else if (status === "committed") {
        spent = this.addOrThrow(spent, amount);
        if (bucket === dayBucket) daySpent = this.addOrThrow(daySpent, amount);
      } else if (status === "released") {
        released = this.addOrThrow(released, amount);
      }
    }
    const lifetimeUsed = this.addOrThrow(reserved, spent);
    const dayUsed = this.addOrThrow(dayReserved, daySpent);
    return {
      envelope,
      dayBucket,
      reserved,
      spent,
      released,
      lifetimeUsed,
      cumulativeUsed,
      dayReserved,
      daySpent,
      dayUsed,
      remaining: this.remainingFor(envelope, dayUsed, lifetimeUsed, cumulativeUsed),
    };
  }

  private addOrThrow(a: number, b: number): number {
    const sum = safeAdd(a, b);
    if (sum === null) throw new Error("spend ledger arithmetic overflow");
    return sum;
  }

  // ── Internal: persistence ──────────────────────────────────────────────

  private insertReservation(reservation: SpendReservation): void {
    this.db
      .prepare(
        `INSERT INTO spend_reservations (
           id, envelope_id, idempotency_key, reserve_key, action_id, action_digest,
           amount, currency, payee, purpose, status, day_bucket, created_at,
           updated_at, settlement_ref, tx_hash, release_reason, committed_at, released_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        reservation.id,
        reservation.envelopeId,
        reservation.idempotencyKey,
        reservation.reserveKey,
        reservation.actionId,
        reservation.actionDigest,
        reservation.amount,
        reservation.currency,
        reservation.payee,
        reservation.purpose,
        reservation.status,
        reservation.dayBucket,
        reservation.createdAt,
        reservation.updatedAt,
        reservation.settlementRef,
        reservation.txHash,
        reservation.releaseReason,
        reservation.committedAt,
        reservation.releasedAt,
      );
  }

  private appendEntry(input: {
    envelopeId: string;
    reservationId: string;
    kind: EntryKind;
    amount: number;
    currency: SpendCurrency;
    dayBucket: string;
    at: string;
  }): SpendEntry {
    const lastRow = this.db.prepare("SELECT seq, hash FROM spend_entries ORDER BY seq DESC LIMIT 1").get();
    const seq = lastRow ? rowNumber(asRecord(lastRow), "seq") + 1 : 1;
    const prevHash = lastRow ? rowString(asRecord(lastRow), "hash") : "GENESIS";
    const unsigned: Omit<SpendEntry, "hash"> = {
      seq,
      id: `ent_${randomUUID()}`,
      envelopeId: input.envelopeId,
      reservationId: input.reservationId,
      kind: input.kind,
      amount: input.amount,
      currency: input.currency,
      dayBucket: input.dayBucket,
      at: input.at,
      prevHash,
    };
    const entry: SpendEntry = { ...unsigned, hash: computeEntryHash(unsigned) };
    this.db
      .prepare(
        `INSERT INTO spend_entries (
           seq, id, envelope_id, reservation_id, kind, amount, currency,
           day_bucket, at, prev_hash, hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.seq,
        entry.id,
        entry.envelopeId,
        entry.reservationId,
        entry.kind,
        entry.amount,
        entry.currency,
        entry.dayBucket,
        entry.at,
        entry.prevHash,
        entry.hash,
      );
    return entry;
  }

  private appendAudit(
    kind: string,
    envelopeId: string | null,
    reservationId: string | null,
    data: Record<string, unknown>,
    at: string,
  ): SpendAuditEvent {
    const lastRow = this.db.prepare("SELECT seq, hash FROM spend_audit ORDER BY seq DESC LIMIT 1").get();
    const seq = lastRow ? rowNumber(asRecord(lastRow), "seq") + 1 : 1;
    const prevHash = lastRow ? rowString(asRecord(lastRow), "hash") : "GENESIS";
    const core: Omit<SpendAuditEvent, "hash" | "issuer" | "signature"> = {
      seq,
      id: `aud_${randomUUID()}`,
      at,
      kind,
      envelopeId,
      reservationId,
      data,
      prevHash,
    };
    const hash = computeAuditHash(core);
    const signed = signSpendPayload(
      { ...auditCore(core), hash },
      this.signer.privateKeyPem,
      this.signer.kid,
    );
    const event: SpendAuditEvent = {
      ...core,
      hash,
      issuer: signed.issuer,
      signature: signed.signature,
    };
    this.db
      .prepare(
        `INSERT INTO spend_audit (
           seq, id, at, kind, envelope_id, reservation_id, data_json,
           prev_hash, hash, kid, issuer, signature
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.seq,
        event.id,
        event.at,
        event.kind,
        event.envelopeId,
        event.reservationId,
        JSON.stringify(event.data),
        event.prevHash,
        event.hash,
        event.signature.kid,
        event.issuer,
        event.signature.value,
      );
    return event;
  }

  private createReceipt(
    reservation: SpendReservation,
    entry: SpendEntry,
    kind: "reserve" | "commit" | "release",
    issuedAt: string,
    state: {
      status: ReservationStatus;
      settlementRef: string | null;
      txHash: string | null;
      releaseReason: string | null;
    },
  ): SpendReceipt {
    const receiptId = `rcpt_${randomUUID()}`;
    const payload: Record<string, unknown> = {
      schema: SPEND_RECEIPT_SCHEMA,
      receiptId,
      kind,
      envelopeId: reservation.envelopeId,
      reservationId: reservation.id,
      actionId: reservation.actionId,
      actionDigest: reservation.actionDigest,
      amount: reservation.amount,
      currency: reservation.currency,
      payee: reservation.payee,
      purpose: reservation.purpose,
      dayBucket: reservation.dayBucket,
      status: state.status,
      settlementRef: state.settlementRef,
      txHash: state.txHash,
      releaseReason: state.releaseReason,
      // A reservation keeps the policy version it was authorized under, even
      // if caps were raised before commit/release.
      policyVersionHash:
        kind === "reserve"
          ? this.requirePolicyHash(reservation.envelopeId)
          : this.getReceipt(reservation.id, "reserve")?.policyVersionHash ??
            this.requirePolicyHash(reservation.envelopeId),
      ledger: { entrySeq: entry.seq, entryHash: entry.hash },
      issuedAt,
    };
    const signed = signSpendPayload(payload, this.signer.privateKeyPem, this.signer.kid);
    return {
      ...(payload as unknown as Omit<SpendReceipt, "issuer" | "signature">),
      issuer: signed.issuer,
      signature: signed.signature,
    };
  }

  private requirePolicyHash(envelopeId: string): string {
    const envelope = this.getEnvelope(envelopeId);
    if (!envelope) throw new Error("envelope missing while creating receipt");
    return envelope.policyVersionHash;
  }

  private insertReceipt(receipt: SpendReceipt): void {
    this.db
      .prepare(
        `INSERT INTO spend_receipts (id, reservation_id, envelope_id, kind, receipt_json, issued_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.receiptId,
        receipt.reservationId,
        receipt.envelopeId,
        receipt.kind,
        JSON.stringify(receipt),
        receipt.issuedAt,
      );
  }

  private getReceipt(reservationId: string, kind: "reserve" | "commit" | "release"): SpendReceipt | null {
    const row = this.db
      .prepare("SELECT receipt_json FROM spend_receipts WHERE reservation_id = ? AND kind = ?")
      .get(reservationId, kind);
    if (!row) return null;
    const text = rowString(asRecord(row), "receipt_json");
    try {
      return JSON.parse(text) as SpendReceipt;
    } catch {
      return null;
    }
  }

  private getReservation(reservationId: string): SpendReservation | null {
    const row = this.db.prepare("SELECT * FROM spend_reservations WHERE id = ?").get(reservationId);
    return row ? this.mapReservation(asRecord(row)) : null;
  }

  private mapEnvelope(row: Record<string, unknown>): SpendEnvelope {
    const allowlistRaw = rowNullableString(row, "payee_allowlist_json");
    const metadataRaw = rowNullableString(row, "metadata_json");
    return {
      id: rowString(row, "id"),
      workspaceId: rowString(row, "workspace_id"),
      scope: {
        kind: rowString(row, "scope_kind") as SpendScopeKind,
        id: rowString(row, "scope_id"),
      },
      currency: rowString(row, "currency") as SpendCurrency,
      perTxCap: rowNumber(row, "per_tx_cap"),
      dayCap: rowNumber(row, "day_cap"),
      lifetimeCap: rowNumber(row, "lifetime_cap"),
      cumulativeCap: rowNumber(row, "cumulative_cap"),
      payeeAllowlist: parseJson<string[] | null>(allowlistRaw, null),
      expiresAt: rowNullableString(row, "expires_at"),
      policyVersionHash: rowString(row, "policy_version_hash"),
      status: rowString(row, "status") as EnvelopeStatus,
      createdAt: rowString(row, "created_at"),
      metadata: parseJson<Record<string, unknown> | null>(metadataRaw, null),
    };
  }

  private mapReservation(row: Record<string, unknown>): SpendReservation {
    return {
      id: rowString(row, "id"),
      envelopeId: rowString(row, "envelope_id"),
      idempotencyKey: rowString(row, "idempotency_key"),
      reserveKey: rowString(row, "reserve_key"),
      actionId: rowString(row, "action_id"),
      actionDigest: rowString(row, "action_digest"),
      amount: rowNumber(row, "amount"),
      currency: rowString(row, "currency") as SpendCurrency,
      payee: rowNullableString(row, "payee"),
      purpose: rowNullableString(row, "purpose"),
      status: rowString(row, "status") as ReservationStatus,
      dayBucket: rowString(row, "day_bucket"),
      createdAt: rowString(row, "created_at"),
      updatedAt: rowString(row, "updated_at"),
      settlementRef: rowNullableString(row, "settlement_ref"),
      txHash: rowNullableString(row, "tx_hash"),
      releaseReason: rowNullableString(row, "release_reason"),
      committedAt: rowNullableString(row, "committed_at"),
      releasedAt: rowNullableString(row, "released_at"),
    };
  }

  private mapEntry(row: Record<string, unknown>): SpendEntry {
    return {
      seq: rowNumber(row, "seq"),
      id: rowString(row, "id"),
      envelopeId: rowString(row, "envelope_id"),
      reservationId: rowString(row, "reservation_id"),
      kind: rowString(row, "kind") as EntryKind,
      amount: rowNumber(row, "amount"),
      currency: rowString(row, "currency") as SpendCurrency,
      dayBucket: rowString(row, "day_bucket"),
      at: rowString(row, "at"),
      prevHash: rowString(row, "prev_hash"),
      hash: rowString(row, "hash"),
    };
  }

  private mapReceipt(row: Record<string, unknown>): SpendReceipt {
    return JSON.parse(rowString(row, "receipt_json")) as SpendReceipt;
  }

  private mapAudit(row: Record<string, unknown>): SpendAuditEvent {
    const dataRaw = rowString(row, "data_json");
    let data: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(dataRaw) as unknown;
      if (isRecord(parsed)) data = parsed;
    } catch {
      data = {};
    }
    return {
      seq: rowNumber(row, "seq"),
      id: rowString(row, "id"),
      at: rowString(row, "at"),
      kind: rowString(row, "kind"),
      envelopeId: rowNullableString(row, "envelope_id"),
      reservationId: rowNullableString(row, "reservation_id"),
      data,
      prevHash: rowString(row, "prev_hash"),
      hash: rowString(row, "hash"),
      issuer: rowString(row, "issuer"),
      signature: {
        alg: "Ed25519",
        kid: rowString(row, "kid"),
        value: rowString(row, "signature"),
      },
    };
  }
}

function seedFromSource(target: SqliteDatabase, sourcePath: string): void {
  if (!existsSync(sourcePath)) return;
  const sqliteApi = sqlite();
  const source = new sqliteApi.DatabaseSync(sourcePath, { readOnly: true });
  try {
    const existingTables = new Set(
      (source.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown[]).map(
        (row) => rowString(asRecord(row), "name"),
      ),
    );
    for (const table of TABLE_COLUMNS) {
      if (!existingTables.has(table.name)) continue;
      const rows = source
        .prepare(`SELECT ${table.columns.join(", ")} FROM ${table.name} ORDER BY rowid`)
        .all() as unknown[];
      const insert = target.prepare(
        `INSERT INTO ${table.name} (${table.columns.join(", ")}) VALUES (${table.columns
          .map(() => "?")
          .join(", ")})`,
      );
      for (const raw of rows) {
        const row = asRecord(raw);
        insert.run(
          ...table.columns.map((column) => (row[column] ?? null) as string | number | bigint | null),
        );
      }
    }
  } finally {
    source.close();
  }
}
