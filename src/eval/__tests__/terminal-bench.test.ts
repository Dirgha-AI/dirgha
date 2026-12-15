// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the Terminal-Bench track.
 *
 * Every fixture is a throwaway temp JSONL file and every command is an
 * `echo`/`exit` shell builtin, so the suite needs no network, no model, and no
 * real terminal environment.
 */

import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskExecutor } from '../runner.js';
import {
  loadTerminalBenchTasks,
  parseTerminalBenchRecord,
  runTerminalBench,
} from '../terminal-bench.js';

let dir: string;
let sandboxParent: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'terminal-bench-test-'));
  sandboxParent = join(dir, 'sandboxes');
  await mkdir(sandboxParent);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_id: 'task-1',
    instruction: 'Say hello',
    test_command: 'exit 0',
    ...overrides,
  };
}

async function writeJsonl(name: string, entries: unknown[]): Promise<string> {
  const path = join(dir, name);
  const text = entries
    .map(entry => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
    .join('\n');
  await writeFile(path, `${text}\n`, 'utf8');
  return path;
}

function passingExecutor(calls: string[] = []): TaskExecutor {
  return async task => {
    calls.push(task.id);
    return {
      result: { taskId: task.id, ok: true, reason: 'agent completed', durationMs: 1 },
    };
  };
}

describe('parseTerminalBenchRecord', () => {
  it('parses a full record and drops unknown fields', () => {
    const parsed = parseTerminalBenchRecord({
      task_id: 'task-1',
      instruction: 'Create the file',
      test_command: 'exit 0',
      setup_command: 'echo setup',
      timeout_ms: 5000,
      tags: ['shell', 'easy'],
      unknown: 'ignored',
    });
    expect(parsed).toEqual({
      task_id: 'task-1',
      instruction: 'Create the file',
      test_command: 'exit 0',
      setup_command: 'echo setup',
      timeout_ms: 5000,
      tags: ['shell', 'easy'],
    });
  });

  it('omits optional fields when absent', () => {
    const parsed = parseTerminalBenchRecord(record());
    expect(parsed).toEqual({
      task_id: 'task-1',
      instruction: 'Say hello',
      test_command: 'exit 0',
    });
    expect('setup_command' in parsed).toBe(false);
    expect('timeout_ms' in parsed).toBe(false);
    expect('tags' in parsed).toBe(false);
  });

  it('rejects non-object records', () => {
    for (const raw of [null, undefined, 42, 'record', [record()]]) {
      expect(() => parseTerminalBenchRecord(raw)).toThrow(/expected an object/);
    }
  });

  it('rejects missing, empty, or non-string required fields', () => {
    for (const field of ['task_id', 'instruction', 'test_command'] as const) {
      const missing = record();
      delete missing[field];
      expect(() => parseTerminalBenchRecord(missing)).toThrow(new RegExp(field));
      expect(() => parseTerminalBenchRecord(record({ [field]: '' }))).toThrow(new RegExp(field));
      expect(() => parseTerminalBenchRecord(record({ [field]: 7 }))).toThrow(new RegExp(field));
    }
  });

  it('rejects an invalid timeout_ms', () => {
    for (const timeout of [0, -1, 1.5, '100']) {
      expect(() => parseTerminalBenchRecord(record({ timeout_ms: timeout }))).toThrow(/timeout_ms/);
    }
  });

  it('rejects invalid tags', () => {
    expect(() => parseTerminalBenchRecord(record({ tags: 'shell' }))).toThrow(/tags/);
    expect(() => parseTerminalBenchRecord(record({ tags: ['ok', ''] }))).toThrow(/tags\[1\]/);
  });
});

describe('loadTerminalBenchTasks', () => {
  it('loads records, skips blank lines, and maps them to eval tasks', async () => {
    const path = await writeJsonl('tasks.jsonl', [
      '',
      record(),
      '   ',
      record({ task_id: 'task-2', instruction: 'Second task', timeout_ms: 2500 }),
      '',
    ]);

    expect(await loadTerminalBenchTasks(path)).toEqual([
      { id: 'task-1', prompt: 'Say hello' },
      { id: 'task-2', prompt: 'Second task', timeoutMs: 2500 },
    ]);
  });

  it('returns no tasks for an empty file', async () => {
    const path = join(dir, 'empty.jsonl');
    await writeFile(path, '');
    expect(await loadTerminalBenchTasks(path)).toEqual([]);
  });

  it('names the line of an invalid JSON record', async () => {
    const path = await writeJsonl('bad-json.jsonl', [record(), '{not json']);
    await expect(loadTerminalBenchTasks(path)).rejects.toThrow(/bad-json\.jsonl:2: invalid JSON/);
  });

  it('names the line of a record that fails validation', async () => {
    const path = await writeJsonl('bad-record.jsonl', [record(), '', record({ task_id: '' })]);
    await expect(loadTerminalBenchTasks(path)).rejects.toThrow(/bad-record\.jsonl:3: .*task_id/);
  });
});

describe('runTerminalBench', () => {
  it('requires an executor instead of returning an empty report', async () => {
    await expect(
      runTerminalBench({ datasetPath: join(dir, 'missing.jsonl'), model: 'fake-model' }),
    ).rejects.toThrow(/executor is required/);
  });

  it('runs every task, appends the passing verdict, and removes the sandboxes', async () => {
    const path = await writeJsonl('suite.jsonl', [
      record({ test_command: 'echo ok' }),
      record({ task_id: 'task-2', instruction: 'Second', test_command: 'exit 0' }),
    ]);

    const report = await runTerminalBench({
      datasetPath: path,
      model: 'fake-model',
      execute: passingExecutor(),
      sandboxParent,
    });

    expect(report).toMatchObject({
      suite: 'terminal-bench',
      model: 'fake-model',
      total: 2,
      passed: 2,
      failed: 0,
    });
    expect(report.results.map(result => result.taskId)).toEqual(['task-1', 'task-2']);
    for (const result of report.results) {
      expect(result.ok).toBe(true);
      expect(result.reason).toContain('agent completed');
      expect(result.reason).toContain('test command: command passed');
    }
    expect(await readdir(sandboxParent)).toEqual([]);
  });

  it('fails the task when the test command exits non-zero', async () => {
    const path = await writeJsonl('fail.jsonl', [record({ test_command: 'exit 1' })]);
    const report = await runTerminalBench({
      datasetPath: path,
      model: 'fake-model',
      execute: passingExecutor(),
      sandboxParent,
    });

    expect(report.failed).toBe(1);
    expect(report.results[0].ok).toBe(false);
    expect(report.results[0].reason).toContain('agent completed');
    expect(report.results[0].reason).toContain('command failed with exit code 1');
  });

  it('keeps an already failed executor result failed when the command passes', async () => {
    const path = await writeJsonl('agent-fail.jsonl', [record()]);
    const report = await runTerminalBench({
      datasetPath: path,
      model: 'fake-model',
      execute: async task => ({
        result: { taskId: task.id, ok: false, reason: 'agent gave up', durationMs: 1 },
      }),
      sandboxParent,
    });

    expect(report.results[0].ok).toBe(false);
    expect(report.results[0].reason).toContain('agent gave up');
    expect(report.results[0].reason).toContain('test command: command passed');
  });

  it('applies the task filter', async () => {
    const path = await writeJsonl('filter.jsonl', [record(), record({ task_id: 'task-2' })]);
    const calls: string[] = [];
    const report = await runTerminalBench({
      datasetPath: path,
      model: 'fake-model',
      taskFilter: taskId => taskId === 'task-2',
      execute: passingExecutor(calls),
      sandboxParent,
    });

    expect(calls).toEqual(['task-2']);
    expect(report).toMatchObject({ total: 1, passed: 1 });
    expect(report.results[0].taskId).toBe('task-2');
  });

  it('runs the setup command and proceeds when it succeeds', async () => {
    const path = await writeJsonl('setup-ok.jsonl', [
      record({ setup_command: 'echo setup', test_command: 'exit 0', timeout_ms: 5000 }),
    ]);
    const calls: string[] = [];
    const report = await runTerminalBench({
      datasetPath: path,
      model: 'fake-model',
      execute: passingExecutor(calls),
      sandboxParent,
    });

    expect(calls).toEqual(['task-1']);
    expect(report.passed).toBe(1);
  });

  it('fails the task without running the executor when setup fails', async () => {
    const path = await writeJsonl('setup-fail.jsonl', [
      record({ setup_command: 'exit 1', test_command: 'exit 0' }),
    ]);
    const calls: string[] = [];
    const report = await runTerminalBench({
      datasetPath: path,
      model: 'fake-model',
      execute: passingExecutor(calls),
      sandboxParent,
    });

    expect(calls).toEqual([]);
    expect(report.results[0].ok).toBe(false);
    expect(report.results[0].reason).toContain('setup command: command failed with exit code 1');
    expect(await readdir(sandboxParent)).toEqual([]);
  });

  it('removes the sandbox when the executor throws', async () => {
    const path = await writeJsonl('throw.jsonl', [record()]);
    const report = await runTerminalBench({
      datasetPath: path,
      model: 'fake-model',
      execute: async () => {
        throw new Error('boom');
      },
      sandboxParent,
    });

    expect(report.failed).toBe(1);
    expect(report.results[0]).toMatchObject({
      taskId: 'task-1',
      ok: false,
      reason: 'executor error: boom',
    });
    expect(await readdir(sandboxParent)).toEqual([]);
  });

  it('returns an empty report for an empty dataset', async () => {
    const path = join(dir, 'empty-suite.jsonl');
    await writeFile(path, '');
    const report = await runTerminalBench({
      datasetPath: path,
      model: 'fake-model',
      execute: passingExecutor(),
      sandboxParent,
    });

    expect(report).toMatchObject({
      suite: 'terminal-bench',
      total: 0,
      passed: 0,
      failed: 0,
      results: [],
    });
  });
});
