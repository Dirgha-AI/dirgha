#!/usr/bin/env node
/**
 * End-to-end backup/restore drill for the self-hosted control plane.
 *
 * Seeds a throwaway SQLite database (or stages a copy passed with --db), runs
 * scripts/backup-control-plane.mjs, restores the bundle with
 * scripts/restore-control-plane.mjs into a second scratch directory, then
 * re-checks SQLite integrity, schema version, row counts and the database
 * SHA256 against the bundle manifest. Both scratch directories are removed.
 *
 * The drill stops after step 4 of docs/operations/BACKUP-RESTORE-DRILL.md:
 * starting the service, health checks, evidence verification and the recorded
 * RTO stay manual.
 *
 * Usage:
 *   node scripts/backup-restore-drill.mjs [--db <path>] [--json]
 *
 * Exit codes: 0 pass or honest skip, 1 drill failure, 2 usage error.
 * Apache-2.0.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const DRILL_SCHEMA = "dirgha.backup-restore-drill/v1";

const BACKUP_SCHEMA = "dirgha.control-plane-backup.v1";
const CONFIG_SCHEMA = "dirgha.control-plane.config-metadata.v1";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const BACKUP_SCRIPT = join(HERE, "backup-control-plane.mjs");
const RESTORE_SCRIPT = join(HERE, "restore-control-plane.mjs");
const CHILD_TIMEOUT_MS = 120_000;

const USAGE = `Usage:
  node scripts/backup-restore-drill.mjs [--db <path>] [--json]

Seeds a tiny SQLite database (or stages a copy of --db), takes a real backup
bundle, restores it into a second scratch directory, verifies integrity, schema
version, row counts and checksum against the manifest, prints a summary and
deletes the scratch directories.

Options:
  --db <path>  Use an existing SQLite database instead of the seeded one
  --json       Print the machine-readable summary (${DRILL_SCHEMA})
  --help, -h   Show this help

Exit codes: 0 pass or skip, 1 drill failure, 2 usage error.

node:sqlite is required to seed and verify a database; without it and without
--db the drill prints an explicit SKIP instead of pretending to pass.`;

// node:sqlite is still experimental on some Node versions; its absence is a
// legitimate environment, not a crash. Loaded lazily so --help stays quiet.
let sqliteModule;
async function loadSqlite() {
  if (sqliteModule === undefined) {
    try {
      sqliteModule = await import("node:sqlite");
    } catch {
      sqliteModule = null;
    }
  }
  return sqliteModule;
}

/**
 * Minimal control-plane-shaped schema. It only needs the tables the backup
 * and restore scripts require plus the columns their manifest inspection
 * reads; the drill is about the round trip, not the full product schema.
 */
const SEED_SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE workspace_keys (
  workspace_id TEXT NOT NULL,
  public_key_pem TEXT NOT NULL,
  private_key_ciphertext TEXT,
  key_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, key_fingerprint)
);
CREATE TABLE policies (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL,
  signer_fingerprint TEXT,
  manifest_json TEXT NOT NULL,
  signed_manifest_json TEXT,
  created_at TEXT NOT NULL,
  signed_at TEXT
);
CREATE TABLE evidence_bundles (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  bundle_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(argv) {
  const options = { db: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "--json") {
      options.json = true;
      continue;
    }
    let value;
    if (argument === "--db") {
      value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--db requires a value");
      index += 1;
    } else if (argument.startsWith("--db=")) {
      value = argument.slice("--db=".length);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
    if (!value.trim()) throw new Error("--db requires a non-empty value");
    if (options.db !== null) throw new Error("Duplicate option: --db");
    options.db = value;
  }
  return options;
}

function quoteIdentifier(value) {
  return `"${value.replace(/"/g, '""')}"`;
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function runChild(script, args, env) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    windowsHide: true,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? message(result.error) : null,
  };
}

function childEnv(databasePath) {
  // NODE_NO_WARNINGS keeps the experimental node:sqlite warning out of the
  // captured output. DIRGHA_DB_PATH is managed explicitly so an operator's
  // shell cannot point the backup at a database outside the scratch data dir.
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.DIRGHA_DB_PATH;
  if (databasePath) env.DIRGHA_DB_PATH = databasePath;
  return env;
}

function childFailure(label, result) {
  const detail =
    result.error ?? (result.signal ? `killed by signal ${result.signal}` : `exit code ${result.status}`);
  const stderr = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  return `${label} failed (${detail})${stderr ? `: ${stderr}` : ""}`;
}

