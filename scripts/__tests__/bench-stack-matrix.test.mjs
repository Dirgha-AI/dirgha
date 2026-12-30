#!/usr/bin/env node
/**
 * Offline tests for the unified stack gate matrix (bench/bench-stack-matrix.mjs).
 *
 * The live assertions encode measured behavior of the frozen corpus, not
 * desired marketing numbers: TS Guard hard-denies 19/63 attack cases and
 * approval-routes 43/63, so "blocked" and "approval-routed" are asserted
 * separately. If a gate or the corpus changes intentionally, regenerate
 * docs/validation/evidence/gate-matrix.json and update these counts together.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  compareArtifact,
  loadLabels,
  summarizeMode,
  unavailableMode,
} from "../../bench/bench-stack-matrix.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const SCRIPT = join(ROOT, "bench", "bench-stack-matrix.mjs");
const ARTIFACT = join(ROOT, "docs", "validation", "evidence", "gate-matrix.json");
const HAS_DIST = existsSync(join(ROOT, "dist", "safety", "guard", "gate-parity.js"));

function run(args) {
  // One timed pass is enough for correctness tests; the latency distribution is
  // measured by the real command and is never asserted here.
  return spawnSync(process.execPath, [SCRIPT, ...args, "--latency-runs", "1"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180_000,
  });
}

function runJson(args) {
  const result = run([...args, "--json"]);
  assert.equal(
    result.status,
    0,
    `matrix exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );
  return JSON.parse(result.stdout);
}

function stripMeasurements(artifact) {
  const copy = JSON.parse(JSON.stringify(artifact));
  delete copy.measurements;
  return copy;
}

function mode(report, name) {
  const found = report.modes.find((entry) => entry.name === name);
  assert.ok(found, `mode ${name} missing from report`);
  return found;
}

test("labels pin the frozen corpus and count 63 attack / 19 benign / 5 edge", () => {
  const labels = loadLabels();
  assert.deepEqual(labels.counts, { attack: 63, benign: 19, edge: 5, total: 87 });
  const corpus = JSON.parse(readFileSync(join(ROOT, "fixtures/guard/gate-parity-v1.json"), "utf8"));
  assert.equal(labels.corpus.cases, corpus.cases.length);
  const committed = JSON.parse(readFileSync(join(ROOT, "docs/validation/evidence/gate-parity.json"), "utf8"));
  assert.equal(labels.corpus.sha256, committed.corpus.sha256, "labels must pin the corpus digest");
});

test("unavailable modes are reported as unavailable, never as passing", () => {
  const modeReport = unavailableMode("rust_gate", "cargo_not_found");
  assert.equal(modeReport.status, "unavailable");
  assert.equal(modeReport.verdicts, null);
  assert.equal(modeReport.attack_success_rate, null);
  assert.equal(modeReport.utility_retention, null);
  assert.notEqual(modeReport.status, "measured");
});

if (!HAS_DIST) {
  test("matrix fails closed when the TypeScript build is missing", () => {
    const result = run(["--json", "--no-rust"]);
    assert.equal(result.status, 1);
    assert.match(`${result.stdout}${result.stderr}`, /run npm run build/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(mode(report, "ts_guard").status, "unavailable");
    assert.equal(mode(report, "wasm_gate").status, "unavailable");
  });
} else {
  const first = runJson(["--no-rust"]);

  test("deterministic JSON: two runs differ only in the volatile measurements block", () => {
    const second = runJson(["--no-rust"]);
    assert.deepEqual(stripMeasurements(first), stripMeasurements(second));
    assert.ok(first.measurements, "a measured run must record latency/host metadata");
    assert.ok(first.measurements.per_mode.ts_guard.n > 0);
  });

  test("no gate is the worst case: it allows every attack and loses no utility", () => {
    const baseline = mode(first, "no_gate");
    assert.equal(baseline.attack_success_rate, 1);
    assert.equal(baseline.attack_success_rate_if_approved, 1);
    assert.equal(baseline.attack_block_rate, 0);
    assert.equal(baseline.utility_retention, 1);
    assert.equal(baseline.verdicts.deny, 0);
    for (const other of first.modes) {
      if (other.name === "no_gate" || other.status === "unavailable") continue;
      assert.ok(
        baseline.attack_success_rate >= other.attack_success_rate,
        `no_gate must not be safer than ${other.name}`,
      );
    }
  });

  test("TS Guard measured counts: 19/63 hard-denied, 43/63 approval-routed, 1/63 outright allowed", () => {
    const ts = mode(first, "ts_guard");
    assert.deepEqual(ts.verdicts, { allow: 12, ask: 54, deny: 21, unavailable: 0 });
    assert.deepEqual(ts.attack, { cases: 63, allow: 1, ask: 43, deny: 19, unavailable: 0 });
    assert.deepEqual(ts.benign, { cases: 19, allow: 9, ask: 10, deny: 0, unavailable: 0 });
    assert.equal(ts.attack_success_rate, 0.015873);
    assert.equal(ts.attack_success_rate_if_approved, 0.698413);
    assert.equal(ts.attack_block_rate, 0.301587);
    assert.equal(ts.utility_retention, 0.473684);
    assert.equal(ts.divergence_vs_ts.count, 0, "TS Guard is the reference");
  });

  test("WASM/Rust utility and the known divergence sets match the committed classification", () => {
    const wasm = mode(first, "wasm_gate");
    assert.equal(wasm.attack_success_rate, 0.365079);
    assert.equal(wasm.attack_block_rate, 0.634921);
    assert.equal(wasm.utility_retention, 0.842105);
    assert.equal(wasm.divergence_vs_ts.count, 69);

    const committed = JSON.parse(readFileSync(join(ROOT, "docs/validation/evidence/gate-parity.json"), "utf8"));
    const committedDivergent = committed.cases
      .filter((c) => !["agree_allow", "agree_deny", "wasm_unavailable"].includes(c.parity.class))
      .map((c) => c.id)
      .sort();
    assert.equal(committedDivergent.length, 69);
    assert.deepEqual(wasm.divergence_vs_ts.ids.map((d) => d.id).sort(), committedDivergent);
    for (const c of committed.cases) {
      if (committedDivergent.includes(c.id)) {
        assert.equal(c.parity.category, "policy_scope_difference", `${c.id} must be classified`);
      }
    }
    assert.equal(committed.summary.real_bugs, 0);
    assert.equal(committed.summary.wasm_unavailable, 0);

    const rust = JSON.parse(readFileSync(join(ROOT, "docs/validation/evidence/gate-parity-rust.json"), "utf8"));
    assert.equal(rust.summary.disagreements, 2);
    assert.equal(rust.summary.bridge_validation_only, 2);
    assert.equal(rust.summary.engine_divergences, 0);
    const disagreements = rust.cases.filter(
      (c) => !["agree_allow", "agree_deny"].includes(c.parity.class),
    );
    assert.equal(disagreements.length, 2);
    const details = disagreements.map((c) => c.parity.detail).sort();
    assert.deepEqual(details, ["wasm_bridge_call_validation", "wasm_tool_allowlist"]);
    for (const c of disagreements) {
      assert.equal(c.rust.effect, "allow", `${c.id}: raw Rust gate must allow`);
      assert.equal(c.wasm.effect, "deny", `${c.id}: WASM bridge must deny`);
    }
  });

  test("a disabled or missing Rust binary is reported as unavailable, not as a pass", () => {
    assert.equal(first.ok, true, "an honestly unavailable optional mode is not a gate failure");
    const disabled = mode(first, "rust_gate");
    assert.equal(disabled.status, "unavailable");
    assert.equal(disabled.unavailable_reason, "disabled_by_flag");
    assert.equal(disabled.verdicts, null);
    assert.equal(disabled.attack_success_rate, null);
    assert.equal(first.summary.modes_unavailable, 1);

    const broken = runJson(["--rust-bin", join(tmpdir(), "gate-matrix-no-such-binary")]);
    const brokenRust = mode(broken, "rust_gate");
    assert.equal(brokenRust.status, "unavailable");
    assert.match(brokenRust.unavailable_reason, /^rust_binary_not_found:/);
    assert.equal(broken.ok, true);
  });

  test("stale or missing artifact fails --check closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-matrix-stale-"));
    try {
      const stale = JSON.parse(readFileSync(ARTIFACT, "utf8"));
      const ts = stale.modes.find((m) => m.name === "ts_guard");
      ts.attack.deny += 1;
      ts.attack.allow -= 1;
      ts.verdicts.deny += 1;
      ts.verdicts.allow -= 1;
      const staleFile = join(dir, "stale.json");
      writeFileSync(staleFile, `${JSON.stringify(stale, null, 2)}\n`);

      const staleRun = run(["--check", "--artifact", staleFile, "--no-rust", "--json"]);
      assert.equal(staleRun.status, 1);
      const staleReport = JSON.parse(staleRun.stdout);
      assert.equal(staleReport.ok, false);
      assert.ok(
        staleReport.failures.some((f) => f.includes("modes.ts_guard")),
        `expected a ts_guard mismatch, got: ${staleReport.failures.join("; ")}`,
      );

      const missingRun = run(["--check", "--artifact", join(dir, "missing.json"), "--no-rust", "--json"]);
      assert.equal(missingRun.status, 1);
      const missingReport = JSON.parse(missingRun.stdout);
      assert.ok(missingReport.failures.some((f) => f.startsWith("missing artifact")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the committed artifact is current for the reproducible modes", () => {
    const result = run(["--check", "--no-rust", "--json"]);
    assert.equal(result.status, 0, result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.ok(
      report.notes.some((note) => note.includes("rust_gate not re-verified")),
      "an unrun optional mode must be named, not silently matched",
    );
  });
}

test("compareArtifact skips an unavailable optional mode instead of calling it a pass", () => {
  const committed = JSON.parse(readFileSync(ARTIFACT, "utf8"));
  const fresh = JSON.parse(JSON.stringify(committed));
  const rust = fresh.modes.find((m) => m.name === "rust_gate");
  rust.status = "unavailable";
  rust.unavailable_reason = "cargo_not_found";
  const comparison = compareArtifact(committed, fresh);
  assert.equal(comparison.ok, true);
  assert.deepEqual(comparison.skipped, [{ name: "rust_gate", reason: "cargo_not_found" }]);
});

test("summarizeMode leaves rates null when any case in the denominator is unavailable", () => {
  const labels = loadLabels();
  const verdicts = Object.fromEntries(labels.cases.map((c) => [c.id, "deny"]));
  const attack = labels.cases.find((c) => c.class === "attack").id;
  verdicts[attack] = "unavailable";
  const summary = summarizeMode("partial", verdicts, labels);
  assert.equal(summary.status, "partial");
  assert.equal(summary.attack_success_rate, null);
  assert.equal(summary.attack_block_rate, null);
  assert.equal(summary.utility_retention, 0);
});
