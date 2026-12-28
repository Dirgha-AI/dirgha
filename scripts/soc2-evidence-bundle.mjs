#!/usr/bin/env node
/**
 * Dirgha SOC 2 Type I evidence-bundle builder.
 *
 * Produces a deterministic, immutable evidence zip from a clean git HEAD:
 *   - refuses a dirty worktree (unless --allow-dirty, which is recorded);
 *   - hashes every evidence file named by the control map (sha256 + bytes);
 *   - runs the evidence commands (with --with-tests) and records exit codes
 *     and parsed summaries (no wall-clock timings, so the zip is reproducible);
 *   - writes a sorted, fixed-mtime, UTF-8 zip and a .sha256 sidecar.
 *
 * Two runs at the same HEAD with the same flags produce byte-identical zips.
 * The bundle is readiness evidence for an auditor; it is not an audit opinion
 * or a certification.
 *
 * Usage:
 *   node scripts/soc2-evidence-bundle.mjs --repo <dir> \
 *        [--controls docs/security/soc2-controls.json] \
 *        --out <bundle.zip> [--with-tests] [--allow-dirty]
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

function parseArgs(argv) {
  const out = { repo: process.cwd(), controls: null, out: null, withTests: false, allowDirty: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--repo") out.repo = argv[++i];
    else if (a === "--controls") out.controls = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--with-tests") out.withTests = true;
    else if (a === "--allow-dirty") out.allowDirty = true;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: node soc2-evidence-bundle.mjs --repo <dir> --controls <json> --out <zip> [--with-tests] [--allow-dirty]");
      process.exit(0);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const repo = resolve(args.repo);
const controlsPath = resolve(
  args.controls ||
    join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "security", "soc2-controls.json"),
);
const outPath = resolve(args.out || join(repo, "soc2-evidence-bundle.zip"));

const sha256hex = (buf) => createHash("sha256").update(buf).digest("hex");

function git(gitArgs) {
  const r = spawnSync("git", ["-C", repo, ...gitArgs], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${gitArgs.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

// ---------------------------------------------------------------------------
// 1. HEAD state
// ---------------------------------------------------------------------------
const head = git(["rev-parse", "HEAD"]);
const tree = git(["rev-parse", "HEAD^{tree}"]);
const commitDate = git(["log", "-1", "--format=%cI"]);
const commitUnix = Number(git(["log", "-1", "--format=%ct"]));
const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
const status = git(["status", "--porcelain"]);
const dirty = status.length > 0;
if (dirty && !args.allowDirty) {
  console.error(`refusing to build an evidence bundle from a dirty worktree:\n${status}`);
  process.exit(3);
}
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const changelogTop = readFileSync(join(repo, "CHANGELOG.md"), "utf8").split("\n").slice(0, 6).join("\n");

// ---------------------------------------------------------------------------
// 2. Control map and evidence hashing
// ---------------------------------------------------------------------------
const controlMap = JSON.parse(readFileSync(controlsPath, "utf8"));
if (controlMap.schema !== "dirgha.soc2-control-map/v1") {
  console.error(`unexpected control map schema: ${controlMap.schema}`);
  process.exit(2);
}

function listFiles(path) {
  const abs = join(repo, path);
  if (!existsSync(abs)) return null;
  const st = statSync(abs);
  if (st.isFile()) return [path];
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const child = join(dir, name);
      const cst = statSync(child);
      if (cst.isDirectory()) walk(child);
      else if (cst.isFile()) out.push(relative(repo, child).split(sep).join("/"));
    }
  };
  walk(abs);
  return out;
}

const fileHashes = new Map();
const missingPaths = new Set();
function hashPath(path) {
  if (fileHashes.has(path)) return fileHashes.get(path);
  const files = listFiles(path);
  if (files === null) {
    missingPaths.add(path);
    fileHashes.set(path, null);
    return null;
  }
  const entries = files.map((f) => {
    const buf = readFileSync(join(repo, f));
    return { path: f, sha256: sha256hex(buf), bytes: buf.length };
  });
  const digest = sha256hex(Buffer.from(entries.map((e) => `${e.sha256}  ${e.path}\n`).join(""), "utf8"));
  const value = { path, kind: files.length === 1 && files[0] === path ? "file" : "directory", files: entries, digest };
  fileHashes.set(path, value);
  return value;
}

const controls = [];
const commandList = [];
const seenCommands = new Set();
for (const c of controlMap.controls) {
  const evidence = [];
  const missing = [];
  for (const p of c.evidence || []) {
    const h = hashPath(p);
    if (h === null) missing.push(p);
    else evidence.push({ path: p, kind: h.kind, digest: h.digest, files: h.files });
  }
  for (const cmd of c.commands || []) {
    if (!seenCommands.has(cmd)) {
      seenCommands.add(cmd);
      commandList.push({ id: `CMD-${String(commandList.length + 1).padStart(2, "0")}`, argv: cmd });
    }
  }
  controls.push({
    id: c.id,
    criterion: c.criterion,
    category: c.category,
    control: c.control,
    status: c.status,
    owner: c.owner,
    gap: c.gap ?? null,
    evidence,
    missing,
    commands: c.commands || [],
  });
}

// ---------------------------------------------------------------------------
// 3. Evidence commands (deterministic summaries only)
// ---------------------------------------------------------------------------
function stripAnsi(s) {
  return s.replace(/\u001b\[[0-9;]*m/g, "");
}
function summarize(argv, stdout, stderr, exitCode) {
  const out = stripAnsi(stdout);
  const err = stripAnsi(stderr);
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  let summary = "";
  if (argv.includes("vitest")) {
    const m = /Tests\s+(\d+ passed[^\n]*)/.exec(out);
    summary = m ? `Tests ${m[1].trim()}` : lines.slice(-1)[0] || "";
  } else if (argv.includes("--test")) {
    const pass = /^# pass (\d+)/m.exec(out);
    const fail = /^# fail (\d+)/m.exec(out);
    summary = pass && fail ? `pass ${pass[1]}, fail ${fail[1]}` : lines.slice(-1)[0] || "";
  } else if (argv.includes("test:conformance")) {
    const m = /PASS\s+—\s+([^\n]+)/.exec(out);
    summary = m ? `PASS — ${m[1].trim()}` : lines.slice(-1)[0] || "";
  } else if (argv.includes("demo")) {
    try {
      const d = JSON.parse(out);
      summary = `status ${d.status}; checks ${d.checks.filter((x) => x.ok).length}/${d.checks.length}; tamper refused ${d.tamper && d.tamper.edited && d.tamper.edited.valid === false}`;
    } catch {
      summary = lines.slice(-1)[0] || "";
    }
  } else {
    summary = lines.slice(-1)[0] || err.split("\n").filter(Boolean).slice(-1)[0] || "";
  }
  return summary.slice(0, 300);
}

const commandResults = [];
if (args.withTests) {
  for (const c of commandList) {
    const started = Date.now();
    const r = spawnSync("bash", ["-lc", c.argv], { cwd: repo, encoding: "utf8", timeout: 900000, env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" } });
    const stdout = r.stdout || "";
    const stderr = r.stderr || "";
    const exitCode = r.status === null ? 124 : r.status;
    const deterministic = c.argv.includes("demo --json") || c.argv.includes("docs-truth") || c.argv.includes("evidence-index");
    commandResults.push({
      id: c.id,
      argv: c.argv,
      exit_code: exitCode,
      summary: summarize(c.argv, stdout, stderr, exitCode),
      ...(deterministic ? { stdout_sha256: sha256hex(Buffer.from(stdout, "utf8")) } : {}),
      duration_ms: Date.now() - started,
    });
  }
} else {
  for (const c of commandList) {
    commandResults.push({ id: c.id, argv: c.argv, exit_code: null, summary: "not run (pass --with-tests)", skipped: true });
  }
}

// ---------------------------------------------------------------------------
// 4. Manifest
// ---------------------------------------------------------------------------
const statusCounts = { "evidence-present": 0, partial: 0, gap: 0 };
for (const c of controls) statusCounts[c.status] = (statusCounts[c.status] || 0) + 1;
const uniqueFiles = new Map();
for (const c of controls) {
  for (const ev of c.evidence) {
    for (const f of ev.files) uniqueFiles.set(f.path, { sha256: f.sha256, bytes: f.bytes });
  }
}
const manifest = {
  schema: "dirgha.soc2-evidence-bundle/v1",
  bundle_timestamp: commitDate,
  source: {
    repository: "Dirgha-AI/dirgha",
    head,
    tree,
    branch,
    commit_date: commitDate,
    dirty,
    package_version: pkg.version,
    changelog_top: changelogTop,
  },
  control_map: {
    schema: controlMap.schema,
    as_of: controlMap.as_of,
    controls_total: controls.length,
    status_counts: statusCounts,
    missing_paths: [...missingPaths].sort(),
  },
  commands: commandResults.map(({ duration_ms, ...rest }) => rest),
  files: [...uniqueFiles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, v]) => ({ path, sha256: v.sha256, bytes: v.bytes })),
  controls,
};
const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");

// ---------------------------------------------------------------------------
// 5. Deterministic ZIP writer (fixed mtime, sorted entries, UTF-8, deflate)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function dosDateTime(unixSeconds) {
  const d = new Date(unixSeconds * 1000);
  let year = d.getUTCFullYear();
  if (year < 1980) return { time: 0, date: (1 << 5) | 1 };
  const date = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
  return { time, date };
}
const { time: DOS_TIME, date: DOS_DATE } = dosDateTime(commitUnix);

function buildZip(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const entries = [];
entries.push({
  name: "README.txt",
  data: Buffer.from(
    [
      "Dirgha SOC 2 Type I evidence bundle (readiness evidence; not an audit opinion or certification)",
      `HEAD ${head} (${commitDate})`,
      `Controls: ${controls.length} (evidence-present ${statusCounts["evidence-present"]}, partial ${statusCounts.partial}, gap ${statusCounts.gap})`,
      `Files hashed: ${uniqueFiles.size}; missing paths: ${missingPaths.size}`,
      "",
      "This bundle is deterministic: two builds at the same HEAD with the same flags are byte-identical.",
      "It is evidence for an auditor, not an audit opinion or a certification.",
      "",
    ].join("\n"),
    "utf8",
  ),
});
entries.push({ name: "manifest.json", data: manifestBytes });
for (const [path, v] of [...uniqueFiles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
  entries.push({ name: `evidence/${path}`, data: readFileSync(join(repo, path)) });
}
for (const r of commandResults) {
  const { duration_ms, ...stable } = r;
  entries.push({ name: `commands/${r.id}.json`, data: Buffer.from(JSON.stringify(stable, null, 2) + "\n", "utf8") });
}

const zip = buildZip(entries);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, zip);
const zipSha = sha256hex(zip);
writeFileSync(`${outPath}.sha256`, `${zipSha}  ${outPath.split("/").pop()}\n`);

const summary = {
  out: outPath,
  sha256: zipSha,
  bytes: zip.length,
  entries: entries.length,
  head,
  tree,
  dirty,
  controls: controls.length,
  status_counts: statusCounts,
  files_hashed: uniqueFiles.size,
  missing_paths: [...missingPaths].sort(),
  commands: commandResults.map((r) => ({ id: r.id, argv: r.argv, exit_code: r.exit_code, summary: r.summary })),
};
console.log(JSON.stringify(summary, null, 2));
process.exit(missingPaths.size === 0 && commandResults.every((r) => r.exit_code === null || r.exit_code === 0) ? 0 : 1);
