// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the `dirgha eval` subcommand.
 *
 * Every command here is pure file work: no provider, model or network is
 * touched. The live `run` path (agent-loop executor) is deliberately not
 * exercised; only its argument validation and suite-loading errors are.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evalSubcommand } from '../eval.js';
import { findSubcommandManifest } from '../index.js';
import {
  appendStep,
  createTrajectory,
  finalizeTrajectory,
  type TrajectoryRecord,
} from '../../../eval/trajectory.js';
import { writeTrajectoriesJsonl } from '../../../eval/trajectory-io.js';
import type { EvalReport, EvalResult } from '../../../eval/types.js';

const FIXED_NOW = '2026-12-15T00:00:00.000Z';

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dirgha-eval-cli-'));
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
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

  it('replays finalized and unfinalized trajectories', async () => {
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
    expect(report.suite).toBe('unit');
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
      reason: 'trajectory not finalized',
    });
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
