// Licensed under the Apache License, Version 2.0.
//
// Pure gate logic for the CLI startup baseline (P2-10). Kept separate from the
// measurement script so `node --test` can prove the gate against planted
// data without spawning processes or depending on host noise.
//
// Contract:
//   readBaseline(path)            -> { ok: true, baseline } | { ok: false, errors }
//   evaluateGate(measured, base, opts) -> { ok, failures, workloads }
//
// The gate fails closed: a missing file, malformed JSON, a missing workload or
// a non-finite number is an error, never a pass.

const SCHEMA_VERSION = 1;
const WORKLOADS = ["version", "help"];

const isPositiveFinite = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** Validate the shape of a parsed baseline object. Returns a list of errors. */
export function validateBaseline(baseline) {
  const errors = [];
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) {
    return ["baseline is not an object"];
  }
  if (baseline.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  }
  if (typeof baseline.commit !== "string" || baseline.commit.length < 7) {
    errors.push("commit must be a git commit id");
  }
  if (typeof baseline.measuredAt !== "string" || Number.isNaN(Date.parse(baseline.measuredAt))) {
    errors.push("measuredAt must be an ISO date");
  }
  const threshold = baseline.threshold;
  if (!threshold || typeof threshold !== "object") {
    errors.push("threshold is missing");
  } else {
    if (!isPositiveFinite(threshold.multiplier) || threshold.multiplier < 1 || threshold.multiplier > 10) {
      errors.push("threshold.multiplier must be a number in [1, 10]");
    }
    if (!isPositiveFinite(threshold.floorMs)) {
      errors.push("threshold.floorMs must be a positive number");
    }
  }
  const workloads = baseline.workloads;
  if (!workloads || typeof workloads !== "object") {
    errors.push("workloads is missing");
  } else {
    for (const name of WORKLOADS) {
      const entry = workloads[name];
      if (!entry || typeof entry !== "object") {
        errors.push(`workloads.${name} is missing`);
        continue;
      }
      for (const field of ["medianMs", "p95Ms"]) {
        if (!isPositiveFinite(entry[field])) {
          errors.push(`workloads.${name}.${field} must be a positive number`);
        }
      }
    }
  }
  return errors;
}

/** Parse and validate a baseline file. Fails closed on any read/parse error. */
export function readBaseline(readFileSync, path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    return { ok: false, errors: [`cannot read baseline ${path}: ${error.message}`] };
  }
  let baseline;
  try {
    baseline = JSON.parse(raw);
  } catch (error) {
    return { ok: false, errors: [`baseline ${path} is not valid JSON: ${error.message}`] };
  }
  const errors = validateBaseline(baseline);
  return errors.length === 0 ? { ok: true, baseline } : { ok: false, errors };
}

/**
 * Compare measured workloads against the baseline.
 *
 * A workload fails when either the measured median or the measured p95 exceeds
 * max(floorMs, effectiveMultiplier * baseline value). The loudest sample is
 * what the gate uses, because a single 10 s run is the regression users feel.
 */
export function evaluateGate(measured, baseline, options = {}) {
  const threshold = baseline.threshold;
  const override = options.multiplierOverride;
  let multiplier = threshold.multiplier;
  const notes = [];
  if (override !== undefined) {
    if (!isPositiveFinite(override)) {
      return { ok: false, notes, failures: [`multiplier override ${override} is not a positive number`], workloads: {} };
    }
    // An override may loosen a noisy host, but never below the committed
    // multiplier and never beyond 10x the baseline.
    multiplier = Math.min(10, Math.max(threshold.multiplier, override));
    notes.push(`threshold multiplier overridden to ${multiplier} (baseline ${threshold.multiplier})`);
  }

  const failures = [];
  const results = {};
  for (const name of WORKLOADS) {
    const base = baseline.workloads[name];
    const sample = measured[name];
    if (!sample || typeof sample !== "object") {
      failures.push(`${name}: no measurement`);
      continue;
    }
    if (sample.exitCode !== 0) {
      failures.push(`${name}: command exited ${sample.exitCode}`);
      continue;
    }
    const allowedMedian = Math.max(threshold.floorMs, multiplier * base.medianMs);
    const allowedP95 = Math.max(threshold.floorMs, multiplier * base.p95Ms);
    const medianOk = isPositiveFinite(sample.medianMs) && sample.medianMs <= allowedMedian;
    const p95Ok = isPositiveFinite(sample.p95Ms) && sample.p95Ms <= allowedP95;
    results[name] = {
      medianMs: sample.medianMs,
      p95Ms: sample.p95Ms,
      baselineMedianMs: base.medianMs,
      baselineP95Ms: base.p95Ms,
      allowedMedianMs: round(allowedMedian),
      allowedP95Ms: round(allowedP95),
      ok: medianOk && p95Ok,
    };
    if (!medianOk) {
      failures.push(
        `${name}: median ${fmt(sample.medianMs)} ms exceeds ${fmt(allowedMedian)} ms ` +
          `(baseline ${fmt(base.medianMs)} ms, x${multiplier})`,
      );
    }
    if (!p95Ok) {
      failures.push(
        `${name}: p95 ${fmt(sample.p95Ms)} ms exceeds ${fmt(allowedP95)} ms ` +
          `(baseline p95 ${fmt(base.p95Ms)} ms, x${multiplier})`,
      );
    }
  }
  return { ok: failures.length === 0, failures, notes, workloads: results };
}

const round = (value) => Math.round(value * 10) / 10;
const fmt = (value) => (typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) : "NaN");

export { SCHEMA_VERSION, WORKLOADS };
