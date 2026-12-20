#!/usr/bin/env node
/** Offline tests for scripts/efficiency.mjs. Apache-2.0. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BaselineError,
  DEFAULT_TEST_COMMAND,
  METRIC_ORDER,
  buildReport,
  compareMetric,
  formatReport,
  loadBaseline,
  main,
  measureBundleSize,
  median,
  publishablePaths,
  validateBaseline,
} from "../efficiency.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(REPO_ROOT, "scripts", "efficiency.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-efficiency-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function metric(value, unit, command, extra = {}) {
  return { value, unit, command, ...extra };
}

function measurements(overrides = {}) {
  return {
    schema_version: 1,
    generated_at: "2026-12-19T00:00:00.000Z",
    host: {
      platform: "linux",
      arch: "x64",
      cpu_count: 2,
      total_mem_mb: 8192,
      node: "v22.0.0",
      load_avg_1m: 0,
    },
    metrics: {
      cli_startup: metric(0.28, "s", "node bin/dirgha.mjs --version"),
      cli_rss: metric(47744, "KB", "node bin/dirgha.mjs --version"),
      test_runtime: metric(1.5, "s", DEFAULT_TEST_COMMAND),
      bundle_size: metric(null, "KB gz", "bundle command", {
        skipped: "dist/ not present - run `npm run build` first",
      }),
      package_size: metric(35000, "KB", "du -sk src"),
      ...overrides,
    },
  };
}

function writeJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2));
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
}

// ── numeric helpers ─────────────────────────────────────────────────────────

test("median handles odd, even and empty lists", () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([1, Number.NaN, 3]), 2);
});

// ── pass / warn / fail bands ────────────────────────────────────────────────

test("startup and RSS use the 10% gate with a 5% warn band", () => {
  const startup = metric(0.28, "s", "node bin/dirgha.mjs --version");
  const row = value => compareMetric("cli_startup", startup, metric(value, "s", startup.command));
  assert.equal(row(0.2).status, "pass"); // improvement
  assert.equal(row(0.29).status, "pass"); // +3.6%
  assert.equal(row(0.3).status, "warn"); // +7.1%
  assert.equal(row(0.32).status, "fail"); // +14.3%

  const rssBase = metric(47744, "KB", startup.command);
  const rss = value => compareMetric("cli_rss", rssBase, metric(value, "KB", startup.command));
  assert.equal(rss(48000).status, "pass");
  assert.equal(rss(52000).status, "warn"); // +8.9%
  assert.equal(rss(53000).status, "fail"); // +11.0%
});

test("test runtime uses the 15% gate with a 7.5% warn band", () => {
  const base = metric(100, "s", DEFAULT_TEST_COMMAND);
  const row = value => compareMetric("test_runtime", base, metric(value, "s", DEFAULT_TEST_COMMAND));
  assert.equal(row(90).status, "pass");
  assert.equal(row(108).status, "warn");
  assert.equal(row(115).status, "warn"); // exactly +15% is not above the gate
  assert.equal(row(116).status, "fail");
});

test("band boundaries are strict: equal to the gate warns, not fails", () => {
  const base = metric(100, "s", "cmd");
  assert.equal(compareMetric("cli_startup", base, metric(110, "s", "cmd")).status, "warn");
  assert.equal(compareMetric("cli_startup", base, metric(110.1, "s", "cmd")).status, "fail");
});

test("package size is recorded but never gated", () => {
  const row = compareMetric("package_size", metric(1000, "KB", "du"), metric(5000, "KB", "du"));
  assert.equal(row.status, "pass");
  assert.match(row.note, /no hard gate/);
});

// ── skip-when-absent ───────────────────────────────────────────────────────

test("a skipped metric is reported as skip, never pass or fail", () => {
  const skipped = metric(null, "KB gz", "bundle command", { skipped: "dist/ not present" });
  const row = compareMetric("bundle_size", skipped, skipped);
  assert.equal(row.status, "skip");
  assert.match(row.note, /dist\/ not present/);

  const measured = metric(120, "KB gz", "bundle command");
  const baselineSkipped = compareMetric("bundle_size", skipped, measured);
  assert.equal(baselineSkipped.status, "skip");
  assert.match(baselineSkipped.note, /baseline skipped/);
});

// ── baseline loading errors ───────────────────────────────────────────────

test("missing baseline raises a BaselineError with the refresh command", t => {
  const dir = tempDir(t);
  assert.throws(
    () => loadBaseline(join(dir, "nope.json")),
    err => err instanceof BaselineError && /not found/.test(err.message) && /efficiency\.mjs measure/.test(err.message),
  );
});

test("corrupted baseline JSON raises a BaselineError", t => {
  const dir = tempDir(t);
  const file = join(dir, "baseline.json");
  writeFileSync(file, "{ not json");
  assert.throws(() => loadBaseline(file), err => err instanceof BaselineError && /not valid JSON/.test(err.message));
});

test("malformed baseline shape is rejected", () => {
  assert.throws(
    () => validateBaseline({ schema_version: 1, metrics: { cli_startup: { value: 1 } } }),
    err => err instanceof BaselineError && /command/.test(err.message),
  );
  assert.throws(
    () => validateBaseline({ schema_version: 99, metrics: {} }),
    err => err instanceof BaselineError && /schema_version/.test(err.message),
  );
  assert.throws(
    () => validateBaseline({ schema_version: 1 }),
    err => err instanceof BaselineError && /metrics/.test(err.message),
  );
  const ok = measurements();
  assert.equal(validateBaseline(ok), ok);
});

// ── deterministic report shape ────────────────────────────────────────────

test("report shape is deterministic for injected measurements", () => {
  const baseline = measurements();
  const first = buildReport(baseline, baseline);
  const second = buildReport(baseline, baseline);
  assert.deepEqual(first, second);
  assert.deepEqual(first.rows.map(row => row.id), METRIC_ORDER);
  assert.deepEqual(Object.keys(first.rows[0]), [
    "id",
    "label",
    "unit",
    "baseline",
    "current",
    "delta",
    "delta_pct",
    "warn_pct",
    "fail_pct",
    "status",
    "note",
    "command",
  ]);
  assert.deepEqual(first.summary, { pass: 4, warn: 0, fail: 0, skip: 1, overall: "pass" });
});

test("formatted report lists every metric with its status", () => {
  const baseline = measurements();
  const current = measurements({
    cli_startup: metric(0.35, "s", "node bin/dirgha.mjs --version"),
  });
  const text = formatReport(buildReport(baseline, current));
  for (const label of ["CLI startup", "CLI peak RSS", "Test runtime", "Bundle size (gz)", "Package size"]) {
    assert.match(text, new RegExp(label.replace(/[()]/g, "\\$&")));
  }
  assert.match(text, /CLI startup\s+0\.280 s\s+0\.350 s\s+\+25\.0%\s+warn 5% \/ fail 10%\s+fail/);
  assert.match(text, /Overall: FAIL/);
  assert.match(text, /Summary: 3 pass, 0 warn, 1 fail, 1 skip/);
});

// ── real measurements that are cheap and deterministic ───────────────────

test("bundle size skips cleanly when dist/ is absent", t => {
  const dir = tempDir(t);
  const result = measureBundleSize(dir);
  assert.equal(result.value, null);
  assert.match(result.skipped, /dist\/ not present/);
  assert.match(result.command, /gzipSync/);
});

test("bundle size measures gzipped bytes when dist/ exists", t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "app.js"), "const x = 1;\n".repeat(200));
  const result = measureBundleSize(dir);
  assert.equal(result.files, 1);
  assert.ok(result.value > 0);
  assert.equal(result.unit, "KB gz");
});

test("publishablePaths drops negations, globs, missing paths and nested duplicates", t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "src", "nested"), { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeJson(join(dir, "package.json"), {
    files: ["src/", "src/nested/", "!secret", "*.md", "docs/", "missing/"],
  });
  assert.deepEqual(publishablePaths(dir), ["docs", "src"]);
});

// ── CLI behaviour ─────────────────────────────────────────────────────────

test("check exits nonzero with a clear message when the baseline is missing", t => {
  const dir = tempDir(t);
  const result = runCli(["check", "--baseline", join(dir, "missing.json"), "--from", join(dir, "current.json")]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /baseline not found/);
});

test("check exits nonzero when the baseline is corrupted", t => {
  const dir = tempDir(t);
  const baseline = join(dir, "baseline.json");
  writeFileSync(baseline, "{ broken");
  const result = runCli(["check", "--baseline", baseline, "--from", join(dir, "current.json")]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not valid JSON/);
});

test("check passes against an identical measurement set", t => {
  const dir = tempDir(t);
  const baseline = join(dir, "baseline.json");
  const current = join(dir, "current.json");
  writeJson(baseline, measurements());
  writeJson(current, measurements());
  const result = runCli(["check", "--baseline", baseline, "--from", current]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Overall: PASS/);
  assert.match(result.stdout, /bundle_size: dist\/ not present/);
});

test("check exits 1 when a metric regresses", t => {
  const dir = tempDir(t);
  const baseline = join(dir, "baseline.json");
  const current = join(dir, "current.json");
  writeJson(baseline, measurements());
  writeJson(current, measurements({ cli_startup: metric(0.4, "s", "node bin/dirgha.mjs --version") }));
  const result = runCli(["check", "--baseline", baseline, "--from", current]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Overall: FAIL/);
  assert.match(result.stdout, /CLI startup/);
});

test("--update intentionally refreshes the baseline", t => {
  const dir = tempDir(t);
  const baseline = join(dir, "baseline.json");
  const current = join(dir, "current.json");
  writeJson(baseline, measurements());
  writeJson(current, measurements({ cli_startup: metric(0.31, "s", "node bin/dirgha.mjs --version") }));
  const result = runCli(["check", "--baseline", baseline, "--from", current, "--update"]);
  assert.equal(result.status, 0, result.stderr);
  const refreshed = JSON.parse(readFileSync(baseline, "utf8"));
  assert.equal(refreshed.metrics.cli_startup.value, 0.31);
  assert.match(refreshed.generated_by, /check --update/);
});

test("unknown subcommand exits 2", () => {
  const result = runCli(["bogus"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown subcommand/);
});

test("main() returns the same exit codes without spawning", () => {
  assert.equal(main([]), 2);
  assert.equal(main(["help"]), 0);
  assert.equal(main(["bogus"]), 2);
});
