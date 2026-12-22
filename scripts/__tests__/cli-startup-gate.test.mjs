#!/usr/bin/env node
/** Offline tests for the CLI startup gate (bench/cli-startup-gate.mjs). Apache-2.0. */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { evaluateGate, readBaseline, validateBaseline } from "../../bench/cli-startup-gate.mjs";

function baseline(overrides = {}) {
  return {
    schemaVersion: 1,
    measuredAt: "2026-12-22T00:00:00.000Z",
    commit: "18a9e2bb1234",
    threshold: { multiplier: 3, floorMs: 1500 },
    workloads: {
      version: { medianMs: 500, p95Ms: 700 },
      help: { medianMs: 520, p95Ms: 720 },
    },
    ...overrides,
  };
}

function measured(versionMedian = 500, versionP95 = 700, helpMedian = 520, helpP95 = 720) {
  return {
    version: { medianMs: versionMedian, p95Ms: versionP95, exitCode: 0 },
    help: { medianMs: helpMedian, p95Ms: helpP95, exitCode: 0 },
  };
}

test("a within-baseline measurement passes", () => {
  const result = evaluateGate(measured(), baseline());
  assert.equal(result.ok, true, result.failures.join("; "));
  assert.equal(result.workloads.version.ok, true);
});

test("a small drift under the multiplier still passes", () => {
  // 3x of 500 ms median = 1500 ms allowed; 1200 ms is noisy but acceptable.
  const result = evaluateGate(measured(1200, 1400, 1200, 1400), baseline());
  assert.equal(result.ok, true, result.failures.join("; "));
});

test("a planted regression above the multiplier fails", () => {
  // The historical failure: eager imports made --version take ~10 s.
  const result = evaluateGate(measured(10_000, 11_000, 520, 720), baseline());
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((line) => line.startsWith("version:")));
  assert.equal(result.workloads.help.ok, true, "an unrelated workload must not be blamed");
});

test("the p95 sample alone can fail the gate", () => {
  const result = evaluateGate(measured(900, 5000, 520, 720), baseline());
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((line) => line.includes("version: p95")));
});

test("a non-zero exit code fails closed", () => {
  const sample = measured();
  sample.help.exitCode = 1;
  const result = evaluateGate(sample, baseline());
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((line) => line.includes("help: command exited 1")));
});

test("a missing workload measurement fails closed", () => {
  const sample = measured();
  delete sample.help;
  const result = evaluateGate(sample, baseline());
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((line) => line.includes("help: no measurement")));
});

test("the override may loosen but never below the committed multiplier", () => {
  const tight = evaluateGate(measured(2000, 2000, 520, 720), baseline());
  assert.equal(tight.ok, false);
  const loosened = evaluateGate(measured(2000, 2000, 520, 720), baseline(), {
    multiplierOverride: 4,
  });
  assert.equal(loosened.ok, true, loosened.failures.join("; "));
  const ignored = evaluateGate(measured(10_000, 10_000, 520, 720), baseline(), {
    multiplierOverride: 0.5,
  });
  assert.equal(ignored.ok, false, "an override below the baseline multiplier must not weaken the gate");
  const rejected = evaluateGate(measured(), baseline(), { multiplierOverride: Number.NaN });
  assert.equal(rejected.ok, false);
});

test("the floor keeps sub-second baselines from being over-tight", () => {
  const base = baseline({
    threshold: { multiplier: 3, floorMs: 1500 },
    workloads: {
      version: { medianMs: 60, p95Ms: 80 },
      help: { medianMs: 60, p95Ms: 80 },
    },
  });
  const result = evaluateGate(measured(900, 1200, 900, 1200), base);
  assert.equal(result.ok, true, result.failures.join("; "));
});

test("malformed baselines are rejected", () => {
  assert.ok(validateBaseline(null).length > 0);
  assert.ok(validateBaseline({}).length > 0);
  assert.ok(validateBaseline(baseline({ schemaVersion: 2 })).length > 0);
  assert.ok(validateBaseline(baseline({ commit: "" })).length > 0);
  assert.ok(validateBaseline(baseline({ measuredAt: "not a date" })).length > 0);
  assert.ok(validateBaseline(baseline({ threshold: { multiplier: 0, floorMs: 1500 } })).length > 0);
  assert.ok(validateBaseline(baseline({ threshold: { multiplier: 40, floorMs: 1500 } })).length > 0);
  const noWorkloads = baseline();
  delete noWorkloads.workloads.help;
  assert.ok(validateBaseline(noWorkloads).length > 0);
  const negative = baseline();
  negative.workloads.version.medianMs = -1;
  assert.ok(validateBaseline(negative).length > 0);
});

test("a missing baseline file fails closed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cli-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = readBaseline(readFileSync, join(dir, "does-not-exist.json"));
  assert.equal(result.ok, false);
  assert.ok(result.errors[0].includes("cannot read baseline"));
});

test("a malformed baseline file fails closed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cli-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bad = join(dir, "baseline.json");
  writeFileSync(bad, "{ not json");
  const result = readBaseline(readFileSync, bad);
  assert.equal(result.ok, false);
  assert.ok(result.errors[0].includes("not valid JSON"));
});

test("the committed baseline is valid", () => {
  const result = readBaseline(readFileSync, new URL("../../bench/cli-startup-baseline.json", import.meta.url));
  assert.equal(result.ok, true, (result.errors ?? []).join("; "));
});
