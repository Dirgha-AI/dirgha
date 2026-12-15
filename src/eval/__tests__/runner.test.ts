// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the sequential eval suite runner.
 */

import { describe, it, expect } from 'vitest';
import { runEvalSuite, type TaskExecution } from '../runner.js';
import { createTrajectory } from '../trajectory.js';
import type { EvalResult, EvalTask } from '../types.js';
import { makeEvalResult, makeEvalTask } from './fixtures.js';

function task(id: string): EvalTask {
  return makeEvalTask({ id, prompt: `prompt ${id}` });
}

function execution(id: string, overrides: Partial<EvalResult> = {}): TaskExecution {
  return { result: makeEvalResult({ taskId: id, ...overrides }) };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('runEvalSuite', () => {
  it('runs tasks sequentially in input order and derives the report', async () => {
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const outcome = await runEvalSuite({
      suiteName: 'suite-a',
      model: 'model-a',
      tasks: [task('a'), task('b'), task('c')],
      execute: async (current) => {
        order.push(current.id);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active -= 1;
        return execution(current.id, {
          ok: current.id !== 'b',
          reason: current.id === 'b' ? 'wrong answer' : 'pass',
          durationMs: current.id === 'a' ? 5 : 7,
        });
      },
    });

    expect(order).toEqual(['a', 'b', 'c']);
    expect(maxActive).toBe(1);
    expect(outcome.stoppedReason).toBe('completed');
    expect(outcome.report).toMatchObject({
      suite: 'suite-a',
      model: 'model-a',
      total: 3,
      passed: 2,
      failed: 1,
      durationMs: 19,
    });
    expect(outcome.report.results.map((result) => result.taskId)).toEqual(['a', 'b', 'c']);
    expect(outcome.report.results[1]).toMatchObject({ ok: false, reason: 'wrong answer' });
    expect(new Date(outcome.report.runAt).toISOString()).toBe(outcome.report.runAt);
    expect(outcome.trajectories).toEqual([]);
  });

  it('returns an empty report for an empty suite', async () => {
    const outcome = await runEvalSuite({
      suiteName: 'empty',
      model: 'model-a',
      tasks: [],
      execute: async () => {
        throw new Error('must not run');
      },
    });

    expect(outcome.stoppedReason).toBe('completed');
    expect(outcome.report).toMatchObject({
      total: 0,
      passed: 0,
      failed: 0,
      durationMs: 0,
      results: [],
    });
    expect(outcome.trajectories).toEqual([]);
  });

  it('passes the original task objects to the executor', async () => {
    const tasks = [task('a'), task('b')];
    const received: EvalTask[] = [];
    await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks,
      execute: async (current) => {
        received.push(current);
        return execution(current.id);
      },
    });

    expect(received[0]).toBe(tasks[0]);
    expect(received[1]).toBe(tasks[1]);
  });

  it('turns an executor throw into a failed result and keeps running', async () => {
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a'), task('b')],
      execute: async (current) => {
        if (current.id === 'a') throw new Error('boom');
        return execution('b');
      },
    });

    expect(outcome.stoppedReason).toBe('completed');
    expect(outcome.report.total).toBe(2);
    const [first, second] = outcome.report.results;
    expect(first).toMatchObject({ taskId: 'a', ok: false, reason: 'executor error: boom' });
    expect(Number.isFinite(first.durationMs)).toBe(true);
    expect(first.durationMs).toBeGreaterThanOrEqual(0);
    expect(second).toMatchObject({ taskId: 'b', ok: true });
    expect(outcome.report.passed).toBe(1);
    expect(outcome.report.failed).toBe(1);
  });

  it('stringifies non-Error executor failures', async () => {
    const failure: unknown = 42;
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a')],
      execute: async () => {
        throw failure;
      },
    });

    expect(outcome.report.results[0]).toMatchObject({
      taskId: 'a',
      ok: false,
      reason: 'executor error: 42',
    });
  });

  it('stops when a result exhausts the cost budget', async () => {
    const executed: string[] = [];
    const progress: number[] = [];
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a'), task('b'), task('c')],
      budget: { maxUsd: 1 },
      onProgress: (done) => progress.push(done),
      execute: async (current) => {
        executed.push(current.id);
        return execution(current.id, {
          usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.6 },
        });
      },
    });

    expect(executed).toEqual(['a', 'b']);
    expect(progress).toEqual([1, 2]);
    expect(outcome.stoppedReason).toBe('budget');
    expect(outcome.report.total).toBe(2);
  });

  it('checks the budget before the first task', async () => {
    let calls = 0;
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a')],
      budget: { maxInputTokens: 0 },
      execute: async (current) => {
        calls += 1;
        return execution(current.id);
      },
    });

    expect(calls).toBe(0);
    expect(outcome.stoppedReason).toBe('budget');
    expect(outcome.report.total).toBe(0);
  });

  it('counts task durations against the wall-clock budget', async () => {
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a'), task('b')],
      budget: { maxWallMs: 10 },
      execute: async (current) => execution(current.id, { durationMs: 10 }),
    });

    expect(outcome.stoppedReason).toBe('budget');
    expect(outcome.report.total).toBe(1);
  });

  it('reports budget when the final task exhausts it', async () => {
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a')],
      budget: { maxUsd: 1 },
      execute: async (current) =>
        execution(current.id, {
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 1 },
        }),
    });

    expect(outcome.stoppedReason).toBe('budget');
    expect(outcome.report.total).toBe(1);
  });

  it('never stops for usage without a budget', async () => {
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a'), task('b')],
      execute: async (current) =>
        execution(current.id, {
          usage: { inputTokens: 1e9, outputTokens: 1e9, costUsd: 1e9 },
        }),
    });

    expect(outcome.stoppedReason).toBe('completed');
    expect(outcome.report.total).toBe(2);
  });

  it('aborts between tasks when the signal fires', async () => {
    const controller = new AbortController();
    const executed: string[] = [];
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a'), task('b'), task('c')],
      signal: controller.signal,
      execute: async (current) => {
        executed.push(current.id);
        controller.abort();
        return execution(current.id);
      },
    });

    expect(executed).toEqual(['a']);
    expect(outcome.stoppedReason).toBe('aborted');
    expect(outcome.report.total).toBe(1);
  });

  it('does not start when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a')],
      signal: controller.signal,
      execute: async (current) => {
        calls += 1;
        return execution(current.id);
      },
    });

    expect(calls).toBe(0);
    expect(outcome.stoppedReason).toBe('aborted');
    expect(outcome.report.total).toBe(0);
  });

  it('reports progress after each result', async () => {
    const calls: Array<{ done: number; total: number; taskId: string }> = [];
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a'), task('b')],
      onProgress: (done, total, result) => calls.push({ done, total, taskId: result.taskId }),
      execute: async (current) => execution(current.id),
    });

    expect(calls).toEqual([
      { done: 1, total: 2, taskId: 'a' },
      { done: 2, total: 2, taskId: 'b' },
    ]);
    expect(outcome.report.results).toHaveLength(2);
  });

  it('collects trajectories only from tasks that provide them', async () => {
    const trajectory = createTrajectory({
      runId: 'run-1',
      taskId: 'a',
      suite: 's',
      model: 'm',
      startedAt: '2026-12-15T00:00:00.000Z',
    });
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a'), task('b')],
      execute: async (current) =>
        current.id === 'a'
          ? { result: makeEvalResult({ taskId: 'a' }), trajectory }
          : { result: makeEvalResult({ taskId: 'b' }) },
    });

    expect(outcome.trajectories).toHaveLength(1);
    expect(outcome.trajectories[0]).toBe(trajectory);
  });
});

