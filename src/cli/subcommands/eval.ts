// Licensed under the Apache License, Version 2.0.

/**
 * `dirgha eval` - run, gate, render and replay the eval harness.
 *
 * Commands:
 *   run     execute a suite through the agent-loop executor and persist the
 *           report and trajectories
 *   gate    compare a baseline and a candidate report with a gate policy
 *   report  render a stored report as Markdown (or print its JSON)
 *   replay  rebuild a report from stored trajectories without a model
 *   bench   run a benchmark dataset (SWE-bench Lite/Verified, Terminal-Bench)
 *           through the agent loop and write a report with the dataset
 *           digest, pass@1, cost, tokens and fingerprint; --dry-run validates
 *           the dataset and prints the plan without starting a task
 *
 * Import weight: the pure commands (`gate`, `report`, `replay`) must never
 * pull in the kernel, providers or tools. The agent-loop executor is the one
 * heavy dependency and it is imported lazily inside `run` and `bench` only.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { stderr, stdout } from 'node:process';
import {
  parseBenchSuite,
  planBench,
  renderBenchSummary,
  runBench,
  validateBenchDataset,
  type BenchSuiteId,
} from '../../eval/bench.js';
import { evaluateGate, type GateDecision, type GatePolicy } from '../../eval/gate.js';
import { GATE_PRESETS, resolveGatePreset } from '../../eval/policy-presets.js';
import { redactText, redactValue } from '../../eval/redact.js';
import { replayTrajectories } from '../../eval/replay.js';
import {
  renderMarkdown,
  renderSummary,
  writeReport,
  type ReportExtras,
} from '../../eval/reporter.js';
import { runEvalSuite, type TaskExecution, type TaskExecutor } from '../../eval/runner.js';
import { loadSweBenchRecords } from '../../eval/swe-bench.js';
import { createSandbox } from '../../eval/sandbox.js';
import { loadEvalSuite, toEvalTasks } from '../../eval/suite.js';
import { writeTrajectoriesJsonl } from '../../eval/trajectory-io.js';
import type { EvalReport, EvalTask } from '../../eval/types.js';
import { verifyArtifact, verifyCommand } from '../../eval/verifier.js';
import { parseFlags, type ParsedFlags } from '../flags.js';
import type { Subcommand, SubcommandCtx } from './index.js';

const HELP = `Usage: dirgha eval <command> [options]

Commands:
  run <suite.json> [--model M] [--out report.json] [--trajectories dir]
                   [--budget-usd N] [--gate smoke|release|rsi]
      Run an eval suite through the agent loop, write the report and the
      trajectories, and apply a gate policy to the result when asked.
  gate <baseline-report.json> <candidate-report.json> [--preset smoke|release|rsi]
      Compare two reports and exit non-zero when the gate fails.
  report <report.json> [--json]
      Render a stored report as Markdown (or print its JSON).
  replay <trajectories.jsonl> [--json]
      Rebuild a report from stored trajectories without calling a model.
  fixtures <fixture.json...> [--json] [--out report.json]
           [--baseline report.json] [--preset smoke|release|rsi]
      Replay recorded run-trace fixtures offline through the agent loop with
      injected clock/RNG, assert deterministic outcomes, and gate the report.
  bench --suite <swe-bench-lite|swe-bench-verified|terminal-bench>
        --dataset <tasks.jsonl> [--model M] [--limit N] [--out report.json]
        [--budget-usd N] [--sandbox-parent dir] [--task-timeout-ms N]
        [--test-command CMD] [--repo-cache dir] [--dry-run] [--json]
      Run a benchmark dataset through the agent loop and write a report with
      the dataset digest, pass@1, cost, tokens and fingerprint. --dry-run
      validates the dataset and prints the plan without starting a task.
      SWE-bench tasks clone the record's repository at base_commit, run the
      agent in the checkout, apply test_patch and run --test-command (default
      "python3 -m pytest -q {tests}"); Terminal-Bench tasks run setup, the
      agent and the record's test command in one sandbox.

Options:
  --out <path>          Write the run report here (.json or .md).
  --trajectories <dir>  Write <dir>/trajectories.jsonl for the run.
  --budget-usd <n>      Stop the run once it spends n US dollars.
  --gate <preset>       Gate the run report against an empty baseline.
  --preset <name>       Gate policy for \`gate\` or \`fixtures\`: smoke, release or rsi.
  --baseline <path>     Baseline report for \`fixtures\` gating.
  --suite <name>        Benchmark suite for \`bench\`: swe-bench-lite,
                        swe-bench-verified or terminal-bench.
  --dataset <path>      Benchmark dataset JSONL for \`bench\`.
  --limit <n>           Run only the first n tasks of the dataset.
  --sandbox-parent <d>  Parent directory for \`bench\` sandboxes.
  --task-timeout-ms <n> Per-task wall-clock limit for \`bench\`.
  --test-command <cmd>  SWE-bench test command template; {tests} is replaced
                        with the shell-quoted FAIL_TO_PASS + PASS_TO_PASS ids.
  --repo-cache <dir>    Local SWE-bench clones named <owner>__<name>.
  --dry-run             Validate the dataset and print the plan; run nothing.
  --json                Print machine-readable JSON.
  --help, -h            Show this help.
`;

/** A bad invocation: reported with exit code 2, never as a runtime error. */
class EvalUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalUsageError';
  }
}

