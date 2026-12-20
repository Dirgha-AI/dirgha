#!/usr/bin/env node
/**
 * Desktop bundle-size budget gate: measure the existing dist/ output, record
 * the baseline, then fail on regressions beyond the efficiency-gate bands.
 *
 * This script never builds anything. Run `npm run build` (Tauri desktop mode)
 * or `npm run build:web` (Vite web mode) first; both write to desktop/dist.
 *
 * Usage:
 *   node scripts/check-bundle-budget.mjs measure [--baseline <file>] [--dist <dir>] [--json]
 *   node scripts/check-bundle-budget.mjs check   [--baseline <file>] [--dist <dir>]
 *                                               [--update] [--json] [--all]
 *
 * Measurement:
 *   Every file under dist/ is gzipped individually with zlib.gzipSync(buf,
 *   { level: 9 }). `total_gz` covers every emitted file; `js_css_gz` covers
 *   only *.js/*.mjs/*.cjs/*.css. Per-asset rows are grouped by Vite-hash-
 *   stripped logical name (e.g. assets/tokens-BFX1f7TU.js -> assets/tokens.js)
 *   so a content-hash change alone does not look like an added/removed asset.
 *
 * Gate:
 *   warn when delta_pct > 5, fail when delta_pct > 10 (same bands as
 *   scripts/efficiency.mjs bundle_size). Gated: total_gz, js_css_gz, and each
 *   logical asset present in both baseline and current dist. New/removed
 *   assets are reported but do not gate on their own; they are reflected in
 *   the totals.
 *
 * Exit codes: 0 = pass / warn / skip, 1 = regression or bad baseline, 2 = usage.
 * When dist/ is absent both commands print SKIP with the reason and exit 0
 * without touching the baseline.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DIST = path.join(DESKTOP_ROOT, "dist");
export const DEFAULT_BASELINE = path.join(DESKTOP_ROOT, "bundle-budget.json");

export const SCHEMA_VERSION = 1;

/** Same regression bands as scripts/efficiency.mjs `bundle_size`. */
export const THRESHOLDS = { warnPct: 5, failPct: 10 };

export const MEASUREMENT_METHOD =
  "zlib.gzipSync(file, { level: 9 }).length over every file under desktop/dist; " +
  "js_css_gz covers *.js/*.mjs/*.cjs/*.css; assets aggregate by Vite-hash-stripped logical name";

const TOP_ASSET_LIMIT = 5;
const CHECK_ASSET_LIMIT = 10;

