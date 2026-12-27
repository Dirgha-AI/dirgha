// Licensed under the Apache License, Version 2.0.

/**
 * Benchmark runner: wires the SWE-bench and Terminal-Bench tracks to an
 * injected executor and produces a self-describing report.
 *
 * `runBench` loads the dataset, applies the optional task limit, runs the
 * track through `runSweBench` or `runTerminalBench` and wraps the resulting
 * `EvalReport` with the dataset digest (sha256, bytes, task count), pass@1,
 * cost, tokens, a reproducibility fingerprint and the honesty notes that say
 * what the number does and does not mean. The result is still an `EvalReport`
 * (`suite`, `results`, totals), so `dirgha eval report` and `dirgha eval gate`
 * consume it unchanged.
 *
 * `planBench` is the dry run: it validates the dataset, computes the digest
 * and lists the selected task ids without creating a sandbox, importing the
 * agent-loop executor or calling a model.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { EvalBudget } from './budget.js';
import { collectFingerprint, fingerprintKey, type EvalFingerprint } from './fingerprint.js';
import type { TaskExecutor } from './runner.js';
import { loadSweBenchTasks, runSweBench } from './swe-bench.js';
import { loadTerminalBenchTasks, runTerminalBench } from './terminal-bench.js';
import type { EvalReport, EvalResult, EvalTask } from './types.js';

export const BENCH_SUITES = ['swe-bench-lite', 'swe-bench-verified', 'terminal-bench'] as const;
export type BenchSuiteId = (typeof BENCH_SUITES)[number];

export function parseBenchSuite(value: string): BenchSuiteId {
  if ((BENCH_SUITES as readonly string[]).includes(value)) return value as BenchSuiteId;
  throw new Error(`unknown bench suite: ${value} (expected ${BENCH_SUITES.join(', ')})`);
}

export interface DatasetDigest {
  sha256: string;
  bytes: number;
  tasks: number;
}

/** sha256 over the raw dataset bytes, its size, and the number of non-empty lines. */
export async function digestDataset(datasetPath: string): Promise<DatasetDigest> {
  const bytes = await readFile(datasetPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const tasks = bytes
    .toString('utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0).length;
  return { sha256, bytes: bytes.length, tasks };
}

export interface BenchDatasetInfo extends DatasetDigest {
  path: string;
}

export interface BenchMeta {
  suite: BenchSuiteId;
  dataset: BenchDatasetInfo;
  /** passed / total for a single attempt per task; 0 for an empty run. */
  passAt1: number;
  passAt1Percent: number;
  costUsd: number;
  tokens: { input: number; output: number };
  fingerprint: EvalFingerprint;
  /** Short stable key over the reproducibility fields (16 hex chars). */
  fingerprintHash: string;
  honesty: string[];
}

export interface BenchReport extends EvalReport {
  schemaVersion: 1;
  bench: BenchMeta;
}

export interface BenchOptions {
  suite: BenchSuiteId;
  datasetPath: string;
  model: string;
  limit?: number;
  execute: TaskExecutor;
  budget?: EvalBudget;
  sandboxParent?: string;
  taskTimeoutMs?: number;
  onProgress?: (done: number, total: number, result: EvalResult) => void;
  /** Directory whose git state goes into the fingerprint. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Injectable git state for the fingerprint; defaults to reading `cwd`. */
  git?: { sha: string; dirty: boolean };
}

export interface BenchPlan {
  schemaVersion: 1;
  dryRun: true;
  suite: BenchSuiteId;
  model: string;
  dataset: BenchDatasetInfo;
  limit?: number;
  selectedTasks: number;
  /** First ten selected task ids, in dataset order. */
  taskIds: string[];
  executor: 'agent-loop';
  honesty: string[];
}

/** What the number means, and what it does not: attached to every plan and report. */
export function benchHonestyNotes(suite: BenchSuiteId): string[] {
  const notes = [
    'Single attempt per task: pass@1 = passed / total, with no retries and no best-of-n.',
    'Cost is the sum of provider-reported usage; a provider that reports no price contributes 0.',
    'This report describes one local run against the dataset supplied on the command line; it is not a leaderboard submission.',
  ];
  if (suite === 'terminal-bench') {
    notes.push(
      "Each task runs in a fresh sandbox: setup command, agent loop, then the record's test command; the test command decides pass.",
    );
  } else {
    notes.push(
      "Each task clones the record's repository at base_commit, runs the agent loop in the checkout, applies the record's test_patch and runs the configured test command over FAIL_TO_PASS and PASS_TO_PASS; the test command decides pass.",
    );
  }
  return notes;
}

async function loadBenchTasks(suite: BenchSuiteId, datasetPath: string): Promise<EvalTask[]> {
  return suite === 'terminal-bench'
    ? loadTerminalBenchTasks(datasetPath)
    : loadSweBenchTasks(datasetPath);
}

function selectTasks(tasks: EvalTask[], limit: number | undefined): EvalTask[] {
  if (limit === undefined) return tasks;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`limit must be a positive integer, got ${limit}`);
  }
  return tasks.slice(0, limit);
}

