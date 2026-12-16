#!/usr/bin/env node
/**
 * Verify and restore a control-plane backup bundle.
 *
 * Checksums, manifest shape, configuration metadata and SQLite integrity are
 * verified before the target is touched. A non-empty target requires --force;
 * force replaces only the managed database/config files and preserves unrelated
 * files. No secret value is printed or restored.
 *
 * Usage:
 *   node scripts/restore-control-plane.mjs --bundle <dir> --target-dir <dir> [--force]
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const BACKUP_SCHEMA = "dirgha.control-plane-backup.v1";
export const CONFIG_SCHEMA = "dirgha.control-plane.config-metadata.v1";
export const MANIFEST_NAME = "manifest.json";
export const CONFIG_NAME = "config.metadata.json";
export const CHECKSUMS_NAME = "SHA256SUMS";

const REQUIRED_TABLES = ["users", "workspaces", "policies", "workspace_keys", "evidence_bundles"];
const MAX_JSON_BYTES = 16 * 1024 * 1024;

const USAGE = `Usage:
  node scripts/restore-control-plane.mjs --bundle <bundle-dir> --target-dir <target-dir> [--force]

Restore refuses a non-empty target unless --force is explicit. Force replaces
only the bundled database and config.metadata.json; unrelated files are kept.`;

function parseArgs(argv) {
  const result = { force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--force") {
      if (result.force) throw new Error("Duplicate option: --force");
      result.force = true;
      continue;
    }
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);
    const equalAt = argument.indexOf("=");
    const key = argument.slice(2, equalAt === -1 ? undefined : equalAt);
    if (key !== "bundle" && key !== "target-dir") throw new Error(`Unknown option: --${key}`);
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
  if (!result.bundle) throw new Error("--bundle is required");
  if (!result["target-dir"]) throw new Error("--target-dir is required");
  return result;
}

function isSafeRelativePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\") || value.includes("\0")) return false;
  if (isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  return true;
}

function sqlIdentifier(value) {
  return `"${value.replace(/"/g, '""')}"`;
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function readJson(path) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_JSON_BYTES) {
    throw new Error(`JSON file is not a regular file or is too large: ${path}`);
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot parse ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseChecksums(text) {
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!match) throw new Error(`Malformed SHA256SUMS line: ${line}`);
    const [, sha256, path] = match;
    if (!isSafeRelativePath(path)) throw new Error(`Unsafe SHA256SUMS path: ${path}`);
    if (entries.has(path)) throw new Error(`Duplicate SHA256SUMS entry: ${path}`);
    entries.set(path, sha256);
  }
  if (entries.size === 0) throw new Error("SHA256SUMS is empty");
  return entries;
}

function assertManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Manifest is not an object");
  if (manifest.schema !== BACKUP_SCHEMA || manifest.formatVersion !== 1) {
    throw new Error(`Unsupported backup manifest: ${String(manifest.schema)} v${String(manifest.formatVersion)}`);
  }
  if (manifest.tool?.consistencyMethod !== "VACUUM INTO") {
    throw new Error("Manifest does not record the required VACUUM INTO consistency method");
  }
  if (manifest.configFile !== CONFIG_NAME || manifest.checksumsFile !== CHECKSUMS_NAME) {
    throw new Error("Manifest names unsupported config or checksum files");
  }
  if (typeof manifest["key-required"] !== "boolean") throw new Error("Manifest key-required must be boolean");
  if (manifest.masterKey?.bundled !== false || typeof manifest.masterKey?.present !== "boolean") {
    throw new Error("Manifest must record master-key presence and explicitly forbid bundling it");
  }
  if (!Number.isSafeInteger(manifest.encryptedValues) || manifest.encryptedValues < 0) {
    throw new Error("Manifest encryptedValues is invalid");
  }
  const database = manifest.database;
  if (!database || typeof database !== "object" || Array.isArray(database)) throw new Error("Manifest database is invalid");
  if (!isSafeRelativePath(database.file) || database.file.includes("/")) {
    throw new Error("Manifest database file must be a safe basename");
  }
  if (!Number.isSafeInteger(database.schemaVersion) || database.schemaVersion < 0) {
    throw new Error("Manifest database schemaVersion is invalid");
  }
  if (database.integrityCheck !== "ok") throw new Error("Manifest does not record a successful integrity check");
  if (!Number.isSafeInteger(database.bytes) || database.bytes < 0) throw new Error("Manifest database size is invalid");
  if (typeof database.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(database.sha256)) {
    throw new Error("Manifest database checksum is invalid");
  }
  if (!database.rowCounts || typeof database.rowCounts !== "object" || Array.isArray(database.rowCounts)) {
    throw new Error("Manifest rowCounts is invalid");
  }
  if (!Array.isArray(manifest.files) || manifest.files.length !== 2) {
    throw new Error("Manifest must list exactly the database and config metadata files");
  }
  const paths = new Set();
  for (const entry of manifest.files) {
    if (!entry || !isSafeRelativePath(entry.path) || entry.path.includes("/")) {
      throw new Error("Manifest contains an unsafe file path");
    }
    if (paths.has(entry.path)) throw new Error(`Manifest contains a duplicate file: ${entry.path}`);
    paths.add(entry.path);
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw new Error(`Invalid size for ${entry.path}`);
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw new Error(`Invalid checksum for ${entry.path}`);
    }
  }
  if (!paths.has(database.file) || !paths.has(CONFIG_NAME)) {
    throw new Error("Manifest files do not match the database and config metadata names");
  }
  const databaseEntry = manifest.files.find((entry) => entry.path === database.file);
  if (databaseEntry.bytes !== database.bytes || databaseEntry.sha256 !== database.sha256) {
    throw new Error("Manifest database metadata does not match its file entry");
  }
}

function assertConfig(config, databaseFile) {
  if (!config || typeof config !== "object" || Array.isArray(config) || config.schema !== CONFIG_SCHEMA) {
    throw new Error("Unsupported config metadata");
  }
  if (config.databaseFile !== databaseFile) throw new Error("Config metadata names a different database");
  if (!config.settings || typeof config.settings !== "object" || Array.isArray(config.settings)) {
    throw new Error("Config metadata settings are invalid");
  }
  if (!config.credentialPresence || typeof config.credentialPresence !== "object" || Array.isArray(config.credentialPresence)) {
    throw new Error("Config metadata credentialPresence is invalid");
  }
  for (const [name, present] of Object.entries(config.credentialPresence)) {
    if (typeof present !== "boolean") throw new Error(`Config metadata credentialPresence.${name} must be boolean`);
  }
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

function inspectDatabase(databasePath, manifest) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const integrity = db.prepare("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new Error(`SQLite integrity check failed: ${databasePath}`);
    }
    const one = db.prepare("SELECT 1 AS ok").get();
    if (Number(one?.ok) !== 1) throw new Error(`SQLite health query failed: ${databasePath}`);
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version !== manifest.database.schemaVersion) {
      throw new Error(`SQLite schema version mismatch: expected ${manifest.database.schemaVersion}, got ${version}`);
    }
    const tables = tableNames(db);
    const missing = REQUIRED_TABLES.filter((table) => !tables.has(table));
    if (missing.length > 0) throw new Error(`Database is missing control-plane tables: ${missing.join(", ")}`);
    const counts = rowCounts(db, tables);
    if (!isDeepStrictEqual(counts, manifest.database.rowCounts)) {
      throw new Error("Database row counts do not match the manifest");
    }
    return { schemaVersion: version, rowCounts: counts };
  } finally {
    db.close();
  }
}

async function verifyFile(path, relativePath, expectedSize, expectedSha256) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Bundle member is not a regular file: ${relativePath}`);
  if (stat.size !== expectedSize) {
    throw new Error(`Size mismatch for ${relativePath}: expected ${expectedSize}, got ${stat.size}`);
  }
  const actual = await sha256File(path);
  if (actual !== expectedSha256) throw new Error(`SHA256 mismatch for ${relativePath}`);
}

export async function verifyBackupBundle(bundleDir) {
  const root = resolve(bundleDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Bundle is not a directory: ${root}`);

  const actualEntries = readdirSync(root, { withFileTypes: true });
  for (const entry of actualEntries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`Bundle contains a non-regular entry: ${entry.name}`);
    }
  }
  const actualNames = new Set(actualEntries.map((entry) => entry.name));
  for (const required of [MANIFEST_NAME, CONFIG_NAME, CHECKSUMS_NAME]) {
    if (!actualNames.has(required)) throw new Error(`Bundle is missing ${required}`);
  }

  const checksums = parseChecksums(readFileSync(join(root, CHECKSUMS_NAME), "utf8"));
  const manifestChecksum = checksums.get(MANIFEST_NAME);
  if (!manifestChecksum) throw new Error("SHA256SUMS does not cover manifest.json");
  await verifyFile(join(root, MANIFEST_NAME), MANIFEST_NAME, statSync(join(root, MANIFEST_NAME)).size, manifestChecksum);

  const manifest = readJson(join(root, MANIFEST_NAME));
  assertManifest(manifest);
  const expectedPaths = new Set([...manifest.files.map((entry) => entry.path), MANIFEST_NAME]);
  if (!isDeepStrictEqual(new Set(checksums.keys()), expectedPaths)) {
    throw new Error("SHA256SUMS entries do not exactly match the manifest files");
  }
  const expectedActualNames = new Set([...expectedPaths, CHECKSUMS_NAME]);
  if (!isDeepStrictEqual(actualNames, expectedActualNames)) {
    throw new Error("Bundle contains missing or unlisted files");
  }

  for (const entry of manifest.files) {
    const checksum = checksums.get(entry.path);
    if (checksum !== entry.sha256) throw new Error(`SHA256SUMS and manifest disagree for ${entry.path}`);
    await verifyFile(join(root, entry.path), entry.path, entry.bytes, entry.sha256);
  }

  const config = readJson(join(root, CONFIG_NAME));
  assertConfig(config, manifest.database.file);
  const databasePath = join(root, manifest.database.file);
  const inspected = inspectDatabase(databasePath, manifest);
  return { root, manifest, config, databasePath, inspected };
}

function managedPathIsDirectory(path) {
  return existsSync(path) && statSync(path).isDirectory();
}

export async function restoreBackup({ bundle, targetDir, force = false }) {
  // Nothing under the target is created or changed until the complete bundle
  // has passed checksum, manifest, config and SQLite checks.
  const verified = await verifyBackupBundle(bundle);
  const target = resolve(targetDir);
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) throw new Error(`Restore target is not a directory: ${target}`);
    if (!force && readdirSync(target).length > 0) {
      throw new Error(`Restore target is non-empty: ${target}; pass --force explicitly to replace managed files`);
    }
  }

  const databaseName = verified.manifest.database.file;
  const databaseTarget = join(target, databaseName);
  const configTarget = join(target, CONFIG_NAME);
  for (const managed of [databaseTarget, configTarget, `${databaseTarget}-wal`, `${databaseTarget}-shm`]) {
    if (managedPathIsDirectory(managed)) {
      throw new Error(`Refusing to replace a directory at managed restore path: ${managed}`);
    }
  }

  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, `.${basename(target)}.restore-`));
  chmodSync(stage, 0o700);
  const previous = join(stage, "previous");
  mkdirSync(previous, { mode: 0o700 });
  const changes = [];
  let keepStage = false;

  const moveAside = (path) => {
    if (!existsSync(path)) return null;
    const backup = join(previous, `${changes.length}-${basename(path)}`);
    renameSync(path, backup);
    const change = { path, backup, installed: false };
    changes.push(change);
    return change;
  };

  const install = (stagedPath, destination) => {
    const change = { path: destination, backup: null, installed: false };
    if (existsSync(destination)) {
      change.backup = join(previous, `${changes.length}-${basename(destination)}`);
      renameSync(destination, change.backup);
    }
    changes.push(change);
    renameSync(stagedPath, destination);
    change.installed = true;
  };

  try {
    const stagedDatabase = join(stage, databaseName);
    const stagedConfig = join(stage, CONFIG_NAME);
    copyFileSync(verified.databasePath, stagedDatabase);
    copyFileSync(join(verified.root, CONFIG_NAME), stagedConfig);
    chmodSync(stagedDatabase, 0o600);
    chmodSync(stagedConfig, 0o600);
    inspectDatabase(stagedDatabase, verified.manifest);

    mkdirSync(target, { recursive: true });
    install(stagedConfig, configTarget);
    moveAside(`${databaseTarget}-wal`);
    moveAside(`${databaseTarget}-shm`);
    install(stagedDatabase, databaseTarget);

    // Health-check the file that is actually in place, not only the stage.
    const inspected = inspectDatabase(databaseTarget, verified.manifest);
    return {
      target,
      databasePath: databaseTarget,
      configPath: configTarget,
      schemaVersion: inspected.schemaVersion,
      keyRequired: verified.manifest["key-required"],
      masterKeyBundled: verified.manifest.masterKey.bundled,
      health: "ok",
    };
  } catch (error) {
    const rollbackErrors = [];
    for (const change of [...changes].reverse()) {
      try {
        if (change.installed) rmSync(change.path, { force: true });
        if (change.backup && existsSync(change.backup)) renameSync(change.backup, change.path);
      } catch (rollbackError) {
        rollbackErrors.push(
          `${change.path}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    if (rollbackErrors.length > 0) {
      keepStage = true;
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; rollback failed; previous files remain in ${stage}: ${rollbackErrors.join("; ")}`,
      );
    }
    throw error;
  } finally {
    if (!keepStage) rmSync(stage, { recursive: true, force: true });
  }
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
    if (args.help) {
      console.log(USAGE);
      return 0;
    }
  } catch (error) {
    console.error(`restore-control-plane: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  return restoreBackup({ bundle: args.bundle, targetDir: args["target-dir"], force: args.force }).then(
    (result) => {
      console.log(`restored: ${result.target}`);
      console.log(`database: ${result.databasePath}`);
      console.log(`config: ${result.configPath}`);
      console.log(`schema-version: ${result.schemaVersion}`);
      console.log(`key-required: ${result.keyRequired}`);
      console.log(`master-key-bundled: ${result.masterKeyBundled}`);
      console.log(`health: ${result.health}`);
      return 0;
    },
    (error) => {
      console.error(`restore-control-plane: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    },
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
