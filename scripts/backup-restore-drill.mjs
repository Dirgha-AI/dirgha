#!/usr/bin/env node
/**
 * End-to-end backup/restore drill for the self-hosted control plane.
 *
 * Seeds a throwaway SQLite database with the real control-plane schema (or
 * stages a copy passed with --db), runs scripts/backup-control-plane.mjs,
 * restores the bundle with scripts/restore-control-plane.mjs into a second
 * scratch directory, re-checks SQLite integrity, schema version, row counts
 * and the database SHA256 against the bundle manifest, then starts the real
 * control-plane server against the restored database on an ephemeral
 * localhost port, waits (bounded) for /api/v1/health and reads a restored
 * workspace and evidence row back through the API.
 *
 * Every scratch process and directory is removed afterwards, on success and
 * on failure. The summary records measured durations (backup, restore,
 * startup-to-healthy, total) and an end-to-end RTO measured from restore start
 * to healthy.
 *
 * Usage:
 *   node scripts/backup-restore-drill.mjs [--db <path>] [--json]
 *                                        [--startup-timeout-ms <ms>]
 *
 * Exit codes: 0 pass or honest skip, 1 drill failure, 2 usage error.
 * Apache-2.0.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as cryptoSign } from "node:crypto";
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
import { get as httpGet, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const DRILL_SCHEMA = "dirgha.backup-restore-drill/v1";

const BACKUP_SCHEMA = "dirgha.control-plane-backup.v1";
const CONFIG_SCHEMA = "dirgha.control-plane.config-metadata.v1";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const BACKUP_SCRIPT = join(HERE, "backup-control-plane.mjs");
const RESTORE_SCRIPT = join(HERE, "restore-control-plane.mjs");
const SERVER_ENTRY = join(REPO_ROOT, "packages", "control-plane", "src", "server.ts");
const SCHEMA_MODULE = join(REPO_ROOT, "packages", "control-plane", "src", "db", "schema.ts");
const CRYPTO_MODULE = join(REPO_ROOT, "packages", "control-plane", "src", "lib", "crypto.ts");
const RECEIPT_SCHEMA = "dirgha.decision-receipt/1";
const EVIDENCE_BUNDLE_SCHEMA = "dirgha.evidence-bundle/1";
const KEY_ALGORITHM = "Ed25519/AES-256-GCM";
const CHILD_TIMEOUT_MS = 120_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const HEALTH_PATH = "/api/v1/health";
const MAX_CAPTURED_BYTES = 64 * 1024;

const USAGE = `Usage:
  node scripts/backup-restore-drill.mjs [--db <path>] [--json] [--startup-timeout-ms <ms>]

Seeds a tiny SQLite database with the real control-plane schema (or stages a
copy of --db), takes a real backup bundle, restores it into a second scratch
directory, verifies integrity, schema version, row counts and checksum against
the manifest, starts the control-plane server against the restored database,
checks /api/v1/health and one restored workspace/evidence row through the API,
prints a summary with measured durations, and deletes every scratch process and
directory.

Options:
  --db <path>              Use an existing SQLite database instead of the seeded one
  --json                   Print the machine-readable summary (${DRILL_SCHEMA})
  --startup-timeout-ms <n>  Bound for the restored service to become healthy (default ${DEFAULT_STARTUP_TIMEOUT_MS})
  --help, -h               Show this help

Exit codes: 0 pass or skip, 1 drill failure, 2 usage error.

node:sqlite is required to seed and verify a database; without it and without
--db the drill prints an explicit SKIP instead of pretending to pass. Starting
the restored service needs the control-plane dependencies in node_modules.`;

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
 * The control-plane crypto helpers (canonical JSON, Ed25519, AES-256-GCM),
 * imported from the real source so the drill uses the same key and signature
 * code as the service it restores.
 */
async function loadControlPlaneCrypto() {
  try {
    return await import(pathToFileURL(CRYPTO_MODULE).href);
  } catch (error) {
    throw new Error(
      `Cannot load the control-plane crypto helpers from ${CRYPTO_MODULE}: ${message(error)}; ` +
        "this Node.js must be able to run TypeScript sources (type stripping)",
    );
  }
}

/**
 * A real signed `dirgha.evidence-bundle/1` with one receipt, signed by
 * `privateKeyPem` in the canonical JCS form the verifier re-derives. The
 * issuer is the public-key fingerprint, which is what `verifyEvidenceBundle`
 * requires, so a bundle signed with any other key is rejected.
 */
