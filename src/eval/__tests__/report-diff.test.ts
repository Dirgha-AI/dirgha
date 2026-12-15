// Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from 'vitest';
import { diffReports } from '../report-diff.js';
import type { EvalReport, EvalResult } from '../types.js';

function makeResult(taskId: string, ok: boolean): EvalResult {
  return { taskId, ok, reason: ok ? 'pass' : 'fail', durationMs: 1 };
}

function makeReport(suite: string, results: EvalResult[]): EvalReport {
  const passed = results.filter(r => r.ok).length;
  return {
    suite,
    model: 'test-model',
    runAt: '2026-12-15T00:00:00.000Z',
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: 1,
    results,
  };
}

describe('diffReports', () => {
  it('buckets tasks by status change and keeps report order', () => {
    const baseline = makeReport('base-suite', [
      makeResult('a-stays', true),
      makeResult('b-improves', false),
      makeResult('c-regresses', true),
      makeResult('d-stays-failing', false),
      makeResult('e-removed', true),
    ]);
    const candidate = makeReport('cand-suite', [
      makeResult('a-stays', true),
      makeResult('b-improves', true),
      makeResult('c-regresses', false),
      makeResult('d-stays-failing', false),
      makeResult('f-added', true),
    ]);

    const diff = diffReports(baseline, candidate);

    expect(diff.baselineSuite).toBe('base-suite');
    expect(diff.candidateSuite).toBe('cand-suite');
    expect(diff.improved).toEqual([
      { taskId: 'b-improves', baseline: 'fail', candidate: 'pass', change: 'improved' },
    ]);
    expect(diff.regressed).toEqual([
      { taskId: 'c-regresses', baseline: 'pass', candidate: 'fail', change: 'regressed' },
    ]);
    expect(diff.unchanged).toEqual([
      { taskId: 'a-stays', baseline: 'pass', candidate: 'pass', change: 'unchanged' },
      { taskId: 'd-stays-failing', baseline: 'fail', candidate: 'fail', change: 'unchanged' },
    ]);
    expect(diff.added).toEqual([
      { taskId: 'f-added', baseline: 'missing', candidate: 'pass', change: 'added' },
    ]);
    expect(diff.removed).toEqual([
      { taskId: 'e-removed', baseline: 'pass', candidate: 'missing', change: 'removed' },
    ]);
  });

  it('puts every task in exactly one bucket', () => {
    const baseline = makeReport('base', [
      makeResult('t1', true),
      makeResult('t2', false),
      makeResult('t3', true),
    ]);
    const candidate = makeReport('cand', [
      makeResult('t1', false),
      makeResult('t2', true),
      makeResult('t4', false),
    ]);

    const diff = diffReports(baseline, candidate);
    const buckets = [
      ...diff.improved,
      ...diff.regressed,
      ...diff.unchanged,
      ...diff.added,
      ...diff.removed,
    ];

    expect(buckets.map(d => d.taskId).sort()).toEqual(['t1', 't2', 't3', 't4']);
  });

  it('classifies an added task that fails as added, not regressed', () => {
    const diff = diffReports(makeReport('base', []), makeReport('cand', [makeResult('new', false)]));

    expect(diff.added).toEqual([
      { taskId: 'new', baseline: 'missing', candidate: 'fail', change: 'added' },
    ]);
    expect(diff.regressed).toEqual([]);
  });

  it('classifies a removed task that was failing as removed, not improved', () => {
    const diff = diffReports(makeReport('base', [makeResult('old', false)]), makeReport('cand', []));

    expect(diff.removed).toEqual([
      { taskId: 'old', baseline: 'fail', candidate: 'missing', change: 'removed' },
    ]);
    expect(diff.improved).toEqual([]);
  });

  it('returns empty buckets for two empty reports', () => {
    const diff = diffReports(makeReport('base', []), makeReport('cand', []));

    expect(diff).toEqual({
      baselineSuite: 'base',
      candidateSuite: 'cand',
      improved: [],
      regressed: [],
      unchanged: [],
      added: [],
      removed: [],
    });
  });

  it('throws on a duplicate task id in the baseline report', () => {
    const baseline = makeReport('base', [makeResult('dup', true), makeResult('dup', false)]);

    expect(() => diffReports(baseline, makeReport('cand', []))).toThrow(/duplicate task id.*dup/);
  });

  it('throws on a duplicate task id in the candidate report', () => {
    const candidate = makeReport('cand', [makeResult('dup', true), makeResult('dup', true)]);

    expect(() => diffReports(makeReport('base', []), candidate)).toThrow(/duplicate task id.*dup/);
  });

  it('treats the same id in both reports as a match, not a duplicate', () => {
    const diff = diffReports(
      makeReport('base', [makeResult('shared', true)]),
      makeReport('cand', [makeResult('shared', true)]),
    );

    expect(diff.unchanged).toHaveLength(1);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });
});
