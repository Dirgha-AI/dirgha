#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * Dirgha bench-safety regression check.
 *
 * Compares a fresh bench report
 * (`node scripts/bench-safety.mjs --json --out bench-safety.json`) against a
 * committed baseline (default: docs/validation/benchmarks/bench-safety-2026-12-21.json).
 * For every result id it compares p50_us and p95_us as candidate / baseline
 * ratios and fails when a ratio exceeds its threshold AND the absolute
 * increase exceeds a noise floor:
 *
 *   --max-p50-ratio (default 2.0)       --min-p50-delta-us (default 25)
 *   --max-p95-ratio (default 3.0)       --min-p95-delta-us (default 100)
 *
 * The noise floor exists because sub-10 us micro-benchmarks on shared CI
 * runners are dominated by scheduler jitter: a 2x ratio on a 7 us measurement
 * is an 8 us swing, not a real regression. Large measurements (millisecond
 * chain verification) still fail, because their absolute deltas are far above
 * the floor.
 *
 * It also fails when a result id is missing from the candidate or newly added:
 * the benchmark set changed, so the comparison is no longer like-for-like.
 *
 * If the candidate file does not exist (or contains the bench script's own
 * `skipped` JSON) the script prints an honest SKIP and exits 0, so CI can run
 * this before a bench artifact exists.
 *
 * Zero third-party dependencies; Node stdlib only.
 *
 * Usage:
 *   node scripts/check-bench-regression.mjs [options]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_BASELINE = "docs/validation/benchmarks/bench-safety-2026-12-21.json";
const DEFAULT_CANDIDATE = "bench-safety.json";
const REPORT_SCHEMA = "dirgha.bench-regression/v1";
const BENCH_SCHEMA = "dirgha.bench-safety/v1";

const USAGE = `Usage:
  node scripts/check-bench-regression.mjs [options]

Options:
  --baseline <path>      Baseline bench report (default ${DEFAULT_BASELINE}).
  --candidate <path>     Fresh bench report (default ${DEFAULT_CANDIDATE}). If it does
                         not exist the check prints SKIP and exits 0.
  --max-p50-ratio <n>    Fail when candidate p50 / baseline p50 exceeds n (default 2.0).
  --max-p95-ratio <n>    Fail when candidate p95 / baseline p95 exceeds n (default 3.0).
  --min-p50-delta-us <n> Noise floor for p50: a ratio breach only fails when the
                         absolute increase also exceeds n microseconds (default 25).
  --min-p95-delta-us <n> Noise floor for p95 (default 100).
  --json                 Print the JSON report to stdout.
  --out <file>           Also write the JSON report to <file> (parent dirs created).
  -h, --help             Show this help.

Paths given on the command line are resolved from the current directory;
defaults are resolved from the repository root.

Exit codes: 0 pass or SKIP, 1 regression or result-id mismatch, 2 usage/IO error.`;

class UsageError extends Error {}

function parseRatio(raw, flag) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new UsageError(`${flag} expects a positive number, got: ${raw ?? "<missing>"}`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new UsageError(`${flag} must be a positive number, got: ${raw}`);
  }
  return value;
}

function parseDelta(raw, flag) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new UsageError(`${flag} expects a non-negative number, got: ${raw ?? "<missing>"}`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new UsageError(`${flag} must be a non-negative number, got: ${raw}`);
  }
  return value;
}

