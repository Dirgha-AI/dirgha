// Licensed under the Apache License, Version 2.0.

/**
 * Eval gate: turns a baseline/candidate report pair into a ship or no-ship
 * decision.
 *
 * Tasks are paired by id across the two reports; a task missing from either
 * side counts as a failure. `liftPp` is the change in pass rate in percentage
 * points. Significance is the exact two-sided McNemar test over the
 * discordant pairs, computed locally so the gate does not depend on the stats
 * module.
 *
 * Interpretation notes (the contract leaves these open):
 * - `minTotal` is checked against the number of paired tasks (union of ids).
 * - `maxRegressionPp` caps the share of paired tasks that regressed
 *   (baseline pass, candidate fail) in percentage points; the default `0`
 *   forbids any regression.
 * - The cost criterion only applies when `maxCostIncreasePct` is set and both
 *   costs are finite numbers.
 */

import type { EvalReport } from './types.js';

export interface GatePolicy {
  minTotal?: number;
  minLiftPp?: number;
  maxRegressionPp?: number;
  maxCostIncreasePct?: number;
  requireSignificance?: boolean;
  alpha?: number;
}

export interface GateInput {
  baseline: EvalReport;
  candidate: EvalReport;
  baselineCostUsd?: number;
  candidateCostUsd?: number;
}

export interface GateDecision {
  pass: boolean;
  reasons: string[];
  liftPp: number;
  pValue?: number;
  regressions: string[];
  improvements: string[];
}

interface ResolvedPolicy {
  minTotal: number;
  minLiftPp: number;
  maxRegressionPp: number;
  maxCostIncreasePct?: number;
  requireSignificance: boolean;
  alpha: number;
}

function resolvePolicy(policy: GatePolicy | undefined): ResolvedPolicy {
  return {
    minTotal: policy?.minTotal ?? 10,
    minLiftPp: policy?.minLiftPp ?? 0,
    maxRegressionPp: policy?.maxRegressionPp ?? 0,
    maxCostIncreasePct: policy?.maxCostIncreasePct,
    requireSignificance: policy?.requireSignificance ?? false,
    alpha: policy?.alpha ?? 0.05,
  };
}

/**
 * Exact two-sided McNemar p-value. Under the null hypothesis the discordant
 * pairs split evenly, so `b ~ Binomial(b + c, 0.5)` and the two-sided p is
 * twice the smaller tail, capped at 1.
 */
function mcnemarExactTwoSided(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  let pmf = Math.pow(0.5, n);
  let tail = pmf;
  const smaller = Math.min(b, c);
  for (let k = 1; k <= smaller; k += 1) {
    pmf *= (n - k + 1) / k;
    tail += pmf;
  }
  return Math.min(1, 2 * tail);
}

function okByTask(report: EvalReport): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const result of report.results) map.set(result.taskId, result.ok);
  return map;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return 'Infinity';
  return String(Math.round(value * 100) / 100);
}

export function evaluateGate(input: GateInput, policy?: GatePolicy): GateDecision {
  const resolved = resolvePolicy(policy);
  const baseline = okByTask(input.baseline);
  const candidate = okByTask(input.candidate);
  const taskIds = [
    ...baseline.keys(),
    ...[...candidate.keys()].filter(taskId => !baseline.has(taskId)),
  ];

  const total = taskIds.length;
  let baselinePassed = 0;
  let candidatePassed = 0;
  const regressions: string[] = [];
  const improvements: string[] = [];

  for (const taskId of taskIds) {
    const before = baseline.get(taskId) ?? false;
    const after = candidate.get(taskId) ?? false;
    if (before) baselinePassed += 1;
    if (after) candidatePassed += 1;
    if (before && !after) regressions.push(taskId);
    else if (!before && after) improvements.push(taskId);
  }

  const liftPp = total === 0 ? 0 : ((candidatePassed - baselinePassed) * 100) / total;
  const regressionPp = total === 0 ? 0 : (regressions.length * 100) / total;
  const pValue = mcnemarExactTwoSided(regressions.length, improvements.length);

  const reasons: string[] = [];

  if (total < resolved.minTotal) {
    reasons.push(`too few tasks: ${total} < ${resolved.minTotal}`);
  }

  if (regressionPp > resolved.maxRegressionPp) {
    const detail = regressions.length > 0 ? `: ${regressions.join(', ')}` : '';
    reasons.push(
      `regressions ${formatNumber(regressionPp)}pp exceed allowance ${formatNumber(resolved.maxRegressionPp)}pp${detail}`,
    );
  }

  if (liftPp < resolved.minLiftPp) {
    reasons.push(`lift ${formatNumber(liftPp)}pp below minimum ${formatNumber(resolved.minLiftPp)}pp`);
  }

  if (resolved.requireSignificance && pValue > resolved.alpha) {
    reasons.push(`not significant: p=${formatNumber(pValue)} > alpha=${formatNumber(resolved.alpha)}`);
  }

  if (resolved.maxCostIncreasePct !== undefined) {
    const before = input.baselineCostUsd;
    const after = input.candidateCostUsd;
    if (
      typeof before === 'number' && Number.isFinite(before) &&
      typeof after === 'number' && Number.isFinite(after)
    ) {
      const increasePct = before > 0 ? ((after - before) / before) * 100 : after > before ? Infinity : 0;
      if (increasePct > resolved.maxCostIncreasePct) {
        reasons.push(
          `cost increase ${formatNumber(increasePct)}% exceeds ${formatNumber(resolved.maxCostIncreasePct)}%`,
        );
      }
    }
  }

  return {
    pass: reasons.length === 0,
    reasons,
    liftPp,
    pValue,
    regressions,
    improvements,
  };
}
