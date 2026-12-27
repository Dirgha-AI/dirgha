// Licensed under the Apache License, Version 2.0.

/**
 * SWE-bench Lite/full task loader and runner.
 *
 * SWE-bench ships as JSONL: one record per instance with a repository, a base
 * commit, a problem statement and the tests that must flip from fail to pass
 * (plus the tests that must keep passing). This module validates those
 * records, turns them into {@link EvalTask}s and runs them through the
 * sequential eval suite runner.
 *
 * It is deliberately offline: no repository is cloned and no test command is
 * executed here. The executor supplied by the caller owns the sandbox, the
 * checkout and the test run; without one `runSweBench` refuses to run instead
 * of fabricating an empty report.
 *
 * `FAIL_TO_PASS` and `PASS_TO_PASS` are JSON-encoded strings in the published
 * dataset and arrays in hand-written fixtures; both are accepted and
 * normalized to arrays.
 */

import { readFile } from 'node:fs/promises';
import type { EvalBudget } from './budget.js';
import { runEvalSuite, type RunEvalOutcome, type TaskExecutor } from './runner.js';
import type { EvalReport, EvalResult, EvalTask } from './types.js';

export interface SweBenchRecord {
  instance_id: string;
  repo: string;
  base_commit: string;
  problem_statement: string;
  patch?: string;
  test_patch: string;
  FAIL_TO_PASS: string[] | string;
  PASS_TO_PASS: string[] | string;
}

export interface SweBenchConfig {
  datasetPath: string;
  model: string;
  suite: 'lite' | 'verified' | 'full';
  taskFilter?: (taskId: string) => boolean;
  /** Required at runtime: the executor owns checkout, patch and test execution. */
  execute?: TaskExecutor;
  budget?: EvalBudget;
  onProgress?: (done: number, total: number, result: EvalResult) => void;
  taskTimeoutMs?: number;
  /** Called with the run's stop reason (completed, budget or aborted). */
  onStop?: (reason: RunEvalOutcome['stoppedReason']) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readString(raw: Record<string, unknown>, field: string, nonEmpty: boolean): string {
  const value = raw[field];
  if (typeof value !== 'string') throw new Error(`${field}: expected a string`);
  if (nonEmpty && value.trim().length === 0) {
    throw new Error(`${field}: expected a non-empty string`);
  }
  return value;
}

/**
 * Accept the two on-disk encodings of a test list: a JSON-encoded array
 * string (`'["tests/test_a.py::test_b"]'`) or an actual array. The result is
 * always a fresh `string[]`, so callers never have to re-parse.
 */
function parseTestList(value: unknown, field: string): string[] {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`${field}: expected a JSON array or an array of strings`);
    }
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${field}: expected a JSON array or an array of strings`);
  }
  return parsed.map((entry, index) => {
    if (typeof entry !== 'string') throw new Error(`${field}[${index}]: expected a string`);
    return entry;
  });
}

/**
 * Validate one raw JSONL record and build a fresh object (unknown fields are
 * dropped). `FAIL_TO_PASS`/`PASS_TO_PASS` are normalized to `string[]`.
 */
export function parseSweBenchRecord(raw: unknown): SweBenchRecord {
  if (!isRecord(raw)) throw new Error('swe-bench record: expected an object');
  const record: SweBenchRecord = {
    instance_id: readString(raw, 'instance_id', true),
    repo: readString(raw, 'repo', true),
    base_commit: readString(raw, 'base_commit', true),
    problem_statement: readString(raw, 'problem_statement', true),
    test_patch: readString(raw, 'test_patch', false),
    FAIL_TO_PASS: parseTestList(raw.FAIL_TO_PASS, 'FAIL_TO_PASS'),
    PASS_TO_PASS: parseTestList(raw.PASS_TO_PASS, 'PASS_TO_PASS'),
  };
  if (raw.patch !== undefined) {
    if (typeof raw.patch !== 'string') throw new Error('patch: expected a string');
    record.patch = raw.patch;
  }
  return record;
}

function toEvalTask(record: SweBenchRecord): EvalTask {
  return {
    id: record.instance_id,
    prompt: [
      `Repository: ${record.repo}`,
      `Base commit: ${record.base_commit}`,
      '',
      'Problem statement:',
      record.problem_statement,
    ].join('\n'),
  };
}

/**
 * Load a SWE-bench JSONL file into validated records. Blank lines are
 * skipped; malformed JSON or a malformed record rejects with the dataset path
 * and 1-based line number.
 */
export async function loadSweBenchRecords(
  datasetPath: string,
  opts: { taskFilter?: (id: string) => boolean } = {},
): Promise<SweBenchRecord[]> {
  const text = await readFile(datasetPath, 'utf8');
  const lines = text.split(/\r?\n/);
  const records: SweBenchRecord[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().length === 0) continue;
    const lineNumber = index + 1;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      throw new Error(`${datasetPath}:${lineNumber}: invalid JSON (${errorMessage(error)})`);
    }
    let record: SweBenchRecord;
    try {
      record = parseSweBenchRecord(raw);
    } catch (error) {
      throw new Error(`${datasetPath}:${lineNumber}: ${errorMessage(error)}`);
    }
    if (opts.taskFilter !== undefined && !opts.taskFilter(record.instance_id)) continue;
    records.push(record);
  }
  return records;
}

/**
 * Load a SWE-bench JSONL file as eval tasks. Blank lines are skipped;
 * malformed JSON or a malformed record rejects with the dataset path and
 * 1-based line number.
 */
export async function loadSweBenchTasks(
  datasetPath: string,
  opts: { taskFilter?: (id: string) => boolean } = {},
): Promise<EvalTask[]> {
  const records = await loadSweBenchRecords(datasetPath, opts);
  return records.map(toEvalTask);
}

/**
 * Run the SWE-bench track through {@link runEvalSuite}. Rejects when no
 * executor is supplied: an empty report would look like a passing run.
 */
export async function runSweBench(config: SweBenchConfig): Promise<EvalReport> {
  if (config.execute === undefined) {
    throw new Error(
      'runSweBench requires an executor: pass `execute` (a TaskExecutor) in SweBenchConfig; refusing to return an empty report',
    );
  }
  const tasks = await loadSweBenchTasks(config.datasetPath, { taskFilter: config.taskFilter });
  const outcome = await runEvalSuite({
    suiteName: `swe-bench-${config.suite}`,
    model: config.model,
    tasks,
    execute: config.execute,
    ...(config.budget !== undefined ? { budget: config.budget } : {}),
    ...(config.onProgress !== undefined ? { onProgress: config.onProgress } : {}),
    ...(config.taskTimeoutMs !== undefined ? { taskTimeoutMs: config.taskTimeoutMs } : {}),
  });
  config.onStop?.(outcome.stoppedReason);
  return outcome.report;
}
