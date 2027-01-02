/**
 * Durable causal job kernel backed by SQLite WAL. Replaces the ACP server's
 * volatile in-memory session/job map: every create/checkpoint/transition is
 * one BEGIN IMMEDIATE transaction under journal_mode=WAL and
 * synchronous=FULL, carrying causal lineage, attempts, a pinned genesis goal
 * and JSON checkpoints so a killed process resumes from the committed point.
 */
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

type Stmt = { run(...args: unknown[]): unknown; get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] };
type Db = { exec(sql: string): void; prepare(sql: string): Stmt; close(): void };
type Sqlite = { DatabaseSync: new (path: string) => Db };
let sqliteModule: Sqlite | undefined;
const sqlite = (): Sqlite => (sqliteModule ??= createRequire(import.meta.url)("node:sqlite") as Sqlite);

export const ACP_JOB_DB_ENV = "DIRGHA_ACP_JOB_DB";
export const JOB_STATUSES = ["queued", "running", "completed", "failed", "cancelled", "interrupted"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export type JobCheckpoint = Record<string, unknown>;

export class JobKernelError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "JobKernelError";
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_jobs (
  id TEXT PRIMARY KEY, parent_id TEXT REFERENCES session_jobs(id), root_id TEXT NOT NULL,
  session_id TEXT NOT NULL, kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','interrupted')),
  genesis_goal TEXT NOT NULL, goal TEXT NOT NULL, checkpoint_json TEXT NOT NULL, result_json TEXT,
  error TEXT, attempt INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_jobs_session ON session_jobs(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_session_jobs_status ON session_jobs(status);
CREATE INDEX IF NOT EXISTS idx_session_jobs_parent ON session_jobs(parent_id);
CREATE TABLE IF NOT EXISTS acp_sessions (
  acp_id TEXT PRIMARY KEY, store_id TEXT NOT NULL, history_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL
);
`;

export interface JobRecord {
  id: string; parentId: string | null; rootId: string; sessionId: string; kind: string; status: JobStatus;
  genesisGoal: string; goal: string; checkpoint: JobCheckpoint; result: Record<string, unknown> | null;
  error: string | null; attempt: number; createdAt: string; updatedAt: string;
}
export interface CreateJobInput {
  id?: string; parentId?: string | null; sessionId: string; kind?: string; goal: string;
  checkpoint?: JobCheckpoint; status?: JobStatus;
}
export interface CheckpointOptions {
  status?: JobStatus; result?: Record<string, unknown> | null; error?: string | null; attempt?: number;
}
interface JobRow {
  id: string; parent_id: string | null; root_id: string; session_id: string; kind: string; status: JobStatus;
  genesis_goal: string; goal: string; checkpoint_json: string; result_json: string | null; error: string | null;
  attempt: number; created_at: string; updated_at: string;
}

function mapJob(r: JobRow): JobRecord {
  return {
    id: r.id, parentId: r.parent_id, rootId: r.root_id, sessionId: r.session_id, kind: r.kind, status: r.status,
    genesisGoal: r.genesis_goal, goal: r.goal, checkpoint: JSON.parse(r.checkpoint_json) as JobCheckpoint,
    result: r.result_json === null ? null : (JSON.parse(r.result_json) as Record<string, unknown>),
    error: r.error, attempt: Number(r.attempt), createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export class DurableJobKernel {
  private closed = false;

  private constructor(private readonly db: Db, readonly path: string) {}

  static open(path: string = defaultAcpJobDbPath()): DurableJobKernel {
    if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
    const db = new (sqlite().DatabaseSync)(path);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = FULL");
    }
    db.exec(SCHEMA_SQL);
    return new DurableJobKernel(db, path);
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

  private row(id: string): JobRow {
    const row = this.db.prepare("SELECT * FROM session_jobs WHERE id = ?").get(id) as JobRow | undefined;
    if (!row) throw new JobKernelError("job_not_found", `Unknown job: ${id}`);
    return row;
  }

  journalMode(): string {
    return String((this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown }).journal_mode ?? "");
  }

  createJob(input: CreateJobInput): JobRecord {
    if (!input || typeof input.sessionId !== "string" || input.sessionId.length === 0) {
      throw new JobKernelError("invalid_job", "sessionId is required");
    }
    if (typeof input.goal !== "string") throw new JobKernelError("invalid_job", "goal must be a string");
    const id = input.id ?? randomUUID();
    if (!ID_PATTERN.test(id)) throw new JobKernelError("invalid_job_id", `Invalid job id: ${id}`);
    const status = input.status ?? "queued";
    if (!JOB_STATUSES.includes(status)) throw new JobKernelError("invalid_status", `Invalid job status: ${String(status)}`);
    return this.tx(() => {
      if (this.db.prepare("SELECT 1 AS x FROM session_jobs WHERE id = ?").get(id)) {
        throw new JobKernelError("duplicate_job", `Job already exists: ${id}`);
      }
      let rootId = id;
      let genesisGoal = input.goal;
      if (input.parentId) {
        const parent = this.row(input.parentId);
        rootId = parent.root_id;
        genesisGoal = parent.genesis_goal;
      }
      const at = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO session_jobs
           (id,parent_id,root_id,session_id,kind,status,genesis_goal,goal,checkpoint_json,result_json,error,attempt,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(id, input.parentId ?? null, rootId, input.sessionId, input.kind ?? "job", status, genesisGoal, input.goal,
          JSON.stringify(input.checkpoint ?? {}), null, null, 1, at, at);
      return mapJob(this.row(id));
    });
  }

  checkpoint(id: string, patch: JobCheckpoint, opts: CheckpointOptions = {}): JobRecord {
    return this.tx(() => {
      const current = this.row(id);
      const status = opts.status ?? current.status;
      if (!JOB_STATUSES.includes(status)) throw new JobKernelError("invalid_status", `Invalid job status: ${String(status)}`);
      const merged = { ...(JSON.parse(current.checkpoint_json) as JobCheckpoint), ...patch };
      const resultJson = opts.result !== undefined ? JSON.stringify(opts.result) : current.result_json;
      const error = opts.error !== undefined ? opts.error : current.error;
      const attempt = opts.attempt ?? current.attempt;
      this.db
        .prepare("UPDATE session_jobs SET status=?, checkpoint_json=?, result_json=?, error=?, attempt=?, updated_at=? WHERE id=?")
        .run(status, JSON.stringify(merged), resultJson, error, attempt, new Date().toISOString(), id);
      return mapJob(this.row(id));
    });
  }

  resume(id: string): JobRecord {
    return this.tx(() => {
      const current = this.row(id);
      if (current.status !== "queued" && current.status !== "interrupted") {
        throw new JobKernelError("invalid_transition", `Cannot resume job ${id} in status ${current.status}`);
      }
      this.db
        .prepare("UPDATE session_jobs SET status='running', attempt=attempt+1, updated_at=? WHERE id=?")
        .run(new Date().toISOString(), id);
      return mapJob(this.row(id));
    });
  }

  recoverInterrupted(): JobRecord[] {
    return this.tx(() => {
      const rows = this.db.prepare("SELECT id FROM session_jobs WHERE status = 'running'").all() as Array<{ id: string }>;
      return rows.map((row) => {
        this.db.prepare("UPDATE session_jobs SET status='interrupted', updated_at=? WHERE id=?").run(new Date().toISOString(), row.id);
        return mapJob(this.row(row.id));
      });
    });
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.prepare("SELECT * FROM session_jobs WHERE id = ?").get(id) as JobRow | undefined;
    return row ? mapJob(row) : null;
  }

  listJobs(filter: { sessionId?: string; status?: JobStatus; limit?: number; offset?: number } = {}): JobRecord[] {
    const sql = `SELECT * FROM session_jobs
      WHERE (?1 IS NULL OR session_id = ?1) AND (?2 IS NULL OR status = ?2)
      ORDER BY rowid LIMIT ?3 OFFSET ?4`;
    const rows = this.db.prepare(sql).all(filter.sessionId ?? null, filter.status ?? null, filter.limit ?? -1, filter.offset ?? 0);
    return (rows as JobRow[]).map(mapJob);
  }

  saveSession(acpId: string, storeId: string): void {
    if (!acpId || !storeId) throw new JobKernelError("invalid_session", "acpId and storeId are required");
    this.db
      .prepare(
        `INSERT INTO acp_sessions (acp_id,store_id,history_json,updated_at) VALUES (?,?,?,?)
         ON CONFLICT(acp_id) DO UPDATE SET store_id=excluded.store_id, updated_at=excluded.updated_at`,
      )
      .run(acpId, storeId, "[]", new Date().toISOString());
  }

  loadSession(acpId: string): { storeId: string; history: unknown[] } | null {
    const row = this.db.prepare("SELECT store_id, history_json FROM acp_sessions WHERE acp_id = ?").get(acpId) as
      | { store_id: string; history_json: string }
      | undefined;
    return row ? { storeId: row.store_id, history: JSON.parse(row.history_json) as unknown[] } : null;
  }

  saveSessionHistory(acpId: string, history: readonly unknown[]): void {
    const result = this.db
      .prepare("UPDATE acp_sessions SET history_json=?, updated_at=? WHERE acp_id=?")
      .run(JSON.stringify(history), new Date().toISOString(), acpId) as { changes?: number | bigint };
    if (Number(result?.changes ?? 0) === 0) throw new JobKernelError("session_not_found", `Unknown ACP session: ${acpId}`);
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

export function defaultAcpJobDbPath(): string {
  const fromEnv = process.env[ACP_JOB_DB_ENV];
  if (fromEnv && fromEnv.trim()) return fromEnv;
  return join(homedir(), ".dirgha", "acp-jobs.sqlite");
}
