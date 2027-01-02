/**
 * Local SQLite chat database.
 *
 * Stores messages from all sessions in a queryable SQLite database at
 * ~/.dirgha/dirgha.db. Runs alongside the existing JSONL session store
 * (which remains the source of truth for replay). The DB adds search,
 * history browsing, and analytics that JSONL can't support.
 *
 * Uses better-sqlite3 for synchronous, zero-config SQLite.
 */

import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync,
} from "node:fs";
import { createRequire } from "node:module";
import type { Message } from "../kernel/types.js";
import { recordDbError, recordDbSuccess } from "./db-telemetry.js";
import { loadVecExtension } from "./vec.js";
import { MAILBOX_SCHEMA } from "./mailbox-schema.js";
import { AGENT_TASK_SCHEMA } from "./agent-task-schema.js";
import {
  bootstrapIndex,
  ensureIndexStateTable,
  type WatcherHandle,
} from "./sync-index.js";
import {
  filterPersistedMemoryForRead,
  reportMemoryRetrievalDrop,
} from "../context/memory-content-guard.js";
import { filterMessagesForRead } from "../context/session-read-gate.js";
import { redactMemoryText } from "../context/memory-policy.js";

const _require = createRequire(import.meta.url);

const DB_DIR = join(homedir(), ".dirgha");
const DB_PATH = join(DB_DIR, "dirgha.db");

// Lazy singleton — only opened when first needed.
let _db: import("better-sqlite3").Database | null = null;
let _watcher: WatcherHandle | null = null;
let _indexBootstrapped = false;
let _deferredDone = false;
let _vecInitError: string | null = null;
let _deferredResolve: (() => void) | null = null;

function getDb(): import("better-sqlite3").Database {
  if (_db) return _db;

  try {
    const Database =
      _require("better-sqlite3") as typeof import("better-sqlite3");
    mkdirSync(DB_DIR, { recursive: true, mode: 0o700 });
    _db = new (Database as unknown as new (
      path: string,
      opts?: { wal?: boolean },
    ) => import("better-sqlite3").Database)(DB_PATH);
    if (process.platform !== "win32") {
      for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
        try {
          chmodSync(file, 0o600);
        } catch {
          /* not created yet */
        }
      }
    }
    (_db as import("better-sqlite3").Database).pragma("journal_mode = WAL");
    (_db as import("better-sqlite3").Database).pragma("synchronous = NORMAL");
    const db = _db as import("better-sqlite3").Database;

    // Phase 1 — fast path: schema + migration only. This is sub-100ms
    // even on a 61 MB database because SQLite only reads the header +
    // schema tables. The vec extension and bootstrap index are deferred
    // to phase 2 so the CLI can start rendering immediately.
    initSchema(db);
    migrateSchema(db);
    ensureIndexStateTable(db);

    // Phase 2 — deferred: vec extension + memory/knowledge indexing.
    // These can take 200-2000ms (vec native addon load + file walks).
    // We fire them in the background so the CLI remains responsive.
    process.nextTick(() => {
      try {
        const deferred = (): void => {
          try {
            loadVecExtension(db);
          } catch (err) {
            _vecInitError = err instanceof Error ? err.message : String(err);
          }
          bootstrapIndexOnce(db);
          _deferredDone = true;
          if (_deferredResolve) {
            _deferredResolve();
            _deferredResolve = null;
          }
        };
        // Defer by one microtask to let the caller (e.g. dbOpenSession)
        // finish its INSERT before we do potentially slow I/O.
        setImmediate(deferred);
      } catch {
        _deferredDone = true;
        if (_deferredResolve) {
          _deferredResolve();
          _deferredResolve = null;
        }
      }
    });

    return db;
  } catch {
    throw new Error(
      `SQLite unavailable (optional feature) — run "dirgha setup --features" to install.`,
    );
  }
}

/**
 * First-call only: walk ~/.dirgha/memory and ~/.dirgha/knowledge into
 * `embedding_meta`, and (if chokidar is installed) attach a watcher.
 * Wrapped in a flag so re-entrant `openDb()` calls during startup don't
 * trigger a second sync. Failures are swallowed — the SQLite index is
 * a derived view and must never block CLI boot.
 */
function bootstrapIndexOnce(db: import("better-sqlite3").Database): void {
  if (_indexBootstrapped) return;
  _indexBootstrapped = true;
  try {
    const { watcher } = bootstrapIndex(db);
    _watcher = watcher;
  } catch (err) {
    recordDbError(err);
  }
}

