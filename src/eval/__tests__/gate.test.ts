// Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from 'vitest';
import { evaluateGate } from '../gate.js';
import { pairedComparison } from '../stats.js';
import type { EvalReport } from '../types.js';

function makeReport(entries: Array<[string, boolean]>): EvalReport {
  const results = entries.map(([taskId, ok]) => ({
    taskId,
    ok,
    reason: ok ? 'pass' : 'fail',
    durationMs: 1,
  }));
  return {
    suite: 'fixture',
    model: 'fixture-model',
    runAt: '2026-12-15T00:00:00.000Z',
    total: results.length,
    passed: results.filter(result => result.ok).length,
    failed: results.filter(result => !result.ok).length,
    durationMs: 1,
    results,
  };
}

/** `count` tasks named task-1..task-N where the first `passed` ones pass. */
function taskSet(count: number, passed: number): Array<[string, boolean]> {
  return Array.from({ length: count }, (_, index) => [`task-${index + 1}`, index < passed]);
}

/**
 * Baseline/candidate reports with `regressions` pass->fail pairs and
 * `improvements` fail->pass pairs, in the same task order on both sides.
 */
function pairedReports(
  regressions: number,
  improvements: number,
): { baseline: EvalReport; candidate: EvalReport } {
  const entries: Array<[string, boolean, boolean]> = [];
  for (let index = 1; index <= regressions; index += 1) entries.push([`regression-${index}`, true, false]);
  for (let index = 1; index <= improvements; index += 1) entries.push([`improvement-${index}`, false, true]);
  return {
    baseline: makeReport(entries.map(([taskId, before]) => [taskId, before])),
    candidate: makeReport(entries.map(([taskId, , after]) => [taskId, after])),
  };
}

