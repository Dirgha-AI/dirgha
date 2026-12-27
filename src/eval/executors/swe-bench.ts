// Licensed under the Apache License, Version 2.0.

/**
 * SWE-bench harness executor.
 *
 * `runSweBench` delegates repository checkout, patch application and test
 * execution to its injected executor. This module is that executor for a real
 * run: for each task it creates a throwaway sandbox, clones the record's
 * repository at `base_commit`, runs the agent loop inside the checkout,
 * captures the agent's diff, applies the record's `test_patch` and runs the
 * test command over `FAIL_TO_PASS` and `PASS_TO_PASS`. The test command's exit
 * status decides pass.
 *
 * The default test command is `python3 -m pytest -q {tests}`; repositories
 * whose suite needs a different runner pass `testCommand` (for example
 * `./tests/runtests.py {tests}`). `{tests}` is replaced with the shell-quoted
 * test ids; a template without `{tests}` runs verbatim.
 *
 * The agent is injected (`agentExecutor`) so tests can drive the harness with
 * a fake that edits the checkout and no model is called.
 */

import { execFile } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { ProviderRegistry } from '../../providers/index.js';
import type { TaskContext, TaskExecution, TaskExecutor } from '../runner.js';
import { createSandbox } from '../sandbox.js';
import type { SweBenchRecord } from '../swe-bench.js';
import type { EvalResult, EvalTask } from '../types.js';
import { verifyCommand } from '../verifier.js';
import { createAgentLoopExecutor } from './agent-loop.js';

export const DEFAULT_SWE_BENCH_TEST_COMMAND = 'python3 -m pytest -q {tests}';

export interface SweBenchExecutorOptions {
  model: string;
  /** Records by instance id: the executor needs repo, base_commit, test_patch and the test lists. */
  records: ReadonlyMap<string, SweBenchRecord>;
  providers?: ProviderRegistry;
  /** Local directory of clones named `<owner>__<name>`; when absent the repo is cloned from `repoBase`. */
  repoCache?: string;
  /** Base URL for repository clones. Defaults to `https://github.com`; an empty string uses `record.repo` verbatim. */
  repoBase?: string;
  /** Test command template; `{tests}` is replaced with the shell-quoted FAIL_TO_PASS + PASS_TO_PASS ids. */
  testCommand?: string;
  sandboxParent?: string;
  maxTurns?: number;
  /** Override for the agent that edits the checkout (tests inject a fake). */
  agentExecutor?: TaskExecutor;
  /** Test command timeout in milliseconds. */
  testTimeoutMs?: number;
}

const COMMIT_OID = /^[0-9a-f]{7,64}$/i;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

type GitResult = { ok: true; stdout: string } | { ok: false; message: string };

function runGit(args: string[], cwd: string): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message).trim().split(/\r?\n/).slice(-3).join(' ');
          resolve({ ok: false, message: detail });
          return;
        }
        resolve({ ok: true, stdout });
      },
    );
  });
}

/** Single-quote a value for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Where the checkout comes from: a local cache clone, a base URL, or the record verbatim. */
export function resolveRepoSource(
  record: Pick<SweBenchRecord, 'repo'>,
  opts: Pick<SweBenchExecutorOptions, 'repoCache' | 'repoBase'>,
): string {
  if (opts.repoCache !== undefined) {
    return join(opts.repoCache, record.repo.replace('/', '__'));
  }
  const base = opts.repoBase ?? 'https://github.com';
  if (base === '') return record.repo;
  return `${base.replace(/\/+$/, '')}/${record.repo}.git`;
}

/**
 * Paths a unified diff touches, from its `diff --git a/<old> b/<new>` headers.
 * Used to reset the files a record's `test_patch` touches before applying it,
 * the way the official harness checks out the test files at `base_commit`.
 */
export function testPatchPaths(patch: string): string[] {
  const paths = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (match === null) continue;
    let path = match[2];
    if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
      path = path.slice(1, -1);
    }
    if (path.length > 0) paths.add(path);
  }
  return [...paths];
}

/** Fill `{tests}` with the shell-quoted FAIL_TO_PASS + PASS_TO_PASS ids. */
export function renderTestCommand(template: string, record: SweBenchRecord): string {
  if (!template.includes('{tests}')) return template;
  const tests = [...record.FAIL_TO_PASS, ...record.PASS_TO_PASS].map(shellQuote).join(' ');
  return template.split('{tests}').join(tests);
}

