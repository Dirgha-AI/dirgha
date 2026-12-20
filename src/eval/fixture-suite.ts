// Licensed under the Apache License, Version 2.0.

/**
 * Offline eval gate over recorded run-trace fixtures.
 *
 * Every fixture is replayed through the real agent loop with its injected
 * clock/RNG and asserted against the recorded outcome. A fixture passes when
 * replay produces no drift and matches the recorded ok/reason/usage; any
 * provider, tool or output drift fails the task with a named reason. The
 * resulting {@link EvalReport} can be compared with {@link evaluateGate} (or
 * passed a baseline + policy here) as a prompt/agent-change gate. No network,
 * model key or real tool is touched.
 */

import { evaluateGate, type GateDecision, type GatePolicy } from './gate.js';
import { runEvalSuite, type TaskExecutor } from './runner.js';
import {
  ReplayDriftError,
  ReplayFixtureError,
  replayRunFixture,
  type RunTraceFixture,
} from './run-fixture.js';
import type { TrajectoryRecord } from './trajectory.js';
import type { EvalReport, EvalResult, EvalTask, EvalUsage } from './types.js';

export interface FixtureEvalOptions {
  suiteName?: string;
  model?: string;
  /** Optional baseline report to gate the fixture run against. */
  baseline?: EvalReport;
  /** Optional gate policy; implies a gate decision even without a baseline. */
  policy?: GatePolicy;
  /** Injectable clock for the report timestamp; defaults to the first fixture runtime. */
  now?: () => number;
}

export interface FixtureEvalOutcome {
  report: EvalReport;
  trajectories: TrajectoryRecord[];
  gate?: GateDecision;
  /** True when every fixture matched and any configured gate passed. */
  pass: boolean;
  /** Deterministic JSON report (report + optional gate). */
  reportJson: string;
}

function sameUsage(a: EvalUsage | undefined, b: EvalUsage): boolean {
  if (a === undefined) return false;
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.costUsd === b.costUsd
  );
}

function fixtureTask(fixture: RunTraceFixture): EvalTask {
  const task: EvalTask = { id: fixture.task.id, prompt: fixture.task.prompt };
  if (fixture.task.system !== undefined) task.system = fixture.task.system;
  if (fixture.task.maxTurns !== undefined) task.maxTurns = fixture.task.maxTurns;
  return task;
}

function emptyReport(suite: string, model: string, runAt: string): EvalReport {
  return {
    suite,
    model,
    runAt,
    total: 0,
    passed: 0,
    failed: 0,
    durationMs: 0,
    results: [],
  };
}

/**
 * Replay every fixture in order and produce an eval report. Tasks run
 * sequentially in input order; duplicate fixture task ids are rejected.
 */
export async function runFixtureEvalSuite(
  fixtures: RunTraceFixture[],
  opts: FixtureEvalOptions = {},
): Promise<FixtureEvalOutcome> {
  const byTaskId = new Map<string, RunTraceFixture>();
  for (const fixture of fixtures) {
    if (byTaskId.has(fixture.task.id)) {
      throw new ReplayFixtureError(`duplicate fixture task id: ${fixture.task.id}`);
    }
    byTaskId.set(fixture.task.id, fixture);
  }

  const suiteName = opts.suiteName ?? 'run-fixtures';
  const models = [...new Set(fixtures.map((fixture) => fixture.model))];
  const model = opts.model ?? (models.length === 0 ? 'fixture-model' : models.join(', '));
  const fixedNow = fixtures[0]?.runtime.startMs ?? Date.UTC(2026, 0, 1, 0, 0, 0, 0);
  const now = opts.now ?? (() => fixedNow);

  const execute: TaskExecutor = async (task) => {
    const fixture = byTaskId.get(task.id);
    if (fixture === undefined) {
      throw new ReplayFixtureError(`missing fixture for task: ${task.id}`);
    }
    try {
      const replay = await replayRunFixture(fixture);
      const expected = fixture.expected;
      const matched =
        replay.result.ok === expected.ok &&
        replay.result.reason === expected.reason &&
        sameUsage(replay.result.usage, expected.usage);
      const result: EvalResult = {
        taskId: task.id,
        ok: matched,
        reason: matched
          ? `replay matched expected outcome (ok=${expected.ok}): ${expected.reason}`
          : `replay outcome mismatch: expected ok=${expected.ok} reason=${expected.reason}, got ok=${replay.result.ok} reason=${replay.result.reason}`,
        durationMs: replay.result.durationMs,
        ...(replay.result.usage !== undefined ? { usage: replay.result.usage } : {}),
      };
      return { result, trajectory: replay.trajectory };
    } catch (error) {
      if (error instanceof ReplayDriftError) {
        return {
          result: {
            taskId: task.id,
            ok: false,
            reason: `replay drift: ${error.message}`,
            durationMs: 0,
          },
        };
      }
      throw error;
    }
  };

  const outcome = await runEvalSuite({
    suiteName,
    model,
    tasks: fixtures.map(fixtureTask),
    execute,
    now,
  });

  let gate: GateDecision | undefined;
  if (opts.policy !== undefined || opts.baseline !== undefined) {
    const baseline = opts.baseline ?? emptyReport(suiteName, model, outcome.report.runAt);
    gate = evaluateGate({ baseline, candidate: outcome.report }, opts.policy);
  }
  const pass = outcome.report.failed === 0 && (gate === undefined || gate.pass);
  const reportJson = `${JSON.stringify(
    gate === undefined ? { report: outcome.report } : { report: outcome.report, gate },
    null,
    2,
  )}\n`;

  return {
    report: outcome.report,
    trajectories: outcome.trajectories,
    ...(gate !== undefined ? { gate } : {}),
    pass,
    reportJson,
  };
}
