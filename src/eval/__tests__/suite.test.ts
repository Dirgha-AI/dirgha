// Licensed under the Apache License, Version 2.0.

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalSuiteError, loadEvalSuite, parseEvalSuite, toEvalTasks } from '../suite.js';

function validSuite(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    name: 'smoke',
    description: 'tiny suite',
    tasks: [
      {
        id: 'task-1',
        prompt: 'write hello.txt',
        system: 'be terse',
        tags: ['fast', 'fs'],
        expectedArtifact: {
          path: 'out/hello.txt',
          containsAnyOf: ['hello'],
          excludes: ['secret'],
          maxBytes: 1024,
        },
        acceptCommand: 'test -f out/hello.txt',
        maxTurns: 5,
        timeoutMs: 1000,
      },
    ],
  };
}

function expectSuiteError(fn: () => unknown, pattern: RegExp): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EvalSuiteError);
    expect((error as Error).message).toMatch(pattern);
    return;
  }
  throw new Error('expected an EvalSuiteError to be thrown');
}

describe('parseEvalSuite', () => {
  it('parses a fully populated suite', () => {
    expect(parseEvalSuite(validSuite())).toEqual(validSuite());
  });

  it('parses a minimal suite with no tasks', () => {
    const raw = { schemaVersion: 1, name: 'empty', tasks: [] };
    expect(parseEvalSuite(raw)).toEqual(raw);
  });

  it('drops unknown fields instead of passing them through', () => {
    const raw = validSuite();
    raw.extra = true;
    (raw.tasks as Record<string, unknown>[])[0].extra = true;
    expect(parseEvalSuite(raw)).toEqual(validSuite());
  });

  it('rejects non-object input', () => {
    for (const raw of [null, undefined, 'suite', 1, [], true]) {
      expectSuiteError(() => parseEvalSuite(raw), /suite: expected an object/);
    }
  });

  it('rejects a missing or wrong schema version', () => {
    for (const schemaVersion of [undefined, 2, '1', null]) {
      expectSuiteError(
        () => parseEvalSuite({ ...validSuite(), schemaVersion }),
        /suite\.schemaVersion: expected 1/,
      );
    }
  });

  it('rejects a missing, empty or non-string name', () => {
    for (const name of [undefined, '', '   ', 7]) {
      expectSuiteError(() => parseEvalSuite({ ...validSuite(), name }), /suite\.name/);
    }
  });

  it('rejects a non-string description', () => {
    expectSuiteError(
      () => parseEvalSuite({ ...validSuite(), description: 3 }),
      /suite\.description: expected a string/,
    );
  });

  it('rejects a non-array tasks field', () => {
    expectSuiteError(() => parseEvalSuite({ ...validSuite(), tasks: {} }), /suite\.tasks: expected an array/);
    expectSuiteError(() => parseEvalSuite({ ...validSuite(), tasks: undefined }), /suite\.tasks/);
  });

  it('rejects a non-object task', () => {
    expectSuiteError(
      () => parseEvalSuite({ ...validSuite(), tasks: ['nope'] }),
      /tasks\[0\]: expected an object/,
    );
  });

  it('rejects a missing or empty task id and prompt, naming the path', () => {
    const base = { schemaVersion: 1, name: 's', tasks: [{ id: 'a', prompt: 'p' }] };
    expectSuiteError(
      () => parseEvalSuite({ ...base, tasks: [{ prompt: 'p' }] }),
      /tasks\[0\]\.id: expected a string/,
    );
    expectSuiteError(
      () => parseEvalSuite({ ...base, tasks: [{ id: '  ', prompt: 'p' }] }),
      /tasks\[0\]\.id: expected a non-empty string/,
    );
    expectSuiteError(
      () => parseEvalSuite({ ...base, tasks: [{ id: 'a' }] }),
      /tasks\[0\]\.prompt: expected a string/,
    );
    expectSuiteError(
      () => parseEvalSuite({ ...base, tasks: [{ id: 'a', prompt: '' }] }),
      /tasks\[0\]\.prompt: expected a non-empty string/,
    );
  });

  it('rejects duplicate task ids at the second occurrence', () => {
    expectSuiteError(
      () =>
        parseEvalSuite({
          schemaVersion: 1,
          name: 's',
          tasks: [
            { id: 'dup', prompt: 'one' },
            { id: 'dup', prompt: 'two' },
          ],
        }),
      /tasks\[1\]\.id: duplicate task id "dup"/,
    );
  });

  it('rejects non-positive or non-integer maxTurns and timeoutMs', () => {
    const withTask = (extra: Record<string, unknown>) => ({
      schemaVersion: 1,
      name: 's',
      tasks: [{ id: 'a', prompt: 'p', ...extra }],
    });
    for (const maxTurns of [0, -1, 1.5, '3', null]) {
      expectSuiteError(() => parseEvalSuite(withTask({ maxTurns })), /tasks\[0\]\.maxTurns: expected a positive integer/);
    }
    for (const timeoutMs of [0, -5, Infinity, NaN, '100']) {
      expectSuiteError(() => parseEvalSuite(withTask({ timeoutMs })), /tasks\[0\]\.timeoutMs: expected a positive integer/);
    }
    expect(() => parseEvalSuite(withTask({ maxTurns: 1, timeoutMs: 1 }))).not.toThrow();
  });

  it('rejects malformed optional task fields', () => {
    const withTask = (extra: Record<string, unknown>) => ({
      schemaVersion: 1,
      name: 's',
      tasks: [{ id: 'a', prompt: 'p', ...extra }],
    });
    expectSuiteError(() => parseEvalSuite(withTask({ system: 1 })), /system/);
    expectSuiteError(() => parseEvalSuite(withTask({ tags: 'fast' })), /tags: expected an array of strings/);
    expectSuiteError(() => parseEvalSuite(withTask({ tags: ['ok', 2] })), /tags\[1\]: expected a string/);
    expectSuiteError(() => parseEvalSuite(withTask({ acceptCommand: false })), /acceptCommand/);
  });

  it('rejects a malformed expectedArtifact', () => {
    const withArtifact = (artifact: unknown) => ({
      schemaVersion: 1,
      name: 's',
      tasks: [{ id: 'a', prompt: 'p', expectedArtifact: artifact }],
    });
    expectSuiteError(() => parseEvalSuite(withArtifact('out.txt')), /expectedArtifact: expected an object/);
    expectSuiteError(() => parseEvalSuite(withArtifact({})), /expectedArtifact\.path: expected a string/);
    expectSuiteError(() => parseEvalSuite(withArtifact({ path: '   ' })), /expectedArtifact\.path: expected a non-empty string/);
    expectSuiteError(
      () => parseEvalSuite(withArtifact({ path: 'out.txt', containsAnyOf: 'hello' })),
      /expectedArtifact\.containsAnyOf: expected an array of strings/,
    );
    expectSuiteError(
      () => parseEvalSuite(withArtifact({ path: 'out.txt', excludes: ['ok', 3] })),
      /expectedArtifact\.excludes\[1\]: expected a string/,
    );
    for (const maxBytes of [0, -1, 1.5, '100', null]) {
      expectSuiteError(
        () => parseEvalSuite(withArtifact({ path: 'out.txt', maxBytes })),
        /expectedArtifact\.maxBytes: expected a positive integer/,
      );
    }
    expect(() => parseEvalSuite(withArtifact({ path: 'out.txt', maxBytes: 10 }))).not.toThrow();
  });

  it('rejects absolute and escaping artifact paths but allows nested relative paths', () => {
    const withPath = (path: string) => ({
      schemaVersion: 1,
      name: 's',
      tasks: [{ id: 'a', prompt: 'p', expectedArtifact: { path } }],
    });
    expectSuiteError(() => parseEvalSuite(withPath('/etc/passwd')), /expected relative|relative path/);
    expectSuiteError(() => parseEvalSuite(withPath('../outside.txt')), /inside the suite root/);
    expectSuiteError(() => parseEvalSuite(withPath('a/../../outside.txt')), /inside the suite root/);
    expect(() => parseEvalSuite(withPath('a/../b.txt'))).not.toThrow();
    expect(() => parseEvalSuite(withPath('deep/nested/out.txt'))).not.toThrow();
  });
});

