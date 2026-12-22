#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.
//
// CLI startup gate (P2-10): measures `dirgha --version` and `dirgha --help`
// against the committed baseline in bench/cli-startup-baseline.json and exits
// non-zero on a regression past max(floor, multiplier * baseline).
//
// Usage:
//   node bench/cli-startup-check.mjs                     # gate, both workloads
//   node bench/cli-startup-check.mjs --runs 21           # more samples
//   node bench/cli-startup-check.mjs --workload version  # reduced check
//   node bench/cli-startup-check.mjs --update-baseline   # re-measure + write
//   node bench/cli-startup-check.mjs --json out.json     # report path
//
// Env (loaded/slow hosts only; still fails closed):
//   DIRGHA_CLI_STARTUP_THRESHOLD_MULTIPLIER=4   # may loosen, never below baseline
//   DIRGHA_CLI_STARTUP_RUNS=21
//
// The measurement is wall-clock only. On a 2-vCPU shared host this is noisy;
// the gate therefore compares the loudest sample (p95) against a generous
// threshold, and the baseline records the noise it was measured under.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg, platform, release } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { evaluateGate, readBaseline, SCHEMA_VERSION } from "./cli-startup-gate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const CLI = join(REPO_ROOT, "bin", "dirgha.mjs");
const BASELINE_PATH = join(HERE, "cli-startup-baseline.json");
const DEFAULT_REPORT = join(HERE, "cli-startup-report.json");

const WORKLOAD_ARGS = {
  version: ["--version"],
  help: ["--help"],
};

function parseArgs(argv) {
  const options = {
    runs: Number(process.env.DIRGHA_CLI_STARTUP_RUNS ?? 13),
    workloads: Object.keys(WORKLOAD_ARGS),
    updateBaseline: false,
    reportPath: DEFAULT_REPORT,
    multiplierOverride: process.env.DIRGHA_CLI_STARTUP_THRESHOLD_MULTIPLIER === undefined
      ? undefined
      : Number(process.env.DIRGHA_CLI_STARTUP_THRESHOLD_MULTIPLIER),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--runs") options.runs = Number(argv[++i]);
    else if (arg === "--workload") options.workloads = [argv[++i]];
    else if (arg === "--update-baseline") options.updateBaseline = true;
    else if (arg === "--json") options.reportPath = resolve(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(2, 20).join("\n"));
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!Number.isInteger(options.runs) || options.runs < 3) {
    console.error("--runs must be an integer >= 3");
    process.exit(2);
  }
  for (const name of options.workloads) {
    if (!(name in WORKLOAD_ARGS)) {
      console.error(`unknown workload: ${name} (known: ${Object.keys(WORKLOAD_ARGS).join(", ")})`);
      process.exit(2);
    }
  }
  return options;
}

const round = (value) => Math.round(value * 10) / 10;

function percentile(sorted, p) {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function median(sorted) {
  if (sorted.length === 0) return Number.NaN;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    runs: sorted.length,
    medianMs: round(median(sorted)),
    meanMs: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p95Ms: round(percentile(sorted, 95)),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
  };
}

function measure(run, workload) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [CLI, ...WORKLOAD_ARGS[workload]], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  const wallMs = performance.now() - started;
  return { wallMs, exitCode: result.status ?? 1, stderrTail: (result.stderr || "").trim().split("\n").pop() ?? "" };
}

function measureWorkload(options, workload) {
  const squares = [];
  let exitCode = 0;
  let stderrTail = "";
  for (let i = 0; i < options.runs; i += 1) {
    const sample = measure(i, workload);
    squares.push(sample.wallMs);
    if (sample.exitCode !== 0) {
      exitCode = sample.exitCode;
      stderrTail = sample.stderrTail;
    }
  }
  return { ...summarize(squares), exitCode, stderrTail };
}

function gitCommit() {
  const result = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" });
  return (result.stdout || "").trim();
}

function cliVersion() {
  const result = spawnSync(process.execPath, [CLI, "--version"], { cwd: REPO_ROOT, encoding: "utf8" });
  return (result.stdout || "").trim();
}

