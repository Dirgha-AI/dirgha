#!/usr/bin/env node
/**
 * Desktop memory budget ratchet (P2): compare a fresh desktop process-tree
 * measurement against the recorded baseline in
 * desktop/evidence/perf/memory-budget.json.
 *
 * The budget file records the CURRENT measured cost as the fail line
 * (idle 471 MB, active 576 MB) and the lean-desktop targets (idle <=250 MB,
 * active <=350 MB) separately. The targets are NOT met; this gate only stops
 * regressions past the current baseline:
 *
 *   warn when the measurement exceeds ceiling_mb by more than 5%
 *   fail when it exceeds ceiling_mb by more than 10%
 *
 * (same bands as desktop/scripts/check-bundle-budget.mjs and
 * scripts/efficiency.mjs `bundle_size`).
 *
 * Measurement comes from desktop/scripts/measure-memory.mjs (Node builtins
 * only, Linux /proc; --pids works on Windows too). When no desktop process
 * tree is measurable the check prints SKIP and exits 0 - the same pattern as
 * the bundle gate - unless --require-measurement is passed, which turns the
 * skip into exit 2 so a CI run cannot silently prove nothing.
 *
 * Usage:
 *   node scripts/check-memory-budget.mjs check [--state idle|active]
 *        [--budget <file>] [--input <measurement.json>] [--pids a,b,c]
 *        [--json] [--out <file>] [--require-measurement] [--help]
 *
 * Exit codes: 0 = pass / warn / skip, 1 = regression or bad budget,
 * 2 = usage error (or skip with --require-measurement).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, platform } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = dirname(SCRIPT_PATH);
const DESKTOP_ROOT = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(DESKTOP_ROOT, "..");

export const DEFAULT_BUDGET = resolve(DESKTOP_ROOT, "evidence", "perf", "memory-budget.json");
export const MEASURE_SCRIPT = resolve(SCRIPT_DIR, "measure-memory.mjs");
export const CHECK_SCHEMA = "dirgha.desktop.memory-budget-check/v1";
export const BUDGET_SCHEMA = "dirgha.desktop.memory-budget/v1";
export const THRESHOLDS = { warnPct: 5, failPct: 10 };
export const STATES = ["idle", "active"];

const HELP = `Desktop memory budget ratchet.

Usage: node scripts/check-memory-budget.mjs check [options]

Options:
  --state <idle|active>   budget state to check (default: idle)
  --budget <file>         budget file (default desktop/evidence/perf/memory-budget.json)
  --input <file>          evaluate a saved measure-memory JSON report instead of measuring
  --pids <a,b,c>          measure exactly these PIDs (passed to measure-memory.mjs)
  --json                  machine-readable output
  --out <file>            also write the JSON report to <file>
  --require-measurement   a run with nothing measurable exits 2 instead of SKIP 0
  -h, --help              this message

The gate warns above ceiling +5% and fails above ceiling +10%. Targets
(idle <=250 MB, active <=350 MB) are recorded separately and are NOT met.
Exit codes: 0 = pass / warn / skip, 1 = regression or bad budget, 2 = usage.`;

export class BudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetError";
  }
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

// ── small helpers ────────────────────────────────────────────────────────────

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function round(value, digits = 1) {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function formatMb(value) {
  return value == null ? "-" : Number(value).toFixed(1);
}

function formatDeltaMb(value) {
  if (value == null || !Number.isFinite(value)) return "-";
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)}`;
}

function formatDeltaPct(value) {
  if (value == null || !Number.isFinite(value)) return "-";
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
}

function displayPath(target) {
  const abs = resolve(target);
  const root = resolve(REPO_ROOT);
  if (abs === root) return ".";
  if (abs.startsWith(`${root}/`) || abs.startsWith(`${root}\\`)) {
    return abs.slice(root.length + 1).split("\\").join("/");
  }
  return abs;
}

// ── budget loading / validation ─────────────────────────────────────────────

export function validateBudget(data) {
  if (!isObject(data)) throw new BudgetError("budget is empty or not a JSON object");
  if (data.schema !== BUDGET_SCHEMA) {
    throw new BudgetError(
      `budget schema is ${JSON.stringify(data.schema)}, expected ${JSON.stringify(BUDGET_SCHEMA)}`,
    );
  }
  if (!isObject(data.states)) throw new BudgetError("budget has no states object");
  for (const state of STATES) {
    const entry = data.states[state];
    if (!isObject(entry)) throw new BudgetError(`budget is missing states.${state}`);
    for (const field of ["ceiling_mb", "target_mb"]) {
      const value = entry[field];
      if (!Number.isFinite(value) || value <= 0) {
        throw new BudgetError(`budget states.${state}.${field} must be a positive number, got ${JSON.stringify(value)}`);
      }
    }
    if (entry.target_met !== false) {
      throw new BudgetError(
        `budget states.${state}.target_met must be false while the target is unmet (targets are targets, not results)`,
      );
    }
    if (entry.target_mb >= entry.ceiling_mb) {
      throw new BudgetError(
        `budget states.${state}: target_mb (${entry.target_mb}) must be below ceiling_mb (${entry.ceiling_mb}) - the target is the lean goal, the ceiling is today's cost`,
      );
    }
  }
  return data;
}

export function loadBudget(file = DEFAULT_BUDGET) {
  if (!existsSync(file)) {
    throw new BudgetError(`budget not found: ${displayPath(file)}`);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new BudgetError(`budget is not valid JSON (${displayPath(file)}): ${err.message}`);
  }
  return validateBudget(data);
}

// ── evaluation ──────────────────────────────────────────────────────────────

/** Same banding semantics as check-bundle-budget.mjs: fail >10%, warn >5%. */
export function statusForDelta(deltaPct, thresholds = THRESHOLDS) {
  if (deltaPct == null || !Number.isFinite(deltaPct)) return "skip";
  if (deltaPct > thresholds.failPct) return "fail";
  if (deltaPct > thresholds.warnPct) return "warn";
  return "pass";
}