function buildSignedEvidenceBundle(crypto, privateKeyPem, publicKeyPem, now) {
  const issuer = `key:sha256:${crypto.fingerprintOfPublicKey(publicKeyPem)}`;
  const unsigned = {
    schema: RECEIPT_SCHEMA,
    actionId: "action-drill-1",
    actionDigest: `sha256:${sha256Hex("drill-action-bytes")}`,
    decision: "ALLOW",
    reasonCode: "drill_allow",
    policy: { pack: "drill/1", mode: "enforce" },
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt: now,
    issuer,
  };
  const signature = cryptoSign(
    null,
    Buffer.from(crypto.canonicalizeJcs(unsigned), "utf8"),
    createPrivateKey(privateKeyPem),
  ).toString("base64url");
  const bundle = {
    schema: EVIDENCE_BUNDLE_SCHEMA,
    bundleId: "bundle-drill-1",
    createdAt: now,
    scope: null,
    limitations: [],
    receipts: [{ ...unsigned, signature: { alg: "Ed25519", kid: "drill-signing-key", value: signature } }],
  };
  return { bundle, bundleJson: crypto.canonicalizeJcs(bundle), issuer };
}

/**
 * The control-plane schema and its forward-only migrations, imported from the
 * real source so the drill's database is one the service can actually open.
 */
async function loadControlPlaneSchema() {
  try {
    return await import(pathToFileURL(SCHEMA_MODULE).href);
  } catch (error) {
    throw new Error(
      `Cannot load the control-plane schema from ${SCHEMA_MODULE}: ${message(error)}; ` +
        "this Node.js must be able to run TypeScript sources (type stripping)",
    );
  }
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function parseArgs(argv) {
  const options = { db: null, json: false, help: false, startupTimeoutMs: null };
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
    let key;
    let value;
    const equalAt = argument.indexOf("=");
    if (argument === "--db" || argument.startsWith("--db=")) {
      key = "db";
      value = equalAt === -1 ? argv[index + 1] : argument.slice(equalAt + 1);
      if (equalAt === -1) {
        if (value === undefined || value.startsWith("--")) throw new Error("--db requires a value");
        index += 1;
      }
    } else if (argument === "--startup-timeout-ms" || argument.startsWith("--startup-timeout-ms=")) {
      key = "startupTimeoutMs";
      value = equalAt === -1 ? argv[index + 1] : argument.slice(equalAt + 1);
      if (equalAt === -1) {
        if (value === undefined || value.startsWith("--")) throw new Error("--startup-timeout-ms requires a value");
        index += 1;
      }
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
    if (!value.trim()) throw new Error(`--${key === "db" ? "db" : "startup-timeout-ms"} requires a non-empty value`);
    if (key === "db") {
      if (options.db !== null) throw new Error("Duplicate option: --db");
      options.db = value;
    } else {
      if (options.startupTimeoutMs !== null) throw new Error("Duplicate option: --startup-timeout-ms");
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) throw new Error("--startup-timeout-ms must be a positive integer");
      options.startupTimeoutMs = parsed;
    }
  }
  return options;
}

