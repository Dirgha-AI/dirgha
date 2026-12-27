#!/usr/bin/env node
/**
 * Build the standalone `dirgha` executable for the current platform.
 *
 * The executable is Node's own binary with a Single Executable Application
 * (SEA) blob injected: `scripts/sea-launcher.cjs` as the entry point plus a
 * gzipped tar of the built `@dirgha/code` package (the `npm pack` contents and
 * the production `node_modules`). On first run the launcher extracts that
 * payload into `~/.dirgha/cli/<version>` and imports `bin/dirgha.mjs` from
 * there, so the CLI runs on the real Node runtime with its normal filesystem
 * layout — `node:sqlite`, the `lokahi_gate.wasm` gate, MCP and the 29 built-in
 * tools all behave exactly as they do under an npm install.
 *
 * Usage:
 *   node scripts/build-standalone.mjs [--output-dir release-artifacts]
 *                                     [--node <node-binary>] [--skip-inject]
 *
 * Output: <output-dir>/dirgha-<version>-<platform>-<arch>[.exe] and a
 * `<asset>.sha256` file in `sha256sum` format. Prints a JSON summary.
 * Apache-2.0.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { unpackTarGz } from "./build-airgap-bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..");
export const POSTJECT_SPEC = "postject@1.0.0-alpha.6";
export const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const BLOCK_SIZE = 512;

export function platformLabel(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

export function assetName(version, platform = process.platform, arch = process.arch) {
  const ext = platform === "win32" ? ".exe" : "";
  return `dirgha-${version}-${platform}-${arch}${ext}`;
}

function octal(value, length) {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

function tarHeader(name, size, mode) {
  const nameBytes = Buffer.from(name, "utf8");
  let prefix = "";
  let base = name;
  if (nameBytes.length > 100) {
    // ustar prefix field: split at a "/" so the name part fits in 100 bytes
    // and the prefix in 155.
    const parts = name.split("/");
    for (let i = parts.length - 1; i > 0; i--) {
      const candidatePrefix = parts.slice(0, i).join("/");
      const candidateBase = parts.slice(i).join("/");
      if (Buffer.byteLength(candidateBase) <= 100 && Buffer.byteLength(candidatePrefix) <= 155) {
        prefix = candidatePrefix;
        base = candidateBase;
        break;
      }
    }
    if (!prefix) throw new Error(`tar path is too long for ustar: ${name}`);
  }
  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(base, 0, 100, "utf8");
  header.write(octal(mode & 0o777, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii");
  header.write(octal(0, 8), 116, 8, "ascii");
  header.write(octal(size, 12), 124, 12, "ascii");
  header.write(octal(0, 12), 136, 12, "ascii");
  header.write(" ".repeat(8), 148, 8, "ascii");
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) header.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

/** Deterministic gzipped tar of `Map<path, { data: Buffer, mode: number }>`. */
export function packTarGz(files) {
  const chunks = [];
  for (const name of [...files.keys()].sort()) {
    const entry = files.get(name);
    const data = Buffer.isBuffer(entry?.data) ? entry.data : Buffer.from(entry?.data ?? "");
    const mode = Number.isInteger(entry?.mode) ? entry.mode : 0o644;
    chunks.push(tarHeader(name, data.length, mode));
    chunks.push(data);
    const padding = (BLOCK_SIZE - (data.length % BLOCK_SIZE)) % BLOCK_SIZE;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return gzipSync(Buffer.concat(chunks), { mtime: 0 });
}

function toPosix(path) {
  return path.split(sep).join("/");
}

/** Walk a directory into `Map<posix-relative-path, { data, mode }>`, skipping symlinks. */
export function collectFiles(root, options = {}) {
  const skipDirs = new Set(options.skipDirs ?? []);
  const files = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = toPosix(relative(root, absolute));
      const mode = statSync(absolute).mode & 0o111 ? 0o755 : 0o644;
      files.set(rel, { data: readFileSync(absolute), mode });
    }
  };
  walk(root);
  return files;
}

