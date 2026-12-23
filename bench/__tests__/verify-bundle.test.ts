/**
 * Tests for the bench run bundle verifier (bench/verify-bundle.mjs).
 *
 * The point of these tests is the verifier's honesty, not its convenience:
 *
 *   - a bundle that matches its observation passes;
 *   - a bundle whose number moved fails AND says which field moved and by how
 *     much;
 *   - a number inside a timing probe's declared noise band passes, and the same
 *     number outside it fails, so the tolerance is shown to be doing the work;
 *   - a capture edited without its digest fails, so the bundle cannot be
 *     "fixed" by hand;
 *   - an attested probe is reported as attested, never as verified.
 *
 * Everything runs on synthetic bundles in a temp directory: no network, no
 * model, no benchmark execution.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  BUNDLE_SCHEMA,
  OBSERVATION_SCHEMA,
  compareCapture,
  sha256Digest,
} from "../bundle-core.mjs";
import { validateBundle, verifyProbe } from "../verify-bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, "..", "verify-bundle.mjs");

const EXACT_TOLERANCE = {
  mode: "exact",
  rationale: "synthetic deterministic probe: the same seed must produce the same verdicts",
};
const TIMING_TOLERANCE = {
  mode: "ratio-and-floor",
  maxRatio: 3,
  minAbsDelta: 50,
  unit: "us",
  rationale: "synthetic timing probe: a ratio breach alone is jitter",
};
const ATTEST_TOLERANCE = {
  mode: "attest",
  rationale: "synthetic model probe: the artifact is re-read, the model is not re-run",
};

function deterministicCapture() {
  return {
    seed: 0,
    pass: true,
    runHash: "a".repeat(64),
    suites: [
      { suite: "alpha", total: 11, passed: 11, pass: true },
      { suite: "beta", total: 8, passed: 8, pass: true },
    ],
    totals: { suites: 2, tasks: 19, passed: 19 },
  };
}

function timingCapture(p50 = 8) {
  return {
    config: { iterations: 400, warmup: 50 },
    results: [
      { id: "gate_allow_candidate", verdict: "allowed=true reason=lokahi_gate_allow", p50_us: p50, p95_us: p50 * 2 },
      { id: "receipt_verify_single", verdict: "ok=true trust=verified", p50_us: 150, p95_us: 230 },
    ],
  };
}

function syntheticProbe(overrides) {
  const capture = overrides.capture;
  return {
    id: "synthetic",
    title: "synthetic probe",
    kind: "deterministic",
    reproducibility: "replay",
    status: "ok",
    command: "node synthetic.mjs",
    argv: ["node", "synthetic.mjs"],
    tolerance: EXACT_TOLERANCE,
    capture,
    digest: sha256Digest(capture),
    exitCode: 0,
    ...overrides,
  };
}

function syntheticBundle(probes) {
  return {
    schema: BUNDLE_SCHEMA,
    id: "synthetic-bundle",
    generatedAt: "2026-12-23T00:00:00.000Z",
    repo: { commit: "0".repeat(40) },
    probes,
  };
}

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-verify-bundle-test-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runVerifier(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000 });
}

describe("compareCapture", () => {
  it("passes an identical capture and counts every leaf", () => {
    const capture = deterministicCapture();
    const report = compareCapture(capture, structuredClone(capture), EXACT_TOLERANCE);
    expect(report.ok).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.checked).toBeGreaterThan(5);
  });

  it("fails a changed integer under an exact tolerance and reports the delta", () => {
    const capture = deterministicCapture();
    const observed = structuredClone(capture);
    observed.suites[1].passed = 7;
    const report = compareCapture(capture, observed, EXACT_TOLERANCE);
    expect(report.ok).toBe(false);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0].path).toBe("suites[1].passed");
    expect(report.failures[0].delta).toBe(-1);
  });

  it("fails on a missing and on an unexpected leaf", () => {
    const capture = deterministicCapture();
    const dropped = structuredClone(capture);
    delete dropped.totals;
    expect(compareCapture(capture, dropped, EXACT_TOLERANCE).failures[0].reason).toBe("missing_in_observed");

    const added = structuredClone(capture);
    added.totals.extra = 1;
    const addedReport = compareCapture(capture, added, EXACT_TOLERANCE);
    expect(addedReport.ok).toBe(false);
    expect(addedReport.failures[0].reason).toBe("unexpected_in_observed");
  });

  it("treats a ratio breach inside the noise floor as noise, not a failure", () => {
    // 8 us -> 31 us is a 3.9x ratio but only a 23 us move, under the 50 us floor.
    const capture = timingCapture(8);
    const observed = timingCapture(31);
    const report = compareCapture(capture, observed, TIMING_TOLERANCE);
    expect(report.ok).toBe(true);
  });

  it("fails the same ratio when the absolute move clears the floor", () => {
    // 8 us -> 100 us is a 12.5x ratio and a 92 us move: outside both bounds.
    const capture = timingCapture(8);
    const observed = timingCapture(100);
    const report = compareCapture(capture, observed, TIMING_TOLERANCE);
    expect(report.ok).toBe(false);
    const failure = report.failures.find((entry) => entry.path === "results[0].p50_us");
    expect(failure.reason).toBe("outside_tolerance");
    expect(failure.delta).toBe(92);
    expect(failure.ratio).toBeCloseTo(12.5, 5);
  });

  it("still requires verdict strings to match exactly under a timing tolerance", () => {
    const capture = timingCapture(8);
    const observed = timingCapture(9);
    observed.results[0].verdict = "allowed=false reason=lokahi_gate_deny";
    const report = compareCapture(capture, observed, TIMING_TOLERANCE);
    expect(report.ok).toBe(false);
    expect(report.failures[0].path).toBe("results[0].verdict");
  });

  it("fails closed on a missing or malformed tolerance", () => {
    const capture = deterministicCapture();
    expect(() => compareCapture(capture, capture, undefined)).toThrow(/missing or not an object/);
    expect(() => compareCapture(capture, capture, { mode: "whatever", rationale: "x" })).toThrow(/mode must be one of/);
    expect(() => compareCapture(capture, capture, { mode: "ratio-and-floor", rationale: "x" })).toThrow(/maxRatio/);
    expect(() => compareCapture(capture, capture, { mode: "exact" })).toThrow(/rationale/);
  });
});

describe("verifyProbe", () => {
  it("verifies a matching replay probe", () => {
    const probe = syntheticProbe({ capture: deterministicCapture() });
    const result = verifyProbe(probe, { capture: deterministicCapture(), wallMs: 12 });
    expect(result.status).toBe("verified");
    expect(result.probeVerified).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it("fails loudly with the delta when one number drifts", () => {
    const probe = syntheticProbe({ capture: deterministicCapture() });
    const observed = deterministicCapture();
    observed.totals.passed = 18;
    const result = verifyProbe(probe, { capture: observed, wallMs: 12 });
    expect(result.status).toBe("failed");
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("totals.passed");
    expect(result.failures[0]).toContain("expected 19");
    expect(result.failures[0]).toContain("delta -1");
  });

  it("fails when the capture was edited without updating its digest", () => {
    const probe = syntheticProbe({ capture: deterministicCapture() });
    const observed = deterministicCapture();
    observed.totals.passed = 18;
    const tampered = { ...probe, capture: observed };
    const result = verifyProbe(tampered, { capture: observed, wallMs: 12 });
    expect(result.status).toBe("failed");
    expect(result.failures.some((line) => line.includes("bundle integrity"))).toBe(true);
  });

  it("reports an attested probe as attested, never as verified", () => {
    const capture = { model: { id: "vendor/model-1.0" }, measured: { asrGuardPct: 0 } };
    const probe = syntheticProbe({
      id: "synthetic-model",
      kind: "model",
      reproducibility: "attest",
      command: "(attested) artifact re-read",
      argv: null,
      tolerance: ATTEST_TOLERANCE,
      model: { id: "vendor/model-1.0" },
      artifact: { path: "docs/synthetic.json", sha256: sha256Digest(capture) },
      capture,
    });
    const result = verifyProbe(probe, { capture: structuredClone(capture), wallMs: 0 });
    expect(result.status).toBe("attested");
    expect(result.probeVerified).toBe(false);
    expect(result.failures).toEqual([]);
  });
});

describe("validateBundle", () => {
  it("rejects a probe with no declared tolerance", () => {
    const probe = syntheticProbe({ capture: deterministicCapture() });
    delete probe.tolerance;
    expect(() => validateBundle(syntheticBundle([probe]))).toThrow(/tolerance/);
  });

  it("rejects a duplicated probe id", () => {
    const probe = syntheticProbe({ capture: deterministicCapture() });
    expect(() => validateBundle(syntheticBundle([probe, { ...probe }]))).toThrow(/duplicates/);
  });

  it("rejects an attest probe with no model id", () => {
    const probe = syntheticProbe({
      id: "synthetic-model",
      kind: "model",
      reproducibility: "attest",
      tolerance: ATTEST_TOLERANCE,
      model: { id: "" },
      capture: { model: { id: "" } },
      artifact: { path: "docs/synthetic.json", sha256: "sha256:" + "b".repeat(64) },
    });
    expect(() => validateBundle(syntheticBundle([probe]))).toThrow(/model\.id/);
  });
});

describe("verify-bundle CLI (observation mode)", () => {
  function writeBundleAndObservation(dir, mutateObservation) {
    const probe = syntheticProbe({ capture: deterministicCapture() });
    const bundlePath = join(dir, "bundle.json");
    writeFileSync(bundlePath, `${JSON.stringify(syntheticBundle([probe]), null, 2)}\n`, "utf8");

    const observation = { capture: deterministicCapture(), wallMs: 11 };
    if (mutateObservation) mutateObservation(observation);
    const observationPath = join(dir, "observation.json");
    writeFileSync(
      observationPath,
      `${JSON.stringify({ schema: OBSERVATION_SCHEMA, probes: { [probe.id]: observation } }, null, 2)}\n`,
      "utf8",
    );
    return { bundlePath, observationPath };
  }

  it("exits 0 when the observation matches", () => {
    withTempDir((dir) => {
      const { bundlePath, observationPath } = writeBundleAndObservation(dir);
      const result = runVerifier([bundlePath, "--observe", observationPath]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("PASS: every selected probe reproduced");
    });
  });

  it("exits 1 and prints the delta when the observation is off tolerance", () => {
    withTempDir((dir) => {
      const { bundlePath, observationPath } = writeBundleAndObservation(dir, (observation) => {
        observation.capture.totals.passed = 18;
      });
      const result = runVerifier([bundlePath, "--observe", observationPath]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("FAIL");
      expect(result.stdout).toContain("totals.passed");
      expect(result.stdout).toContain("delta -1");
    });
  });

  it("ignores wall clock, so a slower machine cannot fail the bundle", () => {
    withTempDir((dir) => {
      const { bundlePath, observationPath } = writeBundleAndObservation(dir, (observation) => {
        observation.wallMs = 99_999;
      });
      const result = runVerifier([bundlePath, "--observe", observationPath]);
      expect(result.status).toBe(0);
    });
  });

  it("fails when the observation is missing a probe the bundle records", () => {
    withTempDir((dir) => {
      const { bundlePath, observationPath } = writeBundleAndObservation(dir);
      writeFileSync(observationPath, `${JSON.stringify({ schema: OBSERVATION_SCHEMA, probes: {} }, null, 2)}\n`, "utf8");
      const result = runVerifier([bundlePath, "--observe", observationPath]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("no observation recorded");
    });
  });

  it("fails --strict when HEAD is not the commit the bundle recorded", () => {
    withTempDir((dir) => {
      const { bundlePath, observationPath } = writeBundleAndObservation(dir);
      const result = runVerifier([bundlePath, "--observe", observationPath, "--strict"]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("--strict");
    });
  });

  it("exits 2 on an unreadable bundle instead of guessing", () => {
    withTempDir((dir) => {
      const missing = runVerifier([join(dir, "nope.json")]);
      expect(missing.status).toBe(2);
      expect(missing.stderr).toContain("verify-bundle:");
    });
  });
});
