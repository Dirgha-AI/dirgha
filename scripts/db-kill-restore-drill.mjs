#!/usr/bin/env node
/**
 * db-kill-restore-drill.mjs — real-database kill and restore drill (RTO/RPO).
 *
 * Measures what actually happens when the single host dies between backups:
 *
 *   1. seeds a real control-plane SQLite database (real schema, real Ed25519
 *      workspace key, signed evidence bundle, API token, and --rows synthetic
 *      trace rows so the database has realistic size);
 *   2. starts the real control-plane server against it and waits for health;
 *   3. writes acknowledged records through the HTTP API (pre-backup);
 *   4. takes a real backup bundle with scripts/backup-control-plane.mjs while
 *      the server is running (VACUUM INTO snapshot);
 *   5. writes more acknowledged records through the API (post-backup) — these
 *      are the writes a host loss before the next backup would lose;
 *   6. kills the server with SIGKILL and moves the live data directory away
 *      (the host volume is gone);
 *   7. restores the bundle into a fresh directory with
 *      scripts/restore-control-plane.mjs, starts the real server against the
 *      restored database and waits for health;
 *   8. verifies integrity, schema version, row counts, checksum and that the
 *      API serves every pre-backup record and none of the post-backup ones.
 *
 * Measured numbers:
 *   rtoMs                 kill -> restored service healthy
 *   restoreToHealthyMs    restore start -> restored service healthy
 *   rpoWindowMs           newest record in the backup -> kill (data-loss window)
 *   rpoSinceBackupMs      backup completed -> kill
 *   lostAcknowledgedWrites  acknowledged post-backup writes absent after restore
 *
 * Usage:
 *   node scripts/db-kill-restore-drill.mjs [--rows 20000] [--row-bytes 512]
 *                                          [--pre-writes 5] [--post-writes 10]
 *                                          [--startup-timeout-ms 30000]
 *                                          [--out <file>] [--json] [--keep] [--help]
 *
 * Exit codes: 0 pass, 1 drill failure, 2 usage error. Apache-2.0.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as cryptoSign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get as httpGet, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const DRILL_SCHEMA = "dirgha.db-kill-restore-drill/v1";

const BACKUP_SCHEMA = "dirgha.control-plane-backup.v1";
const RECEIPT_SCHEMA = "dirgha.decision-receipt/1";
const EVIDENCE_BUNDLE_SCHEMA = "dirgha.evidence-bundle/1";
const KEY_ALGORITHM = "Ed25519/AES-256-GCM";
const HEALTH_PATH = "/api/v1/health";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const BACKUP_SCRIPT = join(HERE, "backup-control-plane.mjs");
const RESTORE_SCRIPT = join(HERE, "restore-control-plane.mjs");
const SERVER_ENTRY = join(REPO_ROOT, "packages", "control-plane", "src", "server.ts");
const SCHEMA_MODULE = join(REPO_ROOT, "packages", "control-plane", "src", "db", "schema.ts");
const CRYPTO_MODULE = join(REPO_ROOT, "packages", "control-plane", "src", "lib", "crypto.ts");

const DEFAULTS = Object.freeze({
  rows: 20000,
  rowBytes: 512,
  preWrites: 5,
  postWrites: 10,
  startupTimeoutMs: 30000,
  pollIntervalMs: 50,
  shutdownTimeoutMs: 5000,
  childTimeoutMs: 300000,
});

const USAGE = `Usage:
  node scripts/db-kill-restore-drill.mjs [--rows 20000] [--row-bytes 512]
                                         [--pre-writes 5] [--post-writes 10]
                                         [--startup-timeout-ms 30000]
                                         [--out <file>] [--json] [--keep] [--help]

Seeds a real control-plane database, starts the real server, takes a backup,
writes acknowledged records after the backup, kills the server with SIGKILL,
moves the live data directory away, restores the bundle into a fresh
directory, starts the server again and verifies the restored data. Prints
measured RTO and RPO numbers.

Exit codes: 0 pass, 1 drill failure, 2 usage error.`;

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseArgs(argv) {
  const options = { ...DEFAULTS, out: null, json: false, keep: false, help: false };
  const numeric = new Map([
    ["--rows", "rows"],
    ["--row-bytes", "rowBytes"],
    ["--pre-writes", "preWrites"],
    ["--post-writes", "postWrites"],
    ["--startup-timeout-ms", "startupTimeoutMs"],
  ]);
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
    if (argument === "--keep") {
      options.keep = true;
      continue;
    }
    const equalAt = argument.indexOf("=");
    const flag = equalAt === -1 ? argument : argument.slice(0, equalAt);
    const inlineValue = equalAt === -1 ? undefined : argument.slice(equalAt + 1);
    if (flag === "--out") {
      const value = inlineValue ?? argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--out requires a value");
      if (inlineValue === undefined) index += 1;
      options.out = value;
      continue;
    }
    if (numeric.has(flag)) {
      const value = inlineValue ?? argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      if (inlineValue === undefined) index += 1;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${flag} must be a non-negative integer`);
      options[numeric.get(flag)] = parsed;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  if (options.rows < 1) throw new Error("--rows must be at least 1");
  if (options.rowBytes < 16) throw new Error("--row-bytes must be at least 16");
  if (options.startupTimeoutMs < 1000) throw new Error("--startup-timeout-ms must be at least 1000");
  return options;
}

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

function buildSignedEvidenceBundle(crypto, privateKeyPem, publicKeyPem, now) {
  const issuer = `key:sha256:${crypto.fingerprintOfPublicKey(publicKeyPem)}`;
  const unsigned = {
    schema: RECEIPT_SCHEMA,
    actionId: "action-kill-drill-1",
    actionDigest: `sha256:${sha256Hex("kill-drill-action-bytes")}`,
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
    bundleId: "bundle-kill-drill-1",
    createdAt: now,
    scope: null,
    limitations: [],
    receipts: [{ ...unsigned, signature: { alg: "Ed25519", kid: "drill-signing-key", value: signature } }],
  };
  return { bundle, bundleJson: crypto.canonicalizeJcs(bundle), issuer };
}

function seedDatabase(databasePath, DatabaseSync, migrate, { crypto, masterKey, rows, rowBytes }) {
  const now = "2026-12-10T12:00:00.000Z";
  const keys = crypto.generateEd25519Keypair();
  const { bundle, bundleJson, issuer } = buildSignedEvidenceBundle(crypto, keys.privateKeyPem, keys.publicKeyPem, now);
  const token = `drg_kill_${randomBytes(16).toString("hex")}`;
  const db = new DatabaseSync(databasePath);
  try {
    migrate(db);
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA synchronous = NORMAL");
    db.prepare(
      "INSERT INTO users (id, email, name, password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, NULL)",
    ).run("usr_kill1", "kill-drill@example.test", "Kill drill owner", "drill-password-hash", now);
    db.prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)").run(
      "wsp_kill1",
      "Kill drill workspace",
      "kill-drill-workspace",
      "usr_kill1",
      now,
    );
    db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)").run(
      "wsp_kill1",
      "usr_kill1",
      "owner",
      now,
    );
    db.prepare(
      "INSERT INTO workspace_keys (workspace_id, public_key_pem, private_key_ciphertext, key_fingerprint, algorithm, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      "wsp_kill1",
      keys.publicKeyPem,
      crypto.encryptSecret(keys.privateKeyPem, masterKey),
      keys.keyFingerprintSha256,
      KEY_ALGORITHM,
      now,
    );
    db.prepare(
      "INSERT INTO policies (id, workspace_id, name, starter_key, manifest_json, signed_manifest_json, status, signer_fingerprint, created_by, created_at, signed_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "pol_kill1",
      "wsp_kill1",
      "kill-drill-policy",
      JSON.stringify({ name: "kill-drill-policy", statements: [{ effect: "allow", action: "write" }] }),
      JSON.stringify({ name: "kill-drill-policy", signature: "drill" }),
      "signed",
      keys.keyFingerprintSha256,
      "usr_kill1",
      now,
      now,
    );
    db.prepare(
      "INSERT INTO evidence_bundles (id, workspace_id, bundle_id, bundle_digest, receipt_count, signer_fingerprint, bundle_json, public_key_pem, verified, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
    ).run(
      "evb_kill1",
      "wsp_kill1",
      bundle.bundleId,
      sha256Hex(bundleJson),
      bundle.receipts.length,
      keys.keyFingerprintSha256,
      bundleJson,
      keys.publicKeyPem,
      "usr_kill1",
      now,
    );
    db.prepare(
      "INSERT INTO api_tokens (id, workspace_id, name, token_prefix, token_hash, role, created_by, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
    ).run("tok_kill1", "wsp_kill1", "kill drill", token.slice(0, 8), sha256Hex(token), "owner", "usr_kill1", now);

    const padLength = Math.max(8, rowBytes - 12);
    const pad = "x".repeat(padLength);
    const payload = `{"pad":"${pad}"}`;
    const insertTrace = db.prepare(
      "INSERT INTO traces (id, workspace_id, source, trace_id, entry_count, chain_head, signer_fingerprint, bundle_json, public_key_pem, valid, verification_reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)",
    );
    db.exec("BEGIN");
    for (let index = 0; index < rows; index += 1) {
      insertTrace.run(
        `trc_seed_${index}`,
        "wsp_kill1",
        "kill-drill",
        `trace_${index}`,
        index + 1,
        sha256Hex(`chain-${index}`),
        keys.keyFingerprintSha256,
        payload,
        keys.publicKeyPem,
        "usr_kill1",
        now,
      );
    }
    db.exec("COMMIT");
    return {
      workspaceId: "wsp_kill1",
      token,
      keyFingerprint: `key:sha256:${keys.keyFingerprintSha256}`,
      issuer,
      rowsSeeded: rows,
    };
  } finally {
    db.close();
  }
}

function childEnv(databasePath, masterKey) {
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.DIRGHA_DB_PATH;
  if (databasePath) env.DIRGHA_DB_PATH = databasePath;
  if (masterKey) env.DIRGHA_MASTER_KEY = masterKey;
  return env;
}

function serviceEnv(databasePath, port, masterKey) {
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.DIRGHA_REQUIRE_DEPLOY_ENV;
  env.DIRGHA_DB_PATH = databasePath;
  env.HOST = "127.0.0.1";
  env.PORT = String(port);
  if (masterKey) env.DIRGHA_MASTER_KEY = masterKey;
  return env;
}

function runChild(script, args, env, timeoutMs) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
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

function childFailure(label, result) {
  const detail = result.error ?? (result.signal ? `killed by signal ${result.signal}` : `exit code ${result.status}`);
  const stderr = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  return `${label} failed (${detail})${stderr ? `: ${stderr}` : ""}`;
}

function childStateOf(child) {
  const state = { exited: false, exitCode: null, signal: null, error: null, stdout: "", stderr: "" };
  const append = (current, chunk) => {
    const text = current + String(chunk);
    return text.length > 64 * 1024 ? text.slice(-64 * 1024) : text;
  };
  child.stdout?.on("data", (chunk) => {
    state.stdout = append(state.stdout, chunk);
  });
  child.stderr?.on("data", (chunk) => {
    state.stderr = append(state.stderr, chunk);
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

function httpGetText(port, path, { headers = {}, timeoutMs = 5000 } = {}) {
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

function httpRequestJson(port, method, path, { token, body = null, timeoutMs = 10000 } = {}) {
  const payload = body === null ? null : JSON.stringify(body);
  const headers = { accept: "application/json", authorization: `Bearer ${token}` };
  if (payload !== null) {
    headers["content-type"] = "application/json";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolvePromise, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path, method, agent: false, timeout: Math.max(1, timeoutMs), headers },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
          if (text.length > 2_000_000) request.destroy(new Error("response too large"));
        });
        response.on("end", () => {
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolvePromise({ status: response.statusCode ?? 0, text, json });
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("request timed out")));
    request.on("error", reject);
    if (payload !== null) request.write(payload);
    request.end();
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

async function pollHealth({ port, state, timeoutMs, pollIntervalMs }) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let attempts = 0;
  let lastError = "no response";
  while (Date.now() <= deadline) {
    if (state.exited) {
      throw new Error(`control-plane server exited before becoming healthy (${state.signal ?? state.exitCode})`);
    }
    attempts += 1;
    let response;
    try {
      response = await httpGetText(port, HEALTH_PATH, { timeoutMs: Math.max(250, Math.min(1000, deadline - Date.now())) });
    } catch (error) {
      lastError = message(error);
      await sleep(pollIntervalMs);
      continue;
    }
    if (response.status !== 200) {
      lastError = `health endpoint returned HTTP ${response.status}`;
      await sleep(pollIntervalMs);
      continue;
    }
    const body = parseJson(response.text);
    if (body === undefined) throw new Error(`health endpoint returned invalid JSON: ${response.text.slice(0, 200)}`);
    const problem = healthProblem(body);
    if (problem) {
      lastError = problem;
      await sleep(pollIntervalMs);
      continue;
    }
    return { status: 200, body, attempts, elapsedMs: Date.now() - startedAt };
  }
  throw new Error(`control-plane server did not become healthy within ${timeoutMs}ms (last error: ${lastError})`);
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
    stopped = await waitForExit(child, 2000);
  }
  return { stopped, forced, exitCode: state.exitCode, signal: state.signal };
}

function directoryBytes(path) {
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) total += directoryBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

function tableRowCounts(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String(row.name))
    .sort();
  const counts = {};
  for (const table of tables) {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM "${table.replace(/"/g, '""')}"`).get();
    counts[table] = Number(row?.total ?? 0);
  }
  return counts;
}

async function sha256File(path) {
  const { createReadStream } = await import("node:fs");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Run the kill/restore drill. Returns the summary object; never throws for a
 * drill failure (the summary carries status "fail" and the failing stage).
 */