/**
 * Stop the optional chokidar watcher and reset internal state. Used by
 * tests that need to swap out the home directory between runs.
 */
export async function _resetForTests(): Promise<void> {
  if (_watcher) {
    try {
      await _watcher.close();
    } catch {
      /* swallow */
    }
    _watcher = null;
  }
  if (_db) {
    try {
      _db.close();
    } catch {
      /* swallow */
    }
  }
  _indexBootstrapped = false;
  _deferredDone = false;
  _deferredResolve = null;
  _vecInitError = null;
  _db = null;
}

function initSchema(db: import("better-sqlite3").Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      model TEXT,
      cwd TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_messages_role ON messages(role);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content, session_id UNINDEXED, role UNINDEXED,
      content='messages', content_rowid='id'
    );
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, content, session_id, role)
      VALUES (new.id, new.content, new.session_id, new.role);
    END;

    -- Sprint 3 graph schema (docs/cli/index/agent-db.md).
    -- graph_nodes + graph_edges with directed labelled edges.
    CREATE TABLE IF NOT EXISTS graph_nodes (
      id    TEXT PRIMARY KEY,
      type  TEXT NOT NULL,
      props TEXT,
      ts    INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );
    CREATE TABLE IF NOT EXISTS graph_edges (
      src   TEXT NOT NULL,
      dst   TEXT NOT NULL,
      rel   TEXT NOT NULL,
      props TEXT,
      ts    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      PRIMARY KEY (src, dst, rel),
      FOREIGN KEY (src) REFERENCES graph_nodes(id) ON DELETE CASCADE,
      FOREIGN KEY (dst) REFERENCES graph_nodes(id) ON DELETE CASCADE
    );

    -- embedding_meta table + index for vector search sidecar.
    -- The vec0 virtual table is created lazily in loadVecExtension.
    -- embedding_meta is always available so relational lookups work
    -- even when the vec native extension is absent.
    CREATE TABLE IF NOT EXISTS embedding_meta (
      id INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      chunk TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_embedding_meta_source
      ON embedding_meta(source);

    -- v1.39 — session_snapshots accelerates session open by avoiding
    -- full JSONL replay. After compaction the agent loop writes a
    -- snapshot of the in-memory message array; on open we load the
    -- snapshot plus tail JSONL entries with ts > snapshot.ts.
    CREATE TABLE IF NOT EXISTS session_snapshots (
      session_id TEXT PRIMARY KEY,
      ts TEXT NOT NULL,
      message_count INTEGER NOT NULL,
      payload TEXT NOT NULL
    );

    ${MAILBOX_SCHEMA}

    ${AGENT_TASK_SCHEMA}
  `);
}

/**
 * Idempotent schema migration for existing databases from earlier CLI
 * versions.  Adds missing columns without data loss; backfills ts from
 * the legacy created_at text column when present.
 *
 * Failures are captured via recordDbError but never thrown — the CLI
 * must continue to work without DB persistence rather than crash.
 */
function migrateSchema(db: import("better-sqlite3").Database): void {
  try {
    // messages: add ts if it doesn't exist
    const msgCols = db.pragma("table_info(messages)") as Array<{
      name: string;
    }>;
    const hasTs = msgCols.some((c) => c.name === "ts");
    const hasCreatedAt = msgCols.some((c) => c.name === "created_at");

    if (!hasTs) {
      db.exec(
        "ALTER TABLE messages ADD COLUMN ts INTEGER NOT NULL DEFAULT 0",
      );
    }

    if (hasCreatedAt) {
      // Backfill ts from legacy text timestamp (once, for rows still at 0).
      db.exec(
        "UPDATE messages SET ts = CAST(strftime('%s', created_at) * 1000 AS INTEGER) WHERE ts = 0 AND created_at IS NOT NULL",
      );
    }

    // sessions: align legacy schemas (some predate the current column set).
    // Earlier CLI versions wrote sessions(id, title, model, tokens,
    // created_at, updated_at, working_dir, ...) — but dbOpenSession's
    // INSERT lists `cwd` and `started_at`. Add any missing columns.
    const sessCols = db.pragma("table_info(sessions)") as Array<{
      name: string;
    }>;
    const sessNames = new Set(sessCols.map((c) => c.name));

    if (!sessNames.has("started_at")) {
      db.exec(
        "ALTER TABLE sessions ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!sessNames.has("cwd")) {
      // Default to '' so the NOT-NULL semantics aren't a problem; if the
      // legacy column `working_dir` exists, copy it across as a one-shot.
      db.exec("ALTER TABLE sessions ADD COLUMN cwd TEXT");
      if (sessNames.has("working_dir")) {
        db.exec(
          "UPDATE sessions SET cwd = working_dir WHERE cwd IS NULL AND working_dir IS NOT NULL",
        );
      }
    }
    if (!sessNames.has("model")) {
      db.exec("ALTER TABLE sessions ADD COLUMN model TEXT");
    }
    if (!sessNames.has("ended_at")) {
      db.exec("ALTER TABLE sessions ADD COLUMN ended_at INTEGER");
    }

    // Ensure graph tables exist for DBs created before Sprint 3.
    db.exec(`
      CREATE TABLE IF NOT EXISTS graph_nodes (
        id    TEXT PRIMARY KEY,
        type  TEXT NOT NULL,
        props TEXT,
        ts    INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
      );
      CREATE TABLE IF NOT EXISTS graph_edges (
        src   TEXT NOT NULL,
        dst   TEXT NOT NULL,
        rel   TEXT NOT NULL,
        props TEXT,
        ts    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
        PRIMARY KEY (src, dst, rel),
        FOREIGN KEY (src) REFERENCES graph_nodes(id) ON DELETE CASCADE,
        FOREIGN KEY (dst) REFERENCES graph_nodes(id) ON DELETE CASCADE
      );
    `);
    // Migrate legacy graph_edges columns (from_id/to_id/type) -> (src/dst/rel).
    const edgeCols = db.pragma("table_info(graph_edges)") as Array<{ name: string }>;
    const edgeNames = new Set(edgeCols.map((c) => c.name));
    if (edgeNames.has("from_id") && !edgeNames.has("src")) {
      db.exec("ALTER TABLE graph_edges RENAME COLUMN from_id TO src");
    }
    if (edgeNames.has("to_id") && !edgeNames.has("dst")) {
      db.exec("ALTER TABLE graph_edges RENAME COLUMN to_id TO dst");
    }
    if (edgeNames.has("type") && !edgeNames.has("rel")) {
      db.exec("ALTER TABLE graph_edges RENAME COLUMN type TO rel");
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_edges_src ON graph_edges(src, rel);
      CREATE INDEX IF NOT EXISTS idx_edges_dst ON graph_edges(dst, rel);
      CREATE INDEX IF NOT EXISTS idx_nodes_type ON graph_nodes(type);
    `);

    // v1.39 — session_snapshots, idempotent for existing DBs.
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_snapshots (
        session_id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
    `);

    // Inter-session mailbox (dirgha-M14). Additive and idempotent, so an
    // existing database gains the table without losing a row.
    db.exec(MAILBOX_SCHEMA);

    // Agent Card + task lifecycle (dirgha-M19). Same reasoning: additive
    // and idempotent, layered on the mailbox tables above.
    db.exec(AGENT_TASK_SCHEMA);
  } catch (err) {
    recordDbError(err);
  }
}

/** Return the shared SQLite database handle, opening it if needed. */
export function openDb(): import("better-sqlite3").Database {
  return getDb();
}

export function dbOpenSession(id: string, model?: string, cwd?: string): void {
  try {
    const db = getDb();
    // Only specify id + started_at in the INSERT so column defaults
    // (model TEXT NOT NULL DEFAULT '', etc.) are used instead of NULL.
    // Older DB schemas may have NOT NULL on columns like `model` where
    // our current initSchema has nullable; passing NULL would cause
    // INSERT OR IGNORE to silently skip the row, breaking FK for messages.
    db.prepare(
      "INSERT OR IGNORE INTO sessions(id, started_at) VALUES (?, ?)",
    ).run(id, Date.now());
    // If model or cwd were provided, update them after the row exists.
    if (model || cwd) {
      const sets: string[] = [];
      const vals: (string)[] = [];
      if (model) { sets.push("model = ?"); vals.push(model); }
      if (cwd) { sets.push("cwd = ?"); vals.push(cwd); }
      if (sets.length > 0) {
        db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
      }
    }
  } catch {
    /* never block the CLI */
  }
}

export function dbCloseSession(id: string): void {
  try {
    const db = getDb();
    db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ?").run(
      Date.now(),
      id,
    );
    db.pragma("wal_checkpoint(TRUNCATE)");
    recordDbSuccess();
  } catch (err) {
    recordDbError(err);
  }
}

export function dbAppendMessage(sessionId: string, message: Message): void {
  try {
    const db = getDb();
    // Ensure the session row exists before inserting a message.
    // dbOpenSession may not have completed yet due to async timing.
    // Only set id + started_at — other columns have defaults.
    db.prepare(
      "INSERT OR IGNORE INTO sessions(id, started_at) VALUES (?, ?)",
    ).run(sessionId, Date.now());
    const content =
      typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content);
    db.prepare(
      "INSERT INTO messages(session_id, role, content, ts) VALUES (?, ?, ?, ?)",
    ).run(sessionId, message.role, content, Date.now());
    recordDbSuccess();
  } catch (err) {
    recordDbError(err);
  }
}

export function dbCountSessionMessages(sessionId: string): number {
  try {
    const db = getDb();
    const row = db.prepare('SELECT COUNT(*) as c FROM messages WHERE session_id = ?').get(sessionId) as { c: number } | undefined;
    return row?.c ?? 0;
  } catch {
    return 0;
  }
}

export function dbReplaceSessionMessages(sessionId: string, messages: Message[]): void {
  try {
    const db = getDb();
    const tx = db.transaction((msgs: Message[]) => {
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
      const stmt = db.prepare('INSERT INTO messages(session_id, role, content, ts) VALUES (?, ?, ?, ?)');
      const now = Date.now();
      for (const m of msgs) {
        const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        stmt.run(sessionId, m.role, content, now);
      }
    });
    tx(messages);
    recordDbSuccess();
  } catch (err) {
    recordDbError(err);
  }
}

export interface SessionSnapshot {
  ts: string;
  messageCount: number;
  messages: Message[];
}

export function dbWriteSnapshot(sessionId: string, ts: string, messages: Message[]): void {
  try {
    const db = getDb();
    const payload = JSON.stringify(messages);
    db.prepare(
      `INSERT INTO session_snapshots(session_id, ts, message_count, payload)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         ts = excluded.ts,
         message_count = excluded.message_count,
         payload = excluded.payload`,
    ).run(sessionId, ts, messages.length, payload);
    recordDbSuccess();
  } catch (err) {
    recordDbError(err);
  }
}

/**
 * Raw snapshot read: the exact persisted payload, bypassing the content gate.
 * Internal callers only (`Session.messagesTrusted`, migration/repair); library
 * consumers use {@link dbReadSnapshot}.
 */
export function dbReadSnapshotTrusted(sessionId: string): SessionSnapshot | null {
  try {
    const db = getDb();
    const row = db.prepare(
      'SELECT ts, message_count, payload FROM session_snapshots WHERE session_id = ?',
    ).get(sessionId) as { ts: string; message_count: number; payload: string } | undefined;
    if (!row) return null;
    let messages: Message[] = [];
    try {
      messages = JSON.parse(row.payload) as Message[];
    } catch {
      return null;
    }
    return { ts: row.ts, messageCount: row.message_count, messages };
  } catch {
    return null;
  }
}

/** Honest boundary for an inspect-only snapshot request. */
export interface BoundedSnapshotRead {
  readonly snapshot: SessionSnapshot | null;
  /** Bytes or messages withheld by the inspection limit. */
  readonly truncated: boolean;
  /** A source exists but could not be inspected; this is never an absent snapshot. */
  readonly unavailable?: boolean;
}

const REPLAY_SNAPSHOT_BYTES = 1024 * 1024;

/** Inspect a private copy, leaving the live DB and all of its sidecars untouched. */
export function dbReadSnapshotForReplay(
  sessionId: string,
  options: { maxBytes?: number; maxMessages?: number } = {},
): BoundedSnapshotRead | null {
  const maxBytes = options.maxBytes ?? REPLAY_SNAPSHOT_BYTES;
  const maxMessages = options.maxMessages;
  const dbPath = process.env.DIRGHA_DB_PATH?.trim() || join(
    process.env.DIRGHA_STATE_DIR?.trim() || DB_DIR,
    "dirgha.db",
  );
  if (!existsSync(dbPath)) return null;
  const unavailable = (): BoundedSnapshotRead => ({ snapshot: null, truncated: true, unavailable: true });
  try {
    if (!statSync(dbPath).isFile() || statSync(dbPath).size < 16) return unavailable();
  } catch {
    return unavailable();
  }
  // Opening the live DB read-only can still create -shm/-wal or checkpoint
  // committed rows. Copy the DB and any present WAL to a private temporary
  // directory instead; SQLite may create temporary sidecars only beside that
  // copy. Never consult the unrelated legacy state/db.sqlite.lock path.
  const temporary = mkdtempSync(join(tmpdir(), "dirgha-snapshot-replay-"));
  let db: import("better-sqlite3").Database | undefined;
  try {
    const copy = join(temporary, "dirgha.db");
    copyFileSync(dbPath, copy);
    if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
    if (existsSync(`${dbPath}-shm`)) copyFileSync(`${dbPath}-shm`, `${copy}-shm`);
    const Database = _require("better-sqlite3") as new (
      filename: string,
      options: { readonly: true; fileMustExist: true },
    ) => import("better-sqlite3").Database;
    db = new Database(copy, { readonly: true, fileMustExist: true });
    const declared = db.prepare(
      "SELECT length(CAST(payload AS BLOB)) AS bytes FROM session_snapshots WHERE session_id = ?",
    ).get(sessionId) as { bytes: number } | undefined;
    if (!declared) return null;
    if (!Number.isSafeInteger(declared.bytes) || declared.bytes < 0) return unavailable();
    if (declared.bytes > maxBytes) return { snapshot: null, truncated: true };
    const row = db.prepare(
      "SELECT ts, message_count, payload FROM session_snapshots WHERE session_id = ?",
    ).get(sessionId) as { ts: unknown; message_count: unknown; payload: unknown } | undefined;
    if (!row || typeof row.ts !== "string" || !Number.isFinite(Date.parse(row.ts)) ||
      !Number.isSafeInteger(row.message_count) || (row.message_count as number) < 0 ||
      typeof row.payload !== "string") return unavailable();
    if (Buffer.byteLength(row.payload, "utf8") > maxBytes) return { snapshot: null, truncated: true };
    let messages: unknown;
    try {
      messages = JSON.parse(row.payload);
    } catch {
      return unavailable();
    }
    if (!Array.isArray(messages) || row.message_count !== messages.length) return unavailable();
    return {
      snapshot: { ts: row.ts, messageCount: messages.length, messages: messages as Message[] },
      truncated: maxMessages !== undefined && messages.length > maxMessages,
    };
  } catch (error) {
    // An empty DB created by an older CLI has no snapshot table. Existing
    // corrupt/unreadable sources, however, must never look like no snapshot.
    if (error instanceof Error && /no such table: session_snapshots/.test(error.message)) return null;
    // Missing-driver and native parse/read failures are indistinguishable to
    // a caller that must refuse incomplete inspection; none looks absent.
    return unavailable();
  } finally {
    db?.close();
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Snapshot that survived the read gate, plus what was withheld. */
export interface SnapshotReadFilter {
  readonly snapshot: SessionSnapshot | null;
  readonly dropped: number;
  readonly rules: readonly string[];
}

/**
 * Apply the read gate to a snapshot. Exported so the gate itself is testable
 * without a live SQLite database.
 */
export function filterSnapshotForRead(
  snapshot: SessionSnapshot | null,
): SnapshotReadFilter {
  if (!snapshot) return { snapshot: null, dropped: 0, rules: [] };
  const filtered = filterMessagesForRead(snapshot.messages);
  return {
    snapshot: {
      ts: snapshot.ts,
      messageCount: filtered.kept.length,
      messages: filtered.kept,
    },
    dropped: filtered.dropped,
    rules: filtered.rules,
  };
}

/**
 * Gated snapshot read (default). The snapshot is a second persisted copy of
 * the transcript, so it passes the same read gate as the JSONL tail: poisoned
 * messages are withheld, kept messages are redacted, and `messageCount`
 * describes the returned messages. The database is never modified.
 */
export function dbReadSnapshot(sessionId: string): SessionSnapshot | null {
  const filtered = filterSnapshotForRead(dbReadSnapshotTrusted(sessionId));
  if (filtered.dropped > 0) {
    reportMemoryRetrievalDrop(
      "session snapshot",
      filtered.dropped,
      filtered.rules,
    );
  }
  return filtered.snapshot;
}

export function dbDeleteSnapshot(sessionId: string): void {
  try {
    const db = getDb();
    db.prepare('DELETE FROM session_snapshots WHERE session_id = ?').run(sessionId);
    recordDbSuccess();
  } catch (err) {
    recordDbError(err);
  }
}

export function dbDeleteSession(sessionId: string): void {
  try {
    const db = getDb();
    const drop = db.transaction((id: string) => {
      // messages_fts is an external-content table with only an insert trigger,
      // so the deleted rows must be retracted explicitly before the DELETE.
      db.prepare(
        `INSERT INTO messages_fts(messages_fts, rowid, content, session_id, role)
         SELECT 'delete', id, content, session_id, role
         FROM messages WHERE session_id = ?`,
      ).run(id);
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
      db.prepare('DELETE FROM session_snapshots WHERE session_id = ?').run(id);
      db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    });
    drop(sessionId);
    recordDbSuccess();
  } catch (err) {
    recordDbError(err);
  }
}

export interface ChatResult {
  sessionId: string;
  role: string;
  content: string;
  ts: number;
}

/**
 * Raw chat-history search: the exact rows, bypassing the content gate.
 * Internal callers only; library consumers use {@link dbSearchChats}.
 */
export function dbSearchChatsTrusted(query: string, limit = 20): ChatResult[] {
  try {
    const db = getDb();
    return db
      .prepare(
        `
      SELECT m.session_id as sessionId, m.role, m.content, m.ts
      FROM messages_fts f
      JOIN messages m ON m.id = f.rowid
      WHERE messages_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `,
      )
      .all(query, limit) as ChatResult[];
  } catch {
    return [];
  }
}

/** Search rows that survived the read gate, redacted, plus what was dropped. */
export interface ChatSearchReadFilter {
  readonly kept: ChatResult[];
  readonly dropped: number;
  readonly rules: readonly string[];
}

/**
 * Apply the read-time content gate to search rows. Exported so the gate
 * itself is testable without a live SQLite database.
 */
export function filterChatResultsForRead(
  results: readonly ChatResult[],
): ChatSearchReadFilter {
  const filtered = filterPersistedMemoryForRead(results, (row) =>
    redactMemoryText(`[${row.role}] ${row.content}`),
  );
  return {
    kept: filtered.kept.map(({ item }) => ({
      ...item,
      role: redactMemoryText(item.role),
      content: redactMemoryText(item.content),
    })),
    dropped: filtered.dropped,
    rules: filtered.rules,
  };
}

/**
 * Gated chat-history search (default). Poisoned rows are dropped and kept
 * rows redacted; the report names rule ids and counts only.
 */
export function dbSearchChats(query: string, limit = 20): ChatResult[] {
  const filtered = filterChatResultsForRead(dbSearchChatsTrusted(query, limit));
  if (filtered.dropped > 0) {
    reportMemoryRetrievalDrop(
      "chat history search",
      filtered.dropped,
      filtered.rules,
    );
  }
  return filtered.kept;
}

export function isSqliteAvailable(): boolean {
  try {
    getDb();
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for deferred DB initialization (vec extension, bootstrap index) to
 * complete. Used by tests that need to assert on the post-phase-2 state.
 * Returns immediately if deferred init already finished.
 */
export function getVecInitError(): string | null {
  return _vecInitError;
}

export function waitForDeferredInit(): Promise<void> {
  if (_deferredDone) return Promise.resolve();
  if (_db === null) return Promise.resolve();
  if (!_deferredResolve) {
    _deferredResolve = (): void => {};
  }
  return new Promise<void>((resolve) => {
    const existing = _deferredResolve;
    _deferredResolve = (): void => {
      existing?.();
      resolve();
    };
    if (_deferredDone) {
      _deferredResolve();
    }
  });
}

export function dbListSessions(limit = 20): Array<{
  id: string;
  model: string | null;
  started_at: number;
  ended_at: number | null;
  messageCount: number;
}> {
  try {
    const db = getDb();
    return db
      .prepare(
        `
      SELECT s.id, s.model, s.started_at, s.ended_at,
             COUNT(m.id) as messageCount
      FROM sessions s
      LEFT JOIN messages m ON m.session_id = s.id
      GROUP BY s.id
      ORDER BY s.started_at DESC
      LIMIT ?
    `,
      )
      .all(limit) as Array<{
      id: string;
      model: string | null;
      started_at: number;
      ended_at: number | null;
      messageCount: number;
    }>;
  } catch {
    return [];
  }
}
