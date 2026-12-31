#!/usr/bin/env node
/**
 * Build a deterministic, source-only air-gap bundle for the control plane.
 * Apache-2.0. No dependency resolution, network access, or Docker daemon is
 * required. If a locally built image exists it is saved; otherwise the bundle
 * explicitly records image.payload = "not-included".
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync, readFileSync, readdirSync, lstatSync, realpathSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

export const BUNDLE_ROOT = "dirgha-airgap";
export const MANIFEST_PATH = `${BUNDLE_ROOT}/manifest.json`;
export const CHECKSUM_PATH = `${BUNDLE_ROOT}/SHA256SUMS.txt`;
export const REQUIRED_FILES = Object.freeze([
  "manifest.json",
  "SHA256SUMS.txt",
  "package.json",
  "package-lock.json",
  "packages/control-plane/package.json",
  "packages/control-plane/package-lock.json",
  "packages/control-plane/src/server.ts",
  "packages/integrations/src/audit.mjs",
  "packages/integrations/src/events.mjs",
  "packages/integrations/src/vault.mjs",
  "src/spend/ledger.ts",
  "src/evidence/canonical.ts",
  "deploy/Dockerfile",
  "deploy/compose/docker-compose.yml",
  "deploy/airgap/.env.example",
  "deploy/airgap/README.md",
  "scripts/build-airgap-bundle.mjs",
  "scripts/verify-airgap-bundle.mjs",
].map((path) => `${BUNDLE_ROOT}/${path}`));
export const EXECUTABLE_FILES = Object.freeze([
  `${BUNDLE_ROOT}/scripts/build-airgap-bundle.mjs`,
  `${BUNDLE_ROOT}/scripts/verify-airgap-bundle.mjs`,
]);

const BLOCK_SIZE = 512;
const encoder = new TextEncoder();

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function octal(value, length) {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

function tarHeader(name, size, mode) {
  const nameBytes = encoder.encode(name);
  if (nameBytes.length > 100) throw new Error(`tar path is too long: ${name}`);
  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(name, 0, 100, "utf8");
  header.write(octal(mode, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii");
  header.write(octal(0, 8), 116, 8, "ascii");
  header.write(octal(size, 12), 124, 12, "ascii");
  header.write(octal(0, 12), 136, 12, "ascii");
  header.write(" ".repeat(8), 148, 8, "ascii");
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

/** Pack only regular files. All tar metadata is fixed for byte reproducibility. */
export function packTarGz(files) {
  const chunks = [];
  for (const path of [...files.keys()].sort()) {
    const value = files.get(path);
    const data = Buffer.isBuffer(value) ? value : value?.data;
    if (!Buffer.isBuffer(data)) throw new Error(`not a buffer: ${path}`);
    const mode = Number.isInteger(value?.mode) ? value.mode & 0o777 : EXECUTABLE_FILES.includes(path) ? 0o755 : 0o644;
    chunks.push(tarHeader(path, data.length, mode));
    chunks.push(data);
    const padding = (BLOCK_SIZE - (data.length % BLOCK_SIZE)) % BLOCK_SIZE;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return gzipSync(Buffer.concat(chunks), { mtime: 0 });
}

/**
 * Minimal, strict tar.gz reader used by the verifier. It never extracts files
 * and rejects links, special files, PAX/GNU extensions and traversal names.
 */
export function unpackTarGz(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) {
    throw new Error("not a gzip archive");
  }
  const tar = new Uint8Array(gunzipSync(buffer));
  const files = new Map();
  let offset = 0;
  let sawEnd = false;
  while (offset + BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    if (header.every((byte) => byte === 0)) {
      sawEnd = true;
      break;
    }
    const field = (start, length) => {
      const end = header.indexOf(0, start);
      return new TextDecoder().decode(header.subarray(start, end < 0 ? start + length : Math.min(end, start + length)));
    };
    const name = field(0, 100);
    const prefix = field(345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const type = field(156, 1);
    const mode = parseTarNumber(header.subarray(100, 108));
    const size = parseTarNumber(header.subarray(124, 136));
    let checksum = 0;
    for (let i = 0; i < BLOCK_SIZE; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    const expected = parseTarNumber(header.subarray(148, 156));
    if (checksum !== expected) throw new Error(`tar checksum mismatch: ${name}`);
    if (!Number.isSafeInteger(size) || size < 0 || size > 1024 ** 3) throw new Error(`invalid tar size: ${name}`);
    if (type !== "0" && type !== "") throw new Error(`non-regular tar entry: ${name}`);
    if (files.has(fullName)) throw new Error(`duplicate tar entry: ${fullName}`);
    if (files.size >= 10000) throw new Error("too many tar entries");
    offset += BLOCK_SIZE;
    if (offset + size > tar.length) throw new Error(`truncated tar entry: ${name}`);
    files.set(fullName, { data: Buffer.from(tar.subarray(offset, offset + size)), mode });
    offset += Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
  }
  if (!sawEnd) throw new Error("tar end marker missing");
  return files;
}

export function parseTarNumber(bytes) {
  const text = new TextDecoder().decode(bytes).replace(/\0.*$/s, "").trim();
  if (!/^[0-7]+$/.test(text)) throw new Error("invalid tar numeric field");
  return Number.parseInt(text, 8);
}

export function validateEntryPath(name) {
  if (typeof name !== "string" || !name.startsWith(`${BUNDLE_ROOT}/`) || name.length > 240) {
    throw new Error(`invalid bundle path: ${JSON.stringify(name)}`);
  }
  const rel = name.slice(BUNDLE_ROOT.length + 1);
  if (!rel || rel.includes("\\") || rel.includes(":") || isAbsolute(rel) ||
      rel.split("/").some((part) => !part || part === "." || part === "..") ||
      /[\x00-\x1f\x7f]/.test(rel)) {
    throw new Error(`unsafe bundle path: ${JSON.stringify(name)}`);
  }
  return rel;
}

function forbiddenSourcePath(rel) {
  const parts = rel.split(/[\\/]/);
  const base = parts.at(-1).toLowerCase();
  if (base === ".env" || base.endsWith(".env") || (base.startsWith(".env") && base !== ".env.example")) return "environment file";
  if (base === "node_modules" || base === ".git" || base === ".dirgha" || base === "data") return "dependency/VCS/user-data directory";
  if (base === "id_rsa" || base === "id_ed25519" || base === "credentials" || base === "credentials.json") return "credential file";
  if (/\.(key|pem|p12|pfx|sqlite|sqlite3|db)$/i.test(base)) return "credential/database file";
  return null;
}

function assertInside(root, target) {
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path escapes source root: ${target}`);
  const realRoot = realpathSync(root);
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new Error(`symbolic links are not bundled: ${target}`);
  }
  const realTarget = realpathSync(current);
  const realRel = relative(realRoot, realTarget);
  if (realRel.startsWith("..") || isAbsolute(realRel)) throw new Error(`path escapes source root: ${target}`);
}

function copyTree(root, sourceRelative, files) {
  const source = join(root, sourceRelative);
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`symbolic links are not bundled: ${sourceRelative}`);
  if (stat.isFile()) {
    const forbidden = forbiddenSourcePath(sourceRelative);
    if (forbidden) throw new Error(`refusing to bundle ${forbidden}: ${sourceRelative}`);
    files.set(`${BUNDLE_ROOT}/${sourceRelative.split(sep).join("/")}`, readFileSync(source));
    return;
  }
  if (!stat.isDirectory()) throw new Error(`special file is not bundled: ${sourceRelative}`);
  for (const entry of readdirSync(source).sort()) {
    const childRelative = join(sourceRelative, entry);
    const forbidden = forbiddenSourcePath(childRelative);
    if (forbidden) throw new Error(`refusing to bundle ${forbidden}: ${childRelative}`);
    copyTree(root, childRelative, files);
  }
}

function parseArgs(argv) {
  const options = {
    root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    output: null, imageTag: "dirgha/control-plane:local", includeImage: "auto",
    version: null, commit: null, platform: "linux/amd64", help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const flags = {
      "--root": "root", "--output": "output", "--image-tag": "imageTag",
      "--version": "version", "--commit": "commit", "--platform": "platform",
    };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--include-image") options.includeImage = true;
    else if (arg === "--no-image") options.includeImage = false;
    else if (flags[arg]) {
      if (++i >= argv.length) throw new Error(`missing value for ${arg}`);
      options[flags[arg]] = argv[i];
    } else throw new Error(`unknown argument: ${arg}`);
  }
  options.root = resolve(options.root);
  if (!/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(options.platform)) {
    throw new Error("--platform must have the form os/architecture");
  }
  if (options.version !== null && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(options.version)) {
    throw new Error("--version must be a semantic version");
  }
  return options;
}

function git(root, args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return null; }
}

function collectImage(options) {
  const result = {
    payload: "not-included", status: "not-included", reference: options.imageTag,
    archive: "images/dirgha-control-plane.tar", reason: "local image not present",
  };
  if (options.includeImage !== "auto" && options.includeImage !== true) {
    result.reason = "image collection disabled for this build";
    return { info: result, data: null };
  }
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10000 });
    const inspect = JSON.parse(execFileSync("docker", ["image", "inspect", options.imageTag], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000,
    }))[0];
    const archive = execFileSync("docker", ["save", options.imageTag], {
      stdio: ["ignore", "pipe", "pipe"], timeout: 300000, maxBuffer: 1024 ** 3,
    });
    result.payload = "included";
    result.status = "included";
    result.digest = inspect.Id ?? null;
    result.architecture = `${inspect.Os ?? "linux"}/${inspect.Architecture ?? "unknown"}`;
    result.reason = null;
    return { info: result, data: archive };
  } catch (error) {
    if (options.includeImage === true) throw new Error(`cannot include image ${options.imageTag}: ${error.message}`);
    result.reason = "Docker CLI/daemon or the local image is unavailable; load an image before an offline install";
    return { info: result, data: null };
  }
}

export async function buildBundle(options) {
  const root = options.root;
  const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const planePackage = JSON.parse(readFileSync(join(root, "packages/control-plane/package.json"), "utf8"));
  const version = options.version ?? rootPackage.version;
  if (options.version != null && options.version !== rootPackage.version) throw new Error("--version must match root package.json");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("package.json has an invalid version");
  const commit = options.commit ?? git(root, ["rev-parse", "HEAD"]) ?? "unknown";
  if (!/^[0-9a-f]{40}$|^unknown$/.test(commit)) throw new Error("--commit must be a full 40-character SHA");
  const dirty = git(root, ["status", "--porcelain", "--untracked-files=no"]) !== null &&
    git(root, ["status", "--porcelain", "--untracked-files=no"]) !== "";
  const sourcePaths = [
    "package.json",
    "package-lock.json",
    "packages/control-plane/package.json",
    "packages/control-plane/package-lock.json",
    "packages/control-plane/src",
    "packages/integrations/src/audit.mjs",
    "packages/integrations/src/events.mjs",
    "packages/integrations/src/vault.mjs",
    "src/spend",
    "src/evidence/canonical.ts",
    "deploy/Dockerfile",
    "deploy/compose/docker-compose.yml",
    "deploy/airgap/.env.example",
    "deploy/airgap/README.md",
    "scripts/build-airgap-bundle.mjs",
    "scripts/verify-airgap-bundle.mjs",
  ];
  const files = new Map();
  for (const path of sourcePaths) {
    assertInside(root, join(root, path));
    copyTree(root, path, files);
  }
  const image = collectImage(options);
  if (image.data) files.set(`${BUNDLE_ROOT}/${image.info.archive}`, image.data);
  const entries = [...files.entries()]
    .map(([path, data]) => ({ path, bytes: data.length, mode: EXECUTABLE_FILES.includes(path) ? "0755" : "0644", sha256: sha256(data) }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const manifest = {
    schemaVersion: 1,
    artifact: "dirgha-airgap-bundle",
    version,
    commit,
    platform: options.platform,
    source: { dirty, controlPlaneVersion: planePackage.version },
    exclusions: ["environment files except .env.example", "credentials and private keys", "databases and user data", "node_modules", ".git", "~/.dirgha"],
    image: image.info,
    files: entries,
  };
  const manifestData = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  files.set(MANIFEST_PATH, manifestData);
  const checksumFiles = [...files.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  files.set(CHECKSUM_PATH, Buffer.from(checksumFiles.map(([path, data]) => `${sha256(data)}  ${path}`).join("\n") + "\n"));
  const output = options.output ?? join(root, "artifacts", "airgap", `dirgha-control-plane-${version}-${options.platform.replace("/", "-")}.tar.gz`);
  mkdirSync(dirname(output), { recursive: true });
  const archive = packTarGz(files);
  writeFileSync(output, archive);
  return { output, manifest, archiveBytes: archive.length };
}

const HELP = `Usage: node scripts/build-airgap-bundle.mjs [options]

  --root PATH          Source checkout (default: repository root)
  --output PATH        Output .tar.gz (default: artifacts/airgap/...)
  --version VERSION    Require the root package version to equal this value
  --commit SHA         Override recorded source commit (40 hex characters)
  --platform OS/ARCH   Recorded image platform (default: linux/amd64)
  --image-tag REF      Local image to save when available (default: dirgha/control-plane:local)
  --include-image      Fail rather than fall back if the image cannot be saved
  --no-image           Disable Docker probing for a source-only bundle
  --help               Show this help

No network access is performed. Environment files, credentials, databases,
user data, dependency trees and Git metadata are never copied.`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log(HELP);
    else {
      const result = await buildBundle(options);
      console.log(JSON.stringify({ output: result.output, bytes: result.archiveBytes, version: result.manifest.version, commit: result.manifest.commit, platform: result.manifest.platform, image: result.manifest.image.payload }, null, 2));
    }
  } catch (error) {
    console.error(`air-gap bundle build failed: ${error.message}`);
    process.exitCode = 1;
  }
}
