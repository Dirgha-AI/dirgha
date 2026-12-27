// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the SWE-bench harness executor (`src/eval/executors/swe-bench.ts`).
 *
 * The fixture repository is a throwaway git repo under os.tmpdir(); the agent
 * is a fake that edits the checkout, so no model is called and nothing leaves
 * the machine. The test command is a `node -e` one-liner that checks the
 * checkout, the agent's edit and the applied test patch.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSweBenchExecutor,
  renderTestCommand,
  resolveRepoSource,
  shellQuote,
  testPatchPaths,
} from '../executors/swe-bench.js';
import type { TaskContext, TaskExecutor } from '../runner.js';
import { parseSweBenchRecord, runSweBench, type SweBenchRecord } from '../swe-bench.js';

const TEST_COMMAND =
  'node -e "const fs=require(\'fs\');process.exit(fs.readFileSync(\'value.txt\',\'utf8\').trim()===\'fixed\'&&fs.existsSync(\'extra.txt\')?0:1)"';

let dir: string;
let sandboxParent: string;
let origin: string;
let baseCommit: string;
let testPatch: string;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function initOrigin(): Promise<void> {
  origin = join(dir, 'origin');
  await mkdir(origin);
  await git(origin, ['init', '--quiet']);
  await git(origin, ['config', 'user.email', 'eval@example.com']);
  await git(origin, ['config', 'user.name', 'Eval Bench']);
  await git(origin, ['config', 'commit.gpgsign', 'false']);
  await git(origin, ['config', 'core.autocrlf', 'false']);
  await writeFile(join(origin, 'value.txt'), 'broken\n', 'utf8');
  await git(origin, ['add', '.']);
  await git(origin, ['commit', '--quiet', '-m', 'base']);
  baseCommit = (await git(origin, ['rev-parse', 'HEAD'])).trim();

  await writeFile(join(origin, 'extra.txt'), 'added\n', 'utf8');
  await git(origin, ['add', 'extra.txt']);
  testPatch = await git(origin, ['diff', '--cached']);
  await git(origin, ['reset', '--quiet']);
  await rm(join(origin, 'extra.txt'));
}

function record(overrides: Record<string, unknown> = {}): SweBenchRecord {
  return parseSweBenchRecord({
    instance_id: 'local__repo-1',
    repo: origin,
    base_commit: baseCommit,
    problem_statement: 'Make value.txt say fixed',
    test_patch: testPatch,
    FAIL_TO_PASS: ['check'],
    PASS_TO_PASS: [],
    ...overrides,
  });
}

async function writeDataset(entries: SweBenchRecord[]): Promise<string> {
  const path = join(dir, 'swe.jsonl');
  await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
  return path;
}

function fixingAgent(seen: Array<{ cwd: string; value: string }>): TaskExecutor {
  return async (task, context?: TaskContext) => {
    const cwd = context?.cwd;
    if (cwd === undefined) throw new Error('agent: missing cwd');
    const value = await readFile(join(cwd, 'value.txt'), 'utf8');
    seen.push({ cwd, value });
    await writeFile(join(cwd, 'value.txt'), 'fixed\n', 'utf8');
    return {
      result: {
        taskId: task.id,
        ok: true,
        reason: 'agent loop stopped: end_turn',
        durationMs: 1,
        usage: { inputTokens: 3, outputTokens: 2, costUsd: 0 },
      },
    };
  };
}

