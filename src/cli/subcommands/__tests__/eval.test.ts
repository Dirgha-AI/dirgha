// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the `dirgha eval` subcommand.
 *
 * The agent-loop executor is mocked with a scripted fake, so no provider,
 * model, tool or network is ever touched: the `run` path is exercised end to
 * end (sandbox, artifact and command verification, timeout, exit code) with
 * the same fake the regression track uses.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNFINALIZED_REASON, replayTrajectories } from '../../../eval/replay.js';
import type { TaskExecution, TaskExecutor } from '../../../eval/runner.js';
import {
  appendStep,
  createTrajectory,
  finalizeTrajectory,
  type TrajectoryRecord,
} from '../../../eval/trajectory.js';
import { writeTrajectoriesJsonl } from '../../../eval/trajectory-io.js';
import type { EvalReport, EvalResult } from '../../../eval/types.js';

interface StubOptions {
  model?: string;
  cwd?: string;
  signal?: AbortSignal;
}

interface StubState {
  executor: TaskExecutor | null;
  options: StubOptions | null;
  createCalls: number;
}

const stub = vi.hoisted<StubState>(() => ({
  executor: null,
  options: null,
  createCalls: 0,
}));

vi.mock('../../../eval/executors/agent-loop.js', () => ({
  createAgentLoopExecutor: (options: StubOptions) => {
    stub.createCalls += 1;
    stub.options = options;
    return async (
      task: Parameters<TaskExecutor>[0],
      context: Parameters<TaskExecutor>[1],
    ): Promise<TaskExecution> => {
      if (stub.executor === null) throw new Error('stub executor not installed');
      return stub.executor(task, context);
    };
  },
}));

import { evalSubcommand } from '../eval.js';
import { findSubcommandManifest } from '../index.js';

const FIXED_NOW = '2026-12-15T00:00:00.000Z';

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dirgha-eval-cli-'));
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  stub.executor = async (task) => ({ result: makeResult(task.id, true) });
  stub.options = null;
  stub.createCalls = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function stdoutText(): string {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
}

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
}

function makeResult(taskId: string, ok: boolean, overrides: Partial<EvalResult> = {}): EvalResult {
  return {
    taskId,
    ok,
    reason: ok ? 'pass' : 'fail',
    durationMs: 1,
    ...overrides,
  };
}

function makeReport(entries: Array<[string, boolean]>, overrides: Partial<EvalReport> = {}): EvalReport {
  const results = entries.map(([taskId, ok]) => makeResult(taskId, ok));
  return {
    suite: 'fixture',
    model: 'fixture-model',
    runAt: FIXED_NOW,
    total: results.length,
    passed: results.filter(result => result.ok).length,
    failed: results.filter(result => !result.ok).length,
    durationMs: results.length,
    results,
    ...overrides,
  };
}

/** `count` tasks where the first `passed` ones pass. */
function taskSet(count: number, passed: number): Array<[string, boolean]> {
  return Array.from({ length: count }, (_, index) => [`task-${index + 1}`, index < passed]);
}

async function writeJson(name: string, value: unknown): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, JSON.stringify(value, null, 2), 'utf8');
  return path;
}

/** Write a valid v1 suite manifest and return its path. */
async function writeSuite(
  name: string,
  tasks: Array<Record<string, unknown>>,
): Promise<string> {
  return writeJson(name, { schemaVersion: 1, name: 'unit-suite', tasks });
}

function trajectory(taskId: string, outcome?: { ok: boolean; reason: string }): TrajectoryRecord {
  const record = createTrajectory({
    runId: `run-${taskId}`,
    taskId,
    suite: 'unit',
    model: 'fixture-model',
    startedAt: FIXED_NOW,
  });
  appendStep(record, { type: 'message', role: 'user', content: 'do the task', at: FIXED_NOW });
  if (outcome !== undefined) {
    finalizeTrajectory(record, { ...outcome, endedAt: FIXED_NOW });
  }
  return record;
}

async function writeTrajectories(records: TrajectoryRecord[]): Promise<string> {
  const path = join(directory, 'trajectories.jsonl');
  await writeTrajectoriesJsonl(path, records);
  return path;
}

