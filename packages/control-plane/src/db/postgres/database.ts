/**
 * Synchronous Postgres store facade.
 *
 * The control-plane repository and its slices call `db.prepare(sql).get/all/run`
 * synchronously against `node:sqlite`. This class exposes the same methods on
 * top of `pg`: a worker thread holds one Postgres client and the main thread
 * blocks on `Atomics.wait` for each result. One connection also keeps SQLite's
 * transaction sequencing (`BEGIN`/`COMMIT`/`SAVEPOINT`) intact.
 *
 * Postgres is opt-in through `DIRGHA_DATABASE_URL` (`postgres://` or
 * `postgresql://`). An unreachable server fails closed at construction with an
 * explicit error instead of falling back to SQLite.
 */

import { Worker } from "node:worker_threads";
import { MIGRATIONS } from "../schema.ts";
import { translateScript, translateStatement } from "./sql.ts";

const RESULT_CAPACITY_BYTES = 32 * 1024 * 1024;
const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_CONNECT_ATTEMPTS = 3;

export class PostgresStoreError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "PostgresStoreError";
    this.code = code;
  }
}

/** Same surface as the subset of `node:sqlite`'s DatabaseSync the repository uses. */
export interface SyncStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number; lastInsertRowid: number };
}

export interface SyncDatabase {
  exec(sql: string): void;
  prepare(sql: string): SyncStatement;
  close(): void;
}

export function isPostgresUrl(value: string): boolean {
  return /^postgres(?:ql)?:\/\//i.test(value.trim());
}

/** Host-safe label for logs and errors; never includes credentials. */
export function describeDatabaseTarget(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const port = parsed.port || "5432";
    const database = parsed.pathname.replace(/^\//, "") || "(default)";
    return `${parsed.hostname}:${port}/${database}`;
  } catch {
    return "postgres (unparseable connection string)";
  }
}

function envInt(value: string | undefined, fallback: number, min: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.trunc(parsed));
}

interface DispatchResponse {
  ok: boolean;
  rows?: Record<string, unknown>[];
  rowCount?: number;
  code?: string;
  message?: string;
}

function pragmaResult(sql: string): unknown[] | null {
  const normalized = sql.trim().toLowerCase();
  if (!normalized.startsWith("pragma")) return null;
  if (normalized.startsWith("pragma wal_checkpoint")) {
    return [{ busy: 0, log: 0, checkpointed: 0 }];
  }
  if (normalized.startsWith("pragma user_version")) return [{ user_version: 0 }];
  if (normalized.startsWith("pragma foreign_keys")) return [{ foreign_keys: 1 }];
  return [];
}

export class PostgresStoreDatabase implements SyncDatabase {
  private readonly worker: Worker;
  private readonly control: Int32Array;
  private readonly data: Uint8Array;
  private readonly timeoutMs: number;
  private closed = false;

  constructor(connectionString: string, env: NodeJS.ProcessEnv = process.env) {
    const url = connectionString.trim();
    const target = describeDatabaseTarget(url);
    const statementTimeoutMs = envInt(
      env.DIRGHA_POSTGRES_STATEMENT_TIMEOUT_MS,
      DEFAULT_STATEMENT_TIMEOUT_MS,
      1,
    );
    const connectTimeoutMs = envInt(
      env.DIRGHA_POSTGRES_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      1,
    );
    const connectAttempts = envInt(
      env.DIRGHA_POSTGRES_CONNECT_ATTEMPTS,
      DEFAULT_CONNECT_ATTEMPTS,
      1,
    );
    this.timeoutMs = connectTimeoutMs * connectAttempts + statementTimeoutMs + 5_000;

    const controlSab = new SharedArrayBuffer(8);
    const dataSab = new SharedArrayBuffer(RESULT_CAPACITY_BYTES);
    this.control = new Int32Array(controlSab);
    this.data = new Uint8Array(dataSab);
    this.worker = new Worker(new URL("./postgres-worker.ts", import.meta.url), {
      workerData: {
        connectionString: url,
        dataSab,
        controlSab,
        connectTimeoutMs,
        statementTimeoutMs,
        connectAttempts,
      },
    });

    try {
      this.dispatch({ op: "query", sql: "SELECT 1", params: [] });
    } catch (error) {
      this.closed = true;
      void this.worker.terminate();
      const detail = error instanceof Error ? error.message : String(error);
      throw new PostgresStoreError(
        `DIRGHA_DATABASE_URL points at Postgres ${target} but the store is unreachable (${detail}). ` +
          "Refusing to start: fix the Postgres connection or unset DIRGHA_DATABASE_URL to use SQLite.",
        error instanceof PostgresStoreError ? error.code : undefined,
      );
    }
    migratePostgres(this);
  }

  private dispatch(message: { op: "query" | "close"; sql?: string; params?: unknown[] }): DispatchResponse {
    if (this.closed) throw new PostgresStoreError("Postgres store is closed");
    Atomics.store(this.control, 0, 0);
    this.worker.postMessage(message);
    const wait = Atomics.wait(this.control, 0, 0, this.timeoutMs);
    if (wait === "timed-out") {
      this.closed = true;
      void this.worker.terminate();
      throw new PostgresStoreError(`Postgres query timed out after ${this.timeoutMs}ms`);
    }
    const length = Atomics.load(this.control, 1);
    const decoded = JSON.parse(new TextDecoder().decode(this.data.subarray(0, length))) as DispatchResponse;
    if (!decoded.ok) {
      throw new PostgresStoreError(decoded.message ?? "Postgres query failed", decoded.code);
    }
    return decoded;
  }

