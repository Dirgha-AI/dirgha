// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the benchmark runner (`src/eval/bench.ts`).
 *
 * Every dataset is a throwaway temp JSONL file and every executor is a fake:
 * no git, no network, no model. The terminal-bench cases run real `exit`
 * shell builtins in a real sandbox so the test-command verdict is exercised
 * end to end.
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BENCH_SUITES,
  benchHonestyNotes,
  digestDataset,
  parseBenchSuite,
  planBench,
  renderBenchSummary,
  runBench,
} from '../bench.js';
import type { TaskContext, TaskExecutor } from '../runner.js';

let dir: string;
let sandboxParent: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-bench-test-'));
  sandboxParent = join(dir, 'sandboxes');
  await mkdir(sandboxParent);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function sweRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    instance_id: 'django__django-11099',
    repo: 'django/django',
    base_commit: 'a'.repeat(40),
    problem_statement: 'Fix the validator crash',
    test_patch: 'diff --git a/tests/test_x.py b/tests/test_x.py',
    FAIL_TO_PASS: '["tests/test_x.py::test_validator"]',
    PASS_TO_PASS: '["tests/test_x.py::test_existing"]',
    ...overrides,
  };
}

function terminalRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { task_id: 'task-1', instruction: 'Say hello', test_command: 'exit 0', ...overrides };
}

async function writeJsonl(name: string, entries: unknown[]): Promise<string> {
  const path = join(dir, name);
  const text = entries.map((entry) => JSON.stringify(entry)).join('\n');
  await writeFile(path, `${text}\n`, 'utf8');
  return path;
}

const GIT = { sha: 'b'.repeat(40), dirty: false };

describe('parseBenchSuite', () => {
  it('accepts every supported suite id', () => {
    for (const suite of BENCH_SUITES) expect(parseBenchSuite(suite)).toBe(suite);
  });

  it('rejects an unknown suite with the supported list', () => {
    expect(() => parseBenchSuite('swe-bench')).toThrow(
      /unknown bench suite: swe-bench \(expected swe-bench-lite, swe-bench-verified, terminal-bench\)/,
    );
  });
});

