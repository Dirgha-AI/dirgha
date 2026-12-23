#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * Shared, pure helpers for the reproducible bench run bundle.
 *
 * A bundle is a committed record of one benchmark run: what was measured, on
 * which machine, at which commit, with which exact inputs, and with which
 * declared tolerance its numbers can be reproduced. `bench/run-bundle.mjs`
 * writes bundles, `bench/verify-bundle.mjs` re-runs or re-reads them, and this
 * module holds the parts both need: the canonical form, the digest, the
 * tolerance vocabulary and the comparison itself.
 *
 * Design rules encoded here:
 *
 *   - Canonical JSON (object keys sorted recursively, array order preserved) is
 *     the only form that gets hashed, so a digest is machine-, locale- and
 *     key-order independent.
 *   - A capture is a flat-ish tree of scalars. Numbers are compared under the
 *     probe's declared tolerance; every other leaf (strings, booleans, null)
 *     must match exactly. A verdict cannot drift by a percentage.
 *   - An undeclared, unknown or malformed tolerance is a failure, never a
 *     pass: the comparison fails closed.
 *   - Wall-clock numbers live outside the capture, so a slower host produces a
 *     different `timing` block without ever being counted as a reproducibility
 *     failure. Timing is recorded evidence, not a claim.
 *
 * Zero third-party dependencies; Node stdlib only.
 */

import { createHash } from "node:crypto";

export const BUNDLE_SCHEMA = "dirgha.bench-run-bundle/v1";
export const OBSERVATION_SCHEMA = "dirgha.bench-run-observation/v1";
export const REPORT_SCHEMA = "dirgha.bench-run-verify/v1";

/** Anything the bundle tooling refuses to guess about. */
export class BundleError extends Error {
  constructor(message) {
    super(message);
    this.name = "BundleError";
  }
}

/** Canonical JSON value: object keys sorted recursively, arrays in order. */
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

/** Digest of the canonical form, prefixed with its algorithm. */
export function sha256Digest(value) {
  const text = JSON.stringify(canonical(value));
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** Round a finite number to `digits` decimals; non-numbers pass through. */
export function roundTo(value, digits = 4) {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Median of a numeric list, or null when empty. */
export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Flatten a capture into `path -> leaf`. Arrays of numbers stay intact so a
 * sample list is compared as one leaf; arrays of objects are indexed.
 */
export function flattenCapture(value, prefix = "", out = new Map()) {
  if (Array.isArray(value)) {
    if (value.every((entry) => typeof entry === "number")) {
      out.set(prefix, value);
      return out;
    }
    value.forEach((entry, index) => flattenCapture(entry, `${prefix}[${index}]`, out));
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value).sort()) {
      flattenCapture(value[key], prefix === "" ? key : `${prefix}.${key}`, out);
    }
    return out;
  }
  out.set(prefix, value);
  return out;
}

/** Tolerance modes the comparison understands. */
export const TOLERANCE_MODES = Object.freeze(["exact", "ratio-and-floor", "abs-delta", "attest"]);

/**
 * Validate one probe's declared tolerance, returning it unchanged.
 *
 * Fails closed: an unknown mode, a missing bound or a bound that is not a
 * finite positive number throws instead of silently loosening to "exact" (which
 * would fail on every honest timing drift) or to "anything goes" (which would
 * pass a broken bundle).
 */
export function validateTolerance(tolerance, where = "tolerance") {
  const fail = (message) => {
    throw new BundleError(`${where}: ${message}`);
  };
  if (tolerance === null || typeof tolerance !== "object" || Array.isArray(tolerance)) {
    fail("is missing or not an object");
  }
  const { mode } = tolerance;
  if (!TOLERANCE_MODES.includes(mode)) {
    fail(`mode must be one of ${TOLERANCE_MODES.join(", ")}, got ${JSON.stringify(mode ?? null)}`);
  }
  if (typeof tolerance.rationale !== "string" || tolerance.rationale.trim() === "") {
    fail("must state a rationale in plain words");
  }
  if (mode === "ratio-and-floor") {
    const { maxRatio, minAbsDelta } = tolerance;
    if (typeof maxRatio !== "number" || !Number.isFinite(maxRatio) || maxRatio <= 1) {
      fail("ratio-and-floor needs maxRatio > 1");
    }
    if (typeof minAbsDelta !== "number" || !Number.isFinite(minAbsDelta) || minAbsDelta < 0) {
      fail("ratio-and-floor needs minAbsDelta >= 0");
    }
  }
  if (mode === "abs-delta") {
    const { maxAbsDelta } = tolerance;
    if (typeof maxAbsDelta !== "number" || !Number.isFinite(maxAbsDelta) || maxAbsDelta < 0) {
      fail("abs-delta needs maxAbsDelta >= 0");
    }
  }
  return tolerance;
}

/** One-line, human-readable form of a tolerance, for logs and the doc. */
export function describeTolerance(tolerance) {
  const policy = validateTolerance(tolerance);
  if (policy.mode === "exact") return "exact";
  if (policy.mode === "ratio-and-floor") {
    return `ratio <= ${policy.maxRatio}x and delta > ${policy.minAbsDelta}${policy.unit ? ` ${policy.unit}` : ""}`;
  }
  if (policy.mode === "abs-delta") {
    return `|delta| <= ${policy.maxAbsDelta}${policy.unit ? ` ${policy.unit}` : ""}`;
  }
  return "attested (source artifact re-read, not re-measured)";
}

