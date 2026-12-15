// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the regression track.
 *
 * The agent-loop executor is mocked, so no provider, model, or tool ever
 * runs: the tests exercise the sandbox lifecycle, the artifact check (via
 * the shared verifier), and the delegation to `runEvalSuite`.
 */

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderRegistry } from '../../providers/index.js';
import type { TaskExecution, TaskExecutor } from '../runner.js';
import { makeEvalResult, makeEvalTask } from './fixtures.js';

interface StubState {
  executor: TaskExecutor | null;
  options: { model?: string; cwd?: string; providers?: ProviderRegistry } | null;
  createCalls: number;
}

const stub = vi.hoisted<StubState>(() => ({
  executor: null,
  options: null,
  createCalls: 0,
}));

vi.mock('../executors/agent-loop.js', () => ({
  createAgentLoopExecutor: (options: {
    model?: string;
    cwd?: string;
    providers?: ProviderRegistry;
  }) => {
    stub.createCalls += 1;
    stub.options = options;
    return async (task: { id: string; expectedArtifact?: { path: string } }): Promise<TaskExecution> => {
      if (stub.executor === null) throw new Error('stub executor not installed');
      return stub.executor(task as Parameters<TaskExecutor>[0]);
    };
  },
}));

import { runRegressionSuite } from '../regression.js';

/** Writes the expected artifact into the sandbox the regression track created. */
function writingExecutor(content: string, overrides: Partial<TaskExecution['result']> = {}): TaskExecutor {
  return async (task) => {
    const cwd = stub.options?.cwd;
    if (cwd !== undefined && task.expectedArtifact !== undefined) {
      writeFileSync(join(cwd, task.expectedArtifact.path), content);
    }
    return { result: makeEvalResult({ taskId: task.id, ...overrides }) };
  };
}

beforeEach(() => {
  stub.executor = async (task) => ({ result: makeEvalResult({ taskId: task.id }) });
  stub.options = null;
  stub.createCalls = 0;
});

describe('runRegressionSuite', () => {
  it('delegates each task to the agent-loop executor and derives the report', async () => {
    const report = await runRegressionSuite(
      [makeEvalTask({ id: 'a' }), makeEvalTask({ id: 'b' })],
      { model: 'model-x', suiteName: 'smoke' },
    );

    expect(stub.createCalls).toBe(2);
    expect(stub.options?.model).toBe('model-x');
    expect(stub.options?.cwd).toBeTypeOf('string');
    expect(report).toMatchObject({
      suite: 'smoke',
      model: 'model-x',
      total: 2,
      passed: 2,
      failed: 0,
    });
    expect(report.results.map((result) => result.taskId)).toEqual(['a', 'b']);
    expect(new Date(report.runAt).toISOString()).toBe(report.runAt);
  });

  it('defaults the suite name to regression', async () => {
    const report = await runRegressionSuite([makeEvalTask()], { model: 'm' });
    expect(report.suite).toBe('regression');
  });

  it('forwards an injected provider registry', async () => {
    const providers = { forModel: vi.fn() } as unknown as ProviderRegistry;
    await runRegressionSuite([makeEvalTask()], { model: 'm', providers });
    expect(stub.options?.providers).toBe(providers);
  });

  it('passes when the artifact satisfies the content constraints', async () => {
    stub.executor = writingExecutor('hello world', { reason: 'agent loop stopped: end_turn' });
    const cwd: string[] = [];
    const capture = stub.executor;
    stub.executor = async (task) => {
      cwd.push(stub.options?.cwd ?? '');
      return capture(task);
    };

    const report = await runRegressionSuite(
      [
        makeEvalTask({
          id: 'artifact-ok',
          expectedArtifact: { path: 'out.txt', containsAnyOf: ['hello'], excludes: ['secret'] },
        }),
      ],
      { model: 'm' },
    );

    expect(report.results[0]).toMatchObject({ taskId: 'artifact-ok', ok: true, reason: 'artifact passed' });
    expect(existsSync(cwd[0])).toBe(false);
  });

  it('fails when the artifact is missing', async () => {
    const report = await runRegressionSuite(
      [makeEvalTask({ id: 'missing', expectedArtifact: { path: 'out.txt' } })],
      { model: 'm' },
    );
    expect(report.results[0]).toMatchObject({ ok: false, reason: 'artifact missing: out.txt' });
  });

  it('fails when the artifact contains a forbidden token', async () => {
    stub.executor = writingExecutor('hello secret');
    const report = await runRegressionSuite(
      [
        makeEvalTask({
          id: 'forbidden',
          expectedArtifact: { path: 'out.txt', excludes: ['secret'] },
        }),
      ],
      { model: 'm' },
    );
    expect(report.results[0]).toMatchObject({
      ok: false,
      reason: 'artifact contains forbidden token: secret',
    });
  });

  it('fails when the artifact path escapes the sandbox', async () => {
    const report = await runRegressionSuite(
      [makeEvalTask({ id: 'escape', expectedArtifact: { path: '../escape.txt' } })],
      { model: 'm' },
    );
    expect(report.results[0]).toMatchObject({
      ok: false,
      reason: 'artifact path escapes root: ../escape.txt',
    });
  });

  it('keeps an executor failure even when the artifact passes', async () => {
    stub.executor = writingExecutor('hello', { ok: false, reason: 'agent loop stopped: error' });
    const report = await runRegressionSuite(
      [makeEvalTask({ id: 'loop-failed', expectedArtifact: { path: 'out.txt', containsAnyOf: ['hello'] } })],
      { model: 'm' },
    );
    expect(report.results[0]).toMatchObject({
      ok: false,
      reason: 'agent loop stopped: error',
    });
  });

  it('reports no artifact check required when the task has no expected artifact', async () => {
    const report = await runRegressionSuite([makeEvalTask({ id: 'plain' })], { model: 'm' });
    expect(report.results[0]).toMatchObject({
      ok: true,
      reason: 'no artifact check required',
    });
  });

  it('turns an executor throw into a failed result and keeps running', async () => {
    stub.executor = async (task) => {
      if (task.id === 'boom') throw new Error('exploded');
      return { result: makeEvalResult({ taskId: task.id }) };
    };

    const report = await runRegressionSuite(
      [makeEvalTask({ id: 'boom' }), makeEvalTask({ id: 'next' })],
      { model: 'm' },
    );

    expect(report.total).toBe(2);
    expect(report.results[0]).toMatchObject({
      taskId: 'boom',
      ok: false,
      reason: 'executor error: exploded',
    });
    expect(report.results[1]).toMatchObject({ taskId: 'next', ok: true });
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
  });
});