/**
 * Compare one measurement against one state's budget entry.
 * `measurement` is { measuredMb, processCount?, reason? }; a null/zero
 * measurement is an honest SKIP, not a pass and not a fail.
 */
export function evaluateBudget(measurement, state, budget, { requireMeasurement = false } = {}) {
  if (!STATES.includes(state)) {
    throw new UsageError(`unknown state "${state}" (expected ${STATES.join(" or ")})`);
  }
  const entry = budget.states[state];
  const measuredMb = measurement?.measuredMb;
  const processCount = Number.isInteger(measurement?.processCount) ? measurement.processCount : null;
  const base = {
    state,
    ceiling_mb: entry.ceiling_mb,
    target_mb: entry.target_mb,
    warn_pct: THRESHOLDS.warnPct,
    fail_pct: THRESHOLDS.failPct,
  };

  const missing = measuredMb == null || !Number.isFinite(measuredMb) || measuredMb <= 0 || processCount === 0;
  if (missing) {
    return {
      ...base,
      status: "skip",
      exitCode: requireMeasurement ? 2 : 0,
      measured_mb: null,
      process_count: processCount ?? 0,
      delta_mb: null,
      delta_pct: null,
      target_met: null,
      target_gap_mb: null,
      reason: measurement?.reason ?? "no desktop process tree was measurable",
    };
  }

  const deltaMb = measuredMb - entry.ceiling_mb;
  const deltaPct = (deltaMb / entry.ceiling_mb) * 100;
  const status = statusForDelta(deltaPct);
  return {
    ...base,
    status,
    exitCode: status === "fail" ? 1 : 0,
    measured_mb: round(measuredMb, 1),
    process_count: processCount,
    delta_mb: round(deltaMb, 1),
    delta_pct: round(deltaPct, 2),
    target_met: measuredMb <= entry.target_mb,
    target_gap_mb: round(measuredMb - entry.target_mb, 1),
    reason: null,
  };
}