function parseArgs(argv) {
  const opts = {
    baseline: null,
    candidate: null,
    maxP50: 2.0,
    maxP95: 3.0,
    minP50Delta: 25,
    minP95Delta: 100,
    json: false,
    out: null,
    help: false,
  };
  const next = (i, flag) => {
    if (i >= argv.length) throw new UsageError(`${flag} requires a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--out") {
      opts.out = next(i + 1, arg);
      i += 1;
    } else if (arg === "--baseline") {
      opts.baseline = next(i + 1, arg);
      i += 1;
    } else if (arg === "--candidate") {
      opts.candidate = next(i + 1, arg);
      i += 1;
    } else if (arg === "--max-p50-ratio") {
      opts.maxP50 = parseRatio(next(i + 1, arg), arg);
      i += 1;
    } else if (arg === "--max-p95-ratio") {
      opts.maxP95 = parseRatio(next(i + 1, arg), arg);
      i += 1;
    } else if (arg === "--min-p50-delta-us") {
      opts.minP50Delta = parseDelta(next(i + 1, arg), arg);
      i += 1;
    } else if (arg === "--min-p95-delta-us") {
      opts.minP95Delta = parseDelta(next(i + 1, arg), arg);
      i += 1;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Repo-relative when the path is inside the repo, absolute otherwise. */
function displayPath(absolutePath) {
  const relative = path.relative(REPO_ROOT, absolutePath);
  if (relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join("/");
  }
  return absolutePath;
}

function formatUs(value) {
  return Number(value).toFixed(3);
}

/** Compact table cell: raw microseconds below 1 ms, otherwise thousands of us. */
function formatMicro(value) {
  if (value >= 1000) return `${(value / 1000).toFixed(2)}k`;
  return value.toFixed(2);
}

function formatRatio(value, floored = false) {
  if (value === null) return "n/a";
  return `${value.toFixed(2)}x${floored ? "~" : ""}`;
}

/**
 * Read and validate one bench-safety report. With `allowSkip`, the bench
 * script's own `{ "skipped": true, ... }` JSON is returned as a skip marker
 * instead of an error.
 */
function loadReport(absolutePath, role, { allowSkip = false } = {}) {
  let raw;
  try {
    raw = readFileSync(absolutePath, "utf8");
  } catch (err) {
    throw new UsageError(`cannot read ${role} ${displayPath(absolutePath)}: ${err.code ?? err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`${role} ${displayPath(absolutePath)} is not valid JSON: ${err.message}`);
  }
  if (allowSkip && parsed && parsed.skipped === true) {
    return {
      skipped: true,
      reason: typeof parsed.reason === "string" ? parsed.reason : "skipped",
      message: typeof parsed.message === "string" ? parsed.message : null,
    };
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.results)) {
    throw new UsageError(`${role} ${displayPath(absolutePath)} has no "results" array (expected ${BENCH_SCHEMA})`);
  }
  if (parsed.schema !== undefined && parsed.schema !== BENCH_SCHEMA) {
    throw new UsageError(
      `${role} ${displayPath(absolutePath)} has schema ${JSON.stringify(parsed.schema)}, expected ${BENCH_SCHEMA}`,
    );
  }
  const byId = new Map();
  for (const [index, result] of parsed.results.entries()) {
    if (!result || typeof result.id !== "string" || result.id === "") {
      throw new UsageError(`${role} ${displayPath(absolutePath)}: result ${index} has no string "id"`);
    }
    if (byId.has(result.id)) {
      throw new UsageError(`${role} ${displayPath(absolutePath)}: duplicate result id "${result.id}"`);
    }
    for (const metric of ["p50_us", "p95_us"]) {
      const value = result[metric];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new UsageError(
          `${role} ${displayPath(absolutePath)}: result "${result.id}" has no finite non-negative ${metric}`,
        );
      }
    }
    byId.set(result.id, result);
  }
  return {
    path: absolutePath,
    display: displayPath(absolutePath),
    label: typeof parsed.label === "string" ? parsed.label : null,
    generated_at: typeof parsed.generated_at === "string" ? parsed.generated_at : null,
    git_commit: parsed.environment?.git_commit ?? null,
    byId,
  };
}