function npmCliPath(script = "npm-cli.js") {
  const nodeDir = dirname(process.execPath);
  const candidates = [
    join(nodeDir, "node_modules", "npm", "bin", script),
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", script),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function runNpm(args, cwd) {
  const cli = npmCliPath();
  if (cli) {
    return execFileSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  const isWindows = process.platform === "win32";
  return execFileSync(isWindows ? "npm.cmd" : "npm", args, {
    cwd,
    encoding: "utf8",
    shell: isWindows,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Build the payload tarball: the `npm pack` contents of the built package plus
 * the production dependency tree (`--omit=dev --omit=optional`).
 */
export function buildPayload({ repoRoot = REPO_ROOT, workDir }) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const version = pkg.version;
  const packDir = join(workDir, "pack");
  mkdirSync(packDir, { recursive: true });
  const packed = runNpm(["pack", "--pack-destination", packDir], repoRoot).trim().split(/\r?\n/).pop();
  const tarball = join(packDir, packed);
  if (!existsSync(tarball)) throw new Error(`npm pack did not produce ${tarball}`);

  const staging = join(workDir, "payload");
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const entries = unpackTarGz(readFileSync(tarball));
  let fileCount = 0;
  for (const [name, entry] of entries) {
    const rel = name.replace(/^package\//, "");
    if (!rel || rel.startsWith("..") || rel.includes("\\")) throw new Error(`unsafe package path: ${name}`);
    const target = join(staging, ...rel.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.data);
    if (entry.mode & 0o111) chmodSync(target, 0o755);
    fileCount += 1;
  }

  const depsDir = join(workDir, "deps");
  rmSync(depsDir, { recursive: true, force: true });
  mkdirSync(depsDir, { recursive: true });
  copyFileSync(join(repoRoot, "package.json"), join(depsDir, "package.json"));
  copyFileSync(join(repoRoot, "package-lock.json"), join(depsDir, "package-lock.json"));
  runNpm(
    ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"],
    depsDir,
  );
  const nodeModules = join(depsDir, "node_modules");
  if (!existsSync(nodeModules)) throw new Error("npm ci --omit=dev produced no node_modules");
  cpSync(nodeModules, join(staging, "node_modules"), {
    recursive: true,
    filter: (source) => {
      const base = source.split(sep).pop();
      return base !== ".bin" && base !== ".package-lock.json";
    },
  });

  const files = collectFiles(staging);
  const payload = packTarGz(files);
  const payloadPath = join(workDir, "payload.tgz");
  writeFileSync(payloadPath, payload);
  const versionPath = join(workDir, "version.txt");
  writeFileSync(versionPath, `${version}\n`);
  return {
    version,
    payloadPath,
    versionPath,
    packageFiles: fileCount,
    payloadFiles: files.size,
    payloadBytes: payload.length,
  };
}

export function buildSeaBlob({ repoRoot = REPO_ROOT, workDir, payloadPath, versionPath }) {
  const configPath = join(workDir, "sea-config.json");
  const blobPath = join(workDir, "sea-prep.blob");
  const config = {
    main: join(repoRoot, "scripts", "sea-launcher.cjs"),
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: {
      "payload.tgz": payloadPath,
      "version.txt": versionPath,
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  execFileSync(process.execPath, ["--experimental-sea-config", configPath], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!existsSync(blobPath)) throw new Error(`SEA blob was not produced: ${blobPath}`);
  return blobPath;
}

function findSigntool() {
  const probe = spawnSync("signtool", ["/?"], { stdio: "ignore" });
  if (!probe.error) return "signtool";
  const kits = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  if (!existsSync(kits)) return null;
  for (const version of readdirSync(kits).sort().reverse()) {
    const candidate = join(kits, version, "x64", "signtool.exe");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function runPostject(outputPath, blobPath, platform) {
  const args = [outputPath, "NODE_SEA_BLOB", blobPath, "--sentinel-fuse", SEA_FUSE];
  if (platform === "darwin") args.push("--macho-segment-name", "NODE_SEA");
  const npxCli = npmCliPath("npx-cli.js");
  if (npxCli) {
    execFileSync(process.execPath, [npxCli, "--yes", POSTJECT_SPEC, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    return;
  }
  const isWindows = platform === "win32";
  execFileSync(isWindows ? "npx.cmd" : "npx", ["--yes", POSTJECT_SPEC, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    shell: isWindows,
  });
}

export function injectSea({ nodeBinary, blobPath, outputPath, platform = process.platform }) {
  mkdirSync(dirname(outputPath), { recursive: true });
  copyFileSync(nodeBinary, outputPath);
  if (platform !== "win32") chmodSync(outputPath, 0o755);
  if (platform === "win32") {
    const signtool = findSigntool();
    if (signtool) {
      spawnSync(signtool, ["remove", "/s", outputPath], { stdio: "ignore" });
    }
  } else if (platform === "darwin") {
    spawnSync("codesign", ["--remove-signature", outputPath], { stdio: "ignore" });
  }
  runPostject(outputPath, blobPath, platform);
  if (platform === "darwin") {
    execFileSync("codesign", ["--sign", "-", outputPath], { stdio: ["ignore", "pipe", "pipe"] });
  }
  return outputPath;
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function parseArgs(argv) {
  const options = {
    outputDir: join(REPO_ROOT, "release-artifacts"),
    nodeBinary: process.execPath,
    skipInject: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--output-dir") options.outputDir = resolve(argv[++i]);
    else if (arg === "--node") options.nodeBinary = resolve(argv[++i]);
    else if (arg === "--skip-inject") options.skipInject = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/build-standalone.mjs [--output-dir DIR] [--node NODE_BINARY] [--skip-inject]",
      );
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const workDir = mkdtempSync(join(tmpdir(), "dirgha-standalone-"));
  try {
    const payload = buildPayload({ workDir });
    const blobPath = buildSeaBlob({
      workDir,
      payloadPath: payload.payloadPath,
      versionPath: payload.versionPath,
    });
    const name = assetName(payload.version);
    const outputPath = join(options.outputDir, name);
    if (!options.skipInject) {
      injectSea({ nodeBinary: options.nodeBinary, blobPath, outputPath });
    }
    const summary = {
      asset: name,
      path: outputPath,
      version: payload.version,
      platform: platformLabel(),
      node: process.version,
      packageFiles: payload.packageFiles,
      payloadFiles: payload.payloadFiles,
      payloadBytes: payload.payloadBytes,
      blobBytes: statSync(blobPath).size,
      injected: !options.skipInject,
    };
    if (!options.skipInject) {
      summary.bytes = statSync(outputPath).size;
      summary.sha256 = sha256File(outputPath);
      writeFileSync(`${outputPath}.sha256`, `${summary.sha256}  ${name}\n`);
    }
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