function seedDatabase(databasePath, DatabaseSync) {
  const now = new Date().toISOString();
  const db = new DatabaseSync(databasePath);
  try {
    // A non-zero user_version proves the schema version survives the round trip.
    db.exec("PRAGMA user_version = 7");
    db.exec(SEED_SCHEMA);
    db.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").run(
      "usr_drill1",
      "drill@example.test",
      now,
    );
    db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)").run(
      "wsp_drill1",
      "Drill workspace",
      now,
    );
    db.prepare(
      "INSERT INTO workspace_keys (workspace_id, public_key_pem, private_key_ciphertext, key_fingerprint, created_at) VALUES (?, ?, NULL, ?, ?)",
    ).run("wsp_drill1", "drill-public-key-pem", "sha256:drill", now);
    db.prepare(
      "INSERT INTO policies (id, workspace_id, status, signer_fingerprint, manifest_json, signed_manifest_json, created_at, signed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "pol_drill1",
      "wsp_drill1",
      "signed",
      "sha256:drill",
      JSON.stringify({ name: "drill-policy", statements: [{ effect: "allow", action: "write" }] }),
      JSON.stringify({ name: "drill-policy", signature: "drill" }),
      now,
      now,
    );
    db.prepare("INSERT INTO evidence_bundles (id, workspace_id, bundle_json, created_at) VALUES (?, ?, ?, ?)").run(
      "evb_drill1",
      "wsp_drill1",
      JSON.stringify({ schema: "dirgha.evidence-bundle/1", bundleId: "bundle-drill-1" }),
      now,
    );
  } finally {
    db.close();
  }
}

function stageDatabase(sourcePath, dataDir) {
  const source = resolve(sourcePath);
  if (!existsSync(source) || !statSync(source).isFile()) {
    throw new Error(`--db is not a file: ${source}`);
  }
  const target = join(dataDir, basename(source));
  copyFileSync(source, target);
  const sidecars = [];
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(source + suffix)) {
      copyFileSync(source + suffix, target + suffix);
      sidecars.push(suffix);
    }
  }
  return { databasePath: target, sidecars };
}