// ── report ──────────────────────────────────────────────────────────────────

export function buildCheckReport(evaluation, measurement, meta = {}) {
  return {
    schema: CHECK_SCHEMA,
    timestamp: new Date().toISOString(),
    platform: platform(),
    hostname: hostname(),
    source: meta.source ?? "live",
    budget_file: meta.budgetLabel ?? null,
    measurement:
      measurement && evaluation.measured_mb != null
        ? {
            process_count: evaluation.process_count,
            effective_mb: evaluation.measured_mb,
            rss_mb: measurement.rssMb ?? null,
            effective_basis: measurement.effectiveBasis ?? null,
          }
        : null,
    ...evaluation,
  };
}

export function formatCheckReport(report, { budgetLabel = report.budget_file ?? "memory-budget.json" } = {}) {
  const lines = [];
  lines.push(`Desktop memory budget vs ${budgetLabel}`);
  lines.push(`State: ${report.state}`);
  if (report.status === "skip") {
    lines.push(`SKIP: ${report.reason}`);
    lines.push(
      `No measurement was taken. The recorded baseline (${report.ceiling_mb} MB) is above the ` +
        `target (<=${report.target_mb} MB), but a skip proves neither met nor unmet.`,
    );
    lines.push(`Overall: SKIP (exit ${report.exitCode})`);
    return lines.join("\n");
  }
  const basis = report.measurement?.effective_basis ? `, ${report.measurement.effective_basis}` : "";
  lines.push(`Measured: ${formatMb(report.measured_mb)} MB over ${report.process_count} process(es)${basis}`);
  lines.push(
    `Ceiling: ${report.ceiling_mb} MB (current cost, not a target) -> ` +
      `${formatDeltaMb(report.delta_mb)} MB (${formatDeltaPct(report.delta_pct)}); ` +
      `warn >${report.warn_pct}% / fail >${report.fail_pct}% -> ${report.status.toUpperCase()}`,
  );
  lines.push(
    `Target: <=${report.target_mb} MB -> ` +
      (report.target_met
        ? "MET"
        : `NOT MET (${formatMb(report.target_gap_mb)} MB above target)`),
  );
  lines.push(`Overall: ${report.status.toUpperCase()} (exit ${report.exitCode})`);
  return lines.join("\n");
}

// ── measurement sources ────────────────────────────────────────────────────

function readMeasurementInput(file) {
  const raw = readFileSync(file, "utf8");
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`--input is not valid JSON: ${err.message}`);
  }
  if (!isObject(data)) throw new UsageError("--input must contain a JSON object");
  const totals = isObject(data.totals) ? data.totals : {};
  const measuredMb = Number.isFinite(totals.effectiveMb)
    ? totals.effectiveMb
    : Number.isFinite(data.effectiveMb)
      ? data.effectiveMb
      : null;
  if (measuredMb == null) {
    throw new UsageError("--input has no numeric totals.effectiveMb (or effectiveMb)");
  }
  const processCount = Number.isInteger(totals.processCount)
    ? totals.processCount
    : Number.isInteger(data.processCount)
      ? data.processCount
      : null;
  return {
    measuredMb,
    processCount,
    rssMb: Number.isFinite(totals.rssMb) ? totals.rssMb : null,
    effectiveBasis: typeof totals.effectiveBasis === "string" ? totals.effectiveBasis : null,
    source: file,
  };
}