function noopAgent(): TaskExecutor {
  return async (task) => ({
    result: { taskId: task.id, ok: true, reason: 'agent loop stopped: end_turn', durationMs: 1 },
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-swe-exec-'));
  sandboxParent = join(dir, 'sandboxes');
  await mkdir(sandboxParent);
  await initOrigin();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('swe-bench executor helpers', () => {
  it('shell-quotes single quotes', () => {
    expect(shellQuote('plain')).toBe("'plain'");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
  });

  it('fills {tests} with the quoted FAIL_TO_PASS and PASS_TO_PASS ids', () => {
    const entry = record({ FAIL_TO_PASS: ['tests/a.py::test_one'], PASS_TO_PASS: ['tests/b.py::test_two'] });
    expect(renderTestCommand('pytest -q {tests}', entry)).toBe(
      "pytest -q 'tests/a.py::test_one' 'tests/b.py::test_two'",
    );
    expect(renderTestCommand('make test', entry)).toBe('make test');
  });

  it('extracts the paths a test patch touches', () => {
    expect(testPatchPaths(testPatch)).toEqual(['extra.txt']);
    expect(
      testPatchPaths(
        'diff --git a/tests/test_a.py b/tests/test_a.py\n--- a/tests/test_a.py\n+++ b/tests/test_a.py\n@@ -1 +1 @@\n-a\n+b\n',
      ),
    ).toEqual(['tests/test_a.py']);
    expect(testPatchPaths('')).toEqual([]);
  });

  it('resolves the clone source from cache, base URL or the record verbatim', () => {
    expect(resolveRepoSource({ repo: 'django/django' }, {})).toBe(
      'https://github.com/django/django.git',
    );
    expect(resolveRepoSource({ repo: 'django/django' }, { repoBase: 'https://example.invalid/' })).toBe(
      'https://example.invalid/django/django.git',
    );
    expect(resolveRepoSource({ repo: 'django/django' }, { repoCache: '/cache' })).toBe(
      join('/cache', 'django__django'),
    );
    expect(resolveRepoSource({ repo: '/abs/repo' }, { repoBase: '' })).toBe('/abs/repo');
  });
});

describe('createSweBenchExecutor', () => {
  it('checks out base_commit, runs the agent there, applies test_patch and passes when tests pass', async () => {
    const entry = record();
    const datasetPath = await writeDataset([entry]);
    const seen: Array<{ cwd: string; value: string }> = [];
    const execute = createSweBenchExecutor({
      model: 'm',
      records: new Map([[entry.instance_id, entry]]),
      agentExecutor: fixingAgent(seen),
      repoBase: '',
      testCommand: TEST_COMMAND,
      sandboxParent,
    });
    const report = await runSweBench({ datasetPath, model: 'm', suite: 'lite', execute });
    expect(report.passed).toBe(1);
    expect(report.results[0].ok).toBe(true);
    expect(report.results[0].reason).toContain('agent: agent loop stopped: end_turn');
    expect(report.results[0].reason).toContain('tests: command passed');
    expect(report.results[0].reason).toMatch(/model patch: \d+ bytes/);
    expect(report.results[0].usage).toEqual({ inputTokens: 3, outputTokens: 2, costUsd: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0].value).toBe('broken\n');
    expect(await readdir(sandboxParent)).toEqual([]);
  });

  it('fails the task when the agent leaves the checkout unfixed', async () => {
    const entry = record();
    const datasetPath = await writeDataset([entry]);
    const execute = createSweBenchExecutor({
      model: 'm',
      records: new Map([[entry.instance_id, entry]]),
      agentExecutor: noopAgent(),
      repoBase: '',
      testCommand: TEST_COMMAND,
      sandboxParent,
    });
    const report = await runSweBench({ datasetPath, model: 'm', suite: 'lite', execute });
    expect(report.passed).toBe(0);
    expect(report.results[0].ok).toBe(false);
    expect(report.results[0].reason).toContain('tests: command failed with exit code 1');
    expect(await readdir(sandboxParent)).toEqual([]);
  });

  it('fails the task without running tests when the agent loop fails', async () => {
    const entry = record();
    const datasetPath = await writeDataset([entry]);
    const failingAgent: TaskExecutor = async (task) => ({
      result: { taskId: task.id, ok: false, reason: 'agent loop stopped: error', durationMs: 1 },
    });
    const execute = createSweBenchExecutor({
      model: 'm',
      records: new Map([[entry.instance_id, entry]]),
      agentExecutor: failingAgent,
      repoBase: '',
      testCommand: TEST_COMMAND,
      sandboxParent,
    });
    const report = await runSweBench({ datasetPath, model: 'm', suite: 'lite', execute });
    expect(report.results[0].ok).toBe(false);
    expect(report.results[0].reason).toBe('agent: agent loop stopped: error');
    expect(await readdir(sandboxParent)).toEqual([]);
  });

  it('rejects an invalid base_commit, a missing record and a failed clone', async () => {
    const badCommit = record({ instance_id: 'bad-commit', base_commit: 'not-a-sha' });
    const missingRepo = record({ instance_id: 'missing-repo', repo: join(dir, 'does-not-exist') });
    const datasetPath = await writeDataset([badCommit, missingRepo]);
    const execute = createSweBenchExecutor({
      model: 'm',
      records: new Map([
        [badCommit.instance_id, badCommit],
        [missingRepo.instance_id, missingRepo],
      ]),
      agentExecutor: noopAgent(),
      repoBase: '',
      testCommand: TEST_COMMAND,
      sandboxParent,
    });
    const report = await runSweBench({ datasetPath, model: 'm', suite: 'lite', execute });
    expect(report.results[0].ok).toBe(false);
    expect(report.results[0].reason).toBe('swe-bench: invalid base_commit "not-a-sha"');
    expect(report.results[1].ok).toBe(false);
    expect(report.results[1].reason).toMatch(/^checkout failed: git clone: /);

    const orphan = record({ instance_id: 'orphan' });
    const orphanDataset = await writeDataset([orphan]);
    const orphanExecute = createSweBenchExecutor({
      model: 'm',
      records: new Map(),
      agentExecutor: noopAgent(),
      repoBase: '',
      testCommand: TEST_COMMAND,
      sandboxParent,
    });
    const orphanReport = await runSweBench({
      datasetPath: orphanDataset,
      model: 'm',
      suite: 'lite',
      execute: orphanExecute,
    });
    expect(orphanReport.results[0].reason).toBe('swe-bench: no record for task orphan');
  });

  it('resets the files test_patch touches before applying it, so an agent edit cannot block it', async () => {
    const entry = record();
    const datasetPath = await writeDataset([entry]);
    const strictCommand =
      'node -e "const fs=require(\'fs\');process.exit(fs.readFileSync(\'value.txt\',\'utf8\').trim()===\'fixed\'&&fs.readFileSync(\'extra.txt\',\'utf8\').trim()===\'added\'?0:1)"';
    const conflictingAgent: TaskExecutor = async (task, context?: TaskContext) => {
      const cwd = context?.cwd;
      if (cwd === undefined) throw new Error('agent: missing cwd');
      await writeFile(join(cwd, 'value.txt'), 'fixed\n', 'utf8');
      await writeFile(join(cwd, 'extra.txt'), 'agent-junk\n', 'utf8');
      return { result: { taskId: task.id, ok: true, reason: 'agent loop stopped: end_turn', durationMs: 1 } };
    };
    const execute = createSweBenchExecutor({
      model: 'm',
      records: new Map([[entry.instance_id, entry]]),
      agentExecutor: conflictingAgent,
      repoBase: '',
      testCommand: strictCommand,
      sandboxParent,
    });
    const report = await runSweBench({ datasetPath, model: 'm', suite: 'lite', execute });
    expect(report.passed).toBe(1);
    expect(report.results[0].reason).toContain('tests: command passed');
    expect(await readdir(sandboxParent)).toEqual([]);
  });

  it('keeps the work of an agent that commits its fix', async () => {
    const entry = record();
    const datasetPath = await writeDataset([entry]);
    const committingAgent: TaskExecutor = async (task, context?: TaskContext) => {
      const cwd = context?.cwd;
      if (cwd === undefined) throw new Error('agent: missing cwd');
      await writeFile(join(cwd, 'value.txt'), 'fixed\n', 'utf8');
      await new Promise<void>((resolve, reject) => {
        execFile(
          'git',
          ['commit', '--quiet', '-am', 'agent fix'],
          {
            cwd,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Agent',
              GIT_AUTHOR_EMAIL: 'agent@example.invalid',
              GIT_COMMITTER_NAME: 'Agent',
              GIT_COMMITTER_EMAIL: 'agent@example.invalid',
            },
          },
          (error) => (error ? reject(error) : resolve()),
        );
      });
      return { result: { taskId: task.id, ok: true, reason: 'agent loop stopped: end_turn', durationMs: 1 } };
    };
    const execute = createSweBenchExecutor({
      model: 'm',
      records: new Map([[entry.instance_id, entry]]),
      agentExecutor: committingAgent,
      repoBase: '',
      testCommand: TEST_COMMAND,
      sandboxParent,
    });
    const report = await runSweBench({ datasetPath, model: 'm', suite: 'lite', execute });
    expect(report.passed).toBe(1);
    expect(report.results[0].reason).toContain('tests: command passed');
    expect(report.results[0].reason).not.toContain('model patch: 0 bytes');
    expect(await readdir(sandboxParent)).toEqual([]);
  });

  it('fails the task when the record test_patch does not apply', async () => {
    const entry = record({
      test_patch: 'diff --git a/nope.txt b/nope.txt\n--- a/nope.txt\n+++ b/nope.txt\n@@ -1 +1 @@\n-x\n+y\n',
    });
    const datasetPath = await writeDataset([entry]);
    const execute = createSweBenchExecutor({
      model: 'm',
      records: new Map([[entry.instance_id, entry]]),
      agentExecutor: fixingAgent([]),
      repoBase: '',
      testCommand: TEST_COMMAND,
      sandboxParent,
    });
    const report = await runSweBench({ datasetPath, model: 'm', suite: 'lite', execute });
    expect(report.results[0].ok).toBe(false);
    expect(report.results[0].reason).toMatch(/^test patch failed to apply: /);
    expect(await readdir(sandboxParent)).toEqual([]);
  });
});