function quoteIdentifier(value) {
  return `"${value.replace(/"/g, '""')}"`;
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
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

function childEnv(databasePath, masterKey) {
  // NODE_NO_WARNINGS keeps the experimental node:sqlite warning out of the
  // captured output. DIRGHA_DB_PATH is managed explicitly so an operator's
  // shell cannot point the backup at a database outside the scratch data dir.
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.DIRGHA_DB_PATH;
  if (databasePath) env.DIRGHA_DB_PATH = databasePath;
  if (masterKey) env.DIRGHA_MASTER_KEY = masterKey;
  return env;
}

/**
 * Environment for the scratch control-plane process. It is a local drill, not
 * a deployment, so the deploy-time environment contract does not apply; the
 * database path and port are always the drill's own values. The master key is
 * the drill's per-run test key in seeded mode (or the caller's key in --db
 * mode) and is never printed.
 */
function serviceEnv(databasePath, port, masterKey) {
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.DIRGHA_REQUIRE_DEPLOY_ENV;
  env.DIRGHA_DB_PATH = databasePath;
  env.HOST = "127.0.0.1";
  env.PORT = String(port);
  if (masterKey) env.DIRGHA_MASTER_KEY = masterKey;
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

/**
 * Seed rows in the real schema so the restored database is one the service can
 * serve. In seeded mode the workspace key is a real Ed25519 keypair whose
 * private half is AES-256-GCM encrypted under a per-run test master key, and
 * the evidence bundle is genuinely signed by that key — so the post-restore
 * verification can be cryptographic rather than row equality. The private key
 * and master key never leave this process and never enter the summary.
 */
function seedDatabase(databasePath, DatabaseSync, migrate, options = {}) {
  const now = "2026-12-10T12:00:00.000Z";
  const crypto = options.crypto;
  if (!crypto) throw new Error("Seeded mode requires the control-plane crypto helpers");
  const masterKey = options.masterKey;
  if (typeof masterKey !== "string" || !masterKey) throw new Error("Seeded mode requires a test master key");
  const keys = crypto.generateEd25519Keypair();
  const { bundle, bundleJson, issuer } = buildSignedEvidenceBundle(
    crypto,
    keys.privateKeyPem,
    keys.publicKeyPem,
    now,
  );
  const db = new DatabaseSync(databasePath);
  try {
    migrate(db);
    db.exec("PRAGMA foreign_keys = ON");
    db.prepare(
      "INSERT INTO users (id, email, name, password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, NULL)",
    ).run("usr_drill1", "drill@example.test", "Drill owner", "drill-password-hash", now);
    db.prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)").run(
      "wsp_drill1",
      "Drill workspace",
      "drill-workspace",
      "usr_drill1",
      now,
    );
    db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)").run(
      "wsp_drill1",
      "usr_drill1",
      "owner",
      now,
    );
    db.prepare(
      "INSERT INTO workspace_keys (workspace_id, public_key_pem, private_key_ciphertext, key_fingerprint, algorithm, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      "wsp_drill1",
      keys.publicKeyPem,
      crypto.encryptSecret(keys.privateKeyPem, masterKey),
      keys.keyFingerprintSha256,
      KEY_ALGORITHM,
      now,
    );
    db.prepare(
      "INSERT INTO policies (id, workspace_id, name, starter_key, manifest_json, signed_manifest_json, status, signer_fingerprint, created_by, created_at, signed_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "pol_drill1",
      "wsp_drill1",
      "drill-policy",
      JSON.stringify({ name: "drill-policy", statements: [{ effect: "allow", action: "write" }] }),
      JSON.stringify({ name: "drill-policy", signature: "drill" }),
      "signed",
      keys.keyFingerprintSha256,
      "usr_drill1",
      now,
      now,
    );
    db.prepare(
      "INSERT INTO evidence_bundles (id, workspace_id, bundle_id, bundle_digest, receipt_count, signer_fingerprint, bundle_json, public_key_pem, verified, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
    ).run(
      "evb_drill1",
      "wsp_drill1",
      bundle.bundleId,
      sha256Hex(bundleJson),
      bundle.receipts.length,
      keys.keyFingerprintSha256,
      bundleJson,
      keys.publicKeyPem,
      "usr_drill1",
      now,
    );
    return {
      keyFingerprint: `key:sha256:${keys.keyFingerprintSha256}`,
      receiptCount: bundle.receipts.length,
      bundleId: bundle.bundleId,
      evidenceId: "evb_drill1",
      issuer,
    };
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

