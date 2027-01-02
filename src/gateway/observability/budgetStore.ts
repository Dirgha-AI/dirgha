/**
 * gateway/observability/budgetStore.ts — durable, atomic tenant budgets.
 *
 * Fixed-window rows keyed by (tenant_id, window_start) and in-flight
 * reservation rows live in a real SQLite file (node:sqlite, loaded lazily;
 * same pattern as src/spend/ledger.ts). Every admission runs in one
 * BEGIN IMMEDIATE transaction counting settled usage plus active reservations.
 *
 *   store.reserve(tenant, { estimatedUsd, estimatedTokens })
 *   store.settle(reservationId, { promptTokens, completionTokens, costUsd })
 *   store.settle(reservationId, null) // stream abort: charge the reserved estimate
 *
 * Reservations expire after `reservationTtlMs` (default 120s) and are charged
 * their estimate, never reset to zero. Unknown cost marks the window
 * cost_unknown and blocks further USD admission (fail closed). `:memory:` is
 * refused unless `testOnlyMemory: true` is passed explicitly.
 */import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import {
  UNKNOWN_COST,
  type BudgetDenyReason,
  type BudgetPolicy,
  type BudgetUsage,
  type TenantLimit,
  type UsageSnapshot,
} from './budget.js';

type SqliteDatabase = import('node:sqlite').DatabaseSync;
interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

let sqliteModule: SqliteModule | undefined;
function sqlite(): SqliteModule {
  if (!sqliteModule) {
    try {
      sqliteModule = createRequire(import.meta.url)('node:sqlite') as SqliteModule;
    } catch (error) {
      throw new BudgetStoreError(`node:sqlite is required for durable budgets: ${(error as Error).message}`);
    }
  }
  return sqliteModule;
}

export class BudgetStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetStoreError';
  }
}

export type BudgetReservationDecision =
  | { allowed: true; tenant: string; reason: null; reservationId: string; windowStartedAt: number }
  | { allowed: false; tenant: string; reason: BudgetDenyReason; retryAfterSec: number };

export interface BudgetStoreOptions {
  path: string;
  policy: BudgetPolicy;
  now?: () => number;
  reservationTtlMs?: number;
  busyTimeoutMs?: number;
  testOnlyMemory?: boolean;
}

export interface BudgetReserveEstimates {
  estimatedUsd?: number | typeof UNKNOWN_COST;
  estimatedTokens?: number;
}