describe('runEvalSuite task timeout', () => {
  it('times out a late task, discards its result and continues the suite', async () => {
    const late = deferred<TaskExecution>();
    const executed: string[] = [];
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a'), task('b')],
      taskTimeoutMs: 10,
      execute: (current) => {
        executed.push(current.id);
        return current.id === 'a' ? late.promise : Promise.resolve(execution('b'));
      },
    });

    expect(executed).toEqual(['a', 'b']);
    expect(outcome.stoppedReason).toBe('completed');
    expect(outcome.report).toMatchObject({ total: 2, passed: 1, failed: 1 });
    const [first, second] = outcome.report.results;
    expect(first).toMatchObject({ taskId: 'a', ok: false, reason: 'task timeout after 10ms' });
    expect(Number.isFinite(first.durationMs)).toBe(true);
    expect(first.durationMs).toBeGreaterThanOrEqual(0);
    expect(second).toMatchObject({ taskId: 'b', ok: true });

    // The abandoned executor is not cancelled; its late result is ignored.
    late.resolve(execution('a', { reason: 'late pass' }));
    await Promise.resolve();
    expect(outcome.report.results[0]).toMatchObject({ ok: false, reason: 'task timeout after 10ms' });
  });

  it('ignores an executor rejection that arrives after the timeout', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const late = deferred<TaskExecution>();
      const outcome = await runEvalSuite({
        suiteName: 's',
        model: 'm',
        tasks: [task('a'), task('b')],
        taskTimeoutMs: 10,
        execute: (current) => (current.id === 'a' ? late.promise : Promise.resolve(execution('b'))),
      });

      expect(outcome.report.results[0]).toMatchObject({
        taskId: 'a',
        ok: false,
        reason: 'task timeout after 10ms',
      });
      expect(outcome.report.results[1]).toMatchObject({ taskId: 'b', ok: true });

      late.reject(new Error('late boom'));
      await sleep(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('reports an executor error that happens before the timeout', async () => {
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a')],
      taskTimeoutMs: 1000,
      execute: async () => {
        throw new Error('boom');
      },
    });

    expect(outcome.stoppedReason).toBe('completed');
    expect(outcome.report.results[0]).toMatchObject({
      taskId: 'a',
      ok: false,
      reason: 'executor error: boom',
    });
  });

  it('treats a non-positive timeout as no timeout', async () => {
    const outcome = await runEvalSuite({
      suiteName: 's',
      model: 'm',
      tasks: [task('a')],
      taskTimeoutMs: 0,
      execute: async (current) => execution(current.id),
    });

    expect(outcome.report.results[0]).toMatchObject({ taskId: 'a', ok: true });
  });
});