describe('dirgha eval command', () => {
  it('registers the eval verb in the manifest', () => {
    expect(evalSubcommand.name).toBe('eval');
    expect(findSubcommandManifest('eval')?.name).toBe('eval');
  });

  it('shows help without running anything', async () => {
    for (const argv of [['--help'], [], ['help']]) {
      stdout.mockClear();
      expect(await evalSubcommand.run(argv, { cwd: directory })).toBe(0);
      expect(stdoutText()).toContain('Usage: dirgha eval');
    }
  });

  it('rejects unknown commands and options', async () => {
    expect(await evalSubcommand.run(['bogus'], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain('Unknown eval command: bogus');
    expect(await evalSubcommand.run(['report', 'r.json', '--bogus'], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain('unknown option: --bogus');
  });

  it('requires the positional arguments of every command', async () => {
    expect(await evalSubcommand.run(['run'], { cwd: directory })).toBe(2);
    expect(await evalSubcommand.run(['gate'], { cwd: directory })).toBe(2);
    expect(await evalSubcommand.run(['gate', 'baseline.json'], { cwd: directory })).toBe(2);
    expect(await evalSubcommand.run(['report'], { cwd: directory })).toBe(2);
    expect(await evalSubcommand.run(['replay'], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain('gate requires a baseline report and a candidate report');
  });

  it('rejects a bad budget, an unknown gate preset and a missing flag value', async () => {
    expect(
      await evalSubcommand.run(['run', 'suite.json', '--budget-usd', 'lots'], { cwd: directory }),
    ).toBe(2);
    expect(
      await evalSubcommand.run(['run', 'suite.json', '--gate', 'nope'], { cwd: directory }),
    ).toBe(2);
    expect(await evalSubcommand.run(['gate', 'a.json', 'b.json', '--preset', 'nope'], { cwd: directory })).toBe(2);
    expect(await evalSubcommand.run(['run', 'suite.json', '--out'], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain('--out requires a value');
  });

  it('reports a suite-loading failure without importing the executor', async () => {
    expect(await evalSubcommand.run(['run', 'missing-suite.json'], { cwd: directory })).toBe(1);
    expect(stderrText()).toContain('EVAL_ERROR');
    expect(stub.createCalls).toBe(0);
  });

  it('passes the gate for an improving candidate', async () => {
    const baseline = await writeJson('baseline.json', makeReport(taskSet(10, 5)));
    const candidate = await writeJson('candidate.json', makeReport(taskSet(10, 6)));

    expect(await evalSubcommand.run(['gate', baseline, candidate], { cwd: directory })).toBe(0);
    const text = stdoutText();
    expect(text).toContain('gate: PASS');
    expect(text).toContain('lift: 10pp');
    expect(text).toContain('improvements: task-6');
  });

  it('fails the gate on a regression, and the smoke preset tolerates it', async () => {
    // One regression and one improvement: lift 0, one regressed task (10pp).
    const candidate = taskSet(10, 5);
    candidate[4] = ['task-5', false];
    candidate[5] = ['task-6', true];
    const baselinePath = await writeJson('baseline.json', makeReport(taskSet(10, 5)));
    const candidatePath = await writeJson('candidate.json', makeReport(candidate));

    expect(await evalSubcommand.run(['gate', baselinePath, candidatePath], { cwd: directory })).toBe(1);
    expect(stdoutText()).toContain('gate: FAIL');
    expect(stdoutText()).toContain('regressions: task-5');

    stdout.mockClear();
    expect(
      await evalSubcommand.run(['gate', baselinePath, candidatePath, '--preset', 'smoke'], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(stdoutText()).toContain('gate: PASS');
  });

  it('accepts the { report, extras } wrapper written by writeReport', async () => {
    const gate = {
      pass: true,
      reasons: [],
      liftPp: 0,
      pValue: 1,
      regressions: [],
      improvements: [],
    };
    const baseline = await writeJson('baseline.json', {
      report: makeReport(taskSet(10, 5)),
      extras: { gate },
    });
    const candidate = await writeJson('candidate.json', {
      report: makeReport(taskSet(10, 5)),
      extras: { gate },
    });

    expect(await evalSubcommand.run(['gate', baseline, candidate], { cwd: directory })).toBe(0);
    expect(stdoutText()).toContain('gate: PASS');
  });

  it('renders a stored report as Markdown', async () => {
    const path = await writeJson(
      'report.json',
      makeReport([['a', true], ['b', false]], { suite: 'unit' }),
    );

    expect(await evalSubcommand.run(['report', path], { cwd: directory })).toBe(0);
    const text = stdoutText();
    expect(text).toContain('# Eval report: unit');
    expect(text).toContain('| `a` | pass |');
    expect(text).toContain('| `b` | fail |');
    expect(text).toContain('## Summary');
    expect(text).toContain('- pass rate: 1/2');
  });

  it('redacts secrets before printing a report', async () => {
    const secret = 'sk-abcdefgh12345678';
    const report = makeReport([['leaky', false]], {
      results: [makeResult('leaky', false, { reason: `provider error: API_KEY=${secret}` })],
    });
    const path = await writeJson('leaky.json', report);

    expect(await evalSubcommand.run(['report', path], { cwd: directory })).toBe(0);
    expect(stdoutText()).not.toContain(secret);
    expect(stdoutText()).toContain('[REDACTED]');
  });

  it('prints report JSON with --json and keeps the extras', async () => {
    const report = makeReport([['a', true]]);
    const extras = {
      gate: { pass: true, reasons: [], liftPp: 0, pValue: 1, regressions: [], improvements: [] },
    };
    const path = await writeJson('wrapped.json', { report, extras });

    expect(await evalSubcommand.run(['report', path, '--json'], { cwd: directory })).toBe(0);
    expect(JSON.parse(stdoutText())).toEqual({ report, extras });

    stdout.mockClear();
    expect(await evalSubcommand.run(['report', path], { cwd: directory })).toBe(0);
    expect(stdoutText()).toContain('- gate: PASS');
  });

  it('rejects a malformed report file', async () => {
    const path = join(directory, 'broken.json');
    await writeFile(path, '{"results":', 'utf8');
    expect(await evalSubcommand.run(['report', path], { cwd: directory })).toBe(1);
    expect(stderrText()).toContain('EVAL_ERROR');

    const notReport = await writeJson('not-report.json', { hello: 'world' });
    expect(await evalSubcommand.run(['report', notReport], { cwd: directory })).toBe(1);
    expect(stderrText()).toContain('expected an eval report');
  });

  it('replays finalized and unfinalized trajectories through the library', async () => {
    const path = await writeTrajectories([
      trajectory('pass-task', { ok: true, reason: 'artifact passed' }),
      trajectory('fail-task', { ok: false, reason: 'artifact missing' }),
      trajectory('open-task'),
    ]);

    expect(await evalSubcommand.run(['replay', path], { cwd: directory })).toBe(0);
    expect(stdoutText()).toContain('- pass rate: 1/3');

    stdout.mockClear();
    expect(await evalSubcommand.run(['replay', path, '--json'], { cwd: directory })).toBe(0);
    const report = JSON.parse(stdoutText()) as EvalReport;
    expect(report.suite).toBe('replay');
    expect(report.model).toBe('fixture-model');
    expect(report.total).toBe(3);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(2);
    expect(report.results.find(result => result.taskId === 'pass-task')).toMatchObject({
      ok: true,
      reason: 'artifact passed',
      durationMs: 0,
    });
    expect(report.results.find(result => result.taskId === 'open-task')).toMatchObject({
      ok: false,
      reason: UNFINALIZED_REASON,
    });
    // Parity: the CLI is the library implementation, not a second one.
    expect(report).toEqual(await replayTrajectories(path));
  });

  it('replays an empty trajectories file', async () => {
    const path = join(directory, 'empty.jsonl');
    await writeFile(path, '', 'utf8');
    expect(await evalSubcommand.run(['replay', path], { cwd: directory })).toBe(0);
    expect(stdoutText()).toContain('- pass rate: 0/0');
  });

  it('rejects an invalid trajectory line with its line number', async () => {
    const path = join(directory, 'bad.jsonl');
    await writeFile(path, 'not json\n', 'utf8');
    expect(await evalSubcommand.run(['replay', path], { cwd: directory })).toBe(1);
    expect(stderrText()).toContain('EVAL_ERROR');
    expect(stderrText()).toContain('line 1: invalid JSON');
  });
});

describe('dirgha eval run', () => {
  it('runs each task in its own sandbox and verifies the expected artifact', async () => {
    const sandboxes: string[] = [];
    stub.executor = async (task) => {
      const cwd = stub.options?.cwd;
      if (cwd === undefined) throw new Error('executor was not given a cwd');
      sandboxes.push(cwd);
      await writeFile(join(cwd, 'out.txt'), 'hello world');
      return { result: makeResult(task.id, true, { reason: 'agent loop stopped: end_turn' }) };
    };
    const suite = await writeSuite('artifact.json', [
      {
        id: 'artifact-ok',
        prompt: 'write it',
        expectedArtifact: { path: 'out.txt', containsAnyOf: ['hello'] },
      },
    ]);

    expect(await evalSubcommand.run(['run', suite, '--model', 'm'], { cwd: directory })).toBe(0);
    expect(stdoutText()).toContain('| `artifact-ok` | pass |');
    expect(stdoutText()).toContain('artifact passed');
    expect(stub.createCalls).toBe(1);
    expect(sandboxes).toHaveLength(1);
    // The sandbox is removed even when the task passes.
    expect(existsSync(sandboxes[0])).toBe(false);
  });

  it('fails a task whose expected artifact is missing', async () => {
    const suite = await writeSuite('artifact-missing.json', [
      { id: 'artifact-missing', prompt: 'write it', expectedArtifact: { path: 'out.txt' } },
    ]);

    expect(await evalSubcommand.run(['run', suite, '--model', 'm'], { cwd: directory })).toBe(1);
    expect(stdoutText()).toContain('| `artifact-missing` | fail |');
    expect(stdoutText()).toContain('artifact missing: out.txt');
  });

  it('runs the acceptance command inside the sandbox', async () => {
    stub.executor = async (task) => {
      const cwd = stub.options?.cwd;
      if (cwd === undefined) throw new Error('executor was not given a cwd');
      await writeFile(join(cwd, 'check.txt'), 'ok');
      return { result: makeResult(task.id, true) };
    };
    const suite = await writeSuite('accept.json', [
      {
        id: 'accept-ok',
        prompt: 'write it',
        acceptCommand: `node -e "process.exit(require('fs').readFileSync('check.txt','utf8')==='ok'?0:1)"`,
      },
    ]);

    expect(await evalSubcommand.run(['run', suite, '--model', 'm'], { cwd: directory })).toBe(0);
    expect(stdoutText()).toContain('| `accept-ok` | pass |');
    expect(stdoutText()).toContain('command passed');
  });

  it('fails a task whose acceptance command exits non-zero', async () => {
    const suite = await writeSuite('accept-fail.json', [
      { id: 'accept-fail', prompt: 'write it', acceptCommand: 'node -e "process.exit(3)"' },
    ]);

    expect(await evalSubcommand.run(['run', suite, '--model', 'm'], { cwd: directory })).toBe(1);
    expect(stdoutText()).toContain('command failed with exit code 3');
  });

  it('honors a suite-declared per-task timeout', async () => {
    stub.executor = (task) =>
      new Promise<TaskExecution>((settle) => {
        stub.options?.signal?.addEventListener(
          'abort',
          () => settle({ result: makeResult(task.id, false, { reason: 'aborted' }) }),
          { once: true },
        );
      });
    const suite = await writeSuite('timeout.json', [{ id: 'slow', prompt: 'p', timeoutMs: 25 }]);

    expect(await evalSubcommand.run(['run', suite, '--model', 'm'], { cwd: directory })).toBe(1);
    expect(stdoutText()).toContain('task timeout after 25ms');
  });

  it('exits non-zero when every executed task failed', async () => {
    stub.executor = async (task) => ({ result: makeResult(task.id, false, { reason: 'boom' }) });
    const suite = await writeSuite('all-fail.json', [
      { id: 'a', prompt: 'p' },
      { id: 'b', prompt: 'p' },
    ]);

    expect(await evalSubcommand.run(['run', suite, '--model', 'm'], { cwd: directory })).toBe(1);
    expect(stdoutText()).toContain('- pass rate: 0/2');
  });

  it('exits zero when at least one task passed', async () => {
    stub.executor = async (task) => ({ result: makeResult(task.id, task.id === 'a') });
    const suite = await writeSuite('mixed.json', [
      { id: 'a', prompt: 'p' },
      { id: 'b', prompt: 'p' },
    ]);

    expect(await evalSubcommand.run(['run', suite, '--model', 'm'], { cwd: directory })).toBe(0);
    expect(stdoutText()).toContain('- pass rate: 1/2');
  });
});

describe('dirgha eval bench', () => {
  async function writeBenchDataset(name: string, entries: unknown[]): Promise<string> {
    const path = join(directory, name);
    await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
    return path;
  }

  function terminalRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { task_id: 'task-1', instruction: 'Say hello', test_command: 'exit 0', ...overrides };
  }

  function sweRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      instance_id: 'django__django-11099',
      repo: 'django/django',
      base_commit: 'a'.repeat(40),
      problem_statement: 'Fix the validator crash',
      test_patch: '',
      FAIL_TO_PASS: '["tests/test_x.py::test_validator"]',
      PASS_TO_PASS: '[]',
      ...overrides,
    };
  }

  it('dry-runs a dataset without importing the executor', async () => {
    const dataset = await writeBenchDataset('tb.jsonl', [
      terminalRecord(),
      terminalRecord({ task_id: 'task-2' }),
    ]);
    const code = await evalSubcommand.run(
      ['bench', '--suite', 'terminal-bench', '--dataset', dataset, '--model', 'm', '--dry-run'],
      { cwd: directory },
    );
    expect(code).toBe(0);
    expect(stub.createCalls).toBe(0);
    expect(stdoutText()).toContain('bench plan (dry run)');
    expect(stdoutText()).toContain('suite: terminal-bench');
    expect(stdoutText()).toContain('selected: 2 task(s)');
    expect(stdoutText()).toContain('task-1, task-2');
  });

  it('prints the dry-run plan as JSON and writes it with --out', async () => {
    const dataset = await writeBenchDataset('swe.jsonl', [sweRecord()]);
    const out = join(directory, 'plan.json');
    const code = await evalSubcommand.run(
      [
        'bench',
        '--suite',
        'swe-bench-lite',
        '--dataset',
        dataset,
        '--model',
        'm',
        '--limit',
        '1',
        '--dry-run',
        '--json',
        '--out',
        out,
      ],
      { cwd: directory },
    );
    expect(code).toBe(0);
    expect(stub.createCalls).toBe(0);
    const plan = JSON.parse(stdoutText());
    expect(plan).toMatchObject({ dryRun: true, suite: 'swe-bench-lite', selectedTasks: 1, limit: 1 });
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual(plan);
  });

  it('rejects missing or invalid bench options', async () => {
    const dataset = await writeBenchDataset('tb.jsonl', [terminalRecord()]);
    expect(await evalSubcommand.run(['bench', '--dataset', dataset], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain('bench requires --suite');
    expect(await evalSubcommand.run(['bench', '--suite', 'terminal-bench'], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain('bench requires --dataset');
    expect(
      await evalSubcommand.run(['bench', '--suite', 'nope', '--dataset', dataset], { cwd: directory }),
    ).toBe(2);
    expect(stderrText()).toContain('unknown bench suite: nope');
    expect(
      await evalSubcommand.run(
        ['bench', '--suite', 'terminal-bench', '--dataset', dataset, '--limit', '0'],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain('--limit must be a positive integer');
    expect(
      await evalSubcommand.run(
        ['bench', '--suite', 'terminal-bench', '--dataset', dataset, '--bogus'],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain('unknown option: --bogus');
    expect(
      await evalSubcommand.run(
        ['bench', '--suite', 'terminal-bench', '--dataset', dataset, 'extra'],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain('unexpected argument: extra');
  });

  it('runs a terminal-bench dataset through the agent loop and the test command', async () => {
    const dataset = await writeBenchDataset('tb.jsonl', [
      terminalRecord({ task_id: 'pass-task', test_command: 'exit 0' }),
      terminalRecord({ task_id: 'fail-task', test_command: 'exit 4' }),
    ]);
    const cwds: string[] = [];
    stub.executor = async (task, context) => {
      if (context?.cwd !== undefined) cwds.push(context.cwd);
      return { result: makeResult(task.id, true, { reason: 'agent loop stopped: end_turn' }) };
    };
    const out = join(directory, 'report.json');
    const code = await evalSubcommand.run(
      ['bench', '--suite', 'terminal-bench', '--dataset', dataset, '--model', 'm', '--out', out],
      { cwd: directory },
    );
    expect(code).toBe(0);
    expect(stub.createCalls).toBe(1);
    expect(stub.options?.model).toBe('m');
    expect(cwds).toHaveLength(2);
    expect(stdoutText()).toContain('bench report: terminal-bench');
    expect(stdoutText()).toContain('pass@1: 1/2 (50.00%)');
    const report = JSON.parse(await readFile(out, 'utf8'));
    expect(report.suite).toBe('terminal-bench');
    expect(report.passed).toBe(1);
    expect(report.bench.passAt1).toBe(0.5);
    expect(report.bench.dataset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.bench.honesty.length).toBeGreaterThan(0);
  });

  it('exits non-zero when every bench task fails', async () => {
    const dataset = await writeBenchDataset('tb-fail.jsonl', [
      terminalRecord({ test_command: 'exit 1' }),
    ]);
    stub.executor = async (task) => ({ result: makeResult(task.id, true) });
    const code = await evalSubcommand.run(
      ['bench', '--suite', 'terminal-bench', '--dataset', dataset, '--model', 'm'],
      { cwd: directory },
    );
    expect(code).toBe(1);
    expect(stdoutText()).toContain('pass@1: 0/1 (0.00%)');
  });

  it('prints the report as JSON with --json', async () => {
    const dataset = await writeBenchDataset('tb-json.jsonl', [terminalRecord()]);
    stub.executor = async (task) => ({ result: makeResult(task.id, true) });
    const code = await evalSubcommand.run(
      ['bench', '--suite', 'terminal-bench', '--dataset', dataset, '--model', 'm', '--json'],
      { cwd: directory },
    );
    expect(code).toBe(0);
    const report = JSON.parse(stdoutText());
    expect(report.schemaVersion).toBe(1);
    expect(report.bench.suite).toBe('terminal-bench');
  });

  it('treats --dry-run=true as a dry run and never imports the executor', async () => {
    const dataset = await writeBenchDataset('tb-eq.jsonl', [terminalRecord()]);
    const code = await evalSubcommand.run(
      ['bench', '--suite', 'terminal-bench', '--dataset', dataset, '--model', 'm', '--dry-run=true'],
      { cwd: directory },
    );
    expect(code).toBe(0);
    expect(stub.createCalls).toBe(0);
    expect(stdoutText()).toContain('bench plan (dry run)');
  });

  it('rejects duplicate task ids in the dataset', async () => {
    const dataset = await writeBenchDataset('tb-dup.jsonl', [terminalRecord(), terminalRecord()]);
    const code = await evalSubcommand.run(
      ['bench', '--suite', 'terminal-bench', '--dataset', dataset, '--model', 'm'],
      { cwd: directory },
    );
    expect(code).toBe(1);
    expect(stderrText()).toContain('duplicate task id: task-1');
    expect(stub.createCalls).toBe(0);
  });

  it('runs a SWE-bench dataset in a sandbox under --sandbox-parent', async () => {
    const repo = join(directory, 'origin');
    await mkdir(repo);
    const git = (args: string[]): string =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git(['init', '--quiet']);
    git(['config', 'user.email', 'eval@example.com']);
    git(['config', 'user.name', 'Eval Bench']);
    git(['config', 'commit.gpgsign', 'false']);
    await writeFile(join(repo, 'value.txt'), 'broken\n', 'utf8');
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'base']);
    const baseCommit = git(['rev-parse', 'HEAD']);
    const cacheDir = join(directory, 'cache');
    await mkdir(cacheDir);
    execFileSync('git', ['clone', '--quiet', repo, join(cacheDir, 'local__repo')], { encoding: 'utf8' });
    const dataset = await writeBenchDataset('swe-local.jsonl', [
      sweRecord({ repo: 'local/repo', base_commit: baseCommit, test_patch: '' }),
    ]);
    const sandboxParent = join(directory, 'sandboxes');
    await mkdir(sandboxParent);
    const cwds: string[] = [];
    stub.executor = async (task, context) => {
      if (context?.cwd !== undefined) cwds.push(context.cwd);
      return { result: makeResult(task.id, true, { reason: 'agent loop stopped: end_turn' }) };
    };
    const code = await evalSubcommand.run(
      [
        'bench',
        '--suite',
        'swe-bench-lite',
        '--dataset',
        dataset,
        '--model',
        'm',
        '--sandbox-parent',
        sandboxParent,
        '--repo-cache',
        cacheDir,
        '--test-command',
        'exit 0',
      ],
      { cwd: directory },
    );
    expect(code).toBe(0);
    expect(cwds).toHaveLength(1);
    expect(cwds[0].startsWith(sandboxParent)).toBe(true);
    expect(stdoutText()).toContain('pass@1: 1/1 (100.00%)');
    expect(stdoutText()).toContain('bench report: swe-bench-lite');
  });
});