interface WindowDelta {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  costUnknown: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS budget_windows (
  tenant_id TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, window_start)
);
CREATE TABLE IF NOT EXISTS budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_usd REAL,
  status TEXT NOT NULL CHECK (status IN ('in_flight', 'settled', 'expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  settled_at INTEGER,
  actual_prompt_tokens INTEGER,
  actual_completion_tokens INTEGER,
  actual_cost_usd REAL,
  actual_cost_unknown INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS budget_reservations_inflight
  ON budget_reservations (tenant_id, window_start, status);
CREATE INDEX IF NOT EXISTS budget_reservations_expiry
  ON budget_reservations (status, expires_at);
`;

function clampNonNegative(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function resolveLimit(policy: BudgetPolicy, tenant: string): TenantLimit | undefined {
  return policy.tenants[tenant] ?? (policy.unknownTenant === 'allow' ? policy.defaultLimit : undefined);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; errcode?: unknown; message?: unknown };
  if (record.errcode === 5 || record.errcode === 6) return true;
  const message = typeof record.message === 'string' ? record.message : '';
  return /database is locked|database table is locked|SQLITE_BUSY/i.test(message);
}

export class BudgetStore {
  private readonly db: SqliteDatabase;
  private readonly policy: BudgetPolicy;
  private readonly now: () => number;
  private readonly reservationTtlMs: number;

  private constructor(db: SqliteDatabase, options: BudgetStoreOptions) {
    this.db = db;
    this.policy = options.policy;
    this.now = options.now ?? (() => Date.now());
    this.reservationTtlMs = options.reservationTtlMs ?? 120_000;
  }

  static open(options: BudgetStoreOptions): BudgetStore {
    const requested = options.path;
    if (typeof requested !== 'string' || requested.trim() === '') {
      throw new BudgetStoreError('BudgetStore requires an explicit SQLite database path');
    }
    if (requested === ':memory:' && options.testOnlyMemory !== true) {
      throw new BudgetStoreError("BudgetStore refuses ':memory:' unless testOnlyMemory: true is passed");
    }
    let path = requested;
    if (path !== ':memory:') {
      path = resolve(path);
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      } catch (error) {
        throw new BudgetStoreError(`cannot create budget store directory: ${(error as Error).message}`);
      }
    }
    try {
      const db = new (sqlite().DatabaseSync)(path);
      const busyTimeoutMs = Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000));
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      if (path !== ':memory:') {
        db.exec('PRAGMA journal_mode = WAL');
        db.exec('PRAGMA synchronous = FULL');
      }
      db.exec(SCHEMA_SQL);
      return new BudgetStore(db, options);
    } catch (error) {
      if (error instanceof BudgetStoreError) throw error;
      throw new BudgetStoreError(`cannot open budget store at ${path}: ${(error as Error).message}`);
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }

  /** Whether any tenant limit or fail-closed default policy is active. */
  enabled(): boolean {
    return Object.keys(this.policy.tenants).length > 0 || this.policy.unknownTenant === 'deny';
  }

  /**
   * Reserve one request slot for `tenant` in the current fixed window.
   *
   * Fail-closed invariants:
   * - Unknown/unpriced `estimatedUsd` is refused when `usdBudget` is set.
   * - SQLite `BEGIN IMMEDIATE` lock contention returns `budget_store_busy`.
   */
  reserve(
    tenant: string,
    estimates: BudgetReserveEstimates = {},
  ): BudgetReservationDecision {
    const limit = resolveLimit(this.policy, tenant);
    if (!limit) return { allowed: false, tenant, reason: 'unknown_tenant', retryAfterSec: 60 };
    const nowMs = this.now();
    const windowStart = Math.floor(nowMs / limit.windowMs) * limit.windowMs;
    const retryAfterSec = Math.max(1, Math.ceil((windowStart + limit.windowMs - nowMs) / 1000));

    const hasValidEstimatedUsd =
      typeof estimates.estimatedUsd === 'number' &&
      Number.isFinite(estimates.estimatedUsd) &&
      estimates.estimatedUsd >= 0;
    if (limit.usdBudget !== undefined && !hasValidEstimatedUsd) {
      return { allowed: false, tenant, reason: 'cost_budget_exceeded', retryAfterSec };
    }
    const estimatedTokens = Math.floor(clampNonNegative(estimates.estimatedTokens ?? 0));
    const estimatedUsd = hasValidEstimatedUsd ? (estimates.estimatedUsd as number) : null;

    try {
      return this.tx(() => {
        this.expireOrphansLocked(nowMs);
        const row = this.windowLocked(tenant, windowStart, true);
        const inFlight = asRecord(
          this.db
            .prepare(
              `SELECT COUNT(*) AS count,
                      COALESCE(SUM(estimated_tokens), 0) AS tokens,
                      COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS cost_usd,
                      COALESCE(SUM(CASE WHEN estimated_usd IS NULL THEN 1 ELSE 0 END), 0) AS unknown_usd_count
                 FROM budget_reservations
                WHERE tenant_id = ? AND window_start = ? AND status = 'in_flight'`,
            )
            .get(tenant, windowStart),
        );
        if (Number(row.requests) + Number(inFlight.count ?? 0) >= limit.requests) {
          return { allowed: false, tenant, reason: 'rate_limited', retryAfterSec };
        }
        const tokens = row.promptTokens + row.completionTokens + Number(inFlight.tokens ?? 0) + estimatedTokens;
        if (limit.tokenBudget !== undefined && tokens >= limit.tokenBudget) {
          return { allowed: false, tenant, reason: 'token_budget_exceeded', retryAfterSec };
        }
        const costUnknown = row.costUnknown > 0 || Number(inFlight.unknown_usd_count ?? 0) > 0;
        const cost = row.costUsd + Number(inFlight.cost_usd ?? 0) + (estimatedUsd ?? 0);
        if (limit.usdBudget !== undefined && (costUnknown || cost >= limit.usdBudget)) {
          return { allowed: false, tenant, reason: 'cost_budget_exceeded', retryAfterSec };
        }
        const reservationId = randomUUID();
        this.db
          .prepare(
            `INSERT INTO budget_reservations
               (reservation_id, tenant_id, window_start, estimated_tokens, estimated_usd, status, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, 'in_flight', ?, ?)`,
          )
          .run(reservationId, tenant, windowStart, estimatedTokens, estimatedUsd, nowMs, nowMs + this.reservationTtlMs);
        return { allowed: true, tenant, reason: null, reservationId, windowStartedAt: windowStart };
      });
    } catch (error) {
      if (isSqliteBusyError(error)) {
        return { allowed: false, tenant, reason: 'budget_store_busy', retryAfterSec: 1 };
      }
      throw error;
    }
  }

  /**
   * Settle one reservation. `usage === null` (stream error/abort) charges the
   * reserved estimate. Returns false when unknown, settled or expired.
   */
  settle(reservationId: string, usage: BudgetUsage | null): boolean {
    const nowMs = this.now();
    return this.tx(() => {
      const reservation = asRecord(
        this.db.prepare('SELECT * FROM budget_reservations WHERE reservation_id = ?').get(reservationId),
      );
      if (!reservation.reservation_id || reservation.status !== 'in_flight') return false;
      const tenantId = String(reservation.tenant_id);
      const windowStart = Number(reservation.window_start);
      const estimateTokens = Math.floor(clampNonNegative(Number(reservation.estimated_tokens)));
      const estimateUsd = reservation.estimated_usd === null ? null : Number(reservation.estimated_usd);
      let promptTokens = estimateTokens;
      let completionTokens = 0;
      let costUsd = estimateUsd ?? 0;
      let costUnknown = estimateUsd === null ? 1 : 0;
      if (usage !== null) {
        promptTokens =
          usage.promptTokens === UNKNOWN_COST ? estimateTokens : Math.floor(clampNonNegative(usage.promptTokens));
        completionTokens =
          usage.completionTokens === UNKNOWN_COST ? 0 : Math.floor(clampNonNegative(usage.completionTokens));
        if (usage.costUsd === UNKNOWN_COST) {
          // Unknown actual cost always taints the window fail-closed while
          // retaining the reserved estimate as the conservative spend floor.
          costUnknown = 1;
          costUsd = estimateUsd ?? 0;
        } else {
          costUsd = clampNonNegative(usage.costUsd);
          costUnknown = 0;
        }
      }
      this.chargeLocked(tenantId, windowStart, {
        requests: 1,
        promptTokens,
        completionTokens,
        costUsd,
        costUnknown,
      });
      this.db
        .prepare(
          `UPDATE budget_reservations
              SET status = 'settled', settled_at = ?, actual_prompt_tokens = ?,
                  actual_completion_tokens = ?, actual_cost_usd = ?, actual_cost_unknown = ?
            WHERE reservation_id = ?`,
        )
        .run(nowMs, promptTokens, completionTokens, costUnknown ? null : costUsd, costUnknown, reservationId);
      return true;
    });
  }

  /** Meter one completed request that did not reserve (requests += 1 + usage). */
  record(tenant: string, usage: BudgetUsage): void {
    const limit = resolveLimit(this.policy, tenant);
    if (!limit) return;
    const nowMs = this.now();
    const windowStart = Math.floor(nowMs / limit.windowMs) * limit.windowMs;
    this.tx(() => {
      this.chargeLocked(tenant, windowStart, {
        requests: 1,
        promptTokens:
          usage.promptTokens === UNKNOWN_COST ? 0 : Math.floor(clampNonNegative(usage.promptTokens)),
        completionTokens:
          usage.completionTokens === UNKNOWN_COST ? 0 : Math.floor(clampNonNegative(usage.completionTokens)),
        costUsd: usage.costUsd === UNKNOWN_COST ? 0 : clampNonNegative(usage.costUsd),
        costUnknown: usage.costUsd === UNKNOWN_COST ? 1 : 0,
      });
    });
  }

  /** Charge reserved estimates for in-flight reservations past their TTL. */
  expireOrphans(nowMs: number = this.now()): number {
    return this.tx(() => this.expireOrphansLocked(nowMs));
  }

  usage(tenant: string): UsageSnapshot | undefined {
    const limit = resolveLimit(this.policy, tenant);
    if (!limit) return undefined;
    const nowMs = this.now();
    const windowStart = Math.floor(nowMs / limit.windowMs) * limit.windowMs;
    const row = this.windowLocked(tenant, windowStart, false);
    return this.snapshot(tenant, windowStart, row, limit);
  }

  /** Active-window snapshots for all tenants with rows in SQLite (for /metrics). */
  allUsage(): UsageSnapshot[] {
    const nowMs = this.now();
    const tenants = this.db
      .prepare('SELECT DISTINCT tenant_id FROM budget_windows ORDER BY tenant_id')
      .all();
    const snapshots: UsageSnapshot[] = [];
    for (const entry of tenants) {
      const tenant = String(asRecord(entry).tenant_id ?? '');
      const limit = resolveLimit(this.policy, tenant);
      if (!limit) continue;
      const windowStart = Math.floor(nowMs / limit.windowMs) * limit.windowMs;
      const row = this.windowLocked(tenant, windowStart, false);
      if (row.requests === 0 && row.promptTokens === 0 && row.completionTokens === 0 && row.costUsd === 0 && row.costUnknown === 0) {
        continue;
      }
      snapshots.push(this.snapshot(tenant, windowStart, row, limit));
    }
    return snapshots;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Transaction may already be rolled back by SQLite.
      }
      throw error;
    }
  }

  private windowLocked(tenant: string, windowStart: number, create: boolean): WindowDelta {
    if (create) {
      this.db
        .prepare('INSERT OR IGNORE INTO budget_windows (tenant_id, window_start) VALUES (?, ?)')
        .run(tenant, windowStart);
    }
    const row = asRecord(
      this.db.prepare('SELECT * FROM budget_windows WHERE tenant_id = ? AND window_start = ?').get(tenant, windowStart),
    );
    return {
      requests: Number(row.requests ?? 0),
      promptTokens: Number(row.prompt_tokens ?? 0),
      completionTokens: Number(row.completion_tokens ?? 0),
      costUsd: Number(row.cost_usd ?? 0),
      costUnknown: Number(row.cost_unknown ?? 0),
    };
  }

  private chargeLocked(tenant: string, windowStart: number, delta: WindowDelta): void {
    this.windowLocked(tenant, windowStart, true);
    this.db
      .prepare(
        `UPDATE budget_windows
            SET requests = requests + ?, prompt_tokens = prompt_tokens + ?,
                completion_tokens = completion_tokens + ?, cost_usd = cost_usd + ?,
                cost_unknown = CASE WHEN ? > 0 THEN 1 ELSE cost_unknown END
          WHERE tenant_id = ? AND window_start = ?`,
      )
      .run(
        delta.requests,
        delta.promptTokens,
        delta.completionTokens,
        delta.costUsd,
        delta.costUnknown,
        tenant,
        windowStart,
      );
  }

  private expireOrphansLocked(nowMs: number): number {
    const rows = this.db
      .prepare("SELECT * FROM budget_reservations WHERE status = 'in_flight' AND expires_at <= ?")
      .all(nowMs);
    for (const entry of rows) {
      const reservation = asRecord(entry);
      const estimateUsd = reservation.estimated_usd === null ? null : Number(reservation.estimated_usd);
      this.chargeLocked(String(reservation.tenant_id), Number(reservation.window_start), {
        requests: 1,
        promptTokens: Math.floor(clampNonNegative(Number(reservation.estimated_tokens))),
        completionTokens: 0,
        costUsd: estimateUsd ?? 0,
        costUnknown: estimateUsd === null ? 1 : 0,
      });
      this.db
        .prepare(
          `UPDATE budget_reservations
              SET status = 'expired', settled_at = ?, actual_cost_unknown = ?
            WHERE reservation_id = ?`,
        )
        .run(nowMs, estimateUsd === null ? 1 : 0, String(reservation.reservation_id));
    }
    return rows.length;
  }

  private snapshot(tenant: string, windowStart: number, row: WindowDelta, limit: TenantLimit): UsageSnapshot {
    return {
      tenant,
      windowStartedAt: windowStart,
      requests: row.requests,
      promptTokens: row.promptTokens,
      completionTokens: row.completionTokens,
      tokenBudget: limit.tokenBudget,
      usdBudget: limit.usdBudget,
      costUsd: row.costUsd,
      costUnknown: row.costUnknown > 0,
      limit,
    };
  }
}