function compare({ baseline, candidate, maxP50, maxP95, minP50Delta, minP95Delta }) {
  const missing = [...baseline.byId.keys()].filter((id) => !candidate.byId.has(id));
  const added = [...candidate.byId.keys()].filter((id) => !baseline.byId.has(id));
  const rows = [];
  let failed = 0;
  let floored = 0;

  for (const [id, base] of baseline.byId) {
    const cand = candidate.byId.get(id);
    if (!cand) continue;
    const ratios = { p50: null, p95: null };
    const deltas = { p50_us: null, p95_us: null };
    const checks = {};
    const notes = [];
    const flooredNotes = [];
    const failures = [];
    const thresholds = [
      { metric: "p50", key: "p50_us", maxRatio: maxP50, floor: minP50Delta },
      { metric: "p95", key: "p95_us", maxRatio: maxP95, floor: minP95Delta },
    ];
    for (const { metric, key, maxRatio, floor } of thresholds) {
      const baseValue = base[key];
      const candValue = cand[key];
      const delta = candValue - baseValue;
      deltas[`${metric}_us`] = round(delta);
      if (baseValue <= 0) {
        notes.push(`${key}: baseline is ${formatUs(baseValue)} us; ratio not comparable`);
        checks[metric] = {
          ratio: null,
          delta_us: round(delta),
          ratio_threshold: maxRatio,
          delta_floor_us: floor,
          ratio_exceeded: false,
          delta_exceeded: false,
          verdict: "not_comparable",
        };
        continue;
      }
      const ratio = candValue / baseValue;
      const ratioExceeded = ratio > maxRatio;
      const deltaExceeded = delta > floor;
      ratios[metric] = round(ratio);
      let verdict = "ok";
      if (ratioExceeded && deltaExceeded) {
        verdict = "exceeded";
        failures.push(
          `${key} ratio ${ratio.toFixed(2)}x exceeds ${maxRatio.toFixed(2)}x and ` +
            `+${formatUs(delta)} us exceeds the ${formatUs(floor)} us noise floor ` +
            `(baseline ${formatUs(baseValue)} us -> candidate ${formatUs(candValue)} us)`,
        );
      } else if (ratioExceeded) {
        verdict = "noise";
        floored += 1;
        flooredNotes.push(
          `${key} ratio ${ratio.toFixed(2)}x exceeds ${maxRatio.toFixed(2)}x but ` +
            `+${formatUs(delta)} us is within the ${formatUs(floor)} us noise floor`,
        );
      }
      checks[metric] = {
        ratio: round(ratio),
        delta_us: round(delta),
        ratio_threshold: maxRatio,
        delta_floor_us: floor,
        ratio_exceeded: ratioExceeded,
        delta_exceeded: deltaExceeded,
        verdict,
      };
    }
    const status = failures.length > 0 ? "fail" : "pass";
    if (status === "fail") failed += 1;
    rows.push({
      id,
      baseline: { p50_us: base.p50_us, p95_us: base.p95_us },
      candidate: { p50_us: cand.p50_us, p95_us: cand.p95_us },
      deltas,
      ratios,
      checks,
      status,
      notes,
      floored: flooredNotes,
      failures,
    });
  }

  const status = missing.length > 0 || added.length > 0 || failed > 0 ? "fail" : "pass";
  return {
    schema: REPORT_SCHEMA,
    status,
    generated_at: new Date().toISOString(),
    node_version: process.version,
    baseline: {
      path: baseline.display,
      label: baseline.label,
      generated_at: baseline.generated_at,
      git_commit: baseline.git_commit,
    },
    candidate: {
      path: candidate.display,
      label: candidate.label,
      generated_at: candidate.generated_at,
      git_commit: candidate.git_commit,
    },
    thresholds: {
      max_p50_ratio: maxP50,
      max_p95_ratio: maxP95,
      min_p50_delta_us: minP50Delta,
      min_p95_delta_us: minP95Delta,
    },
    summary: { results: rows.length, passed: rows.length - failed, failed, missing, added, floored },
    results: rows,
  };
}