export class BaselineError extends Error {
  constructor(message) {
    super(message);
    this.name = "BaselineError";
  }
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

// ── small helpers ────────────────────────────────────────────────────────────

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function thousands(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatKb(bytes) {
  if (bytes == null) return "-";
  const fixed = (bytes / 1024).toFixed(1);
  const [whole, frac] = fixed.split(".");
  return `${thousands(whole)}.${frac} KB gz`;
}

function formatRawKb(bytes) {
  if (bytes == null) return "-";
  const [whole, frac] = (bytes / 1024).toFixed(1).split(".");
  return `${thousands(whole)}.${frac} KB`;
}

function formatDeltaPct(pct) {
  if (pct == null || !Number.isFinite(pct)) return "-";
  const sign = pct >= 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function displayPath(target) {
  const abs = path.resolve(target);
  const relPath = path.relative(DESKTOP_ROOT, abs);
  if (relPath && !relPath.startsWith("..") && !path.isAbsolute(relPath)) {
    return relPath.split(path.sep).join("/");
  }
  return abs;
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function walkFiles(dir) {
  const out = [];
  const visit = (absDir, relDir) => {
    const entries = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(abs, relPath);
      else if (entry.isFile()) out.push({ rel: relPath, abs });
    }
  };
  visit(dir, "");
  return out.sort((a, b) => compareStrings(a.rel, b.rel));
}

// ── measurement ──────────────────────────────────────────────────────────────

function assetKind(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "js";
  if (ext === ".css") return "css";
  return null;
}

const VITE_HASH = /^(.*)-([A-Za-z0-9_-]{8})(\.[^./]+)$/;

/** assets/tokens-BFX1f7TU.js -> assets/tokens.js; unhashed names stay as-is. */
export function logicalAssetName(relPath) {
  const slash = relPath.lastIndexOf("/");
  const dir = slash === -1 ? "" : relPath.slice(0, slash + 1);
  const base = slash === -1 ? relPath : relPath.slice(slash + 1);
  const match = VITE_HASH.exec(base);
  return `${dir}${match ? `${match[1]}${match[3]}` : base}`;
}

/**
 * Measure an existing dist/ directory. Returns `{ ok: false, reason }` when the
 * directory is missing or empty so callers can report a clean SKIP.
 */
export function measureDist(distDir = DEFAULT_DIST, distLabel = displayPath(distDir)) {
  let exists = false;
  try {
    exists = fs.statSync(distDir).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) {
    return { ok: false, reason: `${distLabel}/ not present - run \`npm run build\` in desktop/ first` };
  }
  const files = walkFiles(distDir);
  if (files.length === 0) {
    return { ok: false, reason: `${distLabel}/ exists but contains no files` };
  }

  let totalRaw = 0;
  let totalGz = 0;
  let assetRaw = 0;
  let assetGz = 0;
  let assetFileCount = 0;
  const logicalAssets = new Map();

  for (const file of files) {
    const buf = fs.readFileSync(file.abs);
    const gz = gzipSync(buf, { level: 9 }).length;
    totalRaw += buf.length;
    totalGz += gz;

    const kind = assetKind(file.rel);
    if (!kind) continue;
    assetRaw += buf.length;
    assetGz += gz;
    assetFileCount += 1;

    const logical = logicalAssetName(file.rel);
    let entry = logicalAssets.get(logical);
    if (!entry) {
      entry = { logical, kind, raw_bytes: 0, gz_bytes: 0, files: [] };
      logicalAssets.set(logical, entry);
    }
    entry.raw_bytes += buf.length;
    entry.gz_bytes += gz;
    entry.files.push(file.rel);
  }

  const assets = [...logicalAssets.values()]
    .map(entry => ({ ...entry, files: [...entry.files].sort(compareStrings) }))
    .sort((a, b) => b.gz_bytes - a.gz_bytes || compareStrings(a.logical, b.logical));

  // vite.config.ts emits web-build.json only in `--mode web` builds.
  const buildMode = fs.existsSync(path.join(distDir, "web-build.json")) ? "web" : "desktop";

  return {
    ok: true,
    build_mode: buildMode,
    totals: {
      total_gz_bytes: totalGz,
      total_raw_bytes: totalRaw,
      file_count: files.length,
      js_css_gz_bytes: assetGz,
      js_css_raw_bytes: assetRaw,
      js_css_file_count: assetFileCount,
      asset_count: assets.length,
    },
    assets,
  };
}

export function buildBaseline(measured, { distLabel = "dist", generatedBy = "node scripts/check-bundle-budget.mjs measure" } = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    generated_by: generatedBy,
    build_mode: measured.build_mode,
    dist: distLabel,
    method: MEASUREMENT_METHOD,
    thresholds: { ...THRESHOLDS },
    totals: measured.totals,
    assets: measured.assets,
  };
}

// ── baseline loading / validation ────────────────────────────────────────────

export function validateBaseline(data) {
  if (!isObject(data)) throw new BaselineError("baseline is empty or not a JSON object");
  if (data.schema_version !== SCHEMA_VERSION) {
    throw new BaselineError(
      `baseline schema_version is ${JSON.stringify(data.schema_version)}, expected ${SCHEMA_VERSION} - refresh it with: node scripts/check-bundle-budget.mjs measure`,
    );
  }
  if (
    !isObject(data.totals) ||
    typeof data.totals.total_gz_bytes !== "number" ||
    typeof data.totals.js_css_gz_bytes !== "number"
  ) {
    throw new BaselineError(
      "baseline has no numeric totals.total_gz_bytes / totals.js_css_gz_bytes - refresh it with: node scripts/check-bundle-budget.mjs measure",
    );
  }
  if (!Array.isArray(data.assets)) {
    throw new BaselineError("baseline has no assets array - refresh it with: node scripts/check-bundle-budget.mjs measure");
  }
  for (const asset of data.assets) {
    if (
      !isObject(asset) ||
      typeof asset.logical !== "string" ||
      typeof asset.kind !== "string" ||
      typeof asset.gz_bytes !== "number"
    ) {
      throw new BaselineError("baseline assets entry is malformed (needs logical, kind, gz_bytes)");
    }
  }
  return data;
}

export function loadBaseline(file = DEFAULT_BASELINE) {
  if (!fs.existsSync(file)) {
    throw new BaselineError(
      `baseline not found: ${displayPath(file)} - create it with: node scripts/check-bundle-budget.mjs measure`,
    );
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new BaselineError(`baseline could not be read: ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new BaselineError(`baseline is not valid JSON (${displayPath(file)}): ${err.message}`);
  }
  return validateBaseline(data);
}

export function writeBaseline(file, baseline) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
}

// ── comparison + report ──────────────────────────────────────────────────────

export function statusForDelta(deltaPct, thresholds = THRESHOLDS) {
  if (deltaPct == null || !Number.isFinite(deltaPct)) return "skip";
  if (deltaPct > thresholds.failPct) return "fail";
  if (deltaPct > thresholds.warnPct) return "warn";
  return "pass";
}

export function compareSizes(baselineBytes, currentBytes, thresholds = THRESHOLDS) {
  const deltaBytes = currentBytes - baselineBytes;
  if (baselineBytes === 0) {
    if (currentBytes === 0) {
      return { delta_bytes: 0, delta_pct: 0, status: "pass", note: "" };
    }
    return {
      delta_bytes: deltaBytes,
      delta_pct: null,
      status: "fail",
      note: "baseline is zero - any growth is over the fail band",
    };
  }
  const deltaPct = (deltaBytes / baselineBytes) * 100;
  return { delta_bytes: deltaBytes, delta_pct: deltaPct, status: statusForDelta(deltaPct, thresholds), note: "" };
}

function makeMetric(id, label, baselineBytes, currentBytes) {
  const cmp = compareSizes(baselineBytes, currentBytes, THRESHOLDS);
  return {
    id,
    label,
    baseline_bytes: baselineBytes,
    current_bytes: currentBytes,
    baseline_kb_gz: round(baselineBytes / 1024, 1),
    current_kb_gz: round(currentBytes / 1024, 1),
    delta_bytes: cmp.delta_bytes,
    delta_pct: round(cmp.delta_pct, 2),
    warn_pct: THRESHOLDS.warnPct,
    fail_pct: THRESHOLDS.failPct,
    status: cmp.status,
    ...(cmp.note ? { note: cmp.note } : {}),
  };
}

/** Build the stable report document from a baseline and a fresh measurement. */
export function buildReport(baseline, measured, meta = {}) {
  const metrics = [
    makeMetric("total_gz", "Total gzip (all files)", baseline.totals.total_gz_bytes, measured.totals.total_gz_bytes),
    makeMetric("js_css_gz", "JS + CSS gzip", baseline.totals.js_css_gz_bytes, measured.totals.js_css_gz_bytes),
  ];

  const baselineAssets = new Map(baseline.assets.map(asset => [asset.logical, asset]));
  const currentAssets = new Map(measured.assets.map(asset => [asset.logical, asset]));
  const assetRows = [];

  for (const [logical, current] of currentAssets) {
    const prior = baselineAssets.get(logical);
    if (prior) {
      const cmp = compareSizes(prior.gz_bytes, current.gz_bytes, THRESHOLDS);
      assetRows.push({
        logical,
        kind: current.kind,
        status: cmp.status,
        baseline_gz_bytes: prior.gz_bytes,
        current_gz_bytes: current.gz_bytes,
        delta_bytes: cmp.delta_bytes,
        delta_pct: round(cmp.delta_pct, 2),
        baseline_files: prior.files ?? [],
        current_files: current.files,
        ...(cmp.note ? { note: cmp.note } : {}),
      });
    } else {
      assetRows.push({
        logical,
        kind: current.kind,
        status: "new",
        baseline_gz_bytes: null,
        current_gz_bytes: current.gz_bytes,
        delta_bytes: null,
        delta_pct: null,
        baseline_files: [],
        current_files: current.files,
      });
    }
  }
  for (const [logical, prior] of baselineAssets) {
    if (currentAssets.has(logical)) continue;
    assetRows.push({
      logical,
      kind: prior.kind,
      status: "removed",
      baseline_gz_bytes: prior.gz_bytes,
      current_gz_bytes: null,
      delta_bytes: null,
      delta_pct: null,
      baseline_files: prior.files ?? [],
      current_files: [],
    });
  }
  assetRows.sort((a, b) => {
    const ac = a.current_gz_bytes;
    const bc = b.current_gz_bytes;
    if (ac != null && bc != null) return bc - ac || compareStrings(a.logical, b.logical);
    if (ac != null) return -1;
    if (bc != null) return 1;
    return (b.baseline_gz_bytes ?? 0) - (a.baseline_gz_bytes ?? 0) || compareStrings(a.logical, b.logical);
  });

  const summary = { pass: 0, warn: 0, fail: 0, new_assets: 0, removed_assets: 0, overall: "pass" };
  for (const row of [...metrics, ...assetRows]) {
    if (row.status === "pass" || row.status === "warn" || row.status === "fail") summary[row.status] += 1;
    else if (row.status === "new") summary.new_assets += 1;
    else if (row.status === "removed") summary.removed_assets += 1;
  }
  summary.overall = summary.fail > 0 ? "fail" : summary.warn > 0 ? "warn" : "pass";

  const notes = [];
  const baselineMode = baseline.build_mode ?? null;
  if (baselineMode && measured.build_mode && baselineMode !== measured.build_mode) {
    notes.push(
      `baseline was measured from a ${baselineMode} build; current dist/ looks like a ${measured.build_mode} build`,
    );
  }
  for (const row of assetRows) {
    if (row.note) notes.push(`${row.logical}: ${row.note}`);
  }

  return {
    schema_version: SCHEMA_VERSION,
    status: summary.overall,
    dist: meta.distLabel ?? "dist",
    build_mode: measured.build_mode,
    baseline_build_mode: baselineMode,
    thresholds: { ...THRESHOLDS },
    metrics,
    assets: assetRows,
    summary,
    ...(notes.length ? { notes } : {}),
  };
}

// ── human-readable output ────────────────────────────────────────────────────

function renderTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const render = cells =>
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i])))
      .join("  ")
      .trimEnd();
  return [render(headers), widths.map(w => "-".repeat(w)).join("  "), ...rows.map(render)];
}

export function formatReport(report, { baselineLabel = "bundle-budget.json", showAll = false } = {}) {
  const lines = [];
  lines.push(`Desktop bundle budget vs ${baselineLabel}`);
  lines.push(
    `Dist: ${report.dist} (build mode: ${report.build_mode}; baseline mode: ${report.baseline_build_mode ?? "unknown"})`,
  );
  lines.push("");

  lines.push("Gated totals");
  lines.push(
    ...renderTable(
      ["Metric", "Baseline", "Current", "Delta", "Threshold", "Status"],
      report.metrics.map(row => [
        row.label,
        formatKb(row.baseline_bytes),
        formatKb(row.current_bytes),
        formatDeltaPct(row.delta_pct),
        `warn ${row.warn_pct}% / fail ${row.fail_pct}%`,
        row.status,
      ]),
    ),
  );
  lines.push("");

  const currentRows = report.assets.filter(row => row.current_gz_bytes != null);
  const removedRows = report.assets.filter(row => row.current_gz_bytes == null);
  const shown = showAll
    ? report.assets
    : [...currentRows.slice(0, CHECK_ASSET_LIMIT), ...removedRows];
  lines.push(
    `Assets (JS/CSS by logical name; showing ${shown.length} of ${report.assets.length}${showAll ? "" : ", use --all for every asset"})`,
  );
  lines.push(
    ...renderTable(
      ["Asset", "Baseline", "Current", "Delta", "Status"],
      shown.map(row => [
        row.logical,
        formatKb(row.baseline_gz_bytes),
        formatKb(row.current_gz_bytes),
        formatDeltaPct(row.delta_pct),
        row.status,
      ]),
    ),
  );

  if (report.notes?.length) {
    lines.push("");
    lines.push("Notes:");
    for (const note of report.notes) lines.push(`  - ${note}`);
  }

  const s = report.summary;
  lines.push("");
  lines.push(
    `Summary: ${s.pass} pass, ${s.warn} warn, ${s.fail} fail, ${s.new_assets} new, ${s.removed_assets} removed`,
  );
  lines.push(`Overall: ${s.overall.toUpperCase()}`);
  return lines.join("\n");
}

export function formatSkip(reason, { baselineLabel = null } = {}) {
  const lines = ["Desktop bundle budget"];
  if (baselineLabel) lines.push(`Baseline: ${baselineLabel}`);
  lines.push(`SKIP: ${reason}`);
  lines.push("Overall: SKIP");
  return lines.join("\n");
}

function printMeasureSummary(baseline, file, { updated = false } = {}) {
  const t = baseline.totals;
  console.log(`${updated ? "Baseline refreshed" : "Baseline written"}: ${displayPath(file)}`);
  console.log(
    `Dist: ${baseline.dist} (build mode: ${baseline.build_mode}; ${t.file_count} files, ${formatRawKb(t.total_raw_bytes)} raw)`,
  );
  console.log(`Total gzip: ${formatKb(t.total_gz_bytes)} across ${t.file_count} files`);
  console.log(
    `JS + CSS gzip: ${formatKb(t.js_css_gz_bytes)} across ${t.js_css_file_count} files (${t.asset_count} logical assets)`,
  );
  console.log("");
  console.log(`Top ${Math.min(TOP_ASSET_LIMIT, baseline.assets.length)} assets by gzip:`);
  baseline.assets.slice(0, TOP_ASSET_LIMIT).forEach((asset, index) => {
    console.log(
      `  ${index + 1}. ${asset.logical.padEnd(40)} ${formatKb(asset.gz_bytes).padStart(14)}  (${asset.files.join(", ")})`,
    );
  });
  console.log("");
  console.log("Refresh intentionally with: node scripts/check-bundle-budget.mjs measure");
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const VALUE_FLAGS = new Set(["baseline", "dist"]);
const BOOLEAN_FLAGS = new Set(["json", "update", "all", "help"]);

export function parseArgs(argv = []) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      if (arg === "-h") flags.help = true;
      else positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (VALUE_FLAGS.has(name)) {
      if (eq !== -1) {
        const value = arg.slice(eq + 1);
        if (!value) throw new UsageError(`--${name} requires a value`);
        flags[name] = value;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) throw new UsageError(`--${name} requires a value`);
        flags[name] = next;
        i += 1;
      }
      continue;
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq !== -1) throw new UsageError(`--${name} does not take a value`);
      flags[name] = true;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  return { positionals, flags };
}

function rejectFlags(flags, allowed, command) {
  for (const name of Object.keys(flags)) {
    if (name === "help") continue;
    if (!allowed.has(name)) throw new UsageError(`${command}: option --${name} is not supported`);
  }
}

function printUsage() {
  console.log(`Usage: node scripts/check-bundle-budget.mjs <command> [options]

Commands:
  measure                 gzip-measure the existing dist/ and write the baseline JSON
  check                   gzip-measure dist/ again and compare against the baseline
                          (exits 1 when total gzip, JS+CSS gzip, or a shared logical
                           asset grows past the fail band: warn >5%, fail >10%)

Options:
  --baseline <file>       baseline file (default desktop/bundle-budget.json)
  --dist <dir>            build output directory (default desktop/dist)
  --update                check: re-measure and overwrite the baseline (intentional refresh)
  --json                  machine-readable output
  --all                   check: list every asset instead of the top ${CHECK_ASSET_LIMIT}
  -h, --help              this message

This script builds nothing: run \`npm run build\` (Tauri desktop mode) or
\`npm run build:web\` (Vite web mode) in desktop/ first, then measure.
When dist/ is absent both commands print SKIP with the reason and exit 0
without modifying the baseline.
Exit codes: 0 = pass / warn / skip, 1 = regression or bad baseline, 2 = usage.`);
}

function skipJson(reason, extra = {}) {
  return JSON.stringify({ schema_version: SCHEMA_VERSION, status: "skip", reason, ...extra }, null, 2);
}

export function cmdMeasure(argv = []) {
  const { flags } = parseArgs(argv);
  if (flags.help) {
    printUsage();
    return 0;
  }
  rejectFlags(flags, new Set(["json", "baseline", "dist"]), "measure");

  const baselinePath = typeof flags.baseline === "string" ? path.resolve(flags.baseline) : DEFAULT_BASELINE;
  const distDir = typeof flags.dist === "string" ? path.resolve(flags.dist) : DEFAULT_DIST;
  const distLabel = displayPath(distDir);
  const measured = measureDist(distDir, distLabel);
  if (!measured.ok) {
    if (flags.json) {
      console.log(skipJson(measured.reason, { command: "measure", baseline: displayPath(baselinePath), dist: distLabel }));
    } else {
      console.log(formatSkip(measured.reason));
      console.log(`Baseline not modified: ${displayPath(baselinePath)}`);
    }
    return 0;
  }

  const baseline = buildBaseline(measured, { distLabel });
  writeBaseline(baselinePath, baseline);
  if (flags.json) console.log(JSON.stringify(baseline, null, 2));
  else printMeasureSummary(baseline, baselinePath);
  return 0;
}

export function cmdCheck(argv = []) {
  const { flags } = parseArgs(argv);
  if (flags.help) {
    printUsage();
    return 0;
  }
  rejectFlags(flags, new Set(["json", "update", "baseline", "dist", "all"]), "check");

  const baselinePath = typeof flags.baseline === "string" ? path.resolve(flags.baseline) : DEFAULT_BASELINE;
  const distDir = typeof flags.dist === "string" ? path.resolve(flags.dist) : DEFAULT_DIST;
  const distLabel = displayPath(distDir);
  const baselineLabel = displayPath(baselinePath);

  const measured = measureDist(distDir, distLabel);
  if (!measured.ok) {
    if (flags.json) {
      console.log(skipJson(measured.reason, { command: "check", baseline: baselineLabel, dist: distLabel }));
    } else {
      console.log(formatSkip(measured.reason, { baselineLabel }));
    }
    return 0;
  }

  if (flags.update) {
    const baseline = buildBaseline(measured, {
      distLabel,
      generatedBy: "node scripts/check-bundle-budget.mjs check --update",
    });
    writeBaseline(baselinePath, baseline);
    if (flags.json) console.log(JSON.stringify(baseline, null, 2));
    else printMeasureSummary(baseline, baselinePath, { updated: true });
    return 0;
  }

  const baseline = loadBaseline(baselinePath);
  const report = buildReport(baseline, measured, { distLabel });
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatReport(report, { baselineLabel, showAll: Boolean(flags.all) }));
  return report.summary.overall === "fail" ? 1 : 0;
}

export function main(argv = process.argv.slice(2)) {
  const [subcommand, ...rest] = argv;
  if (subcommand === "measure") return cmdMeasure(rest);
  if (subcommand === "check") return cmdCheck(rest);
  if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printUsage();
    return 0;
  }
  if (subcommand === undefined) {
    printUsage();
    return 2;
  }
  throw new UsageError(`unknown subcommand "${subcommand}"`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`bundle-budget: ${err.message}`);
    if (err instanceof UsageError) console.error("Run with --help for usage.");
    process.exitCode = err instanceof UsageError ? 2 : 1;
  }
}
