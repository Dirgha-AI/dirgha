/**
 * Internal regression suite runner.
 *
 * The regression track is a thin layer over {@link runEvalSuite}: each task
 * runs the agent loop in its own sandbox directory, and success criteria come
 * from `EvalTask.expectedArtifact`, checked with the shared verifier.
 * Suites ship as JSON under datasets/.
 */

import { readFileSync } from 'node:fs';
import { ProviderRegistry } from '../providers/index.js';
import { createAgentLoopExecutor } from './executors/agent-loop.js';
import { runEvalSuite, type TaskExecutor } from './runner.js';
import { createSandbox } from './sandbox.js';
import type { EvalReport, EvalResult, EvalTask } from './types.js';
import { verifyArtifact, type ArtifactCheck, type VerifyResult } from './verifier.js';

export interface RegressionOptions {
  model: string;
  suiteName?: string;
  providers?: ProviderRegistry;
}

export async function runRegressionSuite(tasks: EvalTask[], opts: RegressionOptions): Promise<EvalReport> {
  const outcome = await runEvalSuite({
    suiteName: opts.suiteName ?? 'regression',
    model: opts.model,
    tasks,
    execute: createRegressionExecutor(opts),
  });
  return outcome.report;
}

/**
 * Per-task executor: run the agent loop in a fresh sandbox, verify the
 * expected artifact in the same directory, then always clean the sandbox up.
 */
function createRegressionExecutor(opts: RegressionOptions): TaskExecutor {
  const providers = opts.providers ?? new ProviderRegistry();
  return async (task) => {
    const sandbox = await createSandbox();
    const started = Date.now();
    try {
      const execution = await createAgentLoopExecutor({
        model: opts.model,
        cwd: sandbox.dir,
        providers,
      })(task);
      const check = await checkArtifact(sandbox.dir, task);
      const ok = execution.result.ok && check.ok;
      const reason = execution.result.ok ? check.reason : execution.result.reason;
      const result: EvalResult = {
        ...execution.result,
        ok,
        reason,
        durationMs: Date.now() - started,
      };
      if (execution.trajectory !== undefined) {
        execution.trajectory.ok = ok;
        execution.trajectory.reason = reason;
      }
      return { result, trajectory: execution.trajectory };
    } finally {
      await sandbox.cleanup();
    }
  };
}

async function checkArtifact(cwd: string, task: EvalTask): Promise<VerifyResult> {
  const expected = task.expectedArtifact;
  if (!expected) return { ok: true, reason: 'no artifact check required' };
  const check: ArtifactCheck = { path: expected.path };
  if (expected.containsAnyOf !== undefined) check.containsAnyOf = expected.containsAnyOf;
  if (expected.excludes !== undefined) check.excludes = expected.excludes;
  return verifyArtifact(cwd, check);
}

export function loadTasksFromJson(path: string): EvalTask[] {
  const text = readFileSync(path, 'utf8');
  return JSON.parse(text) as EvalTask[];
}