export async function planBench(opts: {
  suite: BenchSuiteId;
  datasetPath: string;
  model: string;
  limit?: number;
}): Promise<BenchPlan> {
  const digest = await digestDataset(opts.datasetPath);
  const tasks = selectTasks(await loadBenchTasks(opts.suite, opts.datasetPath), opts.limit);
  if (tasks.length === 0) throw new Error(`${opts.datasetPath}: dataset contains no tasks`);
  const plan: BenchPlan = {
    schemaVersion: 1,
    dryRun: true,
    suite: opts.suite,
    model: opts.model,
    dataset: { path: opts.datasetPath, ...digest },
    selectedTasks: tasks.length,
    taskIds: tasks.slice(0, 10).map((task) => task.id),
    executor: 'agent-loop',
    honesty: benchHonestyNotes(opts.suite),
  };
  if (opts.limit !== undefined) plan.limit = opts.limit;
  return plan;
}

export async function runBench(opts: BenchOptions): Promise<BenchReport> {
  const digest = await digestDataset(opts.datasetPath);
  const tasks = selectTasks(await loadBenchTasks(opts.suite, opts.datasetPath), opts.limit);
  if (tasks.length === 0) throw new Error(`${opts.datasetPath}: dataset contains no tasks`);
  const allowed = new Set(tasks.map((task) => task.id));
  const taskFilter = (id: string): boolean => allowed.has(id);
  const shared = {
    datasetPath: opts.datasetPath,
    model: opts.model,
    taskFilter,
    execute: opts.execute,
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
    ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}),
    ...(opts.taskTimeoutMs !== undefined ? { taskTimeoutMs: opts.taskTimeoutMs } : {}),
  };
  const report =
    opts.suite === 'terminal-bench'
      ? await runTerminalBench({
          ...shared,
          ...(opts.sandboxParent !== undefined ? { sandboxParent: opts.sandboxParent } : {}),
        })
      : await runSweBench({ ...shared, suite: opts.suite === 'swe-bench-lite' ? 'lite' : 'verified' });

  const passAt1 = report.total === 0 ? 0 : report.passed / report.total;
  let costUsd = 0;
  let input = 0;
  let output = 0;
  for (const result of report.results) {
    if (result.usage === undefined) continue;
    costUsd += result.usage.costUsd;
    input += result.usage.inputTokens;
    output += result.usage.outputTokens;
  }
  const fingerprint = await collectFingerprint({
    cwd: opts.cwd ?? process.cwd(),
    model: opts.model,
    suite: { suite: opts.suite, datasetSha256: digest.sha256, tasks: tasks.map((task) => task.id) },
    datasetHash: digest.sha256,
    ...(opts.git !== undefined ? { git: opts.git } : {}),
  });

  return {
    ...report,
    schemaVersion: 1,
    bench: {
      suite: opts.suite,
      dataset: { path: opts.datasetPath, ...digest },
      passAt1,
      passAt1Percent: Math.round(passAt1 * 10000) / 100,
      costUsd,
      tokens: { input, output },
      fingerprint,
      fingerprintHash: fingerprintKey(fingerprint),
      honesty: benchHonestyNotes(opts.suite),
    },
  };
}

export function renderBenchSummary(value: BenchReport | BenchPlan): string {
  if ('dryRun' in value) {
    const lines = [
      'bench plan (dry run)',
      `suite: ${value.suite}`,
      `model: ${value.model}`,
      `dataset: ${value.dataset.path} (sha256 ${value.dataset.sha256}, ${value.dataset.bytes} bytes, ${value.dataset.tasks} tasks)`,
      `selected: ${value.selectedTasks} task(s)${value.limit !== undefined ? ` (limit ${value.limit})` : ''}`,
      `tasks: ${value.taskIds.join(', ')}${value.selectedTasks > value.taskIds.length ? ', ...' : ''}`,
      'executor: agent-loop (not started in a dry run)',
      'notes:',
      ...value.honesty.map((note) => `  - ${note}`),
    ];
    return lines.join('\n');
  }
  const bench = value.bench;
  const lines = [
    `bench report: ${bench.suite}`,
    `model: ${value.model}`,
    `dataset: ${bench.dataset.path} (sha256 ${bench.dataset.sha256}, ${bench.dataset.bytes} bytes, ${bench.dataset.tasks} tasks)`,
    `pass@1: ${value.passed}/${value.total} (${bench.passAt1Percent.toFixed(2)}%)`,
    `cost: $${bench.costUsd.toFixed(4)}`,
    `tokens: ${bench.tokens.input} in / ${bench.tokens.output} out`,
    `duration: ${value.durationMs} ms`,
    `fingerprint: ${bench.fingerprintHash}`,
    'notes:',
    ...bench.honesty.map((note) => `  - ${note}`),
  ];
  return lines.join('\n');
}