function hostInfo() {
  return {
    platform: platform(),
    release: release(),
    cpuCount: cpus().length,
    nodeVersion: process.version,
    loadavg: loadavg().map((value) => Math.round(value * 100) / 100),
    caveat:
      "2-vCPU shared host; wall time moves with other agents. Gate compares p95 against a generous threshold.",
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const measured = {};
  for (const workload of options.workloads) {
    measured[workload] = measureWorkload(options, workload);
  }

  const report = {
    measuredAt: new Date().toISOString(),
    commit: gitCommit(),
    cliVersion: cliVersion(),
    host: hostInfo(),
    runs: options.runs,
    workloads: measured,
  };

  if (options.updateBaseline) {
    const baseline = {
      schemaVersion: SCHEMA_VERSION,
      measuredAt: report.measuredAt,
      commit: report.commit,
      cliVersion: report.cliVersion,
      host: report.host,
      runs: report.runs,
      command: "node bench/cli-startup-check.mjs --update-baseline",
      threshold: {
        multiplier: Number(process.env.DIRGHA_CLI_STARTUP_BASELINE_MULTIPLIER ?? 3),
        floorMs: Number(process.env.DIRGHA_CLI_STARTUP_BASELINE_FLOOR_MS ?? 1500),
        rationale:
          "3x the measured median, floored at 1500 ms. On this 2-vCPU shared host two baseline sessions 15 minutes apart differed by up to 2.4x on the median (load ~20), and single-sample spread reached ~9x on the help workload; the multiplier clears that noise while still catching the eager-import regressions this gate exists for (10 s vs <1 s). ",
      },
      workloads: Object.fromEntries(
        Object.entries(measured).map(([name, sample]) => [
          name,
          {
            medianMs: sample.medianMs,
            meanMs: sample.meanMs,
            p95Ms: sample.p95Ms,
            minMs: sample.minMs,
            maxMs: sample.maxMs,
            runs: sample.runs,
          },
        ]),
      ),
    };
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`wrote ${relative(REPO_ROOT, BASELINE_PATH)}`);
    report.baseline = baseline;
  } else {
    const loaded = readBaseline(readFileSync, BASELINE_PATH);
    if (!loaded.ok) {
      console.error("FAIL: baseline unusable (fail closed)");
      for (const error of loaded.errors) console.error(`  - ${error}`);
      writeFileSync(options.reportPath, `${JSON.stringify({ ...report, gate: { ok: false, failures: loaded.errors } }, null, 2)}\n`);
      process.exit(1);
    }
    const gate = evaluateGate(measured, loaded.baseline, {
      multiplierOverride: options.multiplierOverride,
    });
    report.baseline = loaded.baseline;
    report.gate = gate;

    console.log(`baseline: ${relative(REPO_ROOT, BASELINE_PATH)} (commit ${loaded.baseline.commit})`);
    console.log(`threshold: x${loaded.baseline.threshold.multiplier} median, floor ${loaded.baseline.threshold.floorMs} ms`);
    for (const note of gate.notes) console.log(`note: ${note}`);
    for (const [name, result] of Object.entries(gate.workloads)) {
      const verdict = result.ok ? "ok" : "FAIL";
      console.log(
        `${name.padEnd(8)} median ${String(result.medianMs).padStart(7)} ms (allowed ${result.allowedMedianMs})  ` +
          `p95 ${String(result.p95Ms).padStart(7)} ms (allowed ${result.allowedP95Ms})  ${verdict}`,
      );
    }
    for (const [name, sample] of Object.entries(measured)) {
      if (sample.exitCode !== 0) console.error(`${name}: exit ${sample.exitCode} ${sample.stderrTail}`);
    }
    for (const failure of gate.failures) console.error(`FAIL: ${failure}`);

    mkdirSync(dirname(options.reportPath), { recursive: true });
    writeFileSync(options.reportPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`report: ${relative(REPO_ROOT, options.reportPath)}`);
    if (!gate.ok) process.exit(1);
    console.log("PASS: CLI startup within baseline");
  }
}

main();
