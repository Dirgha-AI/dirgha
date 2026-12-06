/**
 * Pilot backup and restore.
 *
 * Integrate-first note (factory POLICY.md): the backup engine is SQLite itself.
 * `sqlite3 .backup` is the documented operator command; this module uses the
 * same engine's `VACUUM INTO`, which produces the identical consistent snapshot
 * without requiring the CLI to be installed on every host. No custom file
 * format exists, so the output can be inspected with `sqlite3`, `VACUUM INTO`
 * or `node:sqlite` by anyone.
 *
 * A restore is deliberately conservative:
 *   - the backup must be a readable SQLite database whose integrity check is ok;
 *   - it must carry every pilot table (a partial copy was not a backup);
 *   - its `user_version` must equal this build's schema, so an older dump is
 *     refused rather than silently migrated during a restore;
 *   - the copy is verified before it replaces the target, and verified again
 *     afterwards; a failed verification leaves the target untouched.
 *
 * The pre-restore file is kept beside the target as
 * `<target>.pre-restore-<timestamp>`, so an operator can go back once.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../db/schema.ts";

/**
 * Every table the pilot module owns. Order is the dependency order used by the
 * schema, but the checks do not rely on it.
 */
export const PILOT_TABLES = [
  "pilot_requests",
  "pilot_proposals",
  "pilot_proposal_documents",
  "pilot_approvals",
  "pilot_onboarding",
  "pilot_events",
  "pilot_intake_idempotency",
  "pilot_retention_runs",
  "pilot_delivery_runs",
  "pilot_delivery_evidence",
] as const;

/** The append-only audit table. Its length is what a restore must preserve. */
export const PILOT_AUDIT_TABLE = "pilot_events";

export type PilotBackupErrorCode =
  | "path_invalid"
  | "backup_missing"
  | "backup_unreadable"
  | "backup_corrupt"
  | "backup_missing_table"
  | "backup_schema_older"
  | "backup_schema_newer"
  | "backup_exists"
  | "target_unreadable"
  | "target_not_pilot_database"
  | "restore_failed"
  | "restore_verification_failed";

export class PilotBackupError extends Error {
  readonly code: PilotBackupErrorCode;

  constructor(code: PilotBackupErrorCode, message: string) {
    super(message);
    this.name = "PilotBackupError";
    this.code = code;
  }
}

export interface PilotDatabaseSummary {
  schemaVersion: number;
  /** Row count for every required table. */
  tables: Record<string, number>;
  /** `pilot_events` count: the length of the audit chain. */
  auditChainLength: number;
}

