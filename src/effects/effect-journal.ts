/**
 * Idempotent effect journal backed by SQLite WAL. Every external side effect is
 * keyed by a deterministic idempotency key and moves through
 * PENDING -> COMMITTED | FAILED, or PENDING -> OUTCOME_UNKNOWN when a dispatch
 * may have been sent but was never acknowledged (process death mid-flight).
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

type Stmt = { run(...args: unknown[]): unknown; get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] };
type Db = { exec(sql: string): void; prepare(sql: string): Stmt; close(): void };
type Sqlite = { DatabaseSync: new (path: string) => Db };
let sqliteModule: Sqlite | undefined;
const sqlite = (): Sqlite => (sqliteModule ??= createRequire(import.meta.url)("node:sqlite") as Sqlite);

export const EFFECT_JOURNAL_DB_ENV = "DIRGHA_EFFECT_JOURNAL_DB";
export const EFFECT_STATES = ["PENDING", "COMMITTED", "FAILED", "OUTCOME_UNKNOWN"] as const;
export type EffectState = (typeof EFFECT_STATES)[number];
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;

export class EffectJournalError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "EffectJournalError";
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS effect_journal (
  idempotency_key TEXT PRIMARY KEY, effect_type TEXT NOT NULL, payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('PENDING','COMMITTED','FAILED','OUTCOME_UNKNOWN')),
  attempts INTEGER NOT NULL DEFAULT 1, result_json TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_effect_journal_state ON effect_journal(state, effect_type);
`;

export interface EffectRecord {
  idempotencyKey: string;
  effectType: string;
  payload: unknown;
  state: EffectState;
  attempts: number;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
interface EffectRow {
  idempotency_key: string; effect_type: string; payload_json: string; state: EffectState;
  attempts: number; result_json: string | null; error: string | null; created_at: string; updated_at: string;
}

function mapEffect(row: EffectRow): EffectRecord {
  return {
    idempotencyKey: row.idempotency_key, effectType: row.effect_type, payload: JSON.parse(row.payload_json) as unknown,
    state: row.state, attempts: Number(row.attempts),
    result: row.result_json === null ? null : (JSON.parse(row.result_json) as unknown),
    error: row.error, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export class EffectJournal {
  private closed = false;

  private constructor(private readonly db: Db, readonly path: string) {}

  static open(path: string = defaultEffectJournalPath()): EffectJournal {
    if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
    const db = new (sqlite().DatabaseSync)(path);
    db.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = FULL");
    }
    db.exec(SCHEMA_SQL);
    return new EffectJournal(db, path);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Transaction already rolled back.
      }
      throw error;
    }
  }

  private row(key: string): EffectRow {
    const row = this.db.prepare("SELECT * FROM effect_journal WHERE idempotency_key = ?").get(key) as EffectRow | undefined;
    if (!row) throw new EffectJournalError("effect_not_found", `Unknown effect: ${key}`);
    return row;
  }

  journalMode(): string {
    return String((this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown }).journal_mode ?? "");
  }

  /** Record intent before any external dispatch. Existing keys are returned untouched. */
  begin(key: string, effectType: string, payload: unknown): { record: EffectRecord; created: boolean } {
    if (!KEY_PATTERN.test(key)) throw new EffectJournalError("invalid_key", `Invalid idempotency key: ${key}`);
    if (typeof effectType !== "string" || effectType.length === 0) {
      throw new EffectJournalError("invalid_effect_type", "effectType is required");
    }
    return this.tx(() => {
      const existing = this.db.prepare("SELECT * FROM effect_journal WHERE idempotency_key = ?").get(key) as EffectRow | undefined;
      if (existing) return { record: mapEffect(existing), created: false };
      const at = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO effect_journal (idempotency_key, effect_type, payload_json, state, attempts, result_json, error, created_at, updated_at)
           VALUES (?,?,?,'PENDING',1,NULL,NULL,?,?)`,
        )
        .run(key, effectType, JSON.stringify(payload ?? null), at, at);
      return { record: mapEffect(this.row(key)), created: true };
    });
  }

  /** Terminal positive acknowledgement. Replaying an ACK for a committed key is a no-op. */
  commit(key: string, result: unknown): EffectRecord {
    return this.tx(() => {
      const current = this.row(key);
      if (current.state === "COMMITTED") return mapEffect(current);
      const changed = this.db
        .prepare(
          `UPDATE effect_journal SET state='COMMITTED', result_json=?, error=NULL, updated_at=?
           WHERE idempotency_key=? AND state IN ('PENDING','OUTCOME_UNKNOWN','FAILED')`,
        )
        .run(JSON.stringify(result ?? null), new Date().toISOString(), key) as { changes?: number | bigint };
      if (Number(changed?.changes ?? 0) === 0) throw new EffectJournalError("invalid_transition", `Cannot commit ${key}`);
      return mapEffect(this.row(key));
    });
  }

  /** Terminal negative outcome: the effect definitively did not happen. */
  fail(key: string, error: string): EffectRecord {
    return this.tx(() => {
      const current = this.row(key);
      if (current.state === "COMMITTED") throw new EffectJournalError("already_committed", `Effect ${key} already committed`);
      const changed = this.db
        .prepare(`UPDATE effect_journal SET state='FAILED', error=?, updated_at=? WHERE idempotency_key=? AND state='PENDING'`)
        .run(error, new Date().toISOString(), key) as { changes?: number | bigint };
      if (Number(changed?.changes ?? 0) === 0) throw new EffectJournalError("invalid_transition", `Cannot fail ${key} from ${current.state}`);
      return mapEffect(this.row(key));
    });
  }

  /** A dispatch went out and no ACK arrived; only reconciliation may settle it. */
  markOutcomeUnknown(key: string): EffectRecord {
    return this.tx(() => {
      const current = this.row(key);
      if (current.state === "OUTCOME_UNKNOWN") return mapEffect(current);
      if (current.state !== "PENDING") {
        throw new EffectJournalError("invalid_transition", `Cannot mark ${key} unknown from ${current.state}`);
      }
      this.db
        .prepare("UPDATE effect_journal SET state='OUTCOME_UNKNOWN', updated_at=? WHERE idempotency_key=?")
        .run(new Date().toISOString(), key);
      return mapEffect(this.row(key));
    });
  }

  /** Crash recovery: every dispatch left in-flight by a dead process is OUTCOME_UNKNOWN. */
  recoverPending(): EffectRecord[] {
    return this.tx(() => {
      const rows = this.db.prepare("SELECT idempotency_key FROM effect_journal WHERE state='PENDING'").all() as Array<{ idempotency_key: string }>;
      return rows.map((row) => {
        this.db
          .prepare("UPDATE effect_journal SET state='OUTCOME_UNKNOWN', updated_at=? WHERE idempotency_key=?")
          .run(new Date().toISOString(), row.idempotency_key);
        return mapEffect(this.row(row.idempotency_key));
      });
    });
  }

  /** Re-open a FAILED or provably unapplied OUTCOME_UNKNOWN effect for exactly one more attempt. */
  requeue(key: string): EffectRecord {
    return this.tx(() => {
      const current = this.row(key);
      if (current.state !== "FAILED" && current.state !== "OUTCOME_UNKNOWN") {
        throw new EffectJournalError("invalid_transition", `Cannot requeue ${key} from ${current.state}`);
      }
      this.db
        .prepare("UPDATE effect_journal SET state='PENDING', attempts=attempts+1, error=NULL, updated_at=? WHERE idempotency_key=?")
        .run(new Date().toISOString(), key);
      return mapEffect(this.row(key));
    });
  }

  get(key: string): EffectRecord | null {
    const row = this.db.prepare("SELECT * FROM effect_journal WHERE idempotency_key = ?").get(key) as EffectRow | undefined;
    return row ? mapEffect(row) : null;
  }

  list(filter: { state?: EffectState; effectType?: string } = {}): EffectRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM effect_journal WHERE (?1 IS NULL OR state = ?1) AND (?2 IS NULL OR effect_type = ?2) ORDER BY rowid`,
      )
      .all(filter.state ?? null, filter.effectType ?? null);
    return (rows as EffectRow[]).map(mapEffect);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }
}

export function defaultEffectJournalPath(): string {
  const fromEnv = process.env[EFFECT_JOURNAL_DB_ENV];
  if (fromEnv && fromEnv.trim()) return fromEnv;
  return join(homedir(), ".dirgha", "effect-journal.sqlite");
}