describe('digestDataset', () => {
  it('hashes the raw bytes and counts non-empty lines', async () => {
    const content = `${JSON.stringify(sweRecord())}\n\n${JSON.stringify(sweRecord({ instance_id: 'x' }))}\n`;
    const path = join(dir, 'tasks.jsonl');
    await writeFile(path, content, 'utf8');
    const digest = await digestDataset(path);
    expect(digest.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(digest.bytes).toBe(Buffer.byteLength(content));
    expect(digest.tasks).toBe(2);
  });
});

describe('planBench', () => {
  it('validates the dataset and lists the selected tasks without running anything', async () => {
    const path = await writeJsonl('swe.jsonl', [
      sweRecord(),
      sweRecord({ instance_id: 'django__django-11100' }),
    ]);
    const plan = await planBench({ suite: 'swe-bench-lite', datasetPath: path, model: 'm-1' });
    expect(plan).toMatchObject({
      schemaVersion: 1,
      dryRun: true,
      suite: 'swe-bench-lite',
      model: 'm-1',
      selectedTasks: 2,
      taskIds: ['django__django-11099', 'django__django-11100'],
      executor: 'swe-bench-harness',
    });
    expect(plan.dataset.path).toBe(path);
    expect(plan.dataset.tasks).toBe(2);
    expect(plan.dataset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.honesty).toEqual(benchHonestyNotes('swe-bench-lite'));
    expect(plan).not.toHaveProperty('limit');
  });

  it('applies the limit to the selected tasks', async () => {
    const path = await writeJsonl('swe.jsonl', [
      sweRecord(),
      sweRecord({ instance_id: 'django__django-11100' }),
    ]);
    const plan = await planBench({ suite: 'swe-bench-verified', datasetPath: path, model: 'm', limit: 1 });
    expect(plan.selectedTasks).toBe(1);
    expect(plan.taskIds).toEqual(['django__django-11099']);
    expect(plan.limit).toBe(1);
  });

  it('loads terminal-bench task ids', async () => {
    const path = await writeJsonl('tb.jsonl', [terminalRecord(), terminalRecord({ task_id: 'task-2' })]);
    const plan = await planBench({ suite: 'terminal-bench', datasetPath: path, model: 'm' });
    expect(plan.taskIds).toEqual(['task-1', 'task-2']);
    expect(plan.executor).toBe('agent-loop');
    expect(plan.honesty).toEqual(benchHonestyNotes('terminal-bench'));
  });

  it('rejects an empty dataset and a malformed line', async () => {
    const empty = join(dir, 'empty.jsonl');
    await writeFile(empty, '\n\n', 'utf8');
    await expect(planBench({ suite: 'swe-bench-lite', datasetPath: empty, model: 'm' })).rejects.toThrow(
      /dataset contains no tasks/,
    );
    const bad = join(dir, 'bad.jsonl');
    await writeFile(bad, '{"instance_id": "x"}\n', 'utf8');
    await expect(planBench({ suite: 'swe-bench-lite', datasetPath: bad, model: 'm' })).rejects.toThrow(
      /bad\.jsonl:1: repo: expected a string/,
    );
  });

  it('rejects duplicate task ids', async () => {
    const swe = await writeJsonl('dup-swe.jsonl', [sweRecord(), sweRecord()]);
    await expect(planBench({ suite: 'swe-bench-lite', datasetPath: swe, model: 'm' })).rejects.toThrow(
      /dup-swe\.jsonl: duplicate task id: django__django-11099/,
    );
    const tb = await writeJsonl('dup-tb.jsonl', [terminalRecord(), terminalRecord()]);
    await expect(planBench({ suite: 'terminal-bench', datasetPath: tb, model: 'm' })).rejects.toThrow(
      /dup-tb\.jsonl: duplicate task id: task-1/,
    );
  });

  it('rejects a non-positive limit', async () => {
    const path = await writeJsonl('swe.jsonl', [sweRecord()]);
    await expect(
      planBench({ suite: 'swe-bench-lite', datasetPath: path, model: 'm', limit: 0 }),
    ).rejects.toThrow(/limit must be a positive integer/);
  });
});

describe('runBench', () => {
  it('runs a SWE-bench Lite dataset and records pass@1, cost, tokens and fingerprint', async () => {
    const path = await writeJsonl('swe.jsonl', [
      sweRecord(),
      sweRecord({ instance_id: 'django__django-11100' }),
    ]);
    const seen: string[] = [];
    const execute: TaskExecutor = async (task) => {
      seen.push(task.id);
      const ok = task.id === 'django__django-11099';
      return {
        result: {
          taskId: task.id,
          ok,
          reason: ok ? 'tests passed' : 'tests failed',
          durationMs: 2,
          usage: { inputTokens: 10, outputTokens: 5, costUsd: ok ? 0.25 : 0.5 },
        },
      };
    };
    const report = await runBench({
      suite: 'swe-bench-lite',
      datasetPath: path,
      model: 'm-1',
      execute,
      cwd: dir,
      git: GIT,
    });
    expect(seen).toEqual(['django__django-11099', 'django__django-11100']);
    expect(report.suite).toBe('swe-bench-lite');
    expect(report.model).toBe('m-1');
    expect(report.total).toBe(2);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.results).toHaveLength(2);
    expect(report.schemaVersion).toBe(1);
    expect(report.bench).toMatchObject({
      suite: 'swe-bench-lite',
      passAt1: 0.5,
      passAt1Percent: 50,
      costUsd: 0.75,
      tokens: { input: 20, output: 10 },
    });
    expect(report.bench.dataset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.bench.dataset.tasks).toBe(2);
    expect(report.bench.fingerprint.datasetHash).toBe(report.bench.dataset.sha256);
    expect(report.bench.fingerprint.gitSha).toBe(GIT.sha);
    expect(report.bench.fingerprint.harnessRecipe).toBe('eval-bench');
    expect(report.bench.fingerprintHash).toMatch(/^[0-9a-f]{16}$/);
    expect(report.bench.stoppedReason).toBe('completed');
    expect(report.bench.honesty).toEqual(benchHonestyNotes('swe-bench-lite'));
  });

  it('names the verified track and honors the limit', async () => {
    const path = await writeJsonl('swe.jsonl', [
      sweRecord(),
      sweRecord({ instance_id: 'django__django-11100' }),
    ]);
    const seen: string[] = [];
    const execute: TaskExecutor = async (task) => {
      seen.push(task.id);
      return { result: { taskId: task.id, ok: true, reason: 'pass', durationMs: 1 } };
    };
    const report = await runBench({
      suite: 'swe-bench-verified',
      datasetPath: path,
      model: 'm',
      limit: 1,
      execute,
      cwd: dir,
      git: GIT,
    });
    expect(report.suite).toBe('swe-bench-verified');
    expect(seen).toEqual(['django__django-11099']);
    expect(report.total).toBe(1);
    expect(report.bench.passAt1).toBe(1);
    expect(report.bench.passAt1Percent).toBe(100);
    expect(report.bench.costUsd).toBe(0);
    expect(report.bench.tokens).toEqual({ input: 0, output: 0 });
  });

  it('runs terminal-bench tasks in a sandbox and lets the test command decide pass', async () => {
    const path = await writeJsonl('tb.jsonl', [
      terminalRecord({ task_id: 'pass-task', test_command: 'exit 0' }),
      terminalRecord({ task_id: 'fail-task', test_command: 'exit 3' }),
    ]);
    const contexts: Array<TaskContext | undefined> = [];
    const execute: TaskExecutor = async (task, context) => {
      contexts.push(context);
      if (context?.cwd !== undefined) {
        const info = await stat(context.cwd);
        expect(info.isDirectory()).toBe(true);
        expect(relative(sandboxParent, context.cwd).startsWith('..')).toBe(false);
      }
      return { result: { taskId: task.id, ok: true, reason: 'agent completed', durationMs: 1 } };
    };
    const report = await runBench({
      suite: 'terminal-bench',
      datasetPath: path,
      model: 'm',
      execute,
      sandboxParent,
      cwd: dir,
      git: GIT,
    });
    expect(contexts).toHaveLength(2);
    for (const context of contexts) expect(context?.cwd).toBeDefined();
    expect(report.suite).toBe('terminal-bench');
    expect(report.total).toBe(2);
    expect(report.passed).toBe(1);
    const failed = report.results.find((result) => result.taskId === 'fail-task');
    expect(failed?.ok).toBe(false);
    expect(failed?.reason).toContain('test command: command failed with exit code 3');
    expect(report.bench.passAt1).toBe(0.5);
  });

  it('records a budget stop and says so in the honesty notes', async () => {
    const path = await writeJsonl('swe.jsonl', [
      sweRecord(),
      sweRecord({ instance_id: 'django__django-11100' }),
    ]);
    const execute: TaskExecutor = async (task) => ({
      result: {
        taskId: task.id,
        ok: true,
        reason: 'pass',
        durationMs: 1,
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.2 },
      },
    });
    const report = await runBench({
      suite: 'swe-bench-lite',
      datasetPath: path,
      model: 'm',
      execute,
      budget: { maxUsd: 0.1 },
      cwd: dir,
      git: GIT,
    });
    expect(report.total).toBe(1);
    expect(report.bench.stoppedReason).toBe('budget');
    expect(report.bench.honesty).toContain(
      'The run stopped early (budget): pass@1 covers only the tasks that ran, not the whole dataset.',
    );
    expect(renderBenchSummary(report)).toContain('stopped: budget');
  });

  it('rejects duplicate task ids at run time', async () => {
    const path = await writeJsonl('dup.jsonl', [terminalRecord(), terminalRecord()]);
    const execute: TaskExecutor = async (task) => ({
      result: { taskId: task.id, ok: true, reason: 'pass', durationMs: 1 },
    });
    await expect(
      runBench({ suite: 'terminal-bench', datasetPath: path, model: 'm', execute, cwd: dir, git: GIT }),
    ).rejects.toThrow(/duplicate task id: task-1/);
  });

  it('rejects an empty dataset', async () => {
    const empty = join(dir, 'empty.jsonl');
    await writeFile(empty, '', 'utf8');
    const execute: TaskExecutor = async (task) => ({
      result: { taskId: task.id, ok: true, reason: 'pass', durationMs: 1 },
    });
    await expect(
      runBench({ suite: 'terminal-bench', datasetPath: empty, model: 'm', execute, cwd: dir, git: GIT }),
    ).rejects.toThrow(/dataset contains no tasks/);
  });
});

