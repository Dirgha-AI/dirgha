// Licensed under the Apache License, Version 2.0.

/**
 * Sequential eval suite runner.
 *
 * Tasks run one at a time, in input order, so a run is deterministic and its
 * usage is attributable. The executor owns the actual model/tool work; the
 * runner turns its outcome into an {@link EvalResult}, collects one optional
 * {@link TrajectoryRecord} per task, enforces the optional {@link EvalBudget},
 * honours an abort signal between tasks, and derives the aggregate
 * {@link EvalReport}.
 *
 * An executor failure is data, not a crash: a throw or rejection becomes a
 * failed result with `reason: 'executor error: <message>'`.
 */

import { BudgetTracker, type EvalBudget } from './budget.js';
import type { TrajectoryRecord } from './trajectory.js';
import type { EvalReport, EvalResult, EvalTask } from './types.js';

export interface TaskExecution {
  result: EvalResult;
  trajectory?: TrajectoryRecord;
}

export type TaskExecutor = (task: EvalTask) => Promise<TaskExecution>;

export interface RunEvalOptions {
  suiteName: string;
  model: string;
  tasks: EvalTask[];
  execute: TaskExecutor;
  budget?: EvalBudget;
  onProgress?: (done: number, total: number, result: EvalResult) => void;
  signal?: AbortSignal;
}

export interface RunEvalOutcome {
  report: EvalReport;
  trajectories: TrajectoryRecord[];
  stoppedReason: 'completed' | 'budget' | 'aborted';
}

export async function runEvalSuite(opts: RunEvalOptions): Promise<RunEvalOutcome> {
  const runAt = new Date().toISOString();
  const budget = new BudgetTracker(opts.budget);
  const results: EvalResult[] = [];
  const trajectories: TrajectoryRecord[] = [];
  let stoppedReason: RunEvalOutcome['stoppedReason'] = 'completed';

  for (const task of opts.tasks) {
    if (opts.signal?.aborted) {
      stoppedReason = 'aborted';
      break;
    }
    if (budget.isExhausted) {
      stoppedReason = 'budget';
      break;
    }

    const execution = await executeTask(task, opts.execute);
    const { result } = execution;
    results.push(result);
    if (execution.trajectory !== undefined) trajectories.push(execution.trajectory);
    if (result.usage !== undefined) budget.addUsage(result.usage);
    budget.addWallMs(result.durationMs);
    opts.onProgress?.(results.length, opts.tasks.length, result);

    // Checked after every result, including the last one, so a run that
    // exhausts its budget reports `budget` rather than `completed`.
    if (budget.isExhausted) {
      stoppedReason = 'budget';
      break;
    }
  }

  const passed = results.filter((result) => result.ok).length;
  const report: EvalReport = {
    suite: opts.suiteName,
    model: opts.model,
    runAt,
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: results.reduce((sum, result) => sum + result.durationMs, 0),
    results,
  };
  return { report, trajectories, stoppedReason };
}

async function executeTask(task: EvalTask, execute: TaskExecutor): Promise<TaskExecution> {
  const startedAt = Date.now();
  try {
    return await execute(task);
  } catch (error) {
    return {
      result: {
        taskId: task.id,
        ok: false,
        reason: `executor error: ${errorMessage(error)}`,
        durationMs: Date.now() - startedAt,
      },
    };
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}
