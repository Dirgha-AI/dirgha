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
 * failed result with `reason: 'executor error: <message>'`. When
 * {@link RunEvalOptions.taskTimeoutMs} is set, a task that exceeds it becomes
 * a failed result with `reason: 'task timeout after <n>ms'` and the suite
 * moves on. The executor promise is not cancelled (JavaScript cannot cancel
 * it); its eventual result, usage and trajectory are discarded.
 */

import { BudgetTracker, type EvalBudget } from './budget.js';
import type { TrajectoryRecord } from './trajectory.js';
import type { EvalReport, EvalResult, EvalTask } from './types.js';

export interface TaskExecution {
  result: EvalResult;
  trajectory?: TrajectoryRecord;
}

/**
 * Per-task context the runner hands to the executor. `cwd` is the working
 * directory the runner prepared for the task (for example the sandbox a
 * terminal-bench task runs in); an executor that can honour it runs the agent
 * there instead of its own default directory.
 */
export interface TaskContext {
  cwd?: string;
}

export type TaskExecutor = (task: EvalTask, context?: TaskContext) => Promise<TaskExecution>;

export interface RunEvalOptions {
  suiteName: string;
  model: string;
  tasks: EvalTask[];
  execute: TaskExecutor;
  budget?: EvalBudget;
  onProgress?: (done: number, total: number, result: EvalResult) => void;
  signal?: AbortSignal;
  /**
   * Optional per-task wall-clock limit in milliseconds. A task that runs
   * longer resolves to a failed result (`task timeout after <n>ms`) and the
   * suite continues with the next task. The executor promise is not
   * cancelled, so its eventual outcome, usage and trajectory are discarded.
   * Only finite, positive values enable the limit; anything else means
   * "no timeout".
   */
  taskTimeoutMs?: number;
  /** Injectable clock for report timestamps and timeout accounting. */
  now?: () => number;
}

export interface RunEvalOutcome {
  report: EvalReport;
  trajectories: TrajectoryRecord[];
  stoppedReason: 'completed' | 'budget' | 'aborted';
}

export async function runEvalSuite(opts: RunEvalOptions): Promise<RunEvalOutcome> {
  const now = opts.now ?? Date.now;
  const runAt = new Date(now()).toISOString();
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

    const execution = await executeTask(task, opts.execute, opts.taskTimeoutMs, now);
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

const TASK_TIMEOUT = Symbol('task-timeout');

async function executeTask(
  task: EvalTask,
  execute: TaskExecutor,
  taskTimeoutMs: number | undefined,
  now: () => number,
): Promise<TaskExecution> {
  const startedAt = now();
  const pending = Promise.resolve().then(() => execute(task));
  const timeoutMs = timeoutLimit(taskTimeoutMs);

  if (timeoutMs === undefined) {
    try {
      return await pending;
    } catch (error) {
      return failedExecution(task.id, startedAt, `executor error: ${errorMessage(error)}`, now);
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<typeof TASK_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TASK_TIMEOUT), timeoutMs);
    });
    const outcome = await Promise.race([pending, timeout]);
    if (outcome === TASK_TIMEOUT) {
      // The executor is deliberately not cancelled: a running promise cannot
      // be stopped. Attach a handler so a late rejection is not reported as
      // unhandled, and drop the eventual result.
      void pending.catch(() => {});
      return failedExecution(task.id, startedAt, `task timeout after ${timeoutMs}ms`, now);
    }
    return outcome;
  } catch (error) {
    return failedExecution(task.id, startedAt, `executor error: ${errorMessage(error)}`, now);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A limit is enabled only by a finite, positive number; anything else is "no timeout". */
function timeoutLimit(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function failedExecution(
  taskId: string,
  startedAt: number,
  reason: string,
  now: () => number,
): TaskExecution {
  return {
    result: {
      taskId,
      ok: false,
      reason,
      durationMs: now() - startedAt,
    },
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}
