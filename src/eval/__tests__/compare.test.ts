// Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from 'vitest';
import { compareReports } from '../compare.js';
import { evaluateGate } from '../gate.js';
import { diffReports } from '../report-diff.js';
import type { EvalReport, EvalResult } from '../types.js';

function makeResult(taskId: string, ok: boolean): EvalResult {
  return { taskId, ok, reason: ok ? 'pass' : 'fail', durationMs: 1 };
}

function makeReport(suite: string, entries: Array<[string, boolean]>): EvalReport {
  const results = entries.map(([taskId, ok]) => makeResult(taskId, ok));
  return {
    suite,
    model: 'test-model',
    runAt: '2026-12-15T00:00:00.000Z',
    total: results.length,
    passed: results.filter(result => result.ok).length,
    failed: results.filter(result => !result.ok).length,
    durationMs: 1,
    results,
  };
}

/** Ten tasks named task-1..task-10 where the first `passed` ones pass. */
function taskSet(passed: number): Array<[string, boolean]> {
  return Array.from({ length: 10 }, (_, index) => [`task-${index + 1}`, index < passed]);
}

describe('compareReports', () => {
  it('flags a regression and fails the gate', () => {
    const candidate = taskSet(10);
    candidate[4] = ['task-5', false];

    const outcome = compareReports({
      baseline: makeReport('base', taskSet(10)),
      candidate: makeReport('cand', candidate),
    });

    expect(outcome.diff.regressed).toEqual([
      { taskId: 'task-5', baseline: 'pass', candidate: 'fail', change: 'regressed' },
    ]);
    expect(outcome.diff.improved).toEqual([]);
    expect(outcome.gate.pass).toBe(false);
    expect(outcome.gate.regressions).toEqual(['task-5']);
    expect(outcome.gate.liftPp).toBe(-10);
    expect(outcome.gate.reasons[0]).toContain('regressions');
    expect(outcome.markdown).toContain('# Eval comparison: base -> cand');
    expect(outcome.markdown).toContain('### Regressed (1)');
    expect(outcome.markdown).toContain('| `task-5` | pass | fail |');
    expect(outcome.markdown).toContain('### Improved (0)');
    expect(outcome.markdown).toContain('- gate: FAIL');
    expect(outcome.markdown).toContain('- pass rate: 9/10');
  });

  it('flags an improvement and passes the gate', () => {
    const outcome = compareReports({
      baseline: makeReport('base', taskSet(3)),
      candidate: makeReport('cand', taskSet(6)),
    });

    expect(outcome.diff.improved.map(row => row.taskId)).toEqual(['task-4', 'task-5', 'task-6']);
    expect(outcome.diff.regressed).toEqual([]);
    expect(outcome.gate.pass).toBe(true);
    expect(outcome.gate.liftPp).toBe(30);
    expect(outcome.markdown).toContain('### Improved (3)');
    expect(outcome.markdown).toContain('| `task-4` | fail | pass |');
    expect(outcome.markdown).toContain('### Regressed (0)');
    expect(outcome.markdown).toContain('- gate: PASS');
  });

  it('reports identical runs as unchanged only', () => {
    const outcome = compareReports({
      baseline: makeReport('same', taskSet(5)),
      candidate: makeReport('same', taskSet(5)),
    });

    expect(outcome.diff.unchanged).toHaveLength(10);
    expect(outcome.diff.improved).toEqual([]);
    expect(outcome.diff.regressed).toEqual([]);
    expect(outcome.diff.added).toEqual([]);
    expect(outcome.diff.removed).toEqual([]);
    expect(outcome.gate.pass).toBe(true);
    expect(outcome.gate.liftPp).toBe(0);
    expect(outcome.markdown).not.toContain('### Unchanged');
    expect(outcome.markdown.match(/_none_/g)).toHaveLength(4);
  });

  it('tracks tasks added to and removed from the candidate', () => {
    const outcome = compareReports({
      baseline: makeReport('base', [['kept', true], ['removed', true]]),
      candidate: makeReport('cand', [['kept', true], ['added', true]]),
    });

    expect(outcome.diff.added).toEqual([
      { taskId: 'added', baseline: 'missing', candidate: 'pass', change: 'added' },
    ]);
    expect(outcome.diff.removed).toEqual([
      { taskId: 'removed', baseline: 'pass', candidate: 'missing', change: 'removed' },
    ]);
    // A task missing from the candidate counts as a failure, and an added
    // passing task counts as an improvement.
    expect(outcome.gate.regressions).toEqual(['removed']);
    expect(outcome.gate.improvements).toEqual(['added']);
    expect(outcome.gate.pass).toBe(false);
    expect(outcome.gate.reasons[0]).toContain('too few tasks');
    expect(outcome.markdown).toContain('### Added (1)');
    expect(outcome.markdown).toContain('| `added` | missing | pass |');
    expect(outcome.markdown).toContain('### Removed (1)');
    expect(outcome.markdown).toContain('| `removed` | pass | missing |');
  });

  it('forwards the policy to the gate', () => {
    const outcome = compareReports({
      baseline: makeReport('base', [['kept', true], ['removed', true]]),
      candidate: makeReport('cand', [['kept', true], ['added', true]]),
      policy: { minTotal: 3, maxRegressionPp: 100 },
    });

    expect(outcome.gate.pass).toBe(true);
    expect(outcome.gate.reasons).toEqual([]);
  });

  it('forwards run costs to the gate', () => {
    const outcome = compareReports({
      baseline: makeReport('base', taskSet(5)),
      candidate: makeReport('cand', taskSet(5)),
      baselineCostUsd: 1,
      candidateCostUsd: 2,
      policy: { maxCostIncreasePct: 10 },
    });

    expect(outcome.gate.pass).toBe(false);
    expect(outcome.gate.reasons.some(reason => reason.includes('cost increase'))).toBe(true);
    expect(outcome.markdown).toContain('cost increase');
  });

  it('composes the same diff and gate as the individual functions', () => {
    const baseline = makeReport('base', [
      ['stays', true],
      ['improves', false],
      ['regresses', true],
      ['removed', false],
    ]);
    const candidate = makeReport('cand', [
      ['stays', true],
      ['improves', true],
      ['regresses', false],
      ['added', true],
    ]);
    const input = {
      baseline,
      candidate,
      baselineCostUsd: 0.5,
      candidateCostUsd: 0.6,
      policy: { minTotal: 4, maxRegressionPp: 50, maxCostIncreasePct: 50 },
    };

    const outcome = compareReports(input);

    expect(outcome.diff).toEqual(diffReports(baseline, candidate));
    expect(outcome.gate).toEqual(
      evaluateGate(
        {
          baseline,
          candidate,
          baselineCostUsd: 0.5,
          candidateCostUsd: 0.6,
        },
        input.policy,
      ),
    );
  });

  it('throws on duplicate task ids like the modules it composes', () => {
    const baseline = makeReport('base', [
      ['dup', true],
      ['dup', false],
    ]);

    expect(() =>
      compareReports({ baseline, candidate: makeReport('cand', [['dup', true]]) }),
    ).toThrow(/duplicate task id in baseline report: dup/);
  });

  it('handles two empty reports', () => {
    const outcome = compareReports({
      baseline: makeReport('base', []),
      candidate: makeReport('cand', []),
    });

    expect(outcome.diff).toEqual({
      baselineSuite: 'base',
      candidateSuite: 'cand',
      improved: [],
      regressed: [],
      unchanged: [],
      added: [],
      removed: [],
    });
    expect(outcome.gate.pass).toBe(false);
    expect(outcome.markdown).toContain('# Eval comparison: base -> cand');
    expect(outcome.markdown).toContain('- pass rate: 0/0');
    expect(outcome.markdown.match(/_none_/g)).toHaveLength(4);
  });
});
