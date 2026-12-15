// Licensed under the Apache License, Version 2.0.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIXED_NOW, makeEvalReport, makeEvalResult, makeEvalTask } from './fixtures.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('eval fixtures', () => {
  it('exposes a parseable fixed timestamp', () => {
    expect(FIXED_NOW).toBe('2026-12-15T00:00:00.000Z');
    expect(Number.isNaN(Date.parse(FIXED_NOW))).toBe(false);
  });

  it('builds the documented task defaults', () => {
    expect(makeEvalTask()).toEqual({ id: 'task-1', prompt: 'fixture prompt' });
  });

  it('applies task overrides', () => {
    expect(makeEvalTask({ id: 'task-2', maxTurns: 3 })).toEqual({
      id: 'task-2',
      prompt: 'fixture prompt',
      maxTurns: 3,
    });
  });

  it('builds the documented result defaults', () => {
    expect(makeEvalResult()).toEqual({
      taskId: 'task-1',
      ok: true,
      reason: 'pass',
      durationMs: 1,
    });
  });

  it('applies result overrides', () => {
    expect(makeEvalResult({ ok: false, reason: 'fail', durationMs: 5 })).toEqual({
      taskId: 'task-1',
      ok: false,
      reason: 'fail',
      durationMs: 5,
    });
  });

  it('builds the documented report defaults with derived totals', () => {
    expect(makeEvalReport()).toEqual({
      suite: 'fixture',
      model: 'fixture-model',
      runAt: FIXED_NOW,
      total: 1,
      passed: 1,
      failed: 0,
      durationMs: 1,
      results: [{ taskId: 'task-1', ok: true, reason: 'pass', durationMs: 1 }],
    });
  });

  it('derives totals from overridden results', () => {
    const results = [
      makeEvalResult({ taskId: 'task-1', ok: true }),
      makeEvalResult({ taskId: 'task-2', ok: false, reason: 'fail' }),
      makeEvalResult({ taskId: 'task-3', ok: false, reason: 'timeout' }),
    ];
    const report = makeEvalReport({ results });
    expect(report.total).toBe(3);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(2);
    expect(report.results).toBe(results);
  });

  it('lets explicit totals win over derived totals', () => {
    const report = makeEvalReport({ total: 10, passed: 7, failed: 3 });
    expect(report.total).toBe(10);
    expect(report.passed).toBe(7);
    expect(report.failed).toBe(3);
    expect(report.results).toHaveLength(1);
  });

  it('ignores the system clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2099-01-01T00:00:00.000Z'));
    expect(makeEvalReport().runAt).toBe(FIXED_NOW);
    expect(makeEvalResult()).toEqual(makeEvalResult());
  });

  it('is deterministic across calls and returns fresh objects', () => {
    expect(makeEvalTask()).toEqual(makeEvalTask());
    expect(makeEvalResult()).toEqual(makeEvalResult());
    expect(makeEvalReport()).toEqual(makeEvalReport());

    expect(makeEvalTask()).not.toBe(makeEvalTask());
    expect(makeEvalResult()).not.toBe(makeEvalResult());

    const first = makeEvalReport();
    const second = makeEvalReport();
    expect(first).not.toBe(second);
    expect(first.results).not.toBe(second.results);
    first.results.push(makeEvalResult({ taskId: 'mutated' }));
    expect(second.results).toHaveLength(1);
  });
});