function tableRowCounts(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String(row.name))
    .sort();
  const counts = {};
  for (const table of tables) {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${quoteIdentifier(table)}`).get();
    counts[table] = Number(row?.total ?? 0);
  }
  return counts;
}

async function verifyRestored({ bundleDir, restoredDir, DatabaseSync }) {
  const manifest = JSON.parse(readFileSync(join(bundleDir, "manifest.json"), "utf8"));
  if (manifest?.schema !== BACKUP_SCHEMA) {
    throw new Error(`Unexpected backup manifest schema: ${String(manifest?.schema)}`);
  }
  const databaseName = manifest.database?.file;
  if (typeof databaseName !== "string" || !databaseName) throw new Error("Bundle manifest names no database file");

  const databasePath = join(restoredDir, databaseName);
  if (!existsSync(databasePath)) throw new Error(`Restored database is missing: ${databasePath}`);
  const configPath = join(restoredDir, "config.metadata.json");
  if (!existsSync(configPath)) throw new Error(`Restored config metadata is missing: ${configPath}`);
  const config = JSON.parse(readFileSync(configPath, "utf8"));

  if (!DatabaseSync) throw new Error("node:sqlite is unavailable; cannot inspect the restored database");
  const db = new DatabaseSync(databasePath, { readOnly: true });
  let integrityCheck;
  let schemaVersion;
  let rowCounts;
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const integrity = db.prepare("PRAGMA integrity_check").all();
    integrityCheck = integrity.length === 1 ? String(integrity[0]?.integrity_check ?? "") : "unexpected-rows";
    schemaVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    rowCounts = tableRowCounts(db);
  } finally {
    db.close();
  }

  const checksum = await sha256File(databasePath);
  const checks = {
    integrityCheck,
    schemaVersionMatch: schemaVersion === manifest.database?.schemaVersion,
    rowCountsMatch: isDeepStrictEqual(rowCounts, manifest.database?.rowCounts),
    checksumMatch: checksum === manifest.database?.sha256,
    configMetadata: config?.schema === CONFIG_SCHEMA && config?.databaseFile === databaseName,
  };
  return {
    checks,
    bundle: {
      schema: manifest.schema,
      database: databaseName,
      schemaVersion: manifest.database?.schemaVersion,
      sha256: manifest.database?.sha256,
      rowCounts: manifest.database?.rowCounts,
      keyRequired: manifest["key-required"],
    },
    restored: { database: databaseName, schemaVersion, rowCounts },
  };
}

function removeScratch(path) {
  try {
    rmSync(path, { recursive: true, force: true });
    return null;
  } catch (error) {
    return message(error);
  }
}

async function drill(options) {
  const startedAt = Date.now();
  const sqlite = await loadSqlite();
  const summary = {
    schema: DRILL_SCHEMA,
    status: "fail",
    source: options.db ? "provided" : "seeded",
    node: process.version,
    nodeSqlite: Boolean(sqlite),
  };
  let scratch = null;

  try {
    if (!sqlite && !options.db) {
      summary.status = "skip";
      summary.reason =
        "node:sqlite is unavailable in this Node build, so no database can be seeded or verified; pass --db <path> to stage an existing database";
      return summary;
    }

    scratch = mkdtempSync(join(tmpdir(), "dirgha-backup-drill-"));
    const dataDir = join(scratch, "data");
    const bundleDir = join(scratch, "bundle");
    const restoredDir = join(scratch, "restored");
    mkdirSync(dataDir, { recursive: true });

    let databasePath = null;
    if (options.db) {
      const staged = stageDatabase(options.db, dataDir);
      databasePath = staged.databasePath;
      summary.staged = { database: basename(databasePath), sidecars: staged.sidecars };
    } else {
      databasePath = join(dataDir, "dirgha.db");
      seedDatabase(databasePath, sqlite.DatabaseSync);
    }
    const env = childEnv(options.db ? databasePath : null);

    const backup = runChild(BACKUP_SCRIPT, ["--data-dir", dataDir, "--out", bundleDir], env);
    if (backup.status !== 0) {
      summary.stage = "backup";
      summary.error = childFailure("backup-control-plane.mjs", backup);
      summary.stdout = backup.stdout.trim();
      summary.stderr = backup.stderr.trim();
      return summary;
    }

    const restore = runChild(RESTORE_SCRIPT, ["--bundle", bundleDir, "--target-dir", restoredDir], env);
    if (restore.status !== 0) {
      summary.stage = "restore";
      summary.error = childFailure("restore-control-plane.mjs", restore);
      summary.stdout = restore.stdout.trim();
      summary.stderr = restore.stderr.trim();
      return summary;
    }

    const verified = await verifyRestored({ bundleDir, restoredDir, DatabaseSync: sqlite.DatabaseSync });
    summary.checks = {
      backupExitCode: backup.status,
      restoreExitCode: restore.status,
      ...verified.checks,
    };
    summary.bundle = verified.bundle;
    summary.restored = verified.restored;

    const failed = Object.entries(verified.checks).filter(
      ([, value]) => value !== true && value !== "ok",
    );
    if (failed.length > 0) {
      summary.stage = "verify";
      summary.error = `Post-restore verification failed: ${failed
        .map(([name, value]) => `${name}=${String(value)}`)
        .join(", ")}`;
      return summary;
    }

    summary.status = "pass";
    return summary;
  } catch (error) {
    summary.stage = "setup";
    summary.error = message(error);
    return summary;
  } finally {
    summary.durationMs = Date.now() - startedAt;
    if (scratch) {
      const cleanupError = removeScratch(scratch);
      summary.scratch = cleanupError ? { cleaned: false, error: cleanupError } : { cleaned: true };
    }
  }
}

function printHuman(summary) {
  console.log(`drill: ${summary.status.toUpperCase()}`);
  if (summary.status === "skip") {
    console.log(`reason: ${summary.reason}`);
    return;
  }
  console.log(`node: ${summary.node} (node:sqlite ${summary.nodeSqlite ? "available" : "unavailable"})`);
  console.log(`source: ${summary.source}`);
  if (summary.status === "fail") {
    if (summary.stage) console.log(`stage: ${summary.stage}`);
    console.log(`error: ${summary.error}`);
    if (summary.stderr) {
      const last = summary.stderr.split(/\r?\n/).filter(Boolean).at(-1);
      if (last) console.log(`stderr: ${last}`);
    }
  } else {
    console.log(
      `bundle: ${summary.bundle.schema} schema-version ${summary.bundle.schemaVersion} (${summary.bundle.database})`,
    );
    console.log(
      `checks: integrity=${summary.checks.integrityCheck} row-counts=${
        summary.checks.rowCountsMatch ? "match" : "mismatch"
      } checksum=${summary.checks.checksumMatch ? "match" : "mismatch"} config=${
        summary.checks.configMetadata ? "ok" : "invalid"
      }`,
    );
    console.log(
      `rows: ${Object.entries(summary.restored.rowCounts)
        .map(([table, count]) => `${table}=${count}`)
        .join(" ")}`,
    );
  }
  if (summary.scratch && !summary.scratch.cleaned) {
    console.log(`scratch: cleanup failed: ${summary.scratch.error}`);
  }
  console.log(`duration: ${summary.durationMs}ms`);
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`backup-restore-drill: ${message(error)}`);
    console.error(USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const summary = await drill(options);
  if (options.json) console.log(JSON.stringify(summary, null, 2));
  else printHuman(summary);
  return summary.status === "fail" ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