function usage(message: string): never {
  throw new EvalUsageError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringFlag(flags: ParsedFlags['flags'], name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') usage(`--${name} requires a value`);
  return value;
}

/** True for `--flag` and `--flag=true`; `--flag=false` is false. */
function flagEnabled(flags: ParsedFlags['flags'], name: string): boolean {
  const value = flags[name];
  return value === true || value === 'true';
}

function positiveIntegerFlag(flags: ParsedFlags['flags'], name: string): number | undefined {
  const raw = stringFlag(flags, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) usage(`--${name} must be a positive integer`);
  return value;
}

function rejectUnknownFlags(flags: ParsedFlags['flags'], allowed: readonly string[]): void {
  for (const name of Object.keys(flags)) {
    if (!allowed.includes(name)) usage(`unknown option: --${name}`);
  }
}

function resolvePreset(name: string): GatePolicy {
  if (!Object.prototype.hasOwnProperty.call(GATE_PRESETS, name)) {
    usage(`unknown gate preset: ${name} (expected smoke, release or rsi)`);
  }
  return resolveGatePreset(name as keyof typeof GATE_PRESETS);
}

interface LoadedReport {
  report: EvalReport;
  extras?: ReportExtras;
}

/**
 * Read a report file. Accepts both the bare `EvalReport` shape and the
 * `{ report, extras }` wrapper `writeReport` emits when extras are present.
 */
async function loadReport(path: string): Promise<LoadedReport> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`${path}: invalid JSON (${error.message})`);
    }
    throw error;
  }
  if (!isRecord(raw)) throw new Error(`${path}: expected an eval report object`);
  if (isRecord(raw.report)) {
    const report = raw.report as unknown as EvalReport;
    assertReportShape(report, path);
    if (isRecord(raw.extras)) {
      return { report, extras: raw.extras as unknown as ReportExtras };
    }
    return { report };
  }
  const report = raw as unknown as EvalReport;
  assertReportShape(report, path);
  return { report };
}

function assertReportShape(report: EvalReport, path: string): void {
  if (typeof report.suite !== 'string' || !Array.isArray(report.results)) {
    throw new Error(`${path}: expected an eval report with a suite name and results`);
  }
}

function emptyReport(suite: string, model: string): EvalReport {
  return {
    suite,
    model,
    runAt: new Date().toISOString(),
    total: 0,
    passed: 0,
    failed: 0,
    durationMs: 0,
    results: [],
  };
}

/** Total reported cost, or undefined when no result carries usage. */
function totalCost(report: EvalReport): number | undefined {
  const costs = report.results.flatMap(result =>
    result.usage === undefined ? [] : [result.usage.costUsd],
  );
  return costs.length === 0 ? undefined : costs.reduce((sum, cost) => sum + cost, 0);
}

function formatDecision(decision: GateDecision): string {
  const lines = [
    `gate: ${decision.pass ? 'PASS' : 'FAIL'}`,
    `lift: ${decision.liftPp}pp`,
  ];
  if (decision.pValue !== undefined) lines.push(`p-value: ${decision.pValue}`);
  lines.push(
    `regressions: ${decision.regressions.length === 0 ? 'none' : decision.regressions.join(', ')}`,
  );
  lines.push(
    `improvements: ${decision.improvements.length === 0 ? 'none' : decision.improvements.join(', ')}`,
  );
  for (const reason of decision.reasons) lines.push(`  - ${reason}`);
  return `${lines.join('\n')}\n`;
}