/** A row lookup that tolerates a staged --db with an older/partial schema. */
function tryRow(db, sql) {
  try {
    return db.prepare(sql).get();
  } catch {
    return undefined;
  }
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

async function verifyRestored({ bundleDir, restoredDir, DatabaseSync, crypto, masterKey, expectSeededKey }) {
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
  let keyRow;
  let evidenceRow;
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const integrity = db.prepare("PRAGMA integrity_check").all();
    integrityCheck = integrity.length === 1 ? String(integrity[0]?.integrity_check ?? "") : "unexpected-rows";
    schemaVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    rowCounts = tableRowCounts(db);
    keyRow = tryRow(db,
      "SELECT public_key_pem AS pem, private_key_ciphertext AS ciphertext, key_fingerprint AS fingerprint FROM workspace_keys ORDER BY workspace_id ASC LIMIT 1",
    );
    evidenceRow = tryRow(db,
      "SELECT bundle_json AS bundleJson, public_key_pem AS publicKeyPem, signer_fingerprint AS signerFingerprint FROM evidence_bundles ORDER BY id ASC LIMIT 1",
    );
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

  // Prove the restored key material is usable, not just present: decrypt the
  // ciphertext with the trusted master key and require the derived public key
  // to match the restored fingerprint. Only the fingerprint is reported.
  const key = { checked: false };
  if (!keyRow) {
    key.reason = "no workspace_keys rows in the restored database";
    if (expectSeededKey) checks.restoredKeyDecryptable = false;
  } else if (typeof masterKey !== "string" || !masterKey) {
    key.reason = "no master key configured; ciphertext not exercised";
  } else {
    try {
      const privateKeyPem = crypto.decryptSecret(String(keyRow.ciphertext), masterKey);
      const derived = crypto.fingerprintOfPublicKey(
        createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" }),
      );
      key.checked = true;
      key.fingerprint = `key:sha256:${String(keyRow.fingerprint)}`;
      key.fingerprintMatch = derived === String(keyRow.fingerprint);
      if (expectSeededKey) checks.restoredKeyDecryptable = key.fingerprintMatch;
    } catch {
      key.checked = true;
      key.fingerprint = `key:sha256:${String(keyRow.fingerprint)}`;
      key.fingerprintMatch = false;
      key.reason = "restored workspace ciphertext did not decrypt with the configured master key";
      if (expectSeededKey) checks.restoredKeyDecryptable = false;
    }
  }

  return {
    checks,
    key,
    evidence: evidenceRow
      ? {
          present: true,
          bundleJson: String(evidenceRow.bundleJson),
          publicKeyPem: String(evidenceRow.publicKeyPem),
          signerFingerprint: String(evidenceRow.signerFingerprint),
        }
      : { present: false },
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

/**
 * Put one known credential into the restored (scratch) database so the API can
 * be read back after the service starts. The workspace row and, when present,
 * the evidence row are the ones that came out of the bundle; the token only
 * makes them reachable over HTTP. The token value is never returned in the
 * summary and never printed.
 */
function prepareRestoredCredential({ databasePath, DatabaseSync, keyCheck }) {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    let workspace = db
      .prepare(
        "SELECT w.id AS id, w.name AS name FROM workspaces w JOIN evidence_bundles e ON e.workspace_id = w.id ORDER BY e.id ASC LIMIT 1",
      )
      .get();
    if (!workspace) {
      workspace = db.prepare("SELECT id, name FROM workspaces ORDER BY id ASC LIMIT 1").get();
    }
    if (!workspace) {
      return { checked: false, reason: "no workspace rows in the restored database" };
    }
    const keyRow = db
      .prepare("SELECT key_fingerprint AS fingerprint FROM workspace_keys WHERE workspace_id = ?")
      .get(workspace.id);
    const now = new Date().toISOString();
    db.prepare(
      "INSERT OR IGNORE INTO users (id, email, name, password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, NULL)",
    ).run("usr_drill_api", "drill-api@example.test", "Drill API", "drill-password-hash", now);
    db.prepare(
      "INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
    ).run(workspace.id, "usr_drill_api", "owner", now);
    const token = `drg_drill_${randomBytes(16).toString("hex")}`;
    db.prepare(
      "INSERT OR REPLACE INTO api_tokens (id, workspace_id, name, token_prefix, token_hash, role, created_by, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
    ).run("tok_drill_api", workspace.id, "backup drill", token.slice(0, 8), sha256Hex(token), "owner", "usr_drill_api", now);
    const evidence = db
      .prepare("SELECT id FROM evidence_bundles WHERE workspace_id = ? ORDER BY id ASC LIMIT 1")
      .get(workspace.id);
    return {
      checked: true,
      token,
      workspace: { id: String(workspace.id), name: String(workspace.name) },
      evidenceId: evidence ? String(evidence.id) : null,
      keyFingerprintHex: keyRow ? String(keyRow.fingerprint) : null,
      keyDecryptable: keyCheck?.checked === true ? keyCheck.fingerprintMatch === true : null,
    };
  } finally {
    db.close();
  }
}

function readDatabaseValue(databasePath, DatabaseSync, sql, ...params) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db.prepare(sql).get(...params);
    return row === undefined ? undefined : Object.values(row)[0];
  } finally {
    db.close();
  }
}

function httpGetText(port, path, { headers = {}, timeoutMs } = {}) {
  return new Promise((resolvePromise, reject) => {
    const request = httpGet(
      { host: "127.0.0.1", port, path, headers, agent: false, timeout: Math.max(1, timeoutMs) },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
          if (text.length > 1_000_000) request.destroy(new Error("response too large"));
        });
        response.on("end", () => resolvePromise({ status: response.statusCode ?? 0, text }));
      },
    );
    request.on("timeout", () => request.destroy(new Error("request timed out")));
    request.on("error", reject);
  });
}

function httpPostJson(port, path, body, { headers = {}, timeoutMs = 5_000 } = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolvePromise, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: false,
        timeout: Math.max(1, timeoutMs),
        headers: {
          ...headers,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
          if (text.length > 1_000_000) request.destroy(new Error("response too large"));
        });
        response.on("end", () => resolvePromise({ status: response.statusCode ?? 0, text }));
      },
    );
    request.on("timeout", () => request.destroy(new Error("request timed out")));
    request.on("error", reject);
    request.end(payload);
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function healthProblem(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body is not a JSON object";
  if (body.status !== "ok") return `status is ${JSON.stringify(body.status)}`;
  if (body.service !== "dirgha-control-plane") return `service is ${JSON.stringify(body.service)}`;
  if (body.checks?.database !== "ok") return `database check is ${JSON.stringify(body.checks?.database)}`;
  return null;
}

function appendBounded(captured, chunk) {
  const text = captured + String(chunk);
  return text.length > MAX_CAPTURED_BYTES ? text.slice(-MAX_CAPTURED_BYTES) : text;
}

function lastLine(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
}

