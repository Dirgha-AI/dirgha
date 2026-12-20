// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the fixture eval gate: deterministic pass/fail reports,
 * drift failing the suite, optional gate policy and JSON report output.
 */

import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../kernel/types.js';
import { runFixtureEvalSuite } from '../fixture-suite.js';
import {
  recordRunFixture,
  ReplayFixtureError,
  type RecordRunFixtureInput,
  type RunTraceFixture,
} from '../run-fixture.js';

function turns(text: string): AgentEvent[][] {
  return [
    [
      { type: 'text_delta', delta: text },
      { type: 'text_end' },
      { type: 'usage', inputTokens: 4, outputTokens: 2 },
    ],
  ];
}

function input(id: string, text: string): RecordRunFixtureInput {
  return {
    id: `fixture-${id}`,
    model: 'fixture-model',
    providerId: 'fixture-provider',
    task: { id, prompt: `say ${text}` },
    turns: turns(text),
  };
}

function cloneFixture(fixture: RunTraceFixture): RunTraceFixture {
  return JSON.parse(JSON.stringify(fixture)) as RunTraceFixture;
}

describe('runFixtureEvalSuite', () => {
  it('replays recorded fixtures into a deterministic pass report and JSON', async () => {
    const fixtures = [
      await recordRunFixture(input('task-a', 'alpha')),
      await recordRunFixture(input('task-b', 'beta')),
    ];

    const first = await runFixtureEvalSuite(fixtures);
    const second = await runFixtureEvalSuite(fixtures);

    expect(first.pass).toBe(true);
    expect(first.report).toMatchObject({
      suite: 'run-fixtures',
      model: 'fixture-model',
      runAt: '2026-01-01T00:00:00.000Z',
      total: 2,
      passed: 2,
      failed: 0,
    });
    expect(first.report.results.map((result) => result.taskId)).toEqual(['task-a', 'task-b']);
    expect(first.report.results[0]?.ok).toBe(true);
    expect(first.report.results[0]?.reason).toContain('replay matched expected outcome');
    expect(first.reportJson).toBe(second.reportJson);
    const parsed = JSON.parse(first.reportJson) as { report: { passed: number; failed: number } };
    expect(parsed.report).toMatchObject({ passed: 2, failed: 0 });
  });

  it('fails the task and suite on replay drift, naming the drift in the report', async () => {
    const good = await recordRunFixture(input('task-good', 'alpha'));
    const drifted = cloneFixture(await recordRunFixture(input('task-drifted', 'beta')));
    drifted.turns[0].events[0] = { type: 'text_delta', delta: 'different' };

    const outcome = await runFixtureEvalSuite([good, drifted]);

    expect(outcome.pass).toBe(false);
    expect(outcome.report).toMatchObject({ total: 2, passed: 1, failed: 1 });
    const failed = outcome.report.results.find((result) => !result.ok);
    expect(failed?.taskId).toBe('task-drifted');
    expect(failed?.reason).toContain('replay drift: output drift');
    expect(JSON.parse(outcome.reportJson).report.failed).toBe(1);
  });

  it('applies a gate policy over the fixture report', async () => {
    const fixtures = [
      await recordRunFixture(input('task-a', 'alpha')),
      await recordRunFixture(input('task-b', 'beta')),
    ];

    const passing = await runFixtureEvalSuite(fixtures, {
      policy: { minTotal: 2, minLiftPp: 100, requireSignificance: false },
    });
    expect(passing.gate?.pass).toBe(true);
    expect(passing.pass).toBe(true);
    expect(JSON.parse(passing.reportJson).gate.pass).toBe(true);

    const broken = [cloneFixture(fixtures[0]), cloneFixture(fixtures[1])];
    broken[1].expected.digest = '0'.repeat(64);
    const failing = await runFixtureEvalSuite(broken, {
      baseline: passing.report,
      policy: { minTotal: 1 },
    });
    expect(failing.gate?.pass).toBe(false);
    expect(failing.gate?.regressions).toEqual(['task-b']);
    expect(failing.pass).toBe(false);
  });

  it('rejects duplicate fixture task ids', async () => {
    const fixture = await recordRunFixture(input('task-a', 'alpha'));
    await expect(runFixtureEvalSuite([fixture, fixture])).rejects.toThrow(ReplayFixtureError);
  });
});
