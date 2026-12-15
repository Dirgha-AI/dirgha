// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for trajectory replay: a stored JSON Lines file becomes a
 * deterministic `replay` eval report, and an unfinalized record never counts
 * as a pass.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addUsage,
  appendStep,
  createTrajectory,
  finalizeTrajectory,
  TrajectoryError,
  type TrajectoryRecord,
  type TrajectoryUsage,
} from '../trajectory.js';
import { writeTrajectoriesJsonl } from '../trajectory-io.js';
import { replayTrajectories, replayTrajectory, UNFINALIZED_REASON } from '../replay.js';

const START = '2026-12-15T00:00:00.000Z';
const EPOCH = '1970-01-01T00:00:00.000Z';

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'eval-replay-'));
  path = join(dir, 'trajectories.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface MakeRecordOptions {
  taskId?: string;
  model?: string;
  startedAt?: string;
  usage?: Partial<TrajectoryUsage>;
  outcome?: { ok: boolean; reason: string; endedAt?: string };
}

function makeRecord(options: MakeRecordOptions = {}): TrajectoryRecord {
  const record = createTrajectory({
    runId: 'run-1',
    taskId: options.taskId ?? 'task-1',
    suite: 'unit',
    model: options.model ?? 'fixture-model',
    startedAt: options.startedAt ?? START,
  });
  appendStep(record, { type: 'message', role: 'assistant', content: 'hello', at: START });
  addUsage(record, options.usage ?? {});
  if (options.outcome !== undefined) finalizeTrajectory(record, options.outcome);
  return record;
}

describe('replayTrajectory', () => {
  it('derives a passing result from a finalized passing record', () => {
    const record = makeRecord({
      taskId: 'task-pass',
      usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.25 },
      outcome: { ok: true, reason: 'all checks passed', endedAt: '2026-12-15T00:01:00.000Z' },
    });

    expect(replayTrajectory(record)).toEqual({
      taskId: 'task-pass',
      ok: true,
      reason: 'all checks passed',
      durationMs: 0,
      usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.25 },
    });
  });

  it('derives a failing result from a finalized failing record', () => {
    const record = makeRecord({
      taskId: 'task-fail',
      outcome: { ok: false, reason: 'artifact missing', endedAt: '2026-12-15T00:01:00.000Z' },
    });

    expect(replayTrajectory(record)).toMatchObject({
      taskId: 'task-fail',
      ok: false,
      reason: 'artifact missing',
      durationMs: 0,
    });
  });

  it('counts an unfinalized record as a failure with a clear reason', () => {
    const record = makeRecord({ taskId: 'task-open' });
    record.reason = 'crashed mid-run';

    expect(replayTrajectory(record)).toMatchObject({
      taskId: 'task-open',
      ok: false,
      reason: UNFINALIZED_REASON,
      durationMs: 0,
    });
  });

  it('falls back to pass/fail when a finalized reason is blank', () => {
    const passed = makeRecord({ outcome: { ok: true, reason: '   ' } });
    const failed = makeRecord({ outcome: { ok: false, reason: '' } });

    expect(replayTrajectory(passed).reason).toBe('pass');
    expect(replayTrajectory(failed).reason).toBe('fail');
  });

  it('copies usage instead of aliasing the record', () => {
    const record = makeRecord({ usage: { inputTokens: 7, outputTokens: 3, costUsd: 0.5 } });
    const result = replayTrajectory(record);

    expect(result.usage).toEqual(record.usage);
    expect(result.usage).not.toBe(record.usage);
  });

  it('always reports durationMs 0 because step durations are unavailable', () => {
    const record = makeRecord({ outcome: { ok: true, reason: 'pass' } });
    expect(replayTrajectory(record).durationMs).toBe(0);
  });
});

describe('replayTrajectories', () => {
  async function writeMixedFile(): Promise<void> {
    await writeTrajectoriesJsonl(path, [
      makeRecord({
        taskId: 'task-pass',
        model: 'model-a',
        startedAt: '2026-12-15T00:00:00.000Z',
        usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.5 },
        outcome: { ok: true, reason: 'all checks passed', endedAt: '2026-12-15T00:01:00.000Z' },
      }),
      makeRecord({
        taskId: 'task-fail',
        model: 'model-b',
        startedAt: '2026-12-15T00:01:00.000Z',
        usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.25 },
        outcome: { ok: false, reason: 'artifact missing', endedAt: '2026-12-15T00:02:00.000Z' },
      }),
      makeRecord({
        taskId: 'task-open',
        model: 'model-a',
        startedAt: '2026-12-15T00:00:30.000Z',
        usage: { inputTokens: 3, outputTokens: 2, costUsd: 0.1 },
      }),
    ]);
  }

  it('reports pass, fail and unfinalized records from a mixed file', async () => {
    await writeMixedFile();

    const report = await replayTrajectories(path);

    expect(report).toMatchObject({
      suite: 'replay',
      model: 'model-a, model-b',
      runAt: '2026-12-15T00:02:00.000Z',
      total: 3,
      passed: 1,
      failed: 2,
      durationMs: 0,
    });
    expect(report.results.map((result) => result.taskId)).toEqual([
      'task-pass',
      'task-fail',
      'task-open',
    ]);
    expect(report.results.map((result) => result.ok)).toEqual([true, false, false]);
    expect(report.results[1].reason).toBe('artifact missing');
    expect(report.results[2].reason).toBe(UNFINALIZED_REASON);
    expect(report.results[0].usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0.5,
    });
  });

  it('is deterministic: replaying the same file twice yields equal reports', async () => {
    await writeMixedFile();

    expect(await replayTrajectories(path)).toEqual(await replayTrajectories(path));
  });

  it('returns an empty report for an empty file', async () => {
    await writeFile(path, '', 'utf8');

    expect(await replayTrajectories(path)).toEqual({
      suite: 'replay',
      model: 'unknown',
      runAt: EPOCH,
      total: 0,
      passed: 0,
      failed: 0,
      durationMs: 0,
      results: [],
    });
  });

  it('rejects an invalid line through the persistence boundary', async () => {
    await writeFile(path, `${JSON.stringify(makeRecord())}\nnot json\n`, 'utf8');

    await expect(replayTrajectories(path)).rejects.toThrow(TrajectoryError);
    await expect(replayTrajectories(path)).rejects.toThrow(/line 2: invalid JSON/);
  });
});
