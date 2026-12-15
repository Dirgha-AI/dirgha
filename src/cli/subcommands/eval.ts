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
 *
 * Import weight: the pure commands (`gate`, `report`, `replay`) must never
 * pull in the kernel, providers or tools. The agent-loop executor is the one
 * heavy dependency and it is imported lazily inside `run` only.
 */

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { stderr, stdout } from 'node:process';
import { evaluateGate, type GateDecision, type GatePolicy } from '../../eval/gate.js';
import { GATE_PRESETS, resolveGatePreset } from '../../eval/policy-presets.js';
import {
  renderMarkdown,
  renderSummary,
  writeReport,
  type ReportExtras,
} from '../../eval/reporter.js';
import { runEvalSuite } from '../../eval/runner.js';
import { loadEvalSuite, toEvalTasks } from '../../eval/suite.js';
import type { TrajectoryRecord } from '../../eval/trajectory.js';
import { readTrajectoriesJsonl, writeTrajectoriesJsonl } from '../../eval/trajectory-io.js';
import type { EvalReport, EvalResult } from '../../eval/types.js';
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

Options:
  --out <path>          Write the run report here (.json or .md).
  --trajectories <dir>  Write <dir>/trajectories.jsonl for the run.
  --budget-usd <n>      Stop the run once it spends n US dollars.
  --gate <preset>       Gate the run report against an empty baseline.
  --preset <name>       Gate policy for \`gate\`: smoke, release or rsi.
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

/**
 * Rebuild a report from finalized trajectories. A record without an `ok`
 * field was never finalized and counts as a failure. Step durations are not
 * stored in a trajectory, so every replayed result reports `durationMs: 0`.
 */
function replayReport(records: TrajectoryRecord[]): EvalReport {
  const results: EvalResult[] = records.map(record => {
    const ok = record.ok === true;
    const reason =
      record.reason ??
      (record.ok === undefined
        ? 'trajectory not finalized'
        : ok
          ? 'replayed pass'
          : 'replayed fail');
    return {
      taskId: record.taskId,
      ok,
      reason,
      durationMs: 0,
      usage: { ...record.usage },
    };
  });
  const passed = results.filter(result => result.ok).length;
  const first = records.length > 0 ? records[0] : undefined;
  return {
    suite: first?.suite ?? 'replay',
    model: first?.model ?? 'unknown',
    // Deterministic: the first record's start, or the Unix epoch when empty.
    runAt: first?.startedAt ?? new Date(0).toISOString(),
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: 0,
    results,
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
    execute: createAgentLoopExecutor({ model, cwd }),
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
      stdout.write(formatDecision(extras.gate));
    }
  } else {
    stdout.write(`${renderMarkdown(outcome.report, extras)}\n`);
  }

  if (trajectoriesDir !== undefined) {
    const path = join(resolve(cwd, trajectoriesDir), 'trajectories.jsonl');
    await writeTrajectoriesJsonl(path, outcome.trajectories);
    stdout.write(`trajectories: ${path}\n`);
  }

  return gateFailed ? 1 : 0;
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
  stdout.write(formatDecision(decision));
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
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(`${renderMarkdown(loaded.report, loaded.extras)}\n`);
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

  const records = await readTrajectoriesJsonl(resolve(ctx?.cwd ?? process.cwd(), path));
  const report = replayReport(records);
  if (flags.json === true) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else stdout.write(`${renderSummary(report)}\n`);
  return 0;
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