export async function drill(options = {}) {
  const startedAt = Date.now();
  const settings = { ...DEFAULTS, ...options };
  const serverEntry = options.serverEntry ?? SERVER_ENTRY;
  const summary = {
    schema: DRILL_SCHEMA,
    status: "fail",
    generatedAt: new Date(startedAt).toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      cpuCount: (await import("node:os")).cpus().length,
      totalMemMiB: Math.round((await import("node:os")).totalmem() / 1048576),
      node: process.version,
    },
    settings: {
      rows: settings.rows,
      rowBytes: settings.rowBytes,
      preWrites: settings.preWrites,
      postWrites: settings.postWrites,
    },
    database: null,
    measurements: {},
    writes: { preBackup: 0, postBackup: 0, preserved: 0, lost: 0 },
    checks: {},
  };
  const sqlite = await loadSqlite();
  if (!sqlite) {
    summary.status = "skip";
    summary.reason = "node:sqlite is unavailable in this Node build; no database can be seeded or verified";
    return summary;
  }
  const crypto = await loadControlPlaneCrypto();
  const schema = await loadControlPlaneSchema();
  const masterKey = randomBytes(32).toString("base64");
  const scratch = mkdtempSync(join(settings.scratchRoot ?? tmpdir(), "dirgha-kill-drill-"));
  const liveDir = join(scratch, "live");
  const bundleDir = join(scratch, "bundle");
  const restoredDir = join(scratch, "restored");
  const lostDir = join(scratch, "lost");
  mkdirSync(liveDir, { recursive: true });
  const databasePath = join(liveDir, "dirgha.db");
  let child = null;
  let childState = null;
  let restoredChild = null;
  let restoredState = null;
  let stage = "seed";

  try {
    const seedStartedAt = Date.now();
    const seeded = seedDatabase(databasePath, sqlite.DatabaseSync, schema.migrate, {
      crypto,
      masterKey,
      rows: settings.rows,
      rowBytes: settings.rowBytes,
    });
    summary.measurements.seedMs = Date.now() - seedStartedAt;
    summary.database = {
      rowsSeeded: seeded.rowsSeeded,
      rowBytes: settings.rowBytes,
      dbBytes: statSync(databasePath).size,
    };

    stage = "start-initial";
    const port1 = await findFreePort();
    const initialStartAt = Date.now();
    child = spawn(process.execPath, [serverEntry], {
      cwd: REPO_ROOT,
      env: serviceEnv(databasePath, port1, masterKey),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    childState = childStateOf(child);
    await pollHealth({ port: port1, state: childState, timeoutMs: settings.startupTimeoutMs, pollIntervalMs: settings.pollIntervalMs });
    summary.measurements.initialStartupToHealthyMs = Date.now() - initialStartAt;

    stage = "pre-backup-writes";
    const preBackup = [];
    for (let index = 0; index < settings.preWrites; index += 1) {
      const title = `pre-backup-${index + 1}`;
      const response = await httpRequestJson(port1, "POST", `/api/v1/workspaces/${seeded.workspaceId}/issues`, {
        token: seeded.token,
        body: { title, status: "todo", priority: "medium" },
      });
      if (response.status !== 201 || !response.json?.issue?.id) {
        throw new Error(`pre-backup write ${title} returned HTTP ${response.status}: ${response.text.slice(0, 200)}`);
      }
      preBackup.push({ id: String(response.json.issue.id), title, ackedAt: Date.now() });
    }
    const lastPreBackupAckAt = preBackup.at(-1)?.ackedAt ?? Date.now();
    summary.writes.preBackup = preBackup.length;

    stage = "backup";
    const backupStartedAt = Date.now();
    const backup = runChild(
      BACKUP_SCRIPT,
      ["--data-dir", liveDir, "--out", bundleDir],
      childEnv(null, masterKey),
      settings.childTimeoutMs,
    );
    const backupCompletedAt = Date.now();
    summary.measurements.backupMs = backupCompletedAt - backupStartedAt;
    summary.checks.backupExitZero = backup.status === 0;
    if (backup.status !== 0) throw new Error(childFailure("backup-control-plane.mjs", backup));
    const manifest = JSON.parse(readFileSync(join(bundleDir, "manifest.json"), "utf8"));
    if (manifest?.schema !== BACKUP_SCHEMA) throw new Error(`unexpected backup manifest schema: ${String(manifest?.schema)}`);
    summary.database.bundleBytes = directoryBytes(bundleDir);
    summary.database.schemaVersion = manifest.database?.schemaVersion ?? null;
    summary.database.sha256 = manifest.database?.sha256 ?? null;

    stage = "post-backup-writes";
    const postBackup = [];
    for (let index = 0; index < settings.postWrites; index += 1) {
      const title = `post-backup-${index + 1}`;
      const response = await httpRequestJson(port1, "POST", `/api/v1/workspaces/${seeded.workspaceId}/issues`, {
        token: seeded.token,
        body: { title, status: "todo", priority: "medium" },
      });
      if (response.status !== 201 || !response.json?.issue?.id) {
        throw new Error(`post-backup write ${title} returned HTTP ${response.status}: ${response.text.slice(0, 200)}`);
      }
      postBackup.push({ id: String(response.json.issue.id), title, ackedAt: Date.now() });
    }
    const firstPostBackupAckAt = postBackup[0]?.ackedAt ?? null;
    const lastPostBackupAckAt = postBackup.at(-1)?.ackedAt ?? null;
    summary.writes.postBackup = postBackup.length;

    await sleep(150);

    stage = "kill";
    const killAt = Date.now();
    child.kill("SIGKILL");
    const exited = await waitForExit(child, 5000);
    if (!exited) throw new Error("control-plane server did not exit after SIGKILL");
    summary.checks.killedBySigkill = childState.signal === "SIGKILL";
    renameSync(liveDir, lostDir);
    const hostLossAt = Date.now();
    summary.measurements.killToHostLossMs = hostLossAt - killAt;

    stage = "restore";
    const restoreStartedAt = Date.now();
    const restore = runChild(
      RESTORE_SCRIPT,
      ["--bundle", bundleDir, "--target-dir", restoredDir],
      childEnv(null, masterKey),
      settings.childTimeoutMs,
    );
    const restoreCompletedAt = Date.now();
    summary.measurements.restoreMs = restoreCompletedAt - restoreStartedAt;
    summary.checks.restoreExitZero = restore.status === 0;
    if (restore.status !== 0) throw new Error(childFailure("restore-control-plane.mjs", restore));

    stage = "verify-restored-file";
    const restoredDatabasePath = join(restoredDir, "dirgha.db");
    const db = new sqlite.DatabaseSync(restoredDatabasePath, { readOnly: true });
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
    const restoredSha = await sha256File(restoredDatabasePath);
    summary.checks.integrityCheck = integrityCheck === "ok";
    summary.checks.schemaVersionMatch = schemaVersion === manifest.database?.schemaVersion;
    summary.checks.rowCountsMatch = isDeepStrictEqual(rowCounts, manifest.database?.rowCounts);
    summary.checks.checksumMatch = restoredSha === manifest.database?.sha256;

    stage = "start-restored";
    const port2 = await findFreePort();
    const restoredStartAt = Date.now();
    restoredChild = spawn(process.execPath, [serverEntry], {
      cwd: REPO_ROOT,
      env: serviceEnv(restoredDatabasePath, port2, masterKey),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    restoredState = childStateOf(restoredChild);
    await pollHealth({
      port: port2,
      state: restoredState,
      timeoutMs: settings.startupTimeoutMs,
      pollIntervalMs: settings.pollIntervalMs,
    });
    const restoredHealthyAt = Date.now();
    summary.measurements.restoredStartupToHealthyMs = restoredHealthyAt - restoredStartAt;
    summary.measurements.rtoMs = restoredHealthyAt - killAt;
    summary.measurements.restoreToHealthyMs = restoredHealthyAt - restoreStartedAt;
    summary.measurements.rpoWindowMs = killAt - lastPreBackupAckAt;
    summary.measurements.rpoSinceBackupMs = killAt - backupCompletedAt;
    summary.measurements.lostAcknowledgedWriteWindowMs =
      firstPostBackupAckAt !== null && lastPostBackupAckAt !== null ? lastPostBackupAckAt - firstPostBackupAckAt : 0;

    stage = "verify-api";
    const listResponse = await httpRequestJson(port2, "GET", `/api/v1/workspaces/${seeded.workspaceId}/issues`, {
      token: seeded.token,
    });
    if (listResponse.status !== 200 || !Array.isArray(listResponse.json?.issues)) {
      throw new Error(`GET issues after restore returned HTTP ${listResponse.status}: ${listResponse.text.slice(0, 200)}`);
    }
    const restoredIds = new Set(listResponse.json.issues.map((issue) => String(issue.id)));
    const preserved = preBackup.filter((write) => restoredIds.has(write.id)).length;
    const lost = postBackup.filter((write) => !restoredIds.has(write.id)).length;
    const postBackupSurvived = postBackup.filter((write) => restoredIds.has(write.id)).length;
    summary.writes.preserved = preserved;
    summary.writes.lost = lost;
    summary.checks.preBackupWritesPreserved = preserved === preBackup.length;
    summary.checks.postBackupWritesLost = lost === postBackup.length && postBackupSurvived === 0;
    summary.checks.restoredApiServesPreBackup = preserved === preBackup.length;

    summary.measurements.totalMs = Date.now() - startedAt;
    summary.checks.rtoMeasured = summary.measurements.rtoMs > 0;
    summary.checks.rpoMeasured = summary.measurements.rpoWindowMs >= 0;

    summary.status = Object.values(summary.checks).every(Boolean) ? "pass" : "fail";
    if (summary.status === "fail") {
      summary.failedChecks = Object.entries(summary.checks)
        .filter(([, value]) => !value)
        .map(([key]) => key);
    }
    return summary;
  } catch (error) {
    summary.stage = stage;
    summary.error = message(error);
    return summary;
  } finally {
    if (restoredChild && restoredState) await stopChild(restoredChild, restoredState, settings.shutdownTimeoutMs);
    if (child && childState) await stopChild(child, childState, settings.shutdownTimeoutMs);
    if (settings.keep) {
      summary.scratch = { kept: true, path: scratch };
    } else {
      try {
        rmSync(scratch, { recursive: true, force: true });
        summary.scratch = { kept: false, cleaned: true };
      } catch (error) {
        summary.scratch = { kept: false, cleaned: false, error: message(error) };
      }
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`db-kill-restore-drill: ${error.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const summary = await drill(options);
  if (options.out) {
    mkdirSync(dirname(resolve(options.out)), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    const m = summary.measurements;
    process.stdout.write(
      `db-kill-restore-drill: ${summary.status.toUpperCase()}` +
        (summary.status === "pass"
          ? ` — RTO ${m.rtoMs} ms (kill -> healthy), RPO window ${m.rpoWindowMs} ms, ` +
            `lost acknowledged writes ${summary.writes.lost}/${summary.writes.postBackup}, ` +
            `preserved ${summary.writes.preserved}/${summary.writes.preBackup}, ` +
            `restore ${m.restoreMs} ms, db ${summary.database?.dbBytes} bytes`
          : ` — stage ${summary.stage ?? "?"}: ${summary.error ?? summary.failedChecks?.join(", ")}`) +
        "\n",
    );
  }
  return summary.status === "pass" ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