function measureLive({ pids } = {}) {
  const args = [MEASURE_SCRIPT, "--json"];
  if (pids?.length) args.push("--pids", pids.join(","));
  const res = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });
  if (res.error) throw new Error(`could not run ${MEASURE_SCRIPT}: ${res.error.message}`);
  let report = null;
  try {
    report = JSON.parse(res.stdout);
  } catch {
    report = null;
  }
  if (!isObject(report)) {
    const detail = (res.stderr || "").trim() || (res.stdout || "").trim().slice(0, 200);
    throw new Error(`measurement produced no JSON (exit ${res.status})${detail ? `: ${detail}` : ""}`);
  }
  const totals = isObject(report.totals) ? report.totals : {};
  const processCount = Number.isInteger(totals.processCount) ? totals.processCount : 0;
  const measuredMb = Number.isFinite(totals.effectiveMb) ? totals.effectiveMb : null;
  if (processCount === 0 || measuredMb == null) {
    return {
      measuredMb: null,
      processCount: 0,
      reason: report.error ?? "no matching Dirgha Desktop processes found",
      source: "live",
    };
  }
  return {
    measuredMb,
    processCount,
    rssMb: Number.isFinite(totals.rssMb) ? totals.rssMb : null,
    effectiveBasis: typeof totals.effectiveBasis === "string" ? totals.effectiveBasis : null,
    source: "live",
  };
}

// ── CLI ────────────────────────────────────────────────────────────────────

const VALUE_FLAGS = new Set(["state", "budget", "input", "pids", "out"]);
const BOOLEAN_FLAGS = new Set(["json", "require-measurement", "help"]);

export function parseCheckArgs(argv = []) {
  const flags = {};
  const set = (name, value) => {
    const key = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    flags[key] = value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new UsageError(`unexpected argument "${arg}"`);
    const name = arg.slice(2);
    if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`--${name} requires a value`);
      set(name, value);
      i += 1;
    } else if (BOOLEAN_FLAGS.has(name)) {
      set(name, true);
    } else {
      throw new UsageError(`unknown option ${arg}`);
    }
  }
  if (flags.state !== undefined && !STATES.includes(flags.state)) {
    throw new UsageError(`--state must be ${STATES.join(" or ")}, got "${flags.state}"`);
  }
  if (flags.pids !== undefined) {
    const pids = flags.pids
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (pids.length === 0 || pids.some((s) => !/^\d+$/.test(s))) {
      throw new UsageError("--pids expects a comma-separated list of numeric PIDs");
    }
    flags.pids = pids.map(Number);
  }
  return flags;
}

function emitCheck(report, opts) {
  if (opts.out) {
    const outPath = resolve(opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatCheckReport(report)}\n`);
    if (opts.out) process.stdout.write(`\nJSON written to ${resolve(opts.out)}\n`);
  }
}

export function cmdCheck(argv = [], { measure = measureLive } = {}) {
  const opts = parseCheckArgs(argv);
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const budgetPath = opts.budget ? resolve(opts.budget) : DEFAULT_BUDGET;
  const budgetLabel = displayPath(budgetPath);
  const budget = loadBudget(budgetPath);
  const measurement = opts.input ? readMeasurementInput(resolve(opts.input)) : measure({ pids: opts.pids });
  const evaluation = evaluateBudget(measurement, opts.state ?? "idle", budget, {
    requireMeasurement: Boolean(opts.requireMeasurement),
  });
  const report = buildCheckReport(evaluation, measurement, {
    budgetLabel,
    source: opts.input ? displayPath(resolve(opts.input)) : "live",
  });
  emitCheck(report, opts);
  return report.exitCode;
}

export function main(argv = process.argv.slice(2)) {
  const [subcommand, ...rest] = argv;
  if (subcommand === "check") return cmdCheck(rest);
  if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (subcommand === undefined) {
    process.stderr.write(`${HELP}\n`);
    return 2;
  }
  throw new UsageError(`unknown subcommand "${subcommand}"`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`memory-budget: ${err.message}\n`);
    if (err instanceof UsageError) process.stderr.write("Run with --help for usage.\n");
    process.exitCode = err instanceof UsageError ? 2 : 1;
  }
}