function describeExit(state) {
  if (state.error) return `spawn error: ${state.error}`;
  if (state.signal) return `killed by signal ${state.signal}`;
  return `exit code ${String(state.exitCode)}`;
}

function childStateOf(child) {
  const state = { exited: false, exitCode: null, signal: null, error: null, stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => {
    state.stdout = appendBounded(state.stdout, chunk);
  });
  child.stderr?.on("data", (chunk) => {
    state.stderr = appendBounded(state.stderr, chunk);
  });
  child.on("exit", (code, signal) => {
    state.exited = true;
    state.exitCode = code;
    state.signal = signal;
  });
  child.on("error", (error) => {
    state.error = message(error);
  });
  return state;
}

async function findFreePort() {
  const server = createNetServer();
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  if (!Number.isInteger(port) || port <= 0) throw new Error("Could not allocate an ephemeral localhost port");
  return port;
}

async function pollHealth({ port, state, timeoutMs, pollIntervalMs }) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let attempts = 0;
  let lastStatus = null;
  let lastError = "no response";
  while (Date.now() <= deadline) {
    if (state.exited) {
      const stderr = lastLine(state.stderr);
      throw new Error(`control-plane server exited before becoming healthy (${describeExit(state)})${stderr ? `: ${stderr}` : ""}`);
    }
    attempts += 1;
    let response;
    try {
      response = await httpGetText(port, HEALTH_PATH, {
        timeoutMs: Math.max(250, Math.min(1_000, deadline - Date.now())),
      });
    } catch (error) {
      lastError = message(error);
      await sleep(pollIntervalMs);
      continue;
    }
    lastStatus = response.status;
    if (response.status !== 200) {
      lastError = `health endpoint returned HTTP ${response.status}`;
      await sleep(pollIntervalMs);
      continue;
    }
    const body = parseJson(response.text);
    if (body === undefined) {
      throw new Error(`health endpoint returned invalid JSON: ${response.text.slice(0, 200)}`);
    }
    const problem = healthProblem(body);
    if (problem) {
      lastError = problem;
      await sleep(pollIntervalMs);
      continue;
    }
    return { status: 200, body, attempts, elapsedMs: Date.now() - startedAt };
  }
  throw new Error(
    `control-plane server did not become healthy within ${timeoutMs}ms ` +
      `(attempts: ${attempts}, last status: ${lastStatus ?? "none"}, last error: ${lastError})`,
  );
}