describe('loadEvalSuite', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  function writeSuite(content: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'dirgha-suite-'));
    dirs.push(dir);
    const path = join(dir, 'suite.json');
    writeFileSync(path, content, 'utf8');
    return path;
  }

  it('loads and validates a suite from disk', async () => {
    const path = writeSuite(JSON.stringify(validSuite()));
    await expect(loadEvalSuite(path)).resolves.toEqual(validSuite());
  });

  it('wraps invalid JSON in an EvalSuiteError naming the file', async () => {
    const path = writeSuite('{not json');
    await expect(loadEvalSuite(path)).rejects.toBeInstanceOf(EvalSuiteError);
    await expect(loadEvalSuite(path)).rejects.toThrow(new RegExp(`invalid JSON`));
    await expect(loadEvalSuite(path)).rejects.toThrow(path);
  });

  it('propagates validation errors for a parsed but invalid suite', async () => {
    const path = writeSuite(JSON.stringify({ schemaVersion: 2, name: 's', tasks: [] }));
    await expect(loadEvalSuite(path)).rejects.toThrow(/schemaVersion: expected 1/);
  });

  it('rejects when the file is missing', async () => {
    await expect(loadEvalSuite(join(tmpdir(), 'dirgha-suite-missing', 'nope.json'))).rejects.toThrow();
  });
});

describe('toEvalTasks', () => {
  it('keeps runtime fields, including tags and acceptCommand', () => {
    const suite = parseEvalSuite(validSuite());
    const tasks = toEvalTasks(suite);
    expect(tasks).toEqual([
      {
        id: 'task-1',
        prompt: 'write hello.txt',
        system: 'be terse',
        tags: ['fast', 'fs'],
        expectedArtifact: {
          path: 'out/hello.txt',
          containsAnyOf: ['hello'],
          excludes: ['secret'],
          maxBytes: 1024,
        },
        acceptCommand: 'test -f out/hello.txt',
        maxTurns: 5,
        timeoutMs: 1000,
      },
    ]);
  });

  it('omits optional fields that are absent', () => {
    const suite = parseEvalSuite({
      schemaVersion: 1,
      name: 's',
      tasks: [{ id: 'a', prompt: 'p' }],
    });
    const tasks = toEvalTasks(suite);
    expect(tasks).toEqual([{ id: 'a', prompt: 'p' }]);
    expect(tasks[0]).not.toHaveProperty('system');
    expect(tasks[0]).not.toHaveProperty('expectedArtifact');
  });

  it('does not mutate the suite', () => {
    const suite = parseEvalSuite(validSuite());
    const before = JSON.parse(JSON.stringify(suite));
    const tasks = toEvalTasks(suite);
    (tasks[0].expectedArtifact as { path: string }).path = 'changed.txt';
    (tasks[0].expectedArtifact?.containsAnyOf as string[]).push('extra');
    (tasks[0].tags as string[]).push('extra');
    expect(suite).toEqual(before);
  });
});