describe('renderBenchSummary', () => {
  it('renders a dry-run plan', async () => {
    const path = await writeJsonl('swe.jsonl', [sweRecord()]);
    const plan = await planBench({ suite: 'swe-bench-lite', datasetPath: path, model: 'm-1' });
    const text = renderBenchSummary(plan);
    expect(text).toContain('bench plan (dry run)');
    expect(text).toContain('suite: swe-bench-lite');
    expect(text).toContain('selected: 1 task(s)');
    expect(text).toContain('executor: swe-bench-harness (not started in a dry run)');
    expect(text).toContain('  - Single attempt per task');
  });

  it('renders a report with pass@1, cost, tokens and fingerprint', async () => {
    const path = await writeJsonl('swe.jsonl', [
      sweRecord(),
      sweRecord({ instance_id: 'django__django-11100' }),
    ]);
    const execute: TaskExecutor = async (task) => ({
      result: {
        taskId: task.id,
        ok: task.id === 'django__django-11099',
        reason: 'done',
        durationMs: 1,
        usage: { inputTokens: 15, outputTokens: 7, costUsd: 0.375 },
      },
    });
    const report = await runBench({
      suite: 'swe-bench-lite',
      datasetPath: path,
      model: 'm-1',
      execute,
      cwd: dir,
      git: GIT,
    });
    const text = renderBenchSummary(report);
    expect(text).toContain('bench report: swe-bench-lite');
    expect(text).toContain('pass@1: 1/2 (50.00%)');
    expect(text).toContain('cost: $0.7500');
    expect(text).toContain('tokens: 30 in / 14 out');
    expect(text).toContain(`fingerprint: ${report.bench.fingerprintHash}`);
  });
});