async function verifyRestoredApi({ port, credential, databasePath, DatabaseSync, crypto }) {
  const headers = { authorization: `Bearer ${credential.token}`, accept: "application/json" };
  const workspaces = await httpGetText(port, "/api/v1/workspaces", { headers, timeoutMs: 5_000 });
  if (workspaces.status !== 200) throw new Error(`GET /api/v1/workspaces returned HTTP ${workspaces.status}`);
  const workspaceList = parseJson(workspaces.text)?.workspaces;
  if (!Array.isArray(workspaceList)) throw new Error("GET /api/v1/workspaces did not return a workspaces array");
  const served = workspaceList.find((item) => item?.id === credential.workspace.id);
  if (!served) {
    throw new Error(`restored workspace ${credential.workspace.id} is not served by GET /api/v1/workspaces`);
  }
  if (served.name !== credential.workspace.name) {
    throw new Error(
      `restored workspace name ${JSON.stringify(credential.workspace.name)} but the API served ${JSON.stringify(served.name)}`,
    );
  }

  const result = {
    checked: true,
    workspace: { id: String(served.id), name: String(served.name), servedByApi: true },
    evidence: { checked: false, reason: "no evidence bundle rows in the restored database" },
  };
  if (credential.evidenceId) {
    const path = `/api/v1/evidence/bundles/${encodeURIComponent(credential.evidenceId)}?workspaceId=${encodeURIComponent(credential.workspace.id)}`;
    const response = await httpGetText(port, path, { headers, timeoutMs: 5_000 });
    if (response.status !== 200) throw new Error(`GET evidence bundle returned HTTP ${response.status}`);
    const bundle = parseJson(response.text)?.bundle;
    if (!bundle || bundle.id !== credential.evidenceId) {
      throw new Error(`evidence API did not return the restored bundle ${credential.evidenceId}`);
    }
    const storedJson = readDatabaseValue(
      databasePath,
      DatabaseSync,
      "SELECT bundle_json FROM evidence_bundles WHERE id = ?",
      credential.evidenceId,
    );
    if (typeof storedJson !== "string") {
      throw new Error(`restored evidence row ${credential.evidenceId} is missing from the database`);
    }
    if (!isDeepStrictEqual(parseJson(storedJson), bundle.document)) {
      throw new Error("evidence document served by the API differs from the restored row");
    }

    // The cryptographic claim: send the restored document to the real control
    // plane verifier. It loads the workspace public key from the *restored*
    // database, so a row that merely copies bytes cannot pass; only a signature
    // made by the trusted key can.
    const verifyPath = "/api/v1/evidence/bundles/verify";
    const verification = await httpPostJson(
      port,
      verifyPath,
      { workspaceId: credential.workspace.id, bundle: bundle.document },
      { headers, timeoutMs: 5_000 },
    );
    if (verification.status !== 200) {
      throw new Error(`POST ${verifyPath} returned HTTP ${verification.status}`);
    }
    const verdict = parseJson(verification.text);
    if (!verdict || verdict.ok !== true || !Array.isArray(verdict.errors) || verdict.errors.length !== 0) {
      throw new Error(
        `restored evidence bundle did not verify: ${JSON.stringify(verdict?.errors ?? verdict)}`,
      );
    }
    if (verdict.verified !== bundle.receiptCount) {
      throw new Error(
        `restored evidence verified ${String(verdict.verified)} of ${String(bundle.receiptCount)} receipts`,
      );
    }
    const trustedKeyFingerprint = `key:sha256:${String(bundle.signerFingerprint)}`;
    if (bundle.signerFingerprint !== credential.keyFingerprintHex) {
      throw new Error(
        `restored evidence signer fingerprint ${JSON.stringify(bundle.signerFingerprint)} does not match the restored workspace key`,
      );
    }

    // Negative proof over the live restored service: a single flipped decision
    // keeps the receipt structurally valid but breaks the signature, so the
    // same endpoint must reject it. This is a scratch in-memory copy, never
    // written back to the restored database.
    const tampered = JSON.parse(JSON.stringify(bundle.document));
    if (!Array.isArray(tampered.receipts) || tampered.receipts.length === 0) {
      throw new Error("restored evidence bundle has no receipts to tamper with");
    }
    tampered.receipts[0].decision = tampered.receipts[0].decision === "DENY" ? "ALLOW" : "DENY";
    const tamperResponse = await httpPostJson(
      port,
      verifyPath,
      { workspaceId: credential.workspace.id, bundle: tampered },
      { headers, timeoutMs: 5_000 },
    );
    if (tamperResponse.status !== 200) {
      throw new Error(`tampered POST ${verifyPath} returned HTTP ${tamperResponse.status}`);
    }
    const tamperVerdict = parseJson(tamperResponse.text);
    if (!tamperVerdict || tamperVerdict.ok !== false) {
      throw new Error("tampered evidence was accepted by the verifier");
    }

    result.evidence = {
      checked: true,
      id: String(bundle.id),
      servedByApi: true,
      documentMatchesRestoredRow: true,
      cryptographicallyVerified: true,
      verification: {
        ok: true,
        verified: verdict.verified,
        receiptCount: bundle.receiptCount,
        errors: [],
      },
      trustedKeyFingerprint,
      keyCiphertextDecryptable: credential.keyDecryptable,
      tamperedEvidenceRejected: true,
      tamper: { ok: tamperVerdict.ok, errors: tamperVerdict.errors },
    };
  }
  return result;
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolvePromise(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolvePromise(true);
    };
    child.once("exit", onExit);
  });
}

/** SIGTERM, bounded wait, then SIGKILL. Never leaves an orphan behind. */
async function stopChild(child, state, timeoutMs) {
  if (state.exited || child.exitCode !== null || child.signalCode !== null) {
    return { stopped: true, forced: false, exitCode: state.exitCode, signal: state.signal };
  }
  child.kill("SIGTERM");
  let stopped = await waitForExit(child, timeoutMs);
  let forced = false;
  if (!stopped) {
    forced = true;
    child.kill("SIGKILL");
    stopped = await waitForExit(child, 2_000);
  }
  return { stopped, forced, exitCode: state.exitCode, signal: state.signal };
}

async function removeScratch(path) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true });
      return null;
    } catch (error) {
      if (attempt === 2) return message(error);
      await sleep(100);
    }
  }
  return null;
}