function formatLeaf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : String(value);
  return JSON.stringify(value ?? null);
}

function formatDelta(delta) {
  if (typeof delta !== "number" || !Number.isFinite(delta)) return "n/a";
  const sign = delta > 0 ? "+" : delta < 0 ? "" : "";
  return `${sign}${roundTo(delta, 4)}`;
}

/**
 * Compare one leaf under the policy. Numbers follow the tolerance; everything
 * else must be identical. Returns the failure row, or `{ ok: true }`.
 */
function compareLeaf(path, want, got, policy) {
  const bothNumbers = typeof want === "number" && typeof got === "number";

  if (!bothNumbers) {
    const same = JSON.stringify(canonical(want)) === JSON.stringify(canonical(got));
    if (same) return { ok: true };
    return {
      ok: false,
      path,
      reason: "value_changed",
      expected: want,
      observed: got,
      delta: null,
    };
  }

  const delta = got - want;
  if (policy.mode === "exact") {
    if (delta === 0) return { ok: true };
    return { ok: false, path, reason: "value_changed", expected: want, observed: got, delta };
  }

  if (policy.mode === "abs-delta") {
    if (Math.abs(delta) <= policy.maxAbsDelta) return { ok: true };
    return { ok: false, path, reason: "outside_tolerance", expected: want, observed: got, delta, ratio: null };
  }

  // ratio-and-floor: a ratio breach alone is noise; the absolute delta must also
  // clear the floor. Mirror of scripts/check-bench-regression.mjs semantics.
  if (policy.mode === "ratio-and-floor") {
    if (want === 0) {
      if (Math.abs(delta) <= policy.minAbsDelta) return { ok: true };
      return { ok: false, path, reason: "zero_baseline", expected: want, observed: got, delta, ratio: null };
    }
    const ratio = Math.abs(got / want);
    if (ratio <= policy.maxRatio || Math.abs(delta) <= policy.minAbsDelta) return { ok: true };
    return { ok: false, path, reason: "outside_tolerance", expected: want, observed: got, delta, ratio };
  }

  // "attest" falls through to exact arithmetic: an attested capture is re-derived
  // from the committed artifact and must match it record for record.
  if (delta === 0) return { ok: true };
  return { ok: false, path, reason: "value_changed", expected: want, observed: got, delta };
}

/**
 * Compare an expected capture (from the committed bundle) against an observed
 * one (from a re-run or a re-read of the source artifact).
 *
 * A leaf present on only one side is a failure both ways: a dropped result id
 * means the measurement set changed, and a new one cannot be compared to a
 * number the bundle never recorded.
 */
export function compareCapture(expected, observed, tolerance, label = "capture") {
  const policy = validateTolerance(tolerance, `${label}.tolerance`);
  const expectedLeaves = flattenCapture(expected);
  const observedLeaves = flattenCapture(observed);
  const failures = [];
  let checked = 0;

  const paths = [...new Set([...expectedLeaves.keys(), ...observedLeaves.keys()])].sort();
  for (const path of paths) {
    const hasExpected = expectedLeaves.has(path);
    const hasObserved = observedLeaves.has(path);
    if (!hasObserved) {
      failures.push({
        path,
        reason: "missing_in_observed",
        expected: expectedLeaves.get(path),
        observed: null,
        delta: null,
      });
      continue;
    }
    if (!hasExpected) {
      failures.push({
        path,
        reason: "unexpected_in_observed",
        expected: null,
        observed: observedLeaves.get(path),
        delta: null,
      });
      continue;
    }
    const result = compareLeaf(path, expectedLeaves.get(path), observedLeaves.get(path), policy);
    if (result.ok) checked += 1;
    else failures.push(result);
  }

  return {
    ok: failures.length === 0,
    tolerance: policy,
    checked,
    failures,
  };
}

/** Render one failure as a single readable line, always carrying the delta. */
export function formatFailure(failure) {
  const { path, reason, expected, observed, delta, ratio } = failure;
  if (reason === "missing_in_observed") {
    return `${path}: missing from the observed run (bundle recorded ${formatLeaf(expected)})`;
  }
  if (reason === "unexpected_in_observed") {
    return `${path}: not in the bundle (observed ${formatLeaf(observed)})`;
  }
  if (reason === "zero_baseline") {
    return `${path}: bundle recorded 0, observed ${formatLeaf(observed)} (delta ${formatDelta(delta)}) exceeds the noise floor`;
  }
  if (reason === "outside_tolerance") {
    const ratioText = typeof ratio === "number" && Number.isFinite(ratio) ? ` (${roundTo(ratio, 3)}x)` : "";
    return `${path}: expected ${formatLeaf(expected)}, observed ${formatLeaf(observed)}, delta ${formatDelta(delta)}${ratioText} is outside tolerance`;
  }
  const deltaText = typeof delta === "number" && Number.isFinite(delta) ? `, delta ${formatDelta(delta)}` : "";
  return `${path}: expected ${formatLeaf(expected)}, observed ${formatLeaf(observed)}${deltaText}`;
}