describe('evaluateGate', () => {
  it('requires ten paired tasks by default', () => {
    const decision = evaluateGate({
      baseline: makeReport(taskSet(5, 2)),
      candidate: makeReport(taskSet(5, 5)),
    });
    expect(decision.pass).toBe(false);
    expect(decision.reasons).toHaveLength(1);
    expect(decision.reasons[0]).toContain('too few tasks');
  });

  it('passes an improving candidate on ten paired tasks', () => {
    const decision = evaluateGate({
      baseline: makeReport(taskSet(10, 3)),
      candidate: makeReport(taskSet(10, 6)),
    });
    expect(decision.pass).toBe(true);
    expect(decision.reasons).toEqual([]);
    expect(decision.liftPp).toBe(30);
    expect(decision.regressions).toEqual([]);
    expect(decision.improvements).toEqual(['task-4', 'task-5', 'task-6']);
    expect(decision.pValue).toBeCloseTo(0.25, 12);
  });

  it('merges a partial policy with the defaults', () => {
    const decision = evaluateGate(
      { baseline: makeReport(taskSet(4, 0)), candidate: makeReport(taskSet(4, 4)) },
      { minTotal: 4 },
    );
    expect(decision.pass).toBe(true);
  });

  it('fails when lift is below the policy minimum', () => {
    const decision = evaluateGate(
      { baseline: makeReport(taskSet(10, 3)), candidate: makeReport(taskSet(10, 4)) },
      { minLiftPp: 20 },
    );
    expect(decision.pass).toBe(false);
    expect(decision.reasons.some(reason => reason.includes('lift'))).toBe(true);
  });

  it('fails on a regression under the default policy', () => {
    const candidate = taskSet(10, 5);
    candidate[4] = ['task-5', false];
    candidate[5] = ['task-6', true];
    const decision = evaluateGate({
      baseline: makeReport(taskSet(10, 5)),
      candidate: makeReport(candidate),
    });
    expect(decision.pass).toBe(false);
    expect(decision.regressions).toEqual(['task-5']);
    expect(decision.improvements).toEqual(['task-6']);
    expect(decision.liftPp).toBe(0);
    expect(decision.reasons).toHaveLength(1);
    expect(decision.reasons[0]).toContain('regressions');
    expect(decision.reasons[0]).toContain('task-5');
  });

  it('allows regressions within the configured allowance', () => {
    const candidate = taskSet(10, 5);
    candidate[4] = ['task-5', false];
    candidate[5] = ['task-6', true];
    const decision = evaluateGate(
      { baseline: makeReport(taskSet(10, 5)), candidate: makeReport(candidate) },
      { maxRegressionPp: 10 },
    );
    expect(decision.pass).toBe(true);
  });

  it('treats a task missing from the candidate as a failure', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport([['a', true], ['b', true]]),
        candidate: makeReport([['a', true]]),
      },
      { minTotal: 2 },
    );
    expect(decision.regressions).toEqual(['b']);
    expect(decision.liftPp).toBe(-50);
    expect(decision.pass).toBe(false);
  });

  it('counts a task present only in the candidate as an improvement', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport([['a', true]]),
        candidate: makeReport([['a', true], ['b', true]]),
      },
      { minTotal: 2 },
    );
    expect(decision.improvements).toEqual(['b']);
    expect(decision.liftPp).toBe(50);
    expect(decision.pass).toBe(true);
  });

  it('pairs tasks by id regardless of report order', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport([['a', true], ['b', false]]),
        candidate: makeReport([['b', true], ['a', true]]),
      },
      { minTotal: 2 },
    );
    expect(decision.improvements).toEqual(['b']);
    expect(decision.liftPp).toBe(50);
    expect(decision.pass).toBe(true);
  });

  it('computes the exact two-sided McNemar p-value', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport([
          ['a', true], ['b', true], ['c', true], ['d', true], ['e', false],
        ]),
        candidate: makeReport([
          ['a', true], ['b', false], ['c', false], ['d', false], ['e', true],
        ]),
      },
      { minTotal: 5 },
    );
    expect(decision.regressions).toEqual(['b', 'c', 'd']);
    expect(decision.improvements).toEqual(['e']);
    expect(decision.liftPp).toBe(-40);
    // b = 3, c = 1 -> 2 * (P(0) + P(1)) = 2 * (1/16 + 4/16) = 0.625
    expect(decision.pValue).toBeCloseTo(0.625, 12);
  });

  it('caps the McNemar p-value at 1', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport([
          ['task-1', true], ['task-2', true], ['task-3', true],
          ['task-4', true], ['task-5', false], ['task-6', false],
        ]),
        candidate: makeReport([
          ['task-1', true], ['task-2', true], ['task-3', false],
          ['task-4', false], ['task-5', true], ['task-6', true],
        ]),
      },
      { minTotal: 6 },
    );
    // b = 2, c = 2 -> raw 1.375, capped at 1.
    expect(decision.pValue).toBe(1);
  });

  it('returns p = 1 when there are no discordant pairs', () => {
    const decision = evaluateGate({
      baseline: makeReport(taskSet(10, 5)),
      candidate: makeReport(taskSet(10, 5)),
    });
    expect(decision.pValue).toBe(1);
    expect(decision.liftPp).toBe(0);
    expect(decision.pass).toBe(true);
  });

  it.each([
    [1, 1],
    [10, 10],
    [600, 600],
    [100, 50],
    [400, 800],
  ])('agrees with pairedComparison at %i regressions and %i improvements', (regressions, improvements) => {
    const { baseline, candidate } = pairedReports(regressions, improvements);
    const decision = evaluateGate({ baseline, candidate }, { minTotal: 0, maxRegressionPp: 100 });
    const expected = pairedComparison(
      baseline.results.map(result => result.ok),
      candidate.results.map(result => result.ok),
    );
    expect(decision.pValue).toBe(expected.pValue);
  });

  it('returns p = 1 for a large balanced comparison instead of underflowing to 0', () => {
    const { baseline, candidate } = pairedReports(600, 600);
    const decision = evaluateGate({ baseline, candidate }, { minTotal: 0, maxRegressionPp: 100 });
    expect(decision.pValue).toBe(1);
  });

  it('rejects duplicate task ids in the baseline report', () => {
    expect(() =>
      evaluateGate({
        baseline: makeReport([['dup', true], ['dup', false]]),
        candidate: makeReport([['dup', true]]),
      }),
    ).toThrow(/duplicate task id in baseline report: dup/);
  });

  it('rejects duplicate task ids in the candidate report', () => {
    expect(() =>
      evaluateGate({
        baseline: makeReport([['dup', true]]),
        candidate: makeReport([['dup', true], ['dup', false]]),
      }),
    ).toThrow(/duplicate task id in candidate report: dup/);
  });

  it('fails the significance requirement for a single improvement', () => {
    const decision = evaluateGate(
      { baseline: makeReport(taskSet(10, 0)), candidate: makeReport(taskSet(10, 1)) },
      { requireSignificance: true, alpha: 0.05 },
    );
    expect(decision.pValue).toBe(1);
    expect(decision.pass).toBe(false);
    expect(decision.reasons.some(reason => reason.includes('not significant'))).toBe(true);
  });

  it('passes the significance requirement for a clear improvement', () => {
    const decision = evaluateGate(
      { baseline: makeReport(taskSet(10, 0)), candidate: makeReport(taskSet(10, 6)) },
      { requireSignificance: true, alpha: 0.05 },
    );
    expect(decision.pValue).toBeCloseTo(0.03125, 12);
    expect(decision.pass).toBe(true);
  });

  it('fails when cost grows beyond the configured cap', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport(taskSet(10, 5)),
        candidate: makeReport(taskSet(10, 5)),
        baselineCostUsd: 1,
        candidateCostUsd: 1.2,
      },
      { maxCostIncreasePct: 10 },
    );
    expect(decision.pass).toBe(false);
    expect(decision.reasons.some(reason => reason.includes('cost increase'))).toBe(true);
  });

  it('passes when cost falls', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport(taskSet(10, 5)),
        candidate: makeReport(taskSet(10, 5)),
        baselineCostUsd: 2,
        candidateCostUsd: 1,
      },
      { maxCostIncreasePct: 10 },
    );
    expect(decision.pass).toBe(true);
  });

  it('treats any spend above a zero baseline as an infinite cost increase', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport(taskSet(10, 5)),
        candidate: makeReport(taskSet(10, 5)),
        baselineCostUsd: 0,
        candidateCostUsd: 1,
      },
      { maxCostIncreasePct: 10 },
    );
    expect(decision.pass).toBe(false);
    expect(decision.reasons.some(reason => reason.includes('cost increase'))).toBe(true);
    expect(decision.reasons.some(reason => reason.includes('Infinity'))).toBe(true);
  });

  it('ignores cost without a cap or without both costs', () => {
    const baseline = makeReport(taskSet(10, 5));
    const candidate = makeReport(taskSet(10, 5));
    expect(
      evaluateGate({ baseline, candidate, baselineCostUsd: 1, candidateCostUsd: 5 }).pass,
    ).toBe(true);
    expect(evaluateGate({ baseline, candidate }, { maxCostIncreasePct: 10 }).pass).toBe(true);
  });

  it('reports every failed criterion at once', () => {
    const decision = evaluateGate(
      {
        baseline: makeReport(taskSet(10, 5)),
        candidate: makeReport(taskSet(10, 4)),
        baselineCostUsd: 1,
        candidateCostUsd: 2,
      },
      {
        minTotal: 20,
        minLiftPp: 5,
        maxRegressionPp: 0,
        requireSignificance: true,
        alpha: 0.01,
        maxCostIncreasePct: 5,
      },
    );
    expect(decision.pass).toBe(false);
    expect(decision.reasons).toHaveLength(5);
    expect(decision.reasons[0]).toContain('too few tasks');
    expect(decision.reasons[1]).toContain('regressions');
    expect(decision.reasons[2]).toContain('lift');
    expect(decision.reasons[3]).toContain('not significant');
    expect(decision.reasons[4]).toContain('cost increase');
  });

  it('handles empty reports', () => {
    const decision = evaluateGate({ baseline: makeReport([]), candidate: makeReport([]) });
    expect(decision.liftPp).toBe(0);
    expect(decision.pValue).toBe(1);
    expect(decision.pass).toBe(false);
    expect(decision.reasons[0]).toContain('too few tasks');

    const lenient = evaluateGate(
      { baseline: makeReport([]), candidate: makeReport([]) },
      { minTotal: 0 },
    );
    expect(lenient.pass).toBe(true);
  });
});