export async function drill(options = {}) {
  const startedAt = Date.now();
  const settings = {
    startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    shutdownTimeoutMs: options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
    serverEntry: options.serverEntry ?? SERVER_ENTRY,
    scratchRoot: options.scratchRoot ?? tmpdir(),
  };
  const marks = {
    backupMs: null,
    restoreMs: null,
    verifyMs: null,
    startupToHealthyMs: null,
    healthyAt: null,
    restoreStartedAt: null,
  };
  const sqlite = await loadSqlite();
  const crypto = await loadControlPlaneCrypto();
  // Seeded mode uses a fresh per-run master key so the seeded workspace key is
  // genuinely encrypted and usable only after restore. --db mode reuses the
  // caller's key when present; without it the ciphertext is not exercised.
  const masterKey = options.db
    ? process.env.DIRGHA_MASTER_KEY?.trim() || null
    : randomBytes(32).toString("base64");
  const summary = {
    schema: DRILL_SCHEMA,
    status: "fail",
    source: options.db ? "provided" : "seeded",
    node: process.version,
    nodeSqlite: Boolean(sqlite),
    keyCustody: {
      mode: options.db ? "caller-supplied-or-absent" : "per-run-test-master-key",
      masterKeyPresent: Boolean(masterKey),
    },
  };
  let scratch = null;
  let child = null;
  let childState = null;
  let cleanupError = null;

  try {
    if (!sqlite && !options.db) {
      summary.status = "skip";
      summary.reason =
        "node:sqlite is unavailable in this Node build, so no database can be seeded or verified; pass --db <path> to stage an existing database";
      return summary;
    }

    scratch = mkdtempSync(join(settings.scratchRoot, "dirgha-backup-drill-"));
    const dataDir = join(scratch, "data");
    const bundleDir = join(scratch, "bundle");
    const restoredDir = join(scratch, "restored");
    mkdirSync(dataDir, { recursive: true });

    let databasePath = null;
    let seeded = null;
    if (options.db) {
      const staged = stageDatabase(options.db, dataDir);
      databasePath = staged.databasePath;
      summary.staged = { database: basename(databasePath), sidecars: staged.sidecars };
    } else {
      const schema = await loadControlPlaneSchema();
      databasePath = join(dataDir, "dirgha.db");
      seeded = seedDatabase(databasePath, sqlite.DatabaseSync, schema.migrate, { crypto, masterKey });
      summary.seeded = {
        workspaceKeyFingerprint: seeded.keyFingerprint,
        evidenceBundleId: seeded.bundleId,
        receiptCount: seeded.receiptCount,
        signedEvidence: true,
      };
    }
    const env = childEnv(options.db ? databasePath : null, masterKey);

    const backupStartedAt = Date.now();
    const backup = runChild(BACKUP_SCRIPT, ["--data-dir", dataDir, "--out", bundleDir], env);
    marks.backupMs = Date.now() - backupStartedAt;
    if (backup.status !== 0) {
      summary.stage = "backup";
      summary.error = childFailure("backup-control-plane.mjs", backup);
      summary.stdout = backup.stdout.trim();
      summary.stderr = backup.stderr.trim();
      return summary;
    }

    marks.restoreStartedAt = Date.now();
    const restore = runChild(RESTORE_SCRIPT, ["--bundle", bundleDir, "--target-dir", restoredDir], env);
    marks.restoreMs = Date.now() - marks.restoreStartedAt;
    if (restore.status !== 0) {
      summary.stage = "restore";
      summary.error = childFailure("restore-control-plane.mjs", restore);
      summary.stdout = restore.stdout.trim();
      summary.stderr = restore.stderr.trim();
      return summary;
    }

    const verifyStartedAt = Date.now();
    const verified = await verifyRestored({
      bundleDir,
      restoredDir,
      DatabaseSync: sqlite.DatabaseSync,
      crypto,
      masterKey,
      expectSeededKey: !options.db,
    });
    marks.verifyMs = Date.now() - verifyStartedAt;
    summary.checks = {
      backupExitCode: backup.status,
      restoreExitCode: restore.status,
      ...verified.checks,
    };
    summary.bundle = verified.bundle;
    summary.restored = verified.restored;
    summary.restoredKey = verified.key;
    summary.restoredEvidence = {
      present: verified.evidence.present,
      signed: verified.evidence.present ? true : false,
      signerFingerprint: verified.evidence.present
        ? `key:sha256:${verified.evidence.signerFingerprint}`
        : null,
    };

    const failed = Object.entries(verified.checks).filter(([, value]) => value !== true && value !== "ok");
    if (failed.length > 0) {
      summary.stage = "verify";
      summary.error = `Post-restore verification failed: ${failed
        .map(([name, value]) => `${name}=${String(value)}`)
        .join(", ")}`;
      return summary;
    }

    // ── Start the restored service ─────────────────────────────────────────
    const port = await findFreePort();
    const spawnStartedAt = Date.now();
    child = spawn(process.execPath, [settings.serverEntry], {
      cwd: REPO_ROOT,
      env: serviceEnv(join(restoredDir, verified.bundle.database), port, masterKey),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    childState = childStateOf(child);
    summary.service = { started: true, healthy: false, port, healthPath: HEALTH_PATH, pid: child.pid };

    let health;
    try {
      health = await pollHealth({
        port,
        state: childState,
        timeoutMs: settings.startupTimeoutMs,
        pollIntervalMs: settings.pollIntervalMs,
      });
    } catch (error) {
      summary.stage = "health";
      summary.error = message(error);
      return summary;
    }
    marks.startupToHealthyMs = Date.now() - spawnStartedAt;
    marks.healthyAt = Date.now();
    summary.service = {
      ...summary.service,
      healthy: true,
      healthStatus: health.status,
      health: {
        status: health.body.status,
        service: health.body.service,
        version: health.body.version,
        checks: health.body.checks,
      },
      startupToHealthyMs: marks.startupToHealthyMs,
      attempts: health.attempts,
    };

    // ── Read restored state back through the API ──────────────────────────
    try {
      const credential = prepareRestoredCredential({
        databasePath: join(restoredDir, verified.bundle.database),
        DatabaseSync: sqlite.DatabaseSync,
        keyCheck: verified.key,
      });
      summary.restoredState = credential.checked
        ? await verifyRestoredApi({
            port,
            credential,
            databasePath: join(restoredDir, verified.bundle.database),
            DatabaseSync: sqlite.DatabaseSync,
            crypto,
          })
        : { checked: false, reason: credential.reason };
    } catch (error) {
      summary.stage = "api-state";
      summary.error = message(error);
      return summary;
    }

    summary.status = "pass";
    return summary;
  } catch (error) {
    summary.stage = "setup";
    summary.error = message(error);
    return summary;
  } finally {
    // Always stop the scratch service before removing its scratch directory.
    if (child) {
      const stopped = await stopChild(child, childState, settings.shutdownTimeoutMs);
      summary.service = {
        ...(summary.service ?? {}),
        stopped: stopped.stopped,
        forced: stopped.forced,
        exitCode: stopped.exitCode,
        signal: stopped.signal,
      };
      if (!stopped.stopped) cleanupError = "control-plane server did not exit after SIGTERM/SIGKILL";
    }
    if (scratch) {
      const scratchError = await removeScratch(scratch);
      summary.scratch = scratchError ? { cleaned: false, error: scratchError } : { cleaned: true };
      if (scratchError) cleanupError = cleanupError ? `${cleanupError}; ${scratchError}` : scratchError;
    }
    summary.durations = {
      backupMs: marks.backupMs,
      restoreMs: marks.restoreMs,
      verifyMs: marks.verifyMs,
      startupToHealthyMs: marks.startupToHealthyMs,
      totalMs: Date.now() - startedAt,
    };
    summary.durationMs = summary.durations.totalMs;
    if (marks.healthyAt !== null && marks.restoreStartedAt !== null) {
      summary.rtoMs = marks.healthyAt - marks.restoreStartedAt;
    }
    if (cleanupError) {
      summary.cleanup = { ok: false, error: cleanupError };
      if (summary.status === "pass") {
        summary.status = "fail";
        summary.stage = "cleanup";
        summary.error = `Cleanup failed: ${cleanupError}`;
      }
    } else if (scratch) {
      summary.cleanup = { ok: true };
    }
  }
}

function formatMs(value) {
  return value === null || value === undefined ? "n/a" : `${value}ms`;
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
      const last = lastLine(summary.stderr);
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
    if (summary.service?.healthy) {
      console.log(
        `service: health ${summary.service.healthStatus} (database ${summary.service.health.checks.database}) ` +
          `on 127.0.0.1:${summary.service.port} after ${formatMs(summary.service.startupToHealthyMs)}`,
      );
    }
    if (summary.restoredState?.checked) {
      console.log(
        `restored-state: workspace ${summary.restoredState.workspace.id} ` +
          `${JSON.stringify(summary.restoredState.workspace.name)} served by GET /api/v1/workspaces`,
      );
      console.log(
        summary.restoredState.evidence.checked
          ? `restored-state: evidence ${summary.restoredState.evidence.id} verified cryptographically ` +
              `(${summary.restoredState.evidence.verification.verified}/${summary.restoredState.evidence.verification.receiptCount} receipts, ` +
              `${summary.restoredState.evidence.trustedKeyFingerprint}); tampered copy rejected=` +
              `${summary.restoredState.evidence.tamperedEvidenceRejected}`
          : `restored-state: evidence not exercised (${summary.restoredState.evidence.reason})`,
      );
    } else if (summary.restoredState) {
      console.log(`restored-state: not exercised (${summary.restoredState.reason})`);
    }
  }
  if (summary.scratch && !summary.scratch.cleaned) {
    console.log(`scratch: cleanup failed: ${summary.scratch.error}`);
  }
  if (summary.durations) {
    console.log(
      `durations: backup=${formatMs(summary.durations.backupMs)} restore=${formatMs(summary.durations.restoreMs)} ` +
        `startup-to-healthy=${formatMs(summary.durations.startupToHealthyMs)} total=${formatMs(summary.durations.totalMs)} ` +
        `rto=${formatMs(summary.rtoMs)}`,
    );
  } else {
    console.log(`duration: ${summary.durationMs}ms`);
  }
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
