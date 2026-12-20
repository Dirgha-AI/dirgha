#!/usr/bin/env node
/**
 * Efficiency gate: measure the same way every time, record the baseline, then
 * fail on regressions.
 *
 * Usage:
 *   node scripts/efficiency.mjs measure [--out <file>] [--tests <command>]
 *   node scripts/efficiency.mjs check   [--baseline <file>] [--from <file>]
 *                                       [--tests <command>] [--update] [--json]
 *
 * Metrics (all medians, so one noisy run cannot move the gate):
 *   cli_startup   median of 5 runs of `node bin/dirgha.mjs --version`, wall time
 *   cli_rss       peak RSS of the same 5 runs (needs GNU time for %M)
 *   test_runtime  median of 3 runs of a small targeted suite (configurable)
 *   bundle_size   gzipped size of dist/ when it exists, skipped with a reason otherwise
 *   package_size  `du -sk` of the paths in package.json#files (recorded, no gate)
 *
 * Exit codes: 0 = pass (or warn), 1 = regression or bad baseline, 2 = usage.
 *
 * Numbers are host-dependent: a baseline is only meaningful for the same
 * machine class and the command recorded next to it.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TIME_BIN = "/usr/bin/time";
const TIME_FORMAT = "ELAPSED=%e MAXRSS_KB=%M";

export const SCHEMA_VERSION = 1;
export const BASELINE_PATH = path.join(ROOT, "docs", "validation", "efficiency-baseline.json");

/** The version path is the cheapest way to load the whole CLI entrypoint. */
export const STARTUP_COMMAND = "node bin/dirgha.mjs --version";

/**
 * Small, offline suite that passes on a bare checkout (no dist/ build needed).
 * Override with --tests; the exact command is recorded in the baseline.
 */
export const DEFAULT_TEST_COMMAND = "node --test scripts/orch-schedule.test.mjs";

/**
 * Regression bands. `warn` is the noise floor on a shared host; `fail` is the
 * regression gate. Package size is recorded for trend, never gated.
 */
export const THRESHOLDS = {
  cli_startup: { warnPct: 5, failPct: 10 },
  cli_rss: { warnPct: 5, failPct: 10 },
  test_runtime: { warnPct: 7.5, failPct: 15 },
  bundle_size: { warnPct: 5, failPct: 10 },
  package_size: { warnPct: null, failPct: null },
};

export const METRIC_ORDER = [
  "cli_startup",
  "cli_rss",
  "test_runtime",
  "bundle_size",
  "package_size",
];

const METRIC_LABELS = {
  cli_startup: "CLI startup",
  cli_rss: "CLI peak RSS",
  test_runtime: "Test runtime",
  bundle_size: "Bundle size (gz)",
  package_size: "Package size",
};

export class BaselineError extends Error {
  constructor(message) {
    super(message);
    this.name = "BaselineError";
  }
}

// ── small numeric helpers ────────────────────────────────────────────────────

