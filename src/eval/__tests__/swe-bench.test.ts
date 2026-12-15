// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the SWE-bench loader and runner. Fixtures are temp JSONL
 * files and the executor is a fake; no git, no network, no model calls.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSweBenchTasks, parseSweBenchRecord, runSweBench } from '../swe-bench.js';
import type { TaskExecutor } from '../runner.js';
import { makeEvalResult } from './fixtures.js';

const BASE_COMMIT = 'a'.repeat(40);

function rawRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    instance_id: 'django__django-11099',
    repo: 'django/django',
    base_commit: BASE_COMMIT,
    problem_statement: 'Fix the validator crash',
    patch: 'diff --git a/x.py b/x.py',
    test_patch: 'diff --git a/tests/test_x.py b/tests/test_x.py',
    FAIL_TO_PASS: '["tests/test_x.py::test_validator"]',
    PASS_TO_PASS: '["tests/test_x.py::test_existing"]',
    ...overrides,
  };
}

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function writeJsonl(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dirgha-swe-bench-'));
  dirs.push(dir);
  const path = join(dir, 'swe-bench.jsonl');
  writeFileSync(path, content, 'utf8');
  return path;
}

function jsonl(records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

describe('parseSweBenchRecord', () => {
  it('parses a full record and normalizes JSON-string test lists to arrays', () => {
    const record = parseSweBenchRecord(rawRecord());
    expect(record).toEqual({
      instance_id: 'django__django-11099',
      repo: 'django/django',
      base_commit: BASE_COMMIT,
      problem_statement: 'Fix the validator crash',
      patch: 'diff --git a/x.py b/x.py',
      test_patch: 'diff --git a/tests/test_x.py b/tests/test_x.py',
      FAIL_TO_PASS: ['tests/test_x.py::test_validator'],
      PASS_TO_PASS: ['tests/test_x.py::test_existing'],
    });
  });

  it('accepts array test lists as-is and preserves empty lists', () => {
    const record = parseSweBenchRecord(
      rawRecord({ FAIL_TO_PASS: ['a::b'], PASS_TO_PASS: [] }),
    );
    expect(record.FAIL_TO_PASS).toEqual(['a::b']);
    expect(record.PASS_TO_PASS).toEqual([]);
  });

  it('omits an absent patch and drops unknown fields', () => {
    const raw = rawRecord({ extra: 'ignored' });
    delete raw.patch;
    const record = parseSweBenchRecord(raw);
    expect(record).not.toHaveProperty('patch');
    expect(record).not.toHaveProperty('extra');
  });

  it('rejects non-object input', () => {
    for (const raw of [null, undefined, 'record', 1, [], true]) {
      expect(() => parseSweBenchRecord(raw)).toThrow(/swe-bench record: expected an object/);
    }
  });

  it('rejects missing, non-string or empty required strings', () => {
    for (const field of ['instance_id', 'repo', 'base_commit', 'problem_statement', 'test_patch']) {
      expect(() => parseSweBenchRecord(rawRecord({ [field]: undefined }))).toThrow(
        new RegExp(`${field}: expected a string`),
      );
      expect(() => parseSweBenchRecord(rawRecord({ [field]: 7 }))).toThrow(
        new RegExp(`${field}: expected a string`),
      );
    }
    for (const field of ['instance_id', 'repo', 'base_commit', 'problem_statement']) {
      expect(() => parseSweBenchRecord(rawRecord({ [field]: '   ' }))).toThrow(
        new RegExp(`${field}: expected a non-empty string`),
      );
    }
  });

  it('rejects a non-string patch', () => {
    expect(() => parseSweBenchRecord(rawRecord({ patch: 3 }))).toThrow(/patch: expected a string/);
  });

  it('rejects malformed test lists', () => {
    expect(() => parseSweBenchRecord(rawRecord({ FAIL_TO_PASS: 'not json' }))).toThrow(
      /FAIL_TO_PASS: expected a JSON array or an array of strings/,
    );
    expect(() => parseSweBenchRecord(rawRecord({ FAIL_TO_PASS: '{"a":1}' }))).toThrow(
      /FAIL_TO_PASS: expected a JSON array or an array of strings/,
    );
    expect(() => parseSweBenchRecord(rawRecord({ PASS_TO_PASS: 3 }))).toThrow(
      /PASS_TO_PASS: expected a JSON array or an array of strings/,
    );
    expect(() => parseSweBenchRecord(rawRecord({ FAIL_TO_PASS: ['ok', 2] }))).toThrow(
      /FAIL_TO_PASS\[1\]: expected a string/,
    );
    expect(() => parseSweBenchRecord(rawRecord({ PASS_TO_PASS: undefined }))).toThrow(
      /PASS_TO_PASS: expected a JSON array or an array of strings/,
    );
  });
});

describe('loadSweBenchTasks', () => {
  it('loads records, skips blank lines and keeps the instance id as the task id', async () => {
    const path = writeJsonl(
      [
        '',
        JSON.stringify(rawRecord()),
        '   ',
        JSON.stringify(rawRecord({ instance_id: 'sympy__sympy-20590', repo: 'sympy/sympy' })),
        '\t',
        '',
      ].join('\n'),
    );

    const tasks = await loadSweBenchTasks(path);
    expect(tasks.map((task) => task.id)).toEqual(['django__django-11099', 'sympy__sympy-20590']);
  });

  it('includes the problem statement and repo/commit context in the prompt, without gold patches or test lists', async () => {
    const path = writeJsonl(jsonl([rawRecord()]));
    const [task] = await loadSweBenchTasks(path);
    expect(task.prompt).toContain('Fix the validator crash');
    expect(task.prompt).toContain('django/django');
    expect(task.prompt).toContain(BASE_COMMIT);
    expect(task.prompt).not.toContain('test_validator');
    expect(task.prompt).not.toContain('diff --git');
  });

  it('handles CRLF line endings', async () => {
    const path = writeJsonl(
      [JSON.stringify(rawRecord()), JSON.stringify(rawRecord({ instance_id: 'b' }))].join('\r\n'),
    );
    const tasks = await loadSweBenchTasks(path);
    expect(tasks.map((task) => task.id)).toEqual(['django__django-11099', 'b']);
  });

  it('applies the task filter by instance id', async () => {
    const path = writeJsonl(
      jsonl([rawRecord(), rawRecord({ instance_id: 'keep-me' }), rawRecord({ instance_id: 'drop-me' })]),
    );
    const tasks = await loadSweBenchTasks(path, {
      taskFilter: (id) => id !== 'drop-me',
    });
    expect(tasks.map((task) => task.id)).toEqual(['django__django-11099', 'keep-me']);
  });

  it('throws with the line number for invalid JSON', async () => {
    const path = writeJsonl([JSON.stringify(rawRecord()), '', '{not json'].join('\n'));
    await expect(loadSweBenchTasks(path)).rejects.toThrow(new RegExp(`${escapeRegExp(path)}:3: invalid JSON`));
  });

  it('throws with the line number for a malformed record', async () => {
    const path = writeJsonl([JSON.stringify(rawRecord()), JSON.stringify(rawRecord({ instance_id: '' }))].join('\n'));
    await expect(loadSweBenchTasks(path)).rejects.toThrow(
      new RegExp(`${escapeRegExp(path)}:2: instance_id: expected a non-empty string`),
    );
  });

  it('rejects when the dataset file is missing', async () => {
    await expect(loadSweBenchTasks(join(tmpdir(), 'dirgha-swe-bench-missing', 'nope.jsonl'))).rejects.toThrow();
  });
});

describe('runSweBench', () => {
  it('rejects without an executor instead of returning an empty report', async () => {
    await expect(
      runSweBench({ datasetPath: join(tmpdir(), 'unused.jsonl'), model: 'm', suite: 'lite' }),
    ).rejects.toThrow(/requires an executor/);
  });

  it('runs the loaded tasks through the eval suite runner', async () => {
    const path = writeJsonl(
      jsonl([rawRecord(), rawRecord({ instance_id: 'sympy__sympy-20590' })]),
    );
    const seen: string[] = [];
    const execute: TaskExecutor = async (task) => {
      seen.push(task.id);
      return {
        result: makeEvalResult({
          taskId: task.id,
          ok: task.id !== 'sympy__sympy-20590',
          reason: task.id === 'sympy__sympy-20590' ? 'tests failed' : 'pass',
          durationMs: 3,
        }),
      };
    };

    const report = await runSweBench({ datasetPath: path, model: 'model-a', suite: 'lite', execute });

    expect(seen).toEqual(['django__django-11099', 'sympy__sympy-20590']);
    expect(report).toMatchObject({
      suite: 'swe-bench-lite',
      model: 'model-a',
      total: 2,
      passed: 1,
      failed: 1,
      durationMs: 6,
    });
    expect(report.results.map((result) => result.taskId)).toEqual([
      'django__django-11099',
      'sympy__sympy-20590',
    ]);
    expect(report.results[1]).toMatchObject({ ok: false, reason: 'tests failed' });
  });

  it('honours the task filter before executing', async () => {
    const path = writeJsonl(jsonl([rawRecord(), rawRecord({ instance_id: 'skip-me' })]));
    const seen: string[] = [];
    const execute: TaskExecutor = async (task) => {
      seen.push(task.id);
      return { result: makeEvalResult({ taskId: task.id }) };
    };

    const report = await runSweBench({
      datasetPath: path,
      model: 'm',
      suite: 'full',
      taskFilter: (id) => id !== 'skip-me',
      execute,
    });

    expect(seen).toEqual(['django__django-11099']);
    expect(report.suite).toBe('swe-bench-full');
    expect(report.total).toBe(1);
  });

  it('records an executor throw as a failed result and keeps going', async () => {
    const path = writeJsonl(jsonl([rawRecord(), rawRecord({ instance_id: 'second' })]));
    const execute: TaskExecutor = async (task) => {
      if (task.id === 'django__django-11099') throw new Error('sandbox exploded');
      return { result: makeEvalResult({ taskId: task.id }) };
    };

    const report = await runSweBench({ datasetPath: path, model: 'm', suite: 'lite', execute });

    expect(report.total).toBe(2);
    expect(report.results[0]).toMatchObject({
      taskId: 'django__django-11099',
      ok: false,
      reason: 'executor error: sandbox exploded',
    });
    expect(report.results[1]).toMatchObject({ taskId: 'second', ok: true });
  });
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
