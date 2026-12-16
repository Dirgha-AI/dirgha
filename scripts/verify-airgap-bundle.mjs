#!/usr/bin/env node
/**
 * Verify an air-gap bundle without extracting it. Apache-2.0.
 * Exit codes: 0 valid, 1 invalid, 2 missing prerequisite/input.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  BUNDLE_ROOT, CHECKSUM_PATH, EXECUTABLE_FILES, MANIFEST_PATH, REQUIRED_FILES,
  sha256, unpackTarGz, validateEntryPath,
} from "./build-airgap-bundle.mjs";

function fail(message) {
  throw new Error(message);
}

function readJson(files, path, label) {
  const entry = files.get(path);
  if (!entry) fail(`missing ${label}`);
  let parsed;
  try { parsed = JSON.parse(entry.data.toString("utf8")); }
  catch { fail(`invalid JSON in ${label}`); }
  return parsed;
}

export function verifyArchive(buffer, expected = {}) {
  const files = unpackTarGz(buffer);
  for (const name of files.keys()) validateEntryPath(name);
  for (const [name, entry] of files) {
    const executable = (entry.mode & 0o111) !== 0;
    if (executable && !EXECUTABLE_FILES.includes(name)) fail(`unexpected executable: ${name}`);
  }
  for (const path of REQUIRED_FILES) {
    if (!files.has(path)) fail(`missing required file: ${path}`);
  }
  const manifest = readJson(files, MANIFEST_PATH, "manifest");
  if (manifest.schemaVersion !== 1 || manifest.artifact !== "dirgha-airgap-bundle") fail("unsupported manifest");
  if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) fail("invalid manifest version");
  if (typeof manifest.commit !== "string" || !/^(?:[0-9a-f]{40}|unknown)$/.test(manifest.commit)) fail("invalid manifest commit");
  if (typeof manifest.platform !== "string" || !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(manifest.platform)) fail("invalid manifest platform");
  if (!manifest.source || typeof manifest.source.dirty !== "boolean" || typeof manifest.source.controlPlaneVersion !== "string") fail("invalid manifest source");
  if (!Array.isArray(manifest.files)) fail("manifest files must be an array");
  const listed = new Set();
  const paths = [];
  for (const entry of manifest.files) {
    if (!entry || typeof entry.path !== "string") fail("invalid manifest file entry");
    validateEntryPath(entry.path);
    if (entry.path === CHECKSUM_PATH || listed.has(entry.path)) fail(`duplicate or self-referential manifest entry: ${entry.path}`);
    if (!/^[0-9a-f]{64}$/.test(entry.sha256 ?? "")) fail(`invalid manifest checksum: ${entry.path}`);
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) fail(`invalid manifest size: ${entry.path}`);
    if (!["0644", "0755"].includes(entry.mode)) fail(`invalid manifest mode: ${entry.path}`);
    if (EXECUTABLE_FILES.includes(entry.path) !== (entry.mode === "0755")) fail(`invalid executable declaration: ${entry.path}`);
    listed.add(entry.path);
    paths.push(entry.path);
    const actual = files.get(entry.path);
    if (!actual) fail(`manifest file missing from archive: ${entry.path}`);
    if (actual.data.length !== entry.bytes) fail(`manifest size mismatch: ${entry.path}`);
    if (sha256(actual.data) !== entry.sha256) fail(`manifest checksum mismatch: ${entry.path}`);
    const actualMode = (actual.mode & 0o777).toString(8).padStart(4, "0");
    if (actualMode !== entry.mode) fail(`manifest mode mismatch: ${entry.path}`);
  }
  if (JSON.stringify(paths) !== JSON.stringify([...paths].sort())) fail("manifest file ordering is not deterministic");

  const payload = [...files.keys()].filter((path) => path !== MANIFEST_PATH && path !== CHECKSUM_PATH).sort();
  if (JSON.stringify(payload) !== JSON.stringify(paths)) fail("manifest does not cover every payload file (missing or extra entries)");
  const checksumEntry = files.get(CHECKSUM_PATH);
  const checksumLines = checksumEntry.data.toString("utf8").split("\n");
  if (checksumLines.at(-1) === "") checksumLines.pop();
  if (checksumLines.length !== files.size - 1) fail("SHA256SUMS does not cover every file except itself");
  const checksummed = new Set();
  for (const line of checksumLines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match) fail("malformed SHA256SUMS line");
    const [, digest, path] = match;
    validateEntryPath(path);
    if (path === CHECKSUM_PATH || checksummed.has(path)) fail(`duplicate or self-referential checksum: ${path}`);
    const actual = files.get(path);
    if (!actual) fail(`checksummed file missing: ${path}`);
    if (sha256(actual.data) !== digest) fail(`checksum mismatch: ${path}`);
    checksummed.add(path);
  }
  if (checksummed.size !== files.size - 1 || [...files.keys()].some((path) => path !== CHECKSUM_PATH && !checksummed.has(path))) {
    fail("SHA256SUMS has missing or extra entries");
  }
  const rootPackage = readJson(files, `${BUNDLE_ROOT}/package.json`, "root package.json");
  const planePackage = readJson(files, `${BUNDLE_ROOT}/packages/control-plane/package.json`, "control-plane package.json");
  if (rootPackage.version !== manifest.version) fail("manifest version does not match package.json");
  if (rootPackage.name !== "@dirgha/code") fail("unexpected root package");
  if (planePackage.name !== "@dirgha/control-plane" || planePackage.version !== manifest.source.controlPlaneVersion) fail("unexpected control-plane package");
  for (const path of [`${BUNDLE_ROOT}/packages/control-plane/package-lock.json`, `${BUNDLE_ROOT}/package-lock.json`]) {
    const lock = readJson(files, path, "lockfile");
    if (lock.lockfileVersion < 2 || typeof lock.packages !== "object") fail(`invalid lockfile: ${path}`);
  }
  const image = manifest.image;
  if (!image || !["included", "not-included"].includes(image.payload)) fail("invalid image payload declaration");
  if (image.payload === "included") {
    if (typeof image.archive !== "string" || !listed.has(`${BUNDLE_ROOT}/${image.archive}`)) fail("included image archive is missing from manifest");
    if (typeof image.reference !== "string" || !image.reference) fail("included image has no reference");
  } else if (files.has(`${BUNDLE_ROOT}/images/dirgha-control-plane.tar`)) {
    fail("undeclared image archive is present");
  }
  for (const [key, value] of Object.entries({ version: expected.version, commit: expected.commit, platform: expected.platform })) {
    if (value !== undefined && manifest[key] !== value) fail(`manifest ${key} does not match expected ${value}`);
  }
  return { valid: true, version: manifest.version, commit: manifest.commit, platform: manifest.platform, files: files.size, image: image.payload };
}

function parseArgs(argv) {
  const options = { bundle: null, help: false, version: null, commit: null, platform: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const flags = { "--bundle": "bundle", "--version": "version", "--commit": "commit", "--platform": "platform" };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (flags[arg]) {
      if (++i >= argv.length) throw new Error(`missing value for ${arg}`);
      options[flags[arg]] = argv[i];
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const HELP = `Usage: node scripts/verify-airgap-bundle.mjs --bundle PATH [options]

  --version VERSION    Require this manifest/package version
  --commit SHA         Require this full source commit
  --platform OS/ARCH   Require this recorded platform
  --help               Show this help

Checks every SHA256SUMS digest, manifest entry/order/size/mode, required file,
lockfile, version and archive path. Rejects traversal, links, extra files and
executables. Does not extract the archive. Exit: 0 valid, 1 invalid, 2 missing input.`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exit(2); }
  if (options) {
    if (options.help) console.log(HELP);
    else if (!options.bundle) { console.error("missing --bundle PATH"); process.exit(2); }
    else {
      let buffer;
      try { buffer = readFileSync(options.bundle); }
      catch (error) { console.error(`cannot read bundle: ${error.message}`); process.exit(2); }
      if (buffer) {
        try { console.log(JSON.stringify(verifyArchive(buffer, options), null, 2)); }
        catch (error) { console.error(`air-gap bundle verification failed: ${error.message}`); process.exitCode = 1; }
      }
    }
  }
}