interface SqlRow {
  [key: string]: unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function open(path: string, code: PilotBackupErrorCode): DatabaseSync {
  try {
    return new DatabaseSync(path);
  } catch (error) {
    throw new PilotBackupError(code, `Cannot open ${path}: ${errorMessage(error)}`);
  }
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as SqlRow | undefined;
  return Number(row?.user_version ?? 0);
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as SqlRow[];
  return new Set(rows.map((row) => String(row.name)));
}

function countRows(db: DatabaseSync, table: string): number {
  // `table` is always a member of PILOT_TABLES, never caller input.
  const row = db.prepare(`SELECT COUNT(*) AS total FROM "${table}"`).get() as SqlRow | undefined;
  return Number(row?.total ?? 0);
}

function summaryOf(db: DatabaseSync): PilotDatabaseSummary {
  const tables: Record<string, number> = {};
  for (const table of PILOT_TABLES) tables[table] = countRows(db, table);
  return {
    schemaVersion: readUserVersion(db),
    tables,
    auditChainLength: tables[PILOT_AUDIT_TABLE] ?? 0,
  };
}

/**
 * Read one database without changing it. Throws `PilotBackupError` with the
 * refusal the caller should show: missing, unreadable, corrupt, missing a
 * pilot table. The schema-version policy belongs to the restore, because a
 * fresh target is allowed to be empty.
 */
export function inspectPilotDatabase(path: string): PilotDatabaseSummary {
  if (!path || path.trim().length === 0) {
    throw new PilotBackupError("path_invalid", "A database path is required");
  }
  if (!existsSync(path)) {
    throw new PilotBackupError("backup_missing", `No database at ${path}`);
  }
  if (statSync(path).size < 100) {
    throw new PilotBackupError(
      "backup_unreadable",
      `Database ${path} is truncated: ${statSync(path).size} bytes, smaller than a SQLite header`,
    );
  }

  const db = open(path, "backup_unreadable");
  try {
    const integrity = db.prepare("PRAGMA integrity_check").get() as SqlRow | undefined;
    const verdict = String(integrity?.integrity_check ?? "");
    if (verdict !== "ok") {
      throw new PilotBackupError(
        "backup_corrupt",
        `Database ${path} failed its integrity check: ${verdict || "no verdict"}`,
      );
    }

    const present = tableNames(db);
    const missing = PILOT_TABLES.filter((table) => !present.has(table));
    if (missing.length > 0) {
      throw new PilotBackupError(
        "backup_missing_table",
        `Database ${path} is missing pilot tables: ${missing.join(", ")}`,
      );
    }
    return summaryOf(db);
  } catch (error) {
    if (error instanceof PilotBackupError) throw error;
    throw new PilotBackupError(
      "backup_unreadable",
      `Cannot read ${path} as a pilot database (truncated or corrupt): ${errorMessage(error)}`,
    );
  } finally {
    try {
      db.close();
    } catch {
      // A failed close cannot make a read-only inspection unsafe.
    }
  }
}

function currentSchemaVersion(): number {
  return MIGRATIONS.length;
}

function sameSummary(left: PilotDatabaseSummary, right: PilotDatabaseSummary): boolean {
  if (left.schemaVersion !== right.schemaVersion) return false;
  if (left.auditChainLength !== right.auditChainLength) return false;
  return PILOT_TABLES.every((table) => left.tables[table] === right.tables[table]);
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface PilotBackupResult {
  ok: true;
  databasePath: string;
  backupPath: string;
  summary: PilotDatabaseSummary;
}

/**
 * Write a consistent snapshot with SQLite's own `VACUUM INTO` (the engine
 * behind `sqlite3 .backup`). The destination may not already exist: an operator
 * names a new file, so a second run cannot overwrite the previous evidence.
 */
export function backupPilotDatabase(databasePath: string, backupPath: string): PilotBackupResult {
  if (!databasePath || !backupPath || databasePath === backupPath) {
    throw new PilotBackupError("path_invalid", "Backup and database paths must be different and non-empty");
  }
  if (!existsSync(databasePath)) {
    throw new PilotBackupError("backup_missing", `No database at ${databasePath}`);
  }
  if (existsSync(backupPath)) {
    throw new PilotBackupError("backup_exists", `Refusing to overwrite existing ${backupPath}`);
  }
  mkdirSync(dirname(backupPath), { recursive: true });

  const db = open(databasePath, "backup_unreadable");
  try {
    const version = readUserVersion(db);
    try {
      db.exec("PRAGMA wal_checkpoint(FULL)");
    } catch {
      // A checkpoint is an optimisation, not a prerequisite: VACUUM INTO also
      // reads committed frames from the write-ahead log.
    }
    try {
      db.exec(`VACUUM INTO ${sqlString(backupPath)}`);
    } catch (error) {
      throw new PilotBackupError("restore_failed", `Backup failed: ${errorMessage(error)}`);
    }

    // Some SQLite builds do not carry `user_version` through VACUUM INTO. Pin
    // it explicitly so the snapshot states the schema it was taken from.
    const copy = open(backupPath, "backup_unreadable");
    try {
      copy.exec(`PRAGMA user_version = ${version}`);
    } finally {
      copy.close();
    }
  } finally {
    try {
      db.close();
    } catch {
      // The snapshot is already on disk.
    }
  }

  const summary = inspectPilotDatabase(backupPath);
  return { ok: true, databasePath, backupPath, summary };
}

function isAbsentOrEmpty(path: string): boolean {
  return !existsSync(path) || statSync(path).size === 0;
}

function checkpoint(path: string): void {
  if (isAbsentOrEmpty(path)) return;
  const db = open(path, "target_unreadable");
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    throw new PilotBackupError(
      "target_unreadable",
      `Cannot checkpoint ${path}; stop the control plane before restoring: ${errorMessage(error)}`,
    );
  } finally {
    db.close();
  }
}

export interface PilotRestoreResult {
  ok: true;
  backupPath: string;
  databasePath: string;
  schemaVersion: number;
  /** State of the target immediately before the restore, or null when absent. */
  targetBefore: PilotDatabaseSummary | null;
  backup: PilotDatabaseSummary;
  restored: PilotDatabaseSummary;
  verified: true;
  /** One rollback copy is kept when a target was replaced. */
  safetyCopy: string | null;
}

/**
 * Replace `databasePath` with `backupPath` after verifying both sides.
 *
 * Steps, in order: refuse a missing/unreadable/older/partial backup; inspect
 * the target (absent, empty, or a complete pilot database); keep a pre-restore
 * copy; copy to a temporary file beside the target; verify that copy; remove
 * the target and its stale `-wal`/`-shm`; rename the verified copy into place;
 * verify it again. Any failure before the rename leaves the target untouched.
 */
export function restorePilotDatabase(options: {
  backupPath: string;
  databasePath: string;
  now?: Date;
}): PilotRestoreResult {
  const { backupPath, databasePath } = options;
  if (!backupPath || !databasePath || backupPath === databasePath) {
    throw new PilotBackupError("path_invalid", "Backup and target paths must be different and non-empty");
  }

  // A backup is the evidence; read it first and apply the schema policy there.
  const backup = inspectPilotDatabase(backupPath);
  const current = currentSchemaVersion();
  if (backup.schemaVersion < current) {
    throw new PilotBackupError(
      "backup_schema_older",
      `Backup schema ${backup.schemaVersion} is older than this build (${current}); migrate or take a new backup`,
    );
  }
  if (backup.schemaVersion > current) {
    throw new PilotBackupError(
      "backup_schema_newer",
      `Backup schema ${backup.schemaVersion} is newer than this build (${current}); upgrade the control plane first`,
    );
  }

  const targetExists = !isAbsentOrEmpty(databasePath);
  let targetBefore: PilotDatabaseSummary | null = null;
  if (targetExists) {
    try {
      targetBefore = inspectPilotDatabase(databasePath);
    } catch (error) {
      throw new PilotBackupError(
        "target_not_pilot_database",
        `Refusing to replace ${databasePath}: it is not a complete pilot database (${errorMessage(error)})`,
      );
    }
  }

  mkdirSync(dirname(databasePath), { recursive: true });
  checkpoint(databasePath);

  let safetyCopy: string | null = null;
  if (targetExists) {
    const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
    safetyCopy = `${databasePath}.pre-restore-${stamp}`;
    try {
      copyFileSync(databasePath, safetyCopy);
    } catch (error) {
      throw new PilotBackupError(
        "restore_failed",
        `Could not keep a pre-restore copy at ${safetyCopy}: ${errorMessage(error)}`,
      );
    }
  }

  const temporary = `${databasePath}.restore-tmp-${process.pid}`;
  try {
    copyFileSync(backupPath, temporary);
    const staged = inspectPilotDatabase(temporary);
    if (!sameSummary(staged, backup)) {
      throw new PilotBackupError(
        "restore_verification_failed",
        "The copied backup does not match the snapshot's row counts or audit length",
      );
    }

    rmSync(`${databasePath}-wal`, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });
    rmSync(databasePath, { force: true });
    renameSync(temporary, databasePath);
  } catch (error) {
    rmSync(temporary, { force: true });
    if (error instanceof PilotBackupError) throw error;
    throw new PilotBackupError("restore_failed", `Restore failed: ${errorMessage(error)}`);
  }

  // Verify the file that is now in place, not the copy we made.
  let restored: PilotDatabaseSummary;
  try {
    restored = inspectPilotDatabase(databasePath);
  } catch (error) {
    throw new PilotBackupError(
      "restore_verification_failed",
      `Restored database cannot be read back${safetyCopy ? `; roll back from ${safetyCopy}` : ""}: ${errorMessage(error)}`,
    );
  }
  if (!sameSummary(restored, backup)) {
    throw new PilotBackupError(
      "restore_verification_failed",
      `Restored database does not match the backup${safetyCopy ? `; roll back from ${safetyCopy}` : ""}`,
    );
  }

  return {
    ok: true,
    backupPath,
    databasePath,
    schemaVersion: restored.schemaVersion,
    targetBefore,
    backup,
    restored,
    verified: true,
    safetyCopy,
  };
}