export function median(values) {
  const nums = (values ?? []).filter(v => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function round(value, digits = 2) {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function rel(p) {
  return path.relative(process.cwd(), p) || p;
}

function truncate(text, width) {
  const s = String(text ?? "");
  return s.length <= width ? s : `${s.slice(0, width - 1)}…`;
}

function tail(text, width = 400) {
  const s = String(text ?? "").trim();
  return s.length <= width ? s : s.slice(-width);
}

function thousands(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// ── host + process measurement ──────────────────────────────────────────────

export function hostInfo() {
  const cpus = os.cpus?.() ?? [];
  return {
    platform: process.platform,
    arch: process.arch,
    kernel: os.release(),
    cpu_model: cpus[0]?.model?.trim() ?? "unknown",
    cpu_count: cpus.length || 1,
    total_mem_mb: Math.round(os.totalmem() / 1048576),
    node: process.version,
    load_avg: os.loadavg().map(v => round(v, 2)),
  };
}

/** Compact host block stored next to every metric (load at measure time included). */
function metricHost() {
  const host = hostInfo();
  return {
    platform: host.platform,
    arch: host.arch,
    cpu_count: host.cpu_count,
    total_mem_mb: host.total_mem_mb,
    node: host.node,
    load_avg_1m: host.load_avg[0] ?? 0,
  };
}

export function parseTimeOutput(stderr) {
  if (typeof stderr !== "string") return null;
  const matches = [...stderr.matchAll(/ELAPSED=([0-9]+(?:\.[0-9]+)?) MAXRSS_KB=(\d+)/g)];
  if (matches.length === 0) return null;
  const last = matches[matches.length - 1];
  return { elapsed: Number(last[1]), maxRssKb: Number(last[2]) };
}

export function shellArgv(command) {
  if (process.platform === "win32") {
    return [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", command];
  }
  return ["/bin/sh", "-c", command];
}

/**
 * Run `argv` `runs` times and return wall times plus peak RSS per run.
 * Uses GNU time (%e/%M) when available, otherwise hrtime (RSS then skipped).
 */
export function runTimed(argv, { runs = 1, cwd = ROOT, label = argv.join(" ") } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) throw new Error("runTimed needs a command");
  const count = Math.max(1, Number(runs) || 1);
  let useTime = process.platform !== "win32" && fs.existsSync(TIME_BIN);
  const wall = [];
  const rss = [];

  for (let i = 0; i < count; i += 1) {
    if (useTime) {
      const res = spawnSync(TIME_BIN, ["-f", TIME_FORMAT, ...argv], {
        cwd,
        encoding: "utf8",
        env: process.env,
        timeout: 120_000,
      });
      const parsed = parseTimeOutput(res.stderr ?? "");
      if (res.error || !parsed) {
        // Not a GNU-compatible time (or it vanished): fall back for this and
        // the remaining runs instead of failing the measurement.
        useTime = false;
      } else if (res.status !== 0) {
        throw new Error(`${label} failed (exit ${res.status}): ${tail(res.stderr)}`);
      } else {
        wall.push(parsed.elapsed);
        rss.push(parsed.maxRssKb);
        continue;
      }
    }

    const started = process.hrtime.bigint();
    const res = spawnSync(argv[0], argv.slice(1), {
      cwd,
      encoding: "utf8",
      env: process.env,
      timeout: 120_000,
    });
    const elapsed = Number(process.hrtime.bigint() - started) / 1e9;
    if (res.error || res.status !== 0) {
      throw new Error(`${label} failed (exit ${res.status ?? "?"}): ${tail(res.stderr ?? res.error?.message)}`);
    }
    wall.push(elapsed);
  }

  return {
    runs: wall,
    rssRuns: rss,
    wallMedian: median(wall),
    rssMedian: rss.length === count ? median(rss) : null,
  };
}

// ── individual metrics ─────────────────────────────────────────────────────

function metricBase(gate) {
  return { gate: { ...gate }, host: metricHost(), measured_at: new Date().toISOString() };
}

/** CLI startup wall time (median of 5) and peak RSS from the same runs. */
export function measureCli({ runs = 5, root = ROOT } = {}) {
  const result = runTimed([process.execPath, "bin/dirgha.mjs", "--version"], {
    runs,
    cwd: root,
    label: "CLI --version",
  });
  const base = metricBase(THRESHOLDS.cli_startup);
  const startup = {
    ...base,
    value: round(result.wallMedian, 3),
    unit: "s",
    command: STARTUP_COMMAND,
    runs: result.runs.map(v => round(v, 3)),
  };
  const rss = result.rssMedian == null
    ? {
        ...metricBase(THRESHOLDS.cli_rss),
        value: null,
        unit: "KB",
        command: STARTUP_COMMAND,
        skipped: "peak RSS unavailable (GNU time not found on this platform)",
      }
    : {
        ...metricBase(THRESHOLDS.cli_rss),
        value: Math.round(result.rssMedian),
        unit: "KB",
        command: STARTUP_COMMAND,
        runs: result.rssRuns.map(Math.round),
        max: Math.max(...result.rssRuns),
      };
  return { startup, rss };
}

/** Wall time of a small targeted suite (median of 3). A red suite is an error. */
export function measureTestRuntime(testCommand = DEFAULT_TEST_COMMAND, { runs = 3, root = ROOT } = {}) {
  const result = runTimed(shellArgv(testCommand), {
    runs,
    cwd: root,
    label: `targeted suite (${testCommand})`,
  });
  return {
    ...metricBase(THRESHOLDS.test_runtime),
    value: round(result.wallMedian, 3),
    unit: "s",
    command: testCommand,
    runs: result.runs.map(v => round(v, 3)),
  };
}

/**
 * Publishable paths from package.json#files: existing, non-negated, non-glob
 * entries, with nested paths dropped so `du` does not count them twice.
 */
export function publishablePaths(root = ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const entries = Array.isArray(pkg.files) ? pkg.files : [];
  const resolved = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.startsWith("!") || entry.includes("*")) continue;
    const clean = entry.replace(/\/+$/, "");
    if (!clean) continue;
    if (!fs.existsSync(path.join(root, clean))) continue;
    resolved.push(clean);
  }
  const unique = [...new Set(resolved)];
  return unique
    .filter(p => !unique.some(q => q !== p && p.startsWith(`${q}/`)))
    .sort();
}

function sizeOfPath(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(target)) total += sizeOfPath(path.join(target, entry));
  return total;
}

/** `du -sk` over the publishable paths. Recorded for trend, never gated. */
export function measurePackageSize(root = ROOT) {
  const paths = publishablePaths(root);
  const base = { ...metricBase(THRESHOLDS.package_size), unit: "KB" };
  if (paths.length === 0) {
    return {
      ...base,
      value: null,
      command: "du -sk <package.json#files>",
      skipped: "package.json has no existing files[] entries",
    };
  }
  const command = `du -sk ${paths.join(" ")}`;
  const du = spawnSync("du", ["-sk", ...paths], { cwd: root, encoding: "utf8", timeout: 120_000 });
  if (!du.error && du.status === 0) {
    const total = (du.stdout ?? "")
      .trim()
      .split("\n")
      .reduce((sum, line) => {
        const kb = Number.parseInt(line.split(/\s+/)[0], 10);
        return Number.isFinite(kb) ? sum + kb : sum;
      }, 0);
    return { ...base, value: total, command, paths };
  }
  // Windows has no `du`: walk the same paths instead and say so in the command.
  const bytes = paths.reduce((sum, p) => sum + sizeOfPath(path.join(root, p)), 0);
  return {
    ...base,
    value: Math.round(bytes / 1024),
    command: `fs size walk over: ${paths.join(" ")} (du unavailable)`,
    paths,
  };
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

/** Gzipped size of dist/ when it exists; a clean skip with a reason otherwise. */
export function measureBundleSize(root = ROOT) {
  const dist = path.join(root, "dist");
  const command = "node: sum of zlib.gzipSync(file, { level: 9 }) over every file under dist/";
  const base = { ...metricBase(THRESHOLDS.bundle_size), unit: "KB gz", command };
  if (!fs.existsSync(dist)) {
    return { ...base, value: null, skipped: "dist/ not present - run `npm run build` first" };
  }
  const files = walkFiles(dist);
  if (files.length === 0) {
    return { ...base, value: null, skipped: "dist/ exists but contains no files" };
  }
  let gzBytes = 0;
  let rawBytes = 0;
  for (const file of files) {
    const buf = fs.readFileSync(file);
    rawBytes += buf.length;
    gzBytes += gzipSync(buf, { level: 9 }).length;
  }
  return {
    ...base,
    value: round(gzBytes / 1024, 1),
    files: files.length,
    raw_kb: round(rawBytes / 1024, 1),
  };
}

/** Measure every metric once and return the baseline document. */
export function measureAll({
  testCommand = DEFAULT_TEST_COMMAND,
  startupRuns = 5,
  testRuns = 3,
  root = ROOT,
} = {}) {
  const { startup, rss } = measureCli({ runs: startupRuns, root });
  const metrics = {};
  metrics.cli_startup = startup;
  metrics.cli_rss = rss;
  metrics.test_runtime = measureTestRuntime(testCommand, { runs: testRuns, root });
  metrics.bundle_size = measureBundleSize(root);
  metrics.package_size = measurePackageSize(root);
  return {
    schema_version: SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    generated_by: "node scripts/efficiency.mjs measure",
    host: hostInfo(),
    thresholds: THRESHOLDS,
    metrics,
  };
}

// ── baseline loading / validation ──────────────────────────────────────────

function readJsonFile(file, label) {
  if (!fs.existsSync(file)) {
    const hint = label === "baseline" ? " - create it with: node scripts/efficiency.mjs measure" : "";
    throw new BaselineError(`${label} not found: ${file}${hint}`);
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new BaselineError(`${label} could not be read: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new BaselineError(`${label} is not valid JSON (${file}): ${err.message}`);
  }
}

export function validateBaseline(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new BaselineError("baseline is empty or not a JSON object");
  }
  if (data.schema_version !== SCHEMA_VERSION) {
    throw new BaselineError(
      `baseline schema_version is ${JSON.stringify(data.schema_version)}, expected ${SCHEMA_VERSION} - refresh it with: node scripts/efficiency.mjs measure`,
    );
  }
  if (!data.metrics || typeof data.metrics !== "object" || Array.isArray(data.metrics)) {
    throw new BaselineError("baseline has no metrics object - refresh it with: node scripts/efficiency.mjs measure");
  }
  for (const [id, metric] of Object.entries(data.metrics)) {
    if (!metric || typeof metric !== "object") {
      throw new BaselineError(`baseline metric "${id}" is not an object`);
    }
    if (!("value" in metric)) {
      throw new BaselineError(`baseline metric "${id}" has no value field`);
    }
    if (metric.value != null && typeof metric.value !== "number") {
      throw new BaselineError(`baseline metric "${id}" has a non-numeric value`);
    }
    if (metric.value != null && typeof metric.command !== "string") {
      throw new BaselineError(
        `baseline metric "${id}" has a number but no command - a number without the command does not count`,
      );
    }
  }
  return data;
}

export function loadBaseline(file = BASELINE_PATH) {
  return validateBaseline(readJsonFile(file, "baseline"));
}

export function loadMeasurements(file) {
  return readJsonFile(file, "measurements");
}

export function writeBaseline(file, baseline) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
}

// ── comparison + report ────────────────────────────────────────────────────

function formatMetricValue(value, unit) {
  if (value == null) return "-";
  if (unit === "s") return `${Number(value).toFixed(3)} s`;
  if (unit === "KB") return `${thousands(Math.round(value))} KB`;
  if (unit === "KB gz") return `${Number(value).toFixed(1)} KB gz`;
  return `${value}${unit ? ` ${unit}` : ""}`;
}

function formatDeltaPct(pct) {
  if (pct == null || !Number.isFinite(pct)) return "-";
  const sign = pct >= 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function formatThreshold(row) {
  if (row.fail_pct == null) return "none (recorded)";
  return `warn ${row.warn_pct}% / fail ${row.fail_pct}%`;
}

/**
 * Compare one metric. Pure: no clock, no host, no process access - the report
 * shape is deterministic for injected inputs.
 */
export function compareMetric(id, baselineMetric, currentMetric, thresholds = THRESHOLDS) {
  const gate = thresholds[id] ?? { warnPct: null, failPct: null };
  const row = {
    id,
    label: METRIC_LABELS[id] ?? id,
    unit: baselineMetric?.unit ?? currentMetric?.unit ?? "",
    baseline: baselineMetric?.value ?? null,
    current: currentMetric?.value ?? null,
    delta: null,
    delta_pct: null,
    warn_pct: gate.warnPct ?? null,
    fail_pct: gate.failPct ?? null,
    status: "pass",
    note: "",
    command: currentMetric?.command ?? baselineMetric?.command ?? "",
  };

  const skipReason = currentMetric?.skipped
    ?? (baselineMetric?.skipped ? `baseline skipped: ${baselineMetric.skipped}` : null);
  if (skipReason) {
    row.status = "skip";
    row.note = skipReason;
    return row;
  }
  if (row.baseline == null || row.current == null) {
    row.status = "skip";
    row.note = row.baseline == null ? "no baseline value" : "no current value";
    return row;
  }
  row.delta = round(row.current - row.baseline, 3);
  if (row.baseline === 0) {
    row.status = "skip";
    row.note = "baseline is zero - percentage change is undefined";
    return row;
  }
  row.delta_pct = ((row.current - row.baseline) / row.baseline) * 100;
  if (row.fail_pct == null) {
    row.note = "recorded, no hard gate";
    return row;
  }
  if (row.delta_pct > row.fail_pct) row.status = "fail";
  else if (row.delta_pct > row.warn_pct) row.status = "warn";
  return row;
}

/** Build the stable report document from a baseline and a measurement set. */
export function buildReport(baseline, current, thresholds = THRESHOLDS) {
  const rows = METRIC_ORDER.map(id =>
    compareMetric(id, baseline?.metrics?.[id] ?? null, current?.metrics?.[id] ?? null, thresholds),
  );
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0, overall: "pass" };
  for (const row of rows) summary[row.status] += 1;
  summary.overall = summary.fail > 0 ? "fail" : summary.warn > 0 ? "warn" : "pass";
  return {
    schema_version: SCHEMA_VERSION,
    baseline_generated_at: baseline?.generated_at ?? null,
    current_generated_at: current?.generated_at ?? null,
    host: current?.host ?? null,
    rows,
    summary,
  };
}

/** Human-readable pass/warn/fail/skip table. */
export function formatReport(report, { baselinePath } = {}) {
  const lines = [];
  lines.push(`Efficiency gate${baselinePath ? ` vs ${rel(baselinePath)}` : ""}`);
  lines.push("");
  const headers = ["Metric", "Baseline", "Current", "Delta", "Threshold", "Status"];
  const rows = report.rows.map(row => [
    row.label,
    formatMetricValue(row.baseline, row.unit),
    formatMetricValue(row.current, row.unit),
    formatDeltaPct(row.delta_pct),
    formatThreshold(row),
    row.status,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const render = cells =>
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i])))
      .join("  ")
      .trimEnd();
  lines.push(render(headers));
  lines.push(widths.map(w => "-".repeat(w)).join("  "));
  for (const row of rows) lines.push(render(row));

  const notes = report.rows.filter(row => row.note);
  if (notes.length > 0) {
    lines.push("");
    lines.push("Notes:");
    for (const row of notes) lines.push(`  - ${row.id}: ${row.note}`);
  }

  const s = report.summary;
  lines.push("");
  lines.push(`Summary: ${s.pass} pass, ${s.warn} warn, ${s.fail} fail, ${s.skip} skip`);
  lines.push(`Overall: ${s.overall.toUpperCase()}`);
  return lines.join("\n");
}

// ── CLI ────────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[name] = next;
      i += 1;
    } else {
      flags[name] = true;
    }
  }
  return { positionals, flags };
}

function intFlag(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function printUsage() {
  console.log(`Usage: node scripts/efficiency.mjs <command> [options]

Commands:
  measure                 measure every metric and write the baseline JSON
  check                   measure again and compare against the baseline
                          (exits 1 when a metric is in the fail band)

Options:
  --out <file>            measure: baseline output (default docs/validation/efficiency-baseline.json)
  --baseline <file>       check: baseline to compare against
  --from <file>           check: use a recorded measurement set instead of measuring
  --tests <command>       targeted test suite (default: ${DEFAULT_TEST_COMMAND})
  --startup-runs <n>      CLI startup runs (default 5)
  --test-runs <n>         targeted suite runs (default 3)
  --update                check: re-measure and overwrite the baseline (intentional refresh)
  --json                  machine-readable output
  -h, --help              this message`);
}

function printMeasureSummary(baseline, file) {
  console.log(`Baseline written to ${rel(file)}`);
  console.log("");
  for (const id of METRIC_ORDER) {
    const metric = baseline.metrics[id];
    const value = metric.skipped
      ? `skip (${metric.skipped})`
      : formatMetricValue(metric.value, metric.unit);
    console.log(`  ${id.padEnd(14)} ${value.padEnd(24)} ${truncate(metric.command, 72)}`);
  }
  console.log("");
  console.log("Refresh intentionally with: node scripts/efficiency.mjs measure");
}

export function cmdMeasure(argv = []) {
  const { flags } = parseArgs(argv);
  const out = typeof flags.out === "string" ? path.resolve(flags.out) : BASELINE_PATH;
  const baseline = measureAll({
    testCommand: typeof flags.tests === "string" ? flags.tests : DEFAULT_TEST_COMMAND,
    startupRuns: intFlag(flags["startup-runs"], 5),
    testRuns: intFlag(flags["test-runs"], 3),
  });
  writeBaseline(out, baseline);
  if (flags.json) console.log(JSON.stringify(baseline, null, 2));
  else printMeasureSummary(baseline, out);
  return 0;
}

export function cmdCheck(argv = []) {
  const { flags } = parseArgs(argv);
  const baselinePath = typeof flags.baseline === "string" ? path.resolve(flags.baseline) : BASELINE_PATH;
  const baseline = loadBaseline(baselinePath);

  const current = typeof flags.from === "string"
    ? loadMeasurements(path.resolve(flags.from))
    : measureAll({
        testCommand: typeof flags.tests === "string"
          ? flags.tests
          : baseline.metrics?.test_runtime?.command ?? DEFAULT_TEST_COMMAND,
        startupRuns: intFlag(flags["startup-runs"], 5),
        testRuns: intFlag(flags["test-runs"], 3),
      });

  if (flags.update) {
    current.generated_by = "node scripts/efficiency.mjs check --update";
    writeBaseline(baselinePath, current);
    console.log(`Baseline refreshed: ${rel(baselinePath)}`);
    return 0;
  }

  const report = buildReport(baseline, current, THRESHOLDS);
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatReport(report, { baselinePath }));
  return report.summary.fail > 0 ? 1 : 0;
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
  console.error(`efficiency: unknown subcommand "${subcommand}"`);
  printUsage();
  return 2;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof BaselineError ? err.message : `efficiency: ${err.message}`);
    process.exitCode = 1;
  }
}
