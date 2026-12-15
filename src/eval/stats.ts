// Licensed under the Apache License, Version 2.0.

/**
 * Small statistics helpers for eval reporting: Wilson score intervals for
 * pass rates, summary statistics over durations and scores, and an exact
 * McNemar paired comparison for A/B task outcomes.
 */

export interface WilsonInterval {
  rate: number;
  low: number;
  high: number;
}

/** Two-sided 95% normal quantile. */
const DEFAULT_Z = 1.959963984540054;

/**
 * Wilson score interval for a binomial proportion. Returns all zeros for an
 * empty sample, clamps `successes` into `[0, total]`, and keeps the bounds
 * inside `[0, 1]`.
 */
export function wilsonInterval(successes: number, total: number, z: number = DEFAULT_Z): WilsonInterval {
  if (!Number.isFinite(total) || total <= 0) return { rate: 0, low: 0, high: 0 };
  const hits = Math.min(Math.max(Number.isFinite(successes) ? successes : 0, 0), total);
  const rate = hits / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (rate + z2 / (2 * total)) / denominator;
  const margin = (z / denominator) * Math.sqrt((rate * (1 - rate)) / total + z2 / (4 * total * total));
  // The Wilson interval provably contains the point estimate; clamping to the
  // rate only corrects floating-point drift at the 0 and total boundaries.
  return {
    rate,
    low: Math.max(0, Math.min(rate, center - margin)),
    high: Math.min(1, Math.max(rate, center + margin)),
  };
}

/** Arithmetic mean; returns 0 for an empty list. */
export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

/**
 * Percentile with linear interpolation between sorted neighbours, where `p`
 * is clamped into `[0, 1]`. Does not mutate `values`; returns 0 when empty.
 */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.min(Math.max(p, 0), 1);
  const rank = clamped * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
}

export interface PairedCounts {
  aOnly: number;
  bOnly: number;
  both: number;
  neither: number;
  pValue: number;
}

/**
 * Paired comparison of two boolean outcome vectors over the same tasks.
 * `pValue` is the exact two-sided McNemar binomial p-value derived from the
 * discordant pairs, capped at 1.
 */
export function pairedComparison(a: boolean[], b: boolean[]): PairedCounts {
  if (a.length !== b.length) {
    throw new Error(`pairedComparison requires equal lengths (a: ${a.length}, b: ${b.length})`);
  }
  let aOnly = 0;
  let bOnly = 0;
  let both = 0;
  let neither = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] && b[i]) both += 1;
    else if (a[i]) aOnly += 1;
    else if (b[i]) bOnly += 1;
    else neither += 1;
  }
  return { aOnly, bOnly, both, neither, pValue: mcnemarExactP(aOnly, bOnly) };
}

/**
 * Exact two-sided McNemar p-value: double the smaller binomial tail with
 * `n = aOnly + bOnly` fair trials, capped at 1. Terms are accumulated in log
 * space with a log-sum-exp shift so large discordant counts do not underflow
 * (a naive sum starts at the smallest term, which is 0 in double precision).
 */
function mcnemarExactP(aOnly: number, bOnly: number): number {
  const discordant = aOnly + bOnly;
  if (discordant === 0) return 1;
  const tail = Math.min(aOnly, bOnly);

  // First pass: the largest log-term (the binomial mode, or the boundary when
  // the tail stops before it). Shifting by it keeps every exp() in range.
  let logTerm = -discordant * Math.LN2;
  let maxLogTerm = logTerm;
  for (let i = 1; i <= tail; i += 1) {
    logTerm += Math.log(discordant - i + 1) - Math.log(i);
    if (logTerm > maxLogTerm) maxLogTerm = logTerm;
  }

  // Second pass: sum the shifted terms, then undo the shift.
  logTerm = -discordant * Math.LN2;
  let sum = Math.exp(logTerm - maxLogTerm);
  for (let i = 1; i <= tail; i += 1) {
    logTerm += Math.log(discordant - i + 1) - Math.log(i);
    sum += Math.exp(logTerm - maxLogTerm);
  }
  return Math.min(1, 2 * Math.exp(maxLogTerm) * sum);
}
