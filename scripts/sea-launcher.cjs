"use strict";

/**
 * Entry point embedded in the standalone `dirgha` executable (Node SEA).
 *
 * The executable carries the built `@dirgha/code` package — `bin/`, `dist/`,
 * the runtime data files and the production `node_modules` — as one gzipped
 * tar asset. On first run it extracts that payload into a versioned cache
 * directory (`~/.dirgha/cli/<version>`, override with `DIRGHA_CLI_CACHE_DIR`)
 * and then imports `bin/dirgha.mjs` from there. Every path the CLI resolves
 * relative to its package root (`package.json`, `dist/`, `skills/`,
 * `extensions/firefox-mv3/lokahi_gate.wasm`, …) therefore behaves exactly as
 * it does under an npm install, with no virtual filesystem shims.
 *
 * When required outside a SEA (unit tests), the helpers are exported instead
 * of running the CLI.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { pathToFileURL } = require("node:url");

function parseTarNumber(bytes) {
  const text = bytes.toString("utf8").replace(/\0.*$/s, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`invalid tar number: ${JSON.stringify(text)}`);
  return Number.parseInt(text, 8);
}

function safeJoin(root, name) {
  const normalized = String(name).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`unsafe tar path: ${name}`);
  }
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`unsafe tar path: ${name}`);
  }
  const target = path.join(root, ...parts);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`unsafe tar path: ${name}`);
  }
  return target;
}

function extractTarGz(buffer, dest) {
  const tar = zlib.gunzipSync(buffer);
  let offset = 0;
  let entries = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const nameField = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const name = prefix ? `${prefix}/${nameField}` : nameField;
    const size = parseTarNumber(header.subarray(124, 136));
    const mode = parseTarNumber(header.subarray(100, 108));
    const type = String.fromCharCode(header[156] || 48);
    offset += 512;
    if (offset + size > tar.length) throw new Error(`truncated tar entry: ${name}`);
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === "5") {
      fs.mkdirSync(safeJoin(dest, name), { recursive: true });
      continue;
    }
    if (type !== "0" && type !== "\0") {
      throw new Error(`unsupported tar entry type ${JSON.stringify(type)}: ${name}`);
    }
    const target = safeJoin(dest, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    if (process.platform !== "win32" && mode) {
      try {
        fs.chmodSync(target, mode & 0o777);
      } catch {
        // best effort: the CLI imports files, it does not execute them directly
      }
    }
    entries += 1;
  }
  return entries;
}

function cacheRoot(version, env = process.env) {
  const base = env.DIRGHA_CLI_CACHE_DIR || path.join(os.homedir(), ".dirgha", "cli");
  return path.join(base, version);
}

function ensurePayload(sea, version, env = process.env) {
  const root = cacheRoot(version, env);
  const marker = path.join(root, ".complete");
  if (fs.existsSync(marker)) return root;
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const staging = `${root}.tmp-${process.pid}-${Date.now()}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  try {
    extractTarGz(Buffer.from(sea.getAsset("payload.tgz")), staging);
    fs.writeFileSync(path.join(staging, ".complete"), `${version}\n`);
    try {
      fs.renameSync(staging, root);
    } catch (error) {
      if (!fs.existsSync(marker)) throw error;
      fs.rmSync(staging, { recursive: true, force: true });
    }
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return root;
}

function runNodeMode(args) {
  // `process.execPath` inside the CLI points at this executable, and a few
  // subcommands spawn it as a Node runtime (`--test`, a script path). Hand
  // those to a real `node` on PATH when one exists.
  const { spawnSync } = require("node:child_process");
  const result = spawnSync("node", args, { stdio: "inherit" });
  if (result.error) {
    process.stderr.write(
      `dirgha: this subcommand needs a Node.js runtime on PATH (${result.error.message})\n`,
    );
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

// Node runtime flags that start a Node invocation rather than a Dirgha verb.
// `--print` is deliberately absent: `dirgha --print` is a CLI flag.
const NODE_MODE_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--check",
  "--test",
  "--import",
  "--loader",
  "--require",
  "-r",
  "--input-type",
  "--experimental-strip-types",
  "--experimental-transform-types",
  "--experimental-default-type",
  "--no-warnings",
  "--enable-source-maps",
]);

function isNodeMode(args) {
  const first = args[0];
  if (typeof first !== "string") return false;
  if (NODE_MODE_FLAGS.has(first)) return true;
  if (
    first.startsWith("--test-") ||
    first.startsWith("--eval=") ||
    first.startsWith("--input-type=")
  ) {
    return true;
  }
  return /\.(?:mjs|cjs|js)$/.test(first) && fs.existsSync(first);
}

function normalizeArgs(args, execPath, entryPath) {
  // `dirgha node start --detach` spawns `spawn(process.execPath, [process.execPath, ...])`,
  // and the detached child re-enters with the cached entry path as argv[1]
  // (process.argv[1] was rewritten to it). Drop either leading path so the
  // child sees the same arguments as the parent.
  const out = args.slice();
  while (out.length > 0 && (out[0] === execPath || (entryPath && out[0] === entryPath))) {
    out.shift();
  }
  return out;
}

async function main() {
  const sea = require("node:sea");
  const version = sea.getAsset("version.txt", "utf8").trim();
  const entry = path.join(cacheRoot(version), "bin", "dirgha.mjs");
  const args = normalizeArgs(process.argv.slice(2), process.execPath, entry);
  if (isNodeMode(args)) {
    runNodeMode(args);
    return;
  }
  const root = ensurePayload(sea, version);
  const entryPath = path.join(root, "bin", "dirgha.mjs");
  process.argv = [process.argv[0], entryPath, ...args];
  await import(pathToFileURL(entryPath).href);
}

if (require("node:sea").isSea()) {
  main().catch((error) => {
    process.stderr.write(`${error && error.stack ? error.stack : String(error)}\n`);
    process.exit(1);
  });
} else {
  module.exports = {
    parseTarNumber,
    safeJoin,
    extractTarGz,
    cacheRoot,
    ensurePayload,
    isNodeMode,
    normalizeArgs,
  };
}