function renderHuman(report) {
  const lines = [];
  lines.push(`bench-regression: candidate ${report.candidate.path} vs baseline ${report.baseline.path}`);
  lines.push(
    `thresholds: p50 <= ${report.thresholds.max_p50_ratio.toFixed(2)}x, ` +
      `p95 <= ${report.thresholds.max_p95_ratio.toFixed(2)}x; ` +
      `noise floor: p50 +${report.thresholds.min_p50_delta_us} us, ` +
      `p95 +${report.thresholds.min_p95_delta_us} us`,
  );
  lines.push("");
  const idWidth = Math.max(8, ...report.results.map((row) => row.id.length));
  const col = 11;
  const ratioCol = 8;
  lines.push(
    [
      "id".padEnd(idWidth),
      "p50 base".padStart(col),
      "p50 cand".padStart(col),
      "p50 x".padStart(ratioCol),
      "p95 base".padStart(col),
      "p95 cand".padStart(col),
      "p95 x".padStart(ratioCol),
      "status".padStart(7),
    ].join(" "),
  );
  for (const row of report.results) {
    lines.push(
      [
        row.id.padEnd(idWidth),
        formatMicro(row.baseline.p50_us).padStart(col),
        formatMicro(row.candidate.p50_us).padStart(col),
        formatRatio(row.ratios.p50, row.checks?.p50?.verdict === "noise").padStart(ratioCol),
        formatMicro(row.baseline.p95_us).padStart(col),
        formatMicro(row.candidate.p95_us).padStart(col),
        formatRatio(row.ratios.p95, row.checks?.p95?.verdict === "noise").padStart(ratioCol),
        row.status.padStart(7),
      ].join(" "),
    );
  }
  lines.push("");
  const flooredRows = report.results.filter((row) => row.floored.length > 0);
  if (flooredRows.length > 0) {
    lines.push(`noise floor: ${report.summary.floored} ratio breach(es) within the absolute delta floor (not failures)`);
    for (const row of flooredRows) {
      for (const note of row.floored) lines.push(`  ~ ${row.id}: ${note}`);
    }
    lines.push("");
  }
  if (report.status === "pass") {
    lines.push(
      `bench-regression: PASS (${report.summary.results} results within thresholds` +
        `${report.summary.floored > 0 ? `, ${report.summary.floored} ratio breach(es) treated as noise` : ""})`,
    );
  } else {
    lines.push("bench-regression: FAIL");
    for (const id of report.summary.missing) {
      lines.push(`  - missing result id (in baseline, not candidate): ${id}`);
    }
    for (const id of report.summary.added) {
      lines.push(`  - added result id (in candidate, not baseline): ${id}`);
    }
    for (const row of report.results) {
      for (const failure of row.failures) lines.push(`  - ${row.id}: ${failure}`);
    }
  }
  return lines.join("\n");
}

function emitSkip(opts, reason, candidatePath, baselinePath, detail = null) {
  const message =
    `[bench-regression] SKIP: ${reason}. Run \`node scripts/bench-safety.mjs --json --out bench-safety.json\` ` +
    "first, then re-run `node scripts/check-bench-regression.mjs`.";
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          schema: REPORT_SCHEMA,
          skipped: true,
          reason: detail ? "candidate_skipped" : "candidate_missing",
          message,
          candidate: displayPath(candidatePath),
          baseline: displayPath(baselinePath),
          detail,
          date: new Date().toISOString(),
          node_version: process.version,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(message);
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`[bench-regression] ${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const baselinePath = opts.baseline
    ? path.resolve(process.cwd(), opts.baseline)
    : path.resolve(REPO_ROOT, DEFAULT_BASELINE);
  const candidatePath = opts.candidate
    ? path.resolve(process.cwd(), opts.candidate)
    : path.resolve(REPO_ROOT, DEFAULT_CANDIDATE);

  if (!existsSync(candidatePath)) {
    emitSkip(opts, `candidate not found: ${displayPath(candidatePath)}`, candidatePath, baselinePath);
    return 0;
  }

  let report;
  try {
    const baseline = loadReport(baselinePath, "baseline");
    const candidate = loadReport(candidatePath, "candidate", { allowSkip: true });
    if (candidate.skipped) {
      emitSkip(
        opts,
        `candidate reported SKIP (${candidate.reason})`,
        candidatePath,
        baselinePath,
        candidate.message,
      );
      return 0;
    }
    report = compare({
      baseline,
      candidate,
      maxP50: opts.maxP50,
      maxP95: opts.maxP95,
      minP50Delta: opts.minP50Delta,
      minP95Delta: opts.minP95Delta,
    });
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`[bench-regression] ${err.message}`);
      return 2;
    }
    throw err;
  }

  if (opts.out) {
    const outPath = path.resolve(process.cwd(), opts.out);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    if (opts.json) console.error(`[bench-regression] wrote ${outPath}`);
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderHuman(report));
    if (opts.out) console.log(`\nJSON report written to ${path.resolve(process.cwd(), opts.out)}`);
  }
  return report.status === "pass" ? 0 : 1;
}

process.exitCode = main();
