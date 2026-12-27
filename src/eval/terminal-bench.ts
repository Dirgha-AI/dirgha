// Licensed under the Apache License, Version 2.0.

/**
 * Terminal-Bench track: JSONL terminal tasks executed in throwaway sandboxes.
 *
 * A record is one terminal task: an instruction for the agent, an optional
 * setup command that prepares the sandbox, and a test command that decides
 * whether the task passed. `runTerminalBench` gives every task its own
 * sandbox, runs setup, hands the task to the injected executor, then runs the
 * test command inside the same sandbox and appends its verdict to the result
 * reason. The sandbox is removed afterwards, even when a step throws.
 *
 * The track is offline-testable by construction: the executor is injected and
 * the only processes started are the record's own shell commands. Without an
 * executor the run refuses to start instead of returning an empty report.
 */

import { readFile } from 'node:fs/promises';
import type { EvalBudget } from './budget.js';
import { runEvalSuite, type RunEvalOutcome, type TaskExecutor } from './runner.js';
import { createSandbox } from './sandbox.js';
import { verifyCommand } from './verifier.js';
import type { EvalReport, EvalResult, EvalTask } from './types.js';

export interface TerminalBenchRecord {
  task_id: string;
  instruction: string;
  test_command: string;
  setup_command?: string;
  timeout_ms?: number;
  tags?: string[];
}

export interface TerminalBenchConfig {
  datasetPath: string;
  model: string;
  taskFilter?: (taskId: string) => boolean;
  execute?: TaskExecutor;
  sandboxParent?: string;
  budget?: EvalBudget;
  onProgress?: (done: number, total: number, result: EvalResult) => void;
  taskTimeoutMs?: number;
  /** Called with the run's stop reason (completed, budget or aborted). */
  onStop?: (reason: RunEvalOutcome['stoppedReason']) => void;
}

const EXECUTOR_REQUIRED =
  'terminal-bench: an executor is required; pass `execute` in TerminalBenchConfig (no model is called without one)';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`terminal-bench record.${field}: expected a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, field);
}

function optionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`terminal-bench record.${field}: expected a positive integer`);
  }
  return value;
}

function optionalTags(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error('terminal-bench record.tags: expected an array of strings');
  }
  return value.map((tag, index) => requireString(tag, `tags[${index}]`));
}

export function parseTerminalBenchRecord(raw: unknown): TerminalBenchRecord {
  if (!isRecord(raw)) {
    throw new Error('terminal-bench record: expected an object');
  }
  const record: TerminalBenchRecord = {
    task_id: requireString(raw.task_id, 'task_id'),
    instruction: requireString(raw.instruction, 'instruction'),
    test_command: requireString(raw.test_command, 'test_command'),
  };
  const setupCommand = optionalString(raw.setup_command, 'setup_command');
  if (setupCommand !== undefined) record.setup_command = setupCommand;
  const timeoutMs = optionalPositiveInteger(raw.timeout_ms, 'timeout_ms');
  if (timeoutMs !== undefined) record.timeout_ms = timeoutMs;
  const tags = optionalTags(raw.tags);
  if (tags !== undefined) record.tags = tags;
  return record;
}

async function loadTerminalBenchRecords(datasetPath: string): Promise<TerminalBenchRecord[]> {
  const text = await readFile(datasetPath, 'utf8');
  const records: TerminalBenchRecord[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().length === 0) continue;
    const lineNumber = index + 1;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${datasetPath}:${lineNumber}: invalid JSON (${message})`);
    }
    try {
      records.push(parseTerminalBenchRecord(raw));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${datasetPath}:${lineNumber}: ${message}`);
    }
  }
  return records;
}

function toEvalTask(record: TerminalBenchRecord): EvalTask {
  const task: EvalTask = { id: record.task_id, prompt: record.instruction };
  if (record.timeout_ms !== undefined) task.timeoutMs = record.timeout_ms;
  return task;
}

export async function loadTerminalBenchTasks(datasetPath: string): Promise<EvalTask[]> {
  const records = await loadTerminalBenchRecords(datasetPath);
  return records.map(toEvalTask);
}

function appendReason(reason: string, addition: string): string {
  return reason.trim().length === 0 ? addition : `${reason}; ${addition}`;
}

export async function runTerminalBench(config: TerminalBenchConfig): Promise<EvalReport> {
  const execute = config.execute;
  if (execute === undefined) {
    throw new Error(EXECUTOR_REQUIRED);
  }

  const records = await loadTerminalBenchRecords(config.datasetPath);
  const recordsByTask = new Map(records.map(record => [record.task_id, record] as const));
  const tasks = records
    .filter(record => config.taskFilter?.(record.task_id) ?? true)
    .map(toEvalTask);

  const sandboxedExecutor: TaskExecutor = async (task) => {
    const record = recordsByTask.get(task.id);
    if (record === undefined) {
      throw new Error(`terminal-bench: no record for task ${task.id}`);
    }
    const sandbox = await createSandbox({ parent: config.sandboxParent });
    const startedAt = Date.now();
    const commandOptions =
      record.timeout_ms === undefined ? undefined : { timeoutMs: record.timeout_ms };
    try {
      if (record.setup_command !== undefined) {
        const setup = await verifyCommand(sandbox.dir, record.setup_command, commandOptions);
        if (!setup.ok) {
          return {
            result: {
              taskId: task.id,
              ok: false,
              reason: `setup command: ${setup.reason}`,
              durationMs: Date.now() - startedAt,
            },
          };
        }
      }

      const execution = await execute(task, { cwd: sandbox.dir });
      const verdict = await verifyCommand(sandbox.dir, record.test_command, commandOptions);
      const result = {
        ...execution.result,
        ok: execution.result.ok && verdict.ok,
        reason: appendReason(execution.result.reason, `test command: ${verdict.reason}`),
      };
      return execution.trajectory === undefined
        ? { result }
        : { result, trajectory: execution.trajectory };
    } finally {
      await sandbox.cleanup();
    }
  };

  const outcome = await runEvalSuite({
    suiteName: 'terminal-bench',
    model: config.model,
    tasks,
    execute: sandboxedExecutor,
    ...(config.budget !== undefined ? { budget: config.budget } : {}),
    ...(config.onProgress !== undefined ? { onProgress: config.onProgress } : {}),
    ...(config.taskTimeoutMs !== undefined ? { taskTimeoutMs: config.taskTimeoutMs } : {}),
  });
  config.onStop?.(outcome.stoppedReason);
  return outcome.report;
}
