#!/usr/bin/env node
/**
 * benchmark-release.mjs — build, sign and verify immutable benchmark release reports.
 *
 * Marketing copy links to a dated release report instead of embedding volatile
 * numbers. This script turns a citable set into `benchmarks/releases/<tag>.json`
 * and `<tag>.md`, appends the hashes to `benchmarks/releases/index.json`, points
 * `release-manifest.json` at the report, and refuses to overwrite an existing
 * report with different content (immutability).
 *
 * Gates (fail closed):
 *   - tag is a stable semver tag `vX.Y.Z` (no prerelease suffix);
 *   - release notes are non-empty;
 *   - docs-freeze-gate, docs-truth and release-truth pass on the repository;
 *   - the citable set has schema `dirgha.citable-set/1`, rows with the required
 *     fields, and no retracted figure or competitor name;
 *   - an existing `benchmarks/releases/<tag>.*` is byte-identical.
 *
 * Zero dependencies (Node 22+ builtins only; `cosign` only with `--sign`).
 * Exit codes: 0 clean, 1 gate or verification failure, 2 usage error. Apache-2.0.
 *
 * Usage:
 *   node scripts/benchmark-release.mjs --tag vX.Y.Z --repo-root <dir>
 *        [--citable-set <file>] [--release-notes <file>] [--release-json <file>]
 *        [--commit <sha>] [--released-at <iso>] [--today YYYY-MM-DD]
 *        [--dry-run] [--sign] [--check] [--preflight] [--json]
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");
const STABLE_TAG = /^v\d+\.\d+\.\d+$/;
const REQUIRED_ROW_FIELDS = ["id", "figure", "corpus", "configuration", "date"];

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function validateTag(tag) {
  if (!tag || !STABLE_TAG.test(tag)) return `tag "${tag}" is not a stable semver tag (vX.Y.Z; prerelease tags are refused)`;
  return null;
}

export function loadFreezePatterns(root) {
  const file = path.join(root, "config", "docs-freeze.json");
  if (!fs.existsSync(file)) return { retracted: [], competitors: [] };
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  return { retracted: config.retractedFigures ?? [], competitors: config.competitorNames ?? [] };
}

export function scanText(text, patterns) {
  const hits = [];
  for (const entry of patterns.retracted ?? []) {
    const match = text.match(new RegExp(entry.pattern, entry.flags ?? ""));
    if (match) hits.push(`retracted figure "${match[0]}" (${entry.id})`);
  }
  for (const name of patterns.competitors ?? []) {
    const re = new RegExp(`(?<![A-Za-z0-9-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9-])`);
    if (re.test(text)) hits.push(`competitor name "${name}"`);
  }
  return hits;
}

export function validateCitableSet(citableSet, patterns) {
  const errors = [];
  if (!citableSet || typeof citableSet !== "object") return ["citable set is not an object"];
  if (citableSet.schema !== "dirgha.citable-set/1") errors.push(`unexpected schema "${citableSet.schema}"`);
  if (!Array.isArray(citableSet.rows) || citableSet.rows.length === 0) errors.push("citable set has no rows");
  for (const [index, row] of (citableSet.rows ?? []).entries()) {
    for (const field of REQUIRED_ROW_FIELDS) {
      if (typeof row[field] !== "string" || !row[field]) errors.push(`rows[${index}] is missing "${field}"`);
    }
    for (const hit of scanText(JSON.stringify(row), patterns)) errors.push(`rows[${index}] (${row.id ?? "?"}): ${hit}`);
  }
  for (const hit of scanText(JSON.stringify(citableSet.real_repo ?? {}), patterns)) errors.push(`real_repo: ${hit}`);
  return errors;
}

export function renderMarkdown(report) {
  const lines = [];
  lines.push(`# Dirgha benchmark release ${report.tag}`);
  lines.push("");
  lines.push(`- Tag: ${report.tag}`);
  lines.push(`- Commit: ${report.commit}`);
  lines.push(`- Released: ${report.released_at}`);
  lines.push(`- Generated: ${report.generated_at}`);
  lines.push("- Self-attested; not an independent audit.");
  lines.push("");
  lines.push("## Rows");
  lines.push("");
  lines.push("| ID | Figure | Corpus | Configuration | Command | Date | Engine | Record |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const row of report.rows) {
    lines.push(`| ${row.id} | ${row.figure} | ${row.corpus} | ${row.configuration} | ${row.command ?? ""} | ${row.date} | ${row.engine ?? ""} | ${row.record ?? ""} |`);
  }
  lines.push("");
  if (report.real_repo) {
    lines.push("## Real-repo baseline");
    lines.push("");
    for (const [key, value] of Object.entries(report.real_repo)) lines.push(`- ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
    lines.push("");
  }
  lines.push("## Source pins");
  lines.push("");
  for (const pin of report.source_pins) lines.push(`- ${pin.repo} \`${pin.path}\` @ ${pin.commit ?? "unpinned"} sha256 \`${pin.sha256}\``);
  lines.push("");
  lines.push("## Verification");
  lines.push("");
  for (const [key, value] of Object.entries(report.verification)) lines.push(`- ${key}: ${value}`);
  lines.push("");
  lines.push("## Release notes");
  lines.push("");
  lines.push(report.release_notes.trim());
  lines.push("");
  return lines.join("\n");
}

export function buildReport({ tag, commit, releasedAt, generatedAt, citableSet, notes, verification, citablePath, citableRaw }) {
  const version = tag.replace(/^v/, "");
  const report = {
    schema: "dirgha.benchmark-release/1",
    tag,
    version,
    commit,
    released_at: releasedAt,
    generated_at: generatedAt,
    source_pins: [
      {
        repo: "Dirgha-AI/arniko",
        path: citablePath ?? "benchmark/citable-set.json",
        commit: citableSet.commit ?? null,
        sha256: sha256(citableRaw ?? JSON.stringify(citableSet)),
      },
    ],
    rows: citableSet.rows,
    real_repo: citableSet.real_repo ?? null,
    toolchain: citableSet.toolchain ?? null,
    release_notes: notes.trim(),
    verification,
    markdown_sha256: "",
    signature: null,
  };
  const markdown = renderMarkdown(report);
  report.markdown_sha256 = sha256(markdown);
  return { report, markdown };
}

export function runGate(root, script, args) {
  const file = path.join(root, script);
  if (!fs.existsSync(file)) return { ok: false, reason: `${script} is missing` };
  const result = spawnSync(process.execPath, [file, ...args], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) return { ok: false, reason: `${script} failed: ${(result.stdout || result.stderr || "").trim().split("\n").slice(-3).join(" | ")}` };
  return { ok: true, reason: "pass" };
}

export function verifyGates(root, tag) {
  const verification = {};
  const failures = [];
  const freeze = runGate(root, "scripts/docs-freeze-gate.mjs", ["--repo", ".", "--name", "dirgha"]);
  verification.docs_freeze_gate = freeze.ok ? "pass" : `fail: ${freeze.reason}`;
  if (!freeze.ok) failures.push(freeze.reason);
  for (const [key, script] of [["docs_truth", "scripts/docs-truth.mjs"], ["release_truth", "scripts/release-truth.mjs"]]) {
    if (!fs.existsSync(path.join(root, script))) {
      verification[key] = "not present";
      continue;
    }
    const result = runGate(root, script, []);
    verification[key] = result.ok ? "pass" : `fail: ${result.reason}`;
    if (!result.ok) failures.push(result.reason);
  }
  return { verification, failures };
}

export function checkImmutability(root, tag, jsonText, markdown) {
  const dir = path.join(root, "benchmarks", "releases");
  const jsonPath = path.join(dir, `${tag}.json`);
  const mdPath = path.join(dir, `${tag}.md`);
  if (fs.existsSync(jsonPath) && fs.readFileSync(jsonPath, "utf8") !== jsonText) return `benchmarks/releases/${tag}.json already exists with different content (immutable)`;
  if (fs.existsSync(mdPath) && fs.readFileSync(mdPath, "utf8") !== markdown) return `benchmarks/releases/${tag}.md already exists with different content (immutable)`;
  return null;
}

export function writeRelease(root, report, markdown) {
  const dir = path.join(root, "benchmarks", "releases");
  fs.mkdirSync(dir, { recursive: true });
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  const jsonPath = path.join(dir, `${report.tag}.json`);
  const mdPath = path.join(dir, `${report.tag}.md`);
  fs.writeFileSync(jsonPath, jsonText);
  fs.writeFileSync(mdPath, markdown);

  const indexPath = path.join(dir, "index.json");
  const index = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, "utf8")) : { schema: "dirgha.benchmark-release-index/1", releases: [] };
  const entry = {
    tag: report.tag,
    date: report.released_at,
    commit: report.commit,
    json: `benchmarks/releases/${report.tag}.json`,
    markdown: `benchmarks/releases/${report.tag}.md`,
    json_sha256: sha256(jsonText),
    markdown_sha256: report.markdown_sha256,
    signature: report.signature,
    source_pins: report.source_pins,
    verification: report.verification,
  };
  const existing = index.releases.findIndex((item) => item.tag === report.tag);
  if (existing === -1) index.releases.push(entry);
  else index.releases[existing] = entry;
  fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);

  const manifestPath = path.join(root, "release-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.stable_tag = report.tag;
  manifest.version = report.version;
  manifest.released_at = report.released_at;
  manifest.benchmark_release = {
    tag: report.tag,
    json: `benchmarks/releases/${report.tag}.json`,
    markdown: `benchmarks/releases/${report.tag}.md`,
    signature: report.signature,
    sha256: sha256(jsonText),
    url: `https://github.com/Dirgha-AI/dirgha/blob/main/benchmarks/releases/${report.tag}.md`,
  };
  manifest.updated_at = `${report.generated_at}T00:00:00Z`;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { jsonPath, mdPath, indexPath, manifestPath };
}

export function checkRelease(root) {
  const findings = [];
  const dir = path.join(root, "benchmarks", "releases");
  const indexPath = path.join(dir, "index.json");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "release-manifest.json"), "utf8"));
  if (!fs.existsSync(indexPath)) {
    return manifest.benchmark_release ? ["benchmarks/releases/index.json is missing"] : [];
  }
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  for (const entry of index.releases ?? []) {
    for (const [key, hashKey] of [["json", "json_sha256"], ["markdown", "markdown_sha256"]]) {
      const file = path.join(root, entry[key]);
      if (!fs.existsSync(file)) {
        findings.push(`index: ${entry[key]} is missing`);
        continue;
      }
      if (sha256(fs.readFileSync(file, "utf8")) !== entry[hashKey]) findings.push(`index: ${entry[key]} sha256 does not match`);
    }
  }
  const bench = manifest.benchmark_release;
  if (bench) {
    const jsonPath = path.join(root, bench.json);
    if (!fs.existsSync(jsonPath)) findings.push(`release-manifest.json: ${bench.json} is missing`);
    else if (sha256(fs.readFileSync(jsonPath, "utf8")) !== bench.sha256) findings.push("release-manifest.json: benchmark_release.sha256 does not match");
    if (!index.releases.some((entry) => entry.tag === bench.tag)) findings.push(`release-manifest.json: benchmark_release.tag ${bench.tag} is not in index.json`);
  }
  return findings;
}

function parseArgs(argv) {
  const args = { tag: "", root: DEFAULT_ROOT, citableSet: "", releaseNotes: "", releaseJson: "", commit: "", releasedAt: "", today: new Date().toISOString().slice(0, 10), dryRun: false, sign: false, check: false, preflight: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") args.tag = argv[++i];
    else if (arg === "--repo-root") args.root = argv[++i];
    else if (arg === "--citable-set") args.citableSet = argv[++i];
    else if (arg === "--release-notes") args.releaseNotes = argv[++i];
    else if (arg === "--release-json") args.releaseJson = argv[++i];
    else if (arg === "--commit") args.commit = argv[++i];
    else if (arg === "--released-at") args.releasedAt = argv[++i];
    else if (arg === "--today") args.today = argv[++i];
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--sign") args.sign = true;
    else if (arg === "--check") args.check = true;
    else if (arg === "--preflight") args.preflight = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  return args;
}

function gitHead(root) {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`benchmark-release: ${error.message}`);
    return 2;
  }
  if (args.help) {
    console.log("usage: node scripts/benchmark-release.mjs --tag vX.Y.Z [--repo-root <dir>] [--citable-set <file>] [--release-notes <file>] [--release-json <file>] [--dry-run] [--sign] [--check] [--preflight] [--json]");
    return 0;
  }
  const root = path.resolve(args.root);
  if (args.check) {
    const findings = checkRelease(root);
    if (args.json) console.log(JSON.stringify({ clean: findings.length === 0, findings }, null, 2));
    else if (findings.length === 0) console.log("benchmark-release: clean");
    else for (const item of findings) console.log(item);
    return findings.length === 0 ? 0 : 1;
  }
  const tagError = validateTag(args.tag);
  if (tagError) {
    console.error(`benchmark-release: ${tagError}`);
    return 1;
  }
  const patterns = loadFreezePatterns(root);
  const citablePath = args.citableSet || path.join(root, "benchmark", "citable-set.json");
  if (!fs.existsSync(citablePath)) {
    console.error(`benchmark-release: citable set not found at ${citablePath}`);
    return 1;
  }
  const citableRaw = fs.readFileSync(citablePath, "utf8");
  let citableSet;
  try {
    citableSet = JSON.parse(citableRaw);
  } catch (error) {
    console.error(`benchmark-release: citable set is not valid JSON: ${error.message}`);
    return 1;
  }
  const citableErrors = validateCitableSet(citableSet, patterns);
  if (citableErrors.length > 0) {
    console.error(`benchmark-release: citable set rejected:\n  ${citableErrors.join("\n  ")}`);
    return 1;
  }
  let notes = "";
  let releasedAt = args.releasedAt;
  if (args.releaseJson) {
    const meta = JSON.parse(fs.readFileSync(args.releaseJson, "utf8"));
    notes = meta.body ?? "";
    releasedAt = releasedAt || meta.published_at || meta.publishedAt || "";
  }
  if (args.releaseNotes) notes = fs.readFileSync(args.releaseNotes, "utf8");
  if (!notes.trim()) {
    console.error("benchmark-release: release notes are empty (pass --release-notes or --release-json with a non-empty body)");
    return 1;
  }
  if (!releasedAt) releasedAt = `${args.today}T00:00:00Z`;
  const commit = args.commit || gitHead(root);
  const { verification, failures } = verifyGates(root, args.tag);
  if (failures.length > 0) {
    console.error(`benchmark-release: gates failed:\n  ${failures.join("\n  ")}`);
    return 1;
  }
  const { report, markdown } = buildReport({
    tag: args.tag,
    commit,
    releasedAt,
    generatedAt: args.today,
    citableSet,
    notes,
    verification,
    citablePath: path.relative(root, citablePath),
    citableRaw,
  });
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  const immutable = checkImmutability(root, args.tag, jsonText, markdown);
  if (immutable) {
    console.error(`benchmark-release: ${immutable}`);
    return 1;
  }
  if (args.preflight) {
    console.log(`benchmark-release: preflight ok for ${args.tag} (${verification.docs_freeze_gate}, ${verification.docs_truth}, ${verification.release_truth})`);
    return 0;
  }
  if (args.dryRun) {
    if (args.json) console.log(JSON.stringify({ report, markdown }, null, 2));
    else console.log(markdown);
    return 0;
  }
  if (args.sign) {
    const cosign = spawnSync("cosign", ["version"], { encoding: "utf8" });
    if (cosign.status !== 0) {
      console.error("benchmark-release: --sign needs cosign on PATH");
      return 1;
    }
  }
  const written = writeRelease(root, report, markdown);
  if (args.sign) {
    for (const file of [written.jsonPath, written.mdPath]) {
      const result = spawnSync("cosign", ["sign-blob", "--yes", "--output-signature", `${file}.sig`, "--output-certificate", `${file}.pem`, file], { encoding: "utf8" });
      if (result.status !== 0) {
        console.error(`benchmark-release: cosign sign-blob failed for ${file}: ${result.stderr}`);
        return 1;
      }
    }
  }
  console.log(`benchmark-release: wrote ${path.relative(root, written.jsonPath)}, ${path.relative(root, written.mdPath)}, index.json and release-manifest.json`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