  exec(sql: string): void {
    for (const statement of translateScript(sql)) {
      const trimmed = statement.trim();
      if (!trimmed) continue;
      if (/^PRAGMA\b/i.test(trimmed) || /^VACUUM\b/i.test(trimmed)) continue;
      this.dispatch({ op: "query", sql: trimmed, params: [] });
    }
  }

  prepare(sql: string): SyncStatement {
    const pragma = pragmaResult(sql);
    if (pragma) {
      return {
        get: () => pragma[0],
        all: () => pragma,
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
      };
    }
    const translated = translateStatement(sql);
    const isPragma = /^PRAGMA\b/i.test(sql.trim());
    if (isPragma) {
      return {
        get: () => undefined,
        all: () => [],
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
      };
    }
    const runQuery = (params: unknown[]): DispatchResponse =>
      this.dispatch({ op: "query", sql: translated, params });
    return {
      get: (...params: unknown[]) => runQuery(params).rows?.[0],
      all: (...params: unknown[]) => runQuery(params).rows ?? [],
      run: (...params: unknown[]) => {
        const response = runQuery(params);
        return { changes: Number(response.rowCount ?? 0), lastInsertRowid: 0 };
      },
    };
  }

  close(): void {
    if (this.closed) return;
    try {
      this.dispatch({ op: "close" });
    } catch {
      // already disconnected
    }
    this.closed = true;
    void this.worker.terminate();
  }
}

interface SuspendedForeignKey {
  table: string;
  name: string;
  definition: string;
}

/**
 * SQLite migrations that rebuild a referenced table carry `@foreign-keys-off`
 * and disable FK enforcement for the rebuild. Postgres cannot drop a
 * referenced table, so capture the referencing constraints, drop them for the
 * rebuild and put them back once the table is recreated under the same name.
 */
function suspendForeignKeysForDrops(db: PostgresStoreDatabase, script: string): SuspendedForeignKey[] {
  const affectedTables = new Set<string>();
  for (const match of script.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/gi)) {
    affectedTables.add(match[1] as string);
  }
  for (const match of script.matchAll(
    /ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+RENAME\s+TO\s+([A-Za-z_][A-Za-z0-9_]*)/gi,
  )) {
    affectedTables.add(match[1] as string);
  }
  const suspended: SuspendedForeignKey[] = [];
  for (const table of affectedTables) {
    const rows = db
      .prepare(
        `SELECT con.conname AS name, rel.relname AS table_name, pg_get_constraintdef(con.oid) AS definition
           FROM pg_constraint con
           JOIN pg_class rel ON rel.oid = con.conrelid
           JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
          WHERE con.contype = 'f'
            AND con.confrelid = (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                  WHERE c.relname = ? AND n.nspname = current_schema())
            AND nsp.nspname = current_schema()`,
      )
      .all(table) as { name: string; table_name: string; definition: string }[];
    for (const row of rows) {
      db.exec(`ALTER TABLE "${row.table_name}" DROP CONSTRAINT "${row.name}"`);
      suspended.push({ table: row.table_name, name: row.name, definition: row.definition });
    }
  }
  return suspended;
}

function restoreForeignKeys(db: PostgresStoreDatabase, suspended: SuspendedForeignKey[]): void {
  for (const foreignKey of suspended) {
    db.exec(`ALTER TABLE "${foreignKey.table}" ADD CONSTRAINT "${foreignKey.name}" ${foreignKey.definition}`);
  }
}

/**
 * Apply the same MIGRATIONS array SQLite runs, translated to Postgres, inside
 * one transaction per migration and tracked in `dirgha_schema_migrations`.
 */
export function migratePostgres(db: PostgresStoreDatabase): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS dirgha_schema_migrations (" +
      "version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
  );
  const row = db
    .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM dirgha_schema_migrations")
    .get() as { version?: number | string } | undefined;
  const current = Number(row?.version ?? 0);
  if (current >= MIGRATIONS.length) return;
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    const script = MIGRATIONS[version] as string;
    db.exec("BEGIN");
    try {
      // Serialise concurrent starters and never let a session statement timeout
      // kill a data migration halfway through.
      db.exec("SET LOCAL statement_timeout = 0");
      db.exec("SELECT pg_advisory_xact_lock(786431, 1)");
      const already = db
        .prepare("SELECT 1 AS applied FROM dirgha_schema_migrations WHERE version = ?")
        .get(version + 1);
      if (already) {
        db.exec("COMMIT");
        continue;
      }
      const suspended =
        /DROP\s+TABLE|RENAME\s+TO/i.test(script) ? suspendForeignKeysForDrops(db, script) : [];
      db.exec(script);
      if (suspended.length > 0) restoreForeignKeys(db, suspended);
      db.prepare("INSERT INTO dirgha_schema_migrations (version) VALUES (?)").run(version + 1);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // transaction already rolled back
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PostgresStoreError(`Postgres migration ${version + 1} failed: ${detail}`);
    }
  }
}