export function createSweBenchExecutor(opts: SweBenchExecutorOptions): TaskExecutor {
  const agent =
    opts.agentExecutor ??
    createAgentLoopExecutor({
      model: opts.model,
      ...(opts.providers !== undefined ? { providers: opts.providers } : {}),
      ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
    });
  const template = opts.testCommand ?? DEFAULT_SWE_BENCH_TEST_COMMAND;

  return async (task: EvalTask, _context?: TaskContext): Promise<TaskExecution> => {
    const started = Date.now();
    const record = opts.records.get(task.id);
    if (record === undefined) {
      return {
        result: {
          taskId: task.id,
          ok: false,
          reason: `swe-bench: no record for task ${task.id}`,
          durationMs: Date.now() - started,
        },
      };
    }
    if (!COMMIT_OID.test(record.base_commit)) {
      return {
        result: {
          taskId: task.id,
          ok: false,
          reason: `swe-bench: invalid base_commit ${JSON.stringify(record.base_commit)}`,
          durationMs: Date.now() - started,
        },
      };
    }

    const sandbox = await createSandbox({ parent: opts.sandboxParent });
    const repoDir = join(sandbox.dir, 'repo');
    const fail = (reason: string): TaskExecution => ({
      result: { taskId: task.id, ok: false, reason, durationMs: Date.now() - started },
    });
    try {
      const source = resolveRepoSource(record, opts);
      const clone = await runGit(['clone', '--quiet', '--no-checkout', '--', source, repoDir], sandbox.dir);
      if (!clone.ok) return fail(`checkout failed: git clone: ${clone.message}`);
      const checkout = await runGit(['checkout', '--quiet', '--detach', record.base_commit], repoDir);
      if (!checkout.ok) return fail(`checkout failed: git checkout: ${checkout.message}`);

      const execution = await agent(task, { cwd: repoDir });
      if (!execution.result.ok) {
        const reason = `agent: ${execution.result.reason}`;
        const result: EvalResult = {
          ...execution.result,
          taskId: task.id,
          ok: false,
          reason,
          durationMs: Date.now() - started,
        };
        if (execution.trajectory !== undefined) {
          execution.trajectory.ok = false;
          execution.trajectory.reason = reason;
        }
        return execution.trajectory === undefined
          ? { result }
          : { result, trajectory: execution.trajectory };
      }

      // Capture the agent's work as a patch, then rebuild the tree the way the
      // official harness does: clean base + model patch + test_patch.
      await runGit(['add', '-A'], repoDir);
      // Diff against base_commit, not HEAD: an agent that committed its work
      // would otherwise produce an empty patch and lose it on the reset.
      const diff = await runGit(['diff', '--cached', '--binary', record.base_commit], repoDir);
      const modelPatch = diff.ok ? diff.stdout : '';
      const patchBytes = Buffer.byteLength(modelPatch, 'utf8');

      const reset = await runGit(['reset', '--hard', '--quiet', record.base_commit], repoDir);
      if (!reset.ok) return fail(`checkout reset failed: ${reset.message}`);
      await runGit(['clean', '-fdxq'], repoDir);

      if (modelPatch.trim().length > 0) {
        const modelPatchPath = join(sandbox.dir, 'model.patch');
        await writeFile(modelPatchPath, modelPatch, 'utf8');
        const appliedModel = await runGit(['apply', '--whitespace=nowarn', modelPatchPath], repoDir);
        if (!appliedModel.ok) return fail(`model patch failed to apply: ${appliedModel.message}`);
      }

      if (record.test_patch.trim().length > 0) {
        for (const path of testPatchPaths(record.test_patch)) {
          const restored = await runGit(['checkout', record.base_commit, '--', path], repoDir);
          if (!restored.ok) {
            await runGit(['rm', '-f', '--ignore-unmatch', '--quiet', '--', path], repoDir);
            const target = resolve(repoDir, path);
            if (target.startsWith(repoDir + sep)) {
              await rm(target, { recursive: true, force: true });
            }
          }
        }
        const patchPath = join(sandbox.dir, 'test.patch');
        await writeFile(patchPath, record.test_patch, 'utf8');
        const applied = await runGit(['apply', '--whitespace=nowarn', patchPath], repoDir);
        if (!applied.ok) return fail(`test patch failed to apply: ${applied.message}`);
      }

      const command = renderTestCommand(template, record);
      const verdict = await verifyCommand(
        repoDir,
        command,
        opts.testTimeoutMs !== undefined ? { timeoutMs: opts.testTimeoutMs } : undefined,
      );
      const ok = verdict.ok;
      const reason = `agent: ${execution.result.reason}; tests: ${verdict.reason}; model patch: ${patchBytes} bytes`;
      const result: EvalResult = {
        ...execution.result,
        taskId: task.id,
        ok,
        reason,
        durationMs: Date.now() - started,
      };
      if (execution.trajectory !== undefined) {
        execution.trajectory.ok = ok;
        execution.trajectory.reason = reason;
      }
      return execution.trajectory === undefined
        ? { result }
        : { result, trajectory: execution.trajectory };
    } finally {
      await sandbox.cleanup();
    }
  };
}