/** Write report content to stdout after redacting secret-shaped text. */
function writeStdout(text: string): void {
  stdout.write(redactText(text));
}

const TASK_TIMEOUT = Symbol('task-timeout');

/** A limit is enabled only by a finite, positive number; anything else is "no timeout". */
function timeoutLimit(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Run one task with its own timeout. The controller is aborted when the
 * limit fires so the agent loop can stop doing work; the race still settles
 * as a timeout even if the executor ignores the signal.
 */
async function runTaskWithTimeout(
  execute: TaskExecutor,
  task: EvalTask,
  controller: AbortController,
): Promise<TaskExecution | typeof TASK_TIMEOUT> {
  const pending = Promise.resolve().then(() => execute(task));
  const timeoutMs = timeoutLimit(task.timeoutMs);
  if (timeoutMs === undefined) return pending;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<typeof TASK_TIMEOUT>((settle) => {
      timer = setTimeout(() => {
        settle(TASK_TIMEOUT);
        controller.abort();
      }, timeoutMs);
    });
    return await Promise.race([pending, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Merge the suite's own checks into the agent-loop verdict: the expected
 * artifact is verified in the sandbox and the acceptance command runs there.
 * A failed check becomes the result reason; a passing one is recorded so the
 * report shows what was actually checked.
 */
async function verifyExecution(
  execution: TaskExecution,
  dir: string,
  task: EvalTask,
  started: number,
): Promise<TaskExecution> {
  let ok = execution.result.ok;
  let reason = execution.result.reason;

  if (ok && task.expectedArtifact !== undefined) {
    const artifact = await verifyArtifact(dir, task.expectedArtifact);
    ok = artifact.ok;
    reason = artifact.reason;
  }
  if (ok && task.acceptCommand !== undefined) {
    const command = await verifyCommand(dir, task.acceptCommand, { timeoutMs: task.timeoutMs });
    ok = command.ok;
    reason = command.reason;
  }

  const result = { ...execution.result, ok, reason, durationMs: Date.now() - started };
  if (execution.trajectory !== undefined) {
    execution.trajectory.ok = ok;
    execution.trajectory.reason = reason;
  }
  return { result, trajectory: execution.trajectory };
}

/**
 * Per-task executor for `run`: one fresh sandbox per task, the agent loop in
 * that sandbox, then the artifact and acceptance checks. The sandbox is
 * always removed and the per-task `timeoutMs` aborts a task that overruns.
 */
function createSuiteExecutor(
  model: string,
  makeExecutor: (opts: { model: string; cwd: string; signal: AbortSignal }) => TaskExecutor,
): TaskExecutor {
  return async (task) => {
    const sandbox = await createSandbox();
    const started = Date.now();
    const controller = new AbortController();
    try {
      const execute = makeExecutor({ model, cwd: sandbox.dir, signal: controller.signal });
      const execution = await runTaskWithTimeout(execute, task, controller);
      if (execution === TASK_TIMEOUT) {
        return {
          result: {
            taskId: task.id,
            ok: false,
            reason: `task timeout after ${task.timeoutMs}ms`,
            durationMs: Date.now() - started,
          },
        };
      }
      return await verifyExecution(execution, sandbox.dir, task, started);
    } finally {
      controller.abort();
      await sandbox.cleanup();
    }
  };
}

async function runCommand(
  flags: ParsedFlags['flags'],
  positionals: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  rejectUnknownFlags(flags, ['model', 'm', 'out', 'trajectories', 'budget-usd', 'gate', 'help', 'h']);
  const suitePath = positionals[0];
  if (!suitePath) usage('run requires a suite path');
  if (positionals.length > 1) usage(`unexpected argument: ${positionals[1]}`);

  const cwd = ctx?.cwd ?? process.cwd();
  const out = stringFlag(flags, 'out');
  const trajectoriesDir = stringFlag(flags, 'trajectories');
  const budgetValue = stringFlag(flags, 'budget-usd');
  const gatePreset = stringFlag(flags, 'gate');

  let budget: { maxUsd: number } | undefined;
  if (budgetValue !== undefined) {
    if (budgetValue.trim() === '') usage('--budget-usd must be a non-negative number');
    const maxUsd = Number(budgetValue);
    if (!Number.isFinite(maxUsd) || maxUsd < 0) {
      usage('--budget-usd must be a non-negative number');
    }
    budget = { maxUsd };
  }
  const gatePolicy = gatePreset === undefined ? undefined : resolvePreset(gatePreset);

  const suite = await loadEvalSuite(resolve(cwd, suitePath));
  const tasks = toEvalTasks(suite);

  let model = stringFlag(flags, 'model') ?? stringFlag(flags, 'm');
  if (model === undefined) {
    const { loadConfig } = await import('../config.js');
    model = (await loadConfig(cwd)).model;
  }

  // The single heavy import of this module. `gate`, `report` and `replay`
  // never reach this line, so they stay free of the kernel/provider graph.
  const { createAgentLoopExecutor } = await import('../../eval/executors/agent-loop.js');
  const outcome = await runEvalSuite({
    suiteName: suite.name,
    model,
    tasks,
    execute: createSuiteExecutor(model, createAgentLoopExecutor),
    budget,
    onProgress: (done, total, result) => {
      stderr.write(`[${done}/${total}] ${result.taskId}: ${result.ok ? 'pass' : 'fail'}\n`);
    },
  });
  if (outcome.stoppedReason !== 'completed') {
    stderr.write(`eval run stopped: ${outcome.stoppedReason}\n`);
  }

  let extras: ReportExtras | undefined;
  let gateFailed = false;
  if (gatePolicy !== undefined) {
    // `run` has no baseline input, so the gate is a quality bar measured
    // against an empty baseline: task count, pass rate and significance.
    const decision = evaluateGate(
      { baseline: emptyReport(suite.name, model), candidate: outcome.report },
      gatePolicy,
    );
    extras = { gate: decision };
    gateFailed = !decision.pass;
  }

  if (out !== undefined) {
    const outPath = resolve(cwd, out);
    await writeReport(outPath, outcome.report, extras);
    stdout.write(`report: ${outPath}\n`);
    if (extras !== undefined && extras.gate !== undefined) {
      writeStdout(formatDecision(extras.gate));
    }
  } else {
    writeStdout(`${renderMarkdown(outcome.report, extras)}\n`);
  }

  if (trajectoriesDir !== undefined) {
    const path = join(resolve(cwd, trajectoriesDir), 'trajectories.jsonl');
    await writeTrajectoriesJsonl(path, outcome.trajectories);
    stdout.write(`trajectories: ${path}\n`);
  }

  // A run where every executed task failed is a failed run, even without a
  // gate: otherwise a completely broken run exits 0 and looks green in CI.
  const allFailed = outcome.report.total > 0 && outcome.report.passed === 0;
  return gateFailed || allFailed ? 1 : 0;
}

async function gateCommand(
  flags: ParsedFlags['flags'],
  positionals: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  rejectUnknownFlags(flags, ['preset', 'help', 'h']);
  const baselinePath = positionals[0];
  const candidatePath = positionals[1];
  if (!baselinePath || !candidatePath) {
    usage('gate requires a baseline report and a candidate report');
  }
  if (positionals.length > 2) usage(`unexpected argument: ${positionals[2]}`);

  const preset = stringFlag(flags, 'preset');
  const policy = preset === undefined ? undefined : resolvePreset(preset);
  const cwd = ctx?.cwd ?? process.cwd();
  const baseline = await loadReport(resolve(cwd, baselinePath));
  const candidate = await loadReport(resolve(cwd, candidatePath));

  const decision = evaluateGate(
    {
      baseline: baseline.report,
      candidate: candidate.report,
      baselineCostUsd: totalCost(baseline.report),
      candidateCostUsd: totalCost(candidate.report),
    },
    policy,
  );
  writeStdout(formatDecision(decision));
  return decision.pass ? 0 : 1;
}

async function reportCommand(
  flags: ParsedFlags['flags'],
  positionals: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  rejectUnknownFlags(flags, ['json', 'help', 'h']);
  const reportPath = positionals[0];
  if (!reportPath) usage('report requires a report path');
  if (positionals.length > 1) usage(`unexpected argument: ${positionals[1]}`);

  const loaded = await loadReport(resolve(ctx?.cwd ?? process.cwd(), reportPath));
  if (flags.json === true) {
    const payload =
      loaded.extras === undefined
        ? loaded.report
        : { report: loaded.report, extras: loaded.extras };
    writeStdout(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    writeStdout(`${renderMarkdown(loaded.report, loaded.extras)}\n`);
  }
  return 0;
}

async function replayCommand(
  flags: ParsedFlags['flags'],
  positionals: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  rejectUnknownFlags(flags, ['json', 'help', 'h']);
  const path = positionals[0];
  if (!path) usage('replay requires a trajectories JSONL path');
  if (positionals.length > 1) usage(`unexpected argument: ${positionals[1]}`);

  // One replay implementation: the library's, not a local copy.
  const report = await replayTrajectories(resolve(ctx?.cwd ?? process.cwd(), path));
  if (flags.json === true) writeStdout(`${JSON.stringify(report, null, 2)}\n`);
  else writeStdout(`${renderSummary(report)}\n`);
  return 0;
}

async function fixturesCommand(
  flags: ParsedFlags['flags'],
  positionals: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  rejectUnknownFlags(flags, ['json', 'out', 'baseline', 'preset', 'help', 'h']);
  if (positionals.length === 0) usage('fixtures requires at least one fixture path');
  const cwd = ctx?.cwd ?? process.cwd();
  const preset = stringFlag(flags, 'preset');
  const policy = preset === undefined ? undefined : resolvePreset(preset);
  const baselinePath = stringFlag(flags, 'baseline');

  // Heavy imports stay lazy so the pure eval commands never load the kernel.
  const { loadRunFixture } = await import('../../eval/run-fixture.js');
  const { runFixtureEvalSuite } = await import('../../eval/fixture-suite.js');
  const fixtures = await Promise.all(
    positionals.map((path) => loadRunFixture(resolve(cwd, path))),
  );
  const baseline = baselinePath === undefined
    ? undefined
    : (await loadReport(resolve(cwd, baselinePath))).report;
  const outcome = await runFixtureEvalSuite(fixtures, {
    ...(baseline !== undefined ? { baseline } : {}),
    ...(policy !== undefined ? { policy } : {}),
  });

  const out = stringFlag(flags, 'out');
  if (out !== undefined) {
    const outPath = resolve(cwd, out);
    await writeFile(outPath, redactText(outcome.reportJson), 'utf8');
    stdout.write(`report: ${outPath}\n`);
  }
  if (flags.json === true) {
    writeStdout(outcome.reportJson);
  } else {
    writeStdout(
      `${renderSummary(outcome.report, outcome.gate === undefined ? undefined : { gate: outcome.gate })}\n`,
    );
  }
  return outcome.pass ? 0 : 1;
}

async function benchCommand(
  flags: ParsedFlags['flags'],
  positionals: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  rejectUnknownFlags(flags, [
    'suite',
    'dataset',
    'model',
    'm',
    'limit',
    'out',
    'budget-usd',
    'sandbox-parent',
    'task-timeout-ms',
    'test-command',
    'repo-cache',
    'dry-run',
    'json',
    'help',
    'h',
  ]);
  if (positionals.length > 0) usage(`unexpected argument: ${positionals[0]}`);
  const suiteValue = stringFlag(flags, 'suite');
  if (suiteValue === undefined) {
    usage('bench requires --suite <swe-bench-lite|swe-bench-verified|terminal-bench>');
  }
  let suite: BenchSuiteId;
  try {
    suite = parseBenchSuite(suiteValue);
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
  }
  const datasetValue = stringFlag(flags, 'dataset');
  if (datasetValue === undefined) usage('bench requires --dataset <tasks.jsonl>');

  const cwd = ctx?.cwd ?? process.cwd();
  const datasetPath = resolve(cwd, datasetValue);
  const limit = positiveIntegerFlag(flags, 'limit');
  const taskTimeoutMs = positiveIntegerFlag(flags, 'task-timeout-ms');
  const sandboxParentValue = stringFlag(flags, 'sandbox-parent');
  const sandboxParent = sandboxParentValue !== undefined ? resolve(cwd, sandboxParentValue) : undefined;
  const out = stringFlag(flags, 'out');
  const budgetValue = stringFlag(flags, 'budget-usd');
  let budget: { maxUsd: number } | undefined;
  if (budgetValue !== undefined) {
    if (budgetValue.trim() === '') usage('--budget-usd must be a non-negative number');
    const maxUsd = Number(budgetValue);
    if (!Number.isFinite(maxUsd) || maxUsd < 0) {
      usage('--budget-usd must be a non-negative number');
    }
    budget = { maxUsd };
  }

  let model = stringFlag(flags, 'model') ?? stringFlag(flags, 'm');
  if (model === undefined) {
    const { loadConfig } = await import('../config.js');
    model = (await loadConfig(cwd)).model;
  }

  const jsonOut = flagEnabled(flags, 'json');
  if (flagEnabled(flags, 'dry-run')) {
    const plan = await planBench({
      suite,
      datasetPath,
      model,
      ...(limit !== undefined ? { limit } : {}),
    });
    const planJson = `${JSON.stringify(redactValue(plan), null, 2)}\n`;
    if (out !== undefined) {
      const outPath = resolve(cwd, out);
      await writeFile(outPath, planJson, 'utf8');
      if (jsonOut) stderr.write(`plan: ${outPath}\n`);
      else stdout.write(`plan: ${outPath}\n`);
    }
    if (jsonOut) writeStdout(planJson);
    else writeStdout(`${renderBenchSummary(plan)}\n`);
    return 0;
  }

  // Validate the dataset (schema, duplicate ids, non-empty) before building
  // an executor, so a malformed dataset never reaches the model path.
  await validateBenchDataset(suite, datasetPath);

  // The single heavy import of this command: dry runs never reach this line.
  const { createAgentLoopExecutor } = await import('../../eval/executors/agent-loop.js');
  let execute: TaskExecutor;
  if (suite === 'terminal-bench') {
    execute = createAgentLoopExecutor({ model });
  } else {
    const { createSweBenchExecutor } = await import('../../eval/executors/swe-bench.js');
    const records = await loadSweBenchRecords(datasetPath);
    const recordsById = new Map(records.map((record) => [record.instance_id, record] as const));
    const testCommand = stringFlag(flags, 'test-command');
    const repoCache = stringFlag(flags, 'repo-cache');
    execute = createSweBenchExecutor({
      model,
      records: recordsById,
      ...(testCommand !== undefined ? { testCommand } : {}),
      ...(repoCache !== undefined ? { repoCache: resolve(cwd, repoCache) } : {}),
      ...(sandboxParent !== undefined ? { sandboxParent } : {}),
      ...(taskTimeoutMs !== undefined ? { testTimeoutMs: taskTimeoutMs } : {}),
    });
  }

  const report = await runBench({
    suite,
    datasetPath,
    model,
    execute,
    cwd,
    ...(limit !== undefined ? { limit } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(sandboxParent !== undefined ? { sandboxParent } : {}),
    ...(taskTimeoutMs !== undefined ? { taskTimeoutMs } : {}),
    onProgress: (done, total, result) => {
      stderr.write(`[${done}/${total}] ${result.taskId}: ${result.ok ? 'pass' : 'fail'}\n`);
    },
  });

  const reportJson = `${JSON.stringify(redactValue(report), null, 2)}\n`;
  if (out !== undefined) {
    const outPath = resolve(cwd, out);
    await writeFile(outPath, reportJson, 'utf8');
    if (jsonOut) stderr.write(`report: ${outPath}\n`);
    else stdout.write(`report: ${outPath}\n`);
  }
  if (jsonOut) writeStdout(reportJson);
  else writeStdout(`${renderBenchSummary(report)}\n`);

  const allFailed = report.total > 0 && report.passed === 0;
  return allFailed ? 1 : 0;
}

export const evalSubcommand: Subcommand = {
  name: 'eval',
  description: 'Run eval suites and gate, render or replay their reports',
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    if (flags.help === true || flags.h === true) {
      stdout.write(HELP);
      return 0;
    }
    const command = positionals[0];
    if (command === undefined || command === 'help') {
      stdout.write(HELP);
      return 0;
    }
    const rest = positionals.slice(1);
    try {
      switch (command) {
        case 'run':
          return await runCommand(flags, rest, ctx);
        case 'gate':
          return await gateCommand(flags, rest, ctx);
        case 'report':
          return await reportCommand(flags, rest, ctx);
        case 'replay':
          return await replayCommand(flags, rest, ctx);
        case 'fixtures':
          return await fixturesCommand(flags, rest, ctx);
        case 'bench':
          return await benchCommand(flags, rest, ctx);
        default:
          stderr.write(`Unknown eval command: ${command}\n${HELP}`);
          return 2;
      }
    } catch (error) {
      if (error instanceof EvalUsageError) {
        stderr.write(`${error.message}\n`);
        return 2;
      }
      stderr.write(`EVAL_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  },
};
