#!/usr/bin/env node
/**
 * Consistent, checksummed backup of a self-hosted control plane.
 *
 * SQLite's own VACUUM INTO is the consistency boundary: the live .sqlite file
 * and its WAL are never copied. The bundle contains a normal SQLite snapshot,
 * redacted configuration metadata, a manifest and SHA256SUMS. The master key
 * is never read into the bundle or printed; only its presence is recorded.
 *
 * Usage:
 *   node scripts/backup-control-plane.mjs --data-dir <dir> --out <new-bundle-dir>
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const BACKUP_SCHEMA = "dirgha.control-plane-backup.v1";
export const CONFIG_SCHEMA = "dirgha.control-plane.config-metadata.v1";
export const MANIFEST_NAME = "manifest.json";
export const CONFIG_NAME = "config.metadata.json";
export const CHECKSUMS_NAME = "SHA256SUMS";

const DATABASE_CANDIDATES = ["dirgha.db", "control-plane.sqlite"];
const REQUIRED_TABLES = ["users", "workspaces", "policies", "workspace_keys", "evidence_bundles"];

const SAFE_VALUE_ENV = [
  "NODE_ENV",
  "HOST",
  "PORT",
  "DIRGHA_REQUIRE_DEPLOY_ENV",
  "CORS_ORIGIN",
  "DIRGHA_SESSION_TTL_HOURS",
  "DIRGHA_APPROVAL_TTL_SECONDS",
  "DIRGHA_SECURE_COOKIES",
  "DIRGHA_SELF_HOSTED_SEAT_LIMIT",
  "STATIC_DIR",
  "DIRGHA_CLI_ROOT",
  "DIRGHA_CP_DEBUG",
  "GITHUB_CLIENT_ID",
  "GOOGLE_CLIENT_ID",
  "OAUTH_REDIRECT_BASE",
  "OAUTH_SUCCESS_PATH",
  "OAUTH_STATE_TTL_SECONDS",
  "GITHUB_OAUTH_AUTHORIZE_URL",
  "GITHUB_OAUTH_TOKEN_URL",
  "GITHUB_API_BASE",
  "GOOGLE_OAUTH_AUTHORIZE_URL",
  "GOOGLE_OAUTH_TOKEN_URL",
  "GOOGLE_API_BASE",
  "OIDC_ISSUER_URL",
  "OIDC_DISCOVERY_URL",
  "OIDC_CLIENT_ID",
  "OIDC_REDIRECT_URI",
  "OIDC_SCOPES",
  "OIDC_GROUP_CLAIM",
  "OIDC_DEFAULT_ROLE",
  "OIDC_WORKSPACE",
  "OIDC_EMAIL_VERIFIED_CLAIM",
  "OIDC_DISCOVERY_TTL_SECONDS",
  "RESEND_API_BASE",
  "RESEND_FROM",
  "CONTACT_WEBHOOK_TIMEOUT_MS",
  "OLLAMA_BASE_URL",
  "LLAMA_SERVER_BASE_URLS",
  "VLLM_BASE_URL",
  "LOCAL_MODEL_PROBE_TIMEOUT_MS",
  "OPENROUTER_DEFAULT_MODEL",
  "OPENROUTER_FALLBACK_MODEL",
  "OPENCODE_BASE_URL",
  "RAZORPAY_KEY_ID",
  "RAZORPAY_PLAN_TEAM_MONTHLY",
  "BILLING_PUBLIC_URL",
  "DIRGHA_BILLING_MOCK",
  "DIRGHA_BILLING_MOCK_PUBLIC_URL",
  "DIRGHA_BILLING_RECONCILIATION_ENABLED",
  "DIRGHA_BILLING_RECONCILIATION_INTERVAL_MS",
  "DIRGHA_ACP_AGENT_COMMAND",
  "DIRGHA_ACP_DEFAULT_CWD",
  "DIRGHA_ACP_ALLOW_CUSTOM_CWD",
  "DIRGHA_ACP_SESSION_TTL_MS",
  "DIRGHA_ACP_MAX_SESSIONS",
  "DIRGHA_ACP_REQUEST_TIMEOUT_MS",
  "DIRGHA_PILOT_WORKSPACE_ID",
  "DIRGHA_PILOT_INTAKE_LIMIT",
  "DIRGHA_PILOT_INTAKE_EMAIL_LIMIT",
  "DIRGHA_PILOT_RETENTION_DAYS",
  "DIRGHA_PILOT_EVENT_SINK",
  "DIRGHA_STACK_LOCK_PATH",
];

const URL_ENV = new Set([
  "CORS_ORIGIN",
  "OAUTH_REDIRECT_BASE",
  "GITHUB_OAUTH_AUTHORIZE_URL",
  "GITHUB_OAUTH_TOKEN_URL",
  "GITHUB_API_BASE",
  "GOOGLE_OAUTH_AUTHORIZE_URL",
  "GOOGLE_OAUTH_TOKEN_URL",
  "GOOGLE_API_BASE",
  "OIDC_ISSUER_URL",
  "OIDC_DISCOVERY_URL",
  "OIDC_REDIRECT_URI",
  "RESEND_API_BASE",
  "OLLAMA_BASE_URL",
  "VLLM_BASE_URL",
  "OPENCODE_BASE_URL",
  "BILLING_PUBLIC_URL",
  "DIRGHA_BILLING_MOCK_PUBLIC_URL",
]);

const SECRET_ENV = [
  "DIRGHA_MASTER_KEY",
  "GITHUB_CLIENT_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "OIDC_CLIENT_SECRET",
  "RESEND_API_KEY",
  "LEADS_NOTIFY_TO",
  "CONTACT_WEBHOOK_URL",
  "CONTACT_WEBHOOK_SECRET",
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENCODE_SERVER_USERNAME",
  "OPENCODE_SERVER_PASSWORD",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "DIRGHA_BILLING_MOCK_WEBHOOK_SECRET",
  "DIRGHA_MCP_ALLOWED_SERVERS",
  "DIRGHA_ACP_AGENT_ARGS",
  "DIRGHA_ACP_AGENT_ENV",
  "OIDC_ROLE_MAP",
  "OIDC_REQUIRED_GROUPS",
];

const USAGE = `Usage:
  node scripts/backup-control-plane.mjs --data-dir <dir> --out <new-bundle-dir>

The database is discovered from DIRGHA_DB_PATH when it points inside --data-dir,
otherwise from dirgha.db or control-plane.sqlite. Existing output is refused.`;

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);
    const equalAt = argument.indexOf("=");
    const key = argument.slice(2, equalAt === -1 ? undefined : equalAt);
    if (key !== "data-dir" && key !== "out") throw new Error(`Unknown option: --${key}`);
    if (Object.hasOwn(result, key)) throw new Error(`Duplicate option: --${key}`);
    let value;
    if (equalAt !== -1) {
      value = argument.slice(equalAt + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`--${key} requires a value`);
      index += 1;
    }
    if (!value.trim()) throw new Error(`--${key} requires a non-empty value`);
    result[key] = value;
  }
  if (!result["data-dir"]) throw new Error("--data-dir is required");
  if (!result.out) throw new Error("--out is required");
  return result;
}

function sqlString(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlIdentifier(value) {
  return `"${value.replace(/"/g, '""')}"`;
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function fileEntry(path, relativePath) {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${path}`);
  return { path: relativePath, bytes: stat.size, sha256: await sha256File(path) };
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

function openReadOnly(path, label) {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  } catch (error) {
    throw new Error(`Cannot open ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function integrityOf(db) {
  const rows = db.prepare("PRAGMA integrity_check").all();
  return rows.length === 1 && rows[0]?.integrity_check === "ok";
}

function tableNames(db) {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => String(row.name)),
  );
}

function rowCounts(db, tables) {
  const counts = {};
  for (const table of [...tables].sort()) {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${sqlIdentifier(table)}`).get();
    counts[table] = Number(row?.total ?? 0);
  }
  return counts;
}

function policyMetadata(db) {
  if (!tableNames(db).has("policies")) return { count: 0, signedCount: 0, items: [] };
  const rows = db
    .prepare(
      `SELECT id, workspace_id, status, signer_fingerprint, manifest_json,
              signed_manifest_json, created_at, signed_at
         FROM policies
        ORDER BY id ASC`,
    )
    .all();
  const items = rows.map((row) => ({
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    status: String(row.status),
    signerFingerprint: row.signer_fingerprint === null ? null : String(row.signer_fingerprint),
    manifestSha256: createHash("sha256").update(String(row.manifest_json ?? ""), "utf8").digest("hex"),
    signedManifestSha256:
      row.signed_manifest_json === null
        ? null
        : createHash("sha256").update(String(row.signed_manifest_json), "utf8").digest("hex"),
    createdAt: String(row.created_at),
    signedAt: row.signed_at === null ? null : String(row.signed_at),
  }));
  return {
    count: items.length,
    signedCount: items.filter((item) => item.status === "signed").length,
    items,
  };
}

function encryptedValueCount(db, tables) {
  let count = 0;
  if (tables.has("workspace_keys")) {
    count += Number(
      db
        .prepare(
          "SELECT COUNT(*) AS total FROM workspace_keys WHERE private_key_ciphertext IS NOT NULL AND length(trim(private_key_ciphertext)) > 0",
        )
        .get()?.total ?? 0,
    );
  }
  if (tables.has("oauth_tokens")) {
    count += Number(
      db
        .prepare(
          "SELECT COUNT(*) AS total FROM oauth_tokens WHERE token_ciphertext IS NOT NULL AND length(trim(token_ciphertext)) > 0",
        )
        .get()?.total ?? 0,
    );
  }
  if (tables.has("mcp_servers")) {
    count += Number(
      db
        .prepare(
          "SELECT COUNT(*) AS total FROM mcp_servers WHERE env_sealed IS NOT NULL AND length(trim(env_sealed)) > 0",
        )
        .get()?.total ?? 0,
    );
  }
  return count;
}

function sanitizeUrl(value) {
  const trimmed = value.trim();
  if (trimmed === "*") return trimmed;
  try {
    const url = new URL(trimmed);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "[configured; value omitted because it was not a parseable URL]";
  }
}

function summarizeMcpServers(value) {
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return { configured: true, valid: false };
    return {
      configured: true,
      valid: true,
      servers: parsed.map((item) => ({
        name: typeof item?.name === "string" ? item.name : null,
        command: typeof item?.command === "string" ? item.command : null,
        args: Array.isArray(item?.args) ? item.args.filter((arg) => typeof arg === "string") : [],
        envKeys: Array.isArray(item?.envKeys) ? item.envKeys.filter((key) => typeof key === "string") : [],
      })),
    };
  } catch {
    return { configured: true, valid: false };
  }
}

function captureConfig(env, databaseFile, generatedAt) {
  const settings = {};
  for (const key of SAFE_VALUE_ENV) {
    const value = env[key];
    if (typeof value !== "string" || value.trim().length === 0) continue;
    if (key === "LLAMA_SERVER_BASE_URLS") {
      settings[key] = value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .map(sanitizeUrl)
        .join(",");
    } else if (URL_ENV.has(key)) {
      settings[key] = sanitizeUrl(value);
    } else {
      settings[key] = value.trim();
    }
  }
  if (env.DIRGHA_MCP_ALLOWED_SERVERS?.trim()) {
    settings.DIRGHA_MCP_ALLOWED_SERVERS = summarizeMcpServers(env.DIRGHA_MCP_ALLOWED_SERVERS);
  }

  const credentialPresence = {};
  for (const key of SECRET_ENV) credentialPresence[key] = Boolean(env[key]?.trim());

  return {
    schema: CONFIG_SCHEMA,
    generatedAt,
    databaseFile,
    settings,
    credentialPresence,
    notes: [
      "This is redacted configuration metadata, not an active environment file.",
      "Secret values are never copied; restore runtime configuration and secrets from the deployment secret store.",
    ],
  };
}

function resolveSourceDatabase(dataDir, env) {
  const root = resolve(dataDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`--data-dir is not a directory: ${root}`);
  }

  const configured = env.DIRGHA_DB_PATH?.trim();
  if (configured) {
    const candidate = !isAbsolute(configured) && !/[\\/]/.test(configured) ? join(root, configured) : resolve(configured);
    const rel = relative(root, candidate);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("DIRGHA_DB_PATH must point inside --data-dir");
    }
    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      throw new Error(`DIRGHA_DB_PATH is not a file: ${candidate}`);
    }
    return { root, databasePath: candidate, databaseFile: basename(candidate) };
  }

  const found = DATABASE_CANDIDATES.map((name) => join(root, name)).filter(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
  if (found.length === 0) {
    throw new Error(`No control-plane database found in ${root}; set DIRGHA_DB_PATH to its path`);
  }
  if (found.length > 1) {
    throw new Error(`Multiple control-plane databases found in ${root}; set DIRGHA_DB_PATH explicitly`);
  }
  return { root, databasePath: found[0], databaseFile: basename(found[0]) };
}

function inspectSnapshot(databasePath) {
  const db = openReadOnly(databasePath, "snapshot");
  try {
    if (!integrityOf(db)) throw new Error(`SQLite integrity check failed for ${databasePath}`);
    const tables = tableNames(db);
    const missing = REQUIRED_TABLES.filter((table) => !tables.has(table));
    if (missing.length > 0) {
      throw new Error(`Not a complete control-plane database; missing tables: ${missing.join(", ")}`);
    }
    const versionRow = db.prepare("PRAGMA user_version").get();
    const sqliteVersion = String(db.prepare("SELECT sqlite_version() AS version").get()?.version ?? "unknown");
    return {
      schemaVersion: Number(versionRow?.user_version ?? 0),
      sqliteVersion,
      rowCounts: rowCounts(db, tables),
      policies: policyMetadata(db),
      encryptedValues: encryptedValueCount(db, tables),
    };
  } finally {
    db.close();
  }
}

export async function createBackup({ dataDir, out, env = process.env, now = new Date() }) {
  const { root, databasePath, databaseFile } = resolveSourceDatabase(dataDir, env);
  const output = resolve(out);
  if (existsSync(output)) throw new Error(`Refusing to overwrite existing output: ${output}`);

  const parent = dirname(output);
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, `.${basename(output)}.tmp-`));
  chmodSync(stage, 0o700);

  try {
    const snapshotPath = join(stage, databaseFile);
    const source = openReadOnly(databasePath, "source database");
    let sourceVersion = 0;
    let sourceSqliteVersion = "unknown";
    try {
      const quick = source.prepare("PRAGMA quick_check").all();
      if (quick.length !== 1 || quick[0]?.quick_check !== "ok") {
        throw new Error(`Source database failed SQLite quick_check: ${databasePath}`);
      }
      sourceVersion = Number(source.prepare("PRAGMA user_version").get()?.user_version ?? 0);
      sourceSqliteVersion = String(source.prepare("SELECT sqlite_version() AS version").get()?.version ?? "unknown");
      source.exec(`VACUUM INTO ${sqlString(snapshotPath)}`);
    } finally {
      source.close();
    }

    // VACUUM INTO is the consistent copy. Pin user_version explicitly because
    // some SQLite builds do not carry that pragma into the output file.
    const snapshot = new DatabaseSync(snapshotPath);
    try {
      if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 0) {
        throw new Error(`Invalid SQLite user_version in source database: ${sourceVersion}`);
      }
      snapshot.exec(`PRAGMA user_version = ${sourceVersion}`);
    } finally {
      snapshot.close();
    }
    chmodSync(snapshotPath, 0o600);

    const generatedAt = now.toISOString();
    const inspected = inspectSnapshot(snapshotPath);
    if (inspected.schemaVersion !== sourceVersion) {
      throw new Error("Snapshot schema version does not match the source database");
    }

    const masterKeyPresent = Boolean(env.DIRGHA_MASTER_KEY?.trim());
    const keyRequired =
      masterKeyPresent || inspected.encryptedValues > 0 || env.DIRGHA_BACKUP_KEY_REQUIRED === "1";
    const config = captureConfig(env, databaseFile, generatedAt);
    const configPath = join(stage, CONFIG_NAME);
    writeJson(configPath, config);

    const files = [
      await fileEntry(snapshotPath, databaseFile),
      await fileEntry(configPath, CONFIG_NAME),
    ].sort((left, right) => left.path.localeCompare(right.path));

    const manifest = {
      schema: BACKUP_SCHEMA,
      formatVersion: 1,
      createdAt: generatedAt,
      tool: {
        name: "backup-control-plane.mjs",
        nodeVersion: process.version,
        sqliteVersion: sourceSqliteVersion,
        consistencyMethod: "VACUUM INTO",
      },
      database: {
        file: databaseFile,
        bytes: files.find((entry) => entry.path === databaseFile)?.bytes,
        sha256: files.find((entry) => entry.path === databaseFile)?.sha256,
        schemaVersion: inspected.schemaVersion,
        integrityCheck: "ok",
        rowCounts: inspected.rowCounts,
      },
      policies: inspected.policies,
      configFile: CONFIG_NAME,
      checksumsFile: CHECKSUMS_NAME,
      "key-required": keyRequired,
      masterKey: {
        present: masterKeyPresent,
        bundled: false,
        source: masterKeyPresent
          ? "external-environment"
          : inspected.encryptedValues > 0
            ? "external-required-by-encrypted-data"
            : "not-observed",
      },
      encryptedValues: inspected.encryptedValues,
      files,
    };
    const manifestPath = join(stage, MANIFEST_NAME);
    writeJson(manifestPath, manifest);

    const checksumEntries = [...files, await fileEntry(manifestPath, MANIFEST_NAME)].sort((left, right) =>
      left.path.localeCompare(right.path),
    );
    writeFileSync(
      join(stage, CHECKSUMS_NAME),
      `${checksumEntries.map((entry) => `${entry.sha256}  ${entry.path}`).join("\n")}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    chmodSync(join(stage, CHECKSUMS_NAME), 0o600);

    // Do not publish a stage that does not match the bytes we just manifested.
    for (const entry of checksumEntries) {
      const actual = await sha256File(join(stage, entry.path));
      if (actual !== entry.sha256) throw new Error(`Post-write checksum mismatch for ${entry.path}`);
    }

    if (existsSync(output)) throw new Error(`Refusing to overwrite existing output: ${output}`);
    renameSync(stage, output);
    return { output, manifest };
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

export function main(argv = process.argv.slice(2)) {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      console.log(USAGE);
      return 0;
    }
    const pending = createBackup({ dataDir: args["data-dir"], out: args.out });
    return pending.then(
      ({ output, manifest }) => {
        const rows = Object.values(manifest.database.rowCounts).reduce((total, count) => total + count, 0);
        console.log(`backup: ${output}`);
        console.log(`database: ${manifest.database.file}`);
        console.log(`schema-version: ${manifest.database.schemaVersion}`);
        console.log(`rows: ${rows}`);
        console.log(`policies: ${manifest.policies.count} (${manifest.policies.signedCount} signed)`);
        console.log(`key-required: ${manifest["key-required"]}`);
        console.log(`master-key-bundled: ${manifest.masterKey.bundled}`);
        console.log("integrity: ok");
        return 0;
      },
      (error) => {
        console.error(`backup-control-plane: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      },
    );
  } catch (error) {
    console.error(`backup-control-plane: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
