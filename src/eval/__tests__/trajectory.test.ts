// Licensed under the Apache License, Version 2.0.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addUsage,
  appendStep,
  createTrajectory,
  finalizeTrajectory,
  parseTrajectory,
  TrajectoryError,
  type TrajectoryRecord,
} from '../trajectory.js';
import type { EvalUsage } from '../types.js';

const FIXED_NOW = '2026-12-15T00:00:00.000Z';

function makeRecord(): TrajectoryRecord {
  return createTrajectory({
    runId: 'run-1',
    taskId: 'task-1',
    suite: 'unit',
    model: 'fixture-model',
    startedAt: FIXED_NOW,
  });
}

function useFixedClock(): void {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(FIXED_NOW));
}

function validRaw(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId: 'run-1',
    taskId: 'task-1',
    suite: 'unit',
    model: 'fixture-model',
    startedAt: FIXED_NOW,
    endedAt: FIXED_NOW,
    ok: false,
    reason: 'task failed',
    steps: [
      { index: 0, at: FIXED_NOW, type: 'message', role: 'system', content: 'be terse' },
      { index: 1, at: FIXED_NOW, type: 'message', role: 'user', content: 'hello' },
      { index: 2, at: FIXED_NOW, type: 'tool_call', toolName: 'read', toolInput: { path: 'a.txt' } },
      { index: 3, at: FIXED_NOW, type: 'tool_result', toolOutput: 'contents', ok: true },
      { index: 4, at: FIXED_NOW, type: 'usage', usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.5 } },
      { index: 5, at: FIXED_NOW, type: 'error', content: 'boom', ok: false },
    ],
    usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.5 },
    fingerprint: { gitSha: 'abc123', dirty: false, tasks: 3 },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createTrajectory', () => {
  it('builds an empty record with a schema version and zeroed usage', () => {
    const record = makeRecord();
    expect(record.schemaVersion).toBe(1);
    expect(record.steps).toEqual([]);
    expect(record.usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(record.startedAt).toBe(FIXED_NOW);
    expect(record.provider).toBeUndefined();
    expect(record.fingerprint).toBeUndefined();
  });

  it('defaults startedAt to the current ISO time', () => {
    useFixedClock();
    const record = createTrajectory({ runId: 'r', taskId: 't', suite: 's', model: 'm' });
    expect(record.startedAt).toBe(FIXED_NOW);
  });

  it('carries the provider and a copy of the fingerprint', () => {
    const fingerprint = { gitSha: 'abc123', dirty: true, tasks: 3 };
    const record = createTrajectory({
      runId: 'r',
      taskId: 't',
      suite: 's',
      model: 'm',
      provider: 'fixture-provider',
      fingerprint,
    });
    expect(record.provider).toBe('fixture-provider');
    expect(record.fingerprint).toEqual(fingerprint);
    expect(record.fingerprint).not.toBe(fingerprint);
  });
});

describe('appendStep', () => {
  it('assigns 0-based indexes that increment', () => {
    const record = makeRecord();
    const first = appendStep(record, { type: 'message', role: 'user', content: 'hello' });
    const second = appendStep(record, { type: 'message', role: 'assistant', content: 'hi' });
    expect(first.index).toBe(0);
    expect(second.index).toBe(1);
    expect(record.steps.map(step => step.index)).toEqual([0, 1]);
  });

  it('keeps an explicit timestamp and defaults a missing one', () => {
    useFixedClock();
    const record = makeRecord();
    const explicit = appendStep(record, {
      type: 'error',
      at: '2026-01-02T03:04:05.000Z',
      content: 'boom',
    });
    const implicit = appendStep(record, { type: 'message', content: 'later' });
    expect(explicit.at).toBe('2026-01-02T03:04:05.000Z');
    expect(implicit.at).toBe(FIXED_NOW);
  });

  it('preserves optional fields and returns the appended step', () => {
    const record = makeRecord();
    const usage = { inputTokens: 3, outputTokens: 4, costUsd: 0.5 };
    const step = appendStep(record, {
      type: 'tool_call',
      role: 'assistant',
      toolName: 'read_file',
      toolInput: { path: 'a.txt' },
      toolOutput: 'contents',
      ok: true,
      usage,
    });
    expect(step).toEqual({
      index: 0,
      at: expect.any(String),
      type: 'tool_call',
      role: 'assistant',
      toolName: 'read_file',
      toolInput: { path: 'a.txt' },
      toolOutput: 'contents',
      ok: true,
      usage,
    });
    expect(record.steps[0]).toBe(step);
  });
});

describe('addUsage', () => {
  it('accumulates partial usage across calls', () => {
    const record = makeRecord();
    addUsage(record, { inputTokens: 10 });
    addUsage(record, { outputTokens: 5, costUsd: 0.25 });
    addUsage(record, { inputTokens: 2, outputTokens: 1, costUsd: 0.5 });
    expect(record.usage).toEqual({ inputTokens: 12, outputTokens: 6, costUsd: 0.75 });
  });

  it('clamps negative and non-finite values to a zero contribution', () => {
    const record = makeRecord();
    addUsage(record, { inputTokens: 7, outputTokens: 8, costUsd: 1 });
    addUsage(record, {
      inputTokens: -3,
      outputTokens: Number.NaN,
      costUsd: Number.POSITIVE_INFINITY,
    });
    expect(record.usage).toEqual({ inputTokens: 7, outputTokens: 8, costUsd: 1 });
  });

  it('leaves usage untouched for an empty update', () => {
    const record = makeRecord();
    addUsage(record, {});
    expect(record.usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
  });

  it('uses the shared EvalUsage shape for record and step usage', () => {
    const usage: EvalUsage = { inputTokens: 1, outputTokens: 2, costUsd: 0.25 };
    const record = makeRecord();
    addUsage(record, usage);
    appendStep(record, { type: 'usage', usage });
    expect(record.usage).toEqual(usage);
    expect(record.steps[0].usage).toEqual(usage);
  });
});

describe('finalizeTrajectory', () => {
  it('sets the outcome fields and returns the same record', () => {
    const record = makeRecord();
    const finalized = finalizeTrajectory(record, {
      ok: true,
      reason: 'passed',
      endedAt: '2026-12-15T01:00:00.000Z',
    });
    expect(finalized).toBe(record);
    expect(record.ok).toBe(true);
    expect(record.reason).toBe('passed');
    expect(record.endedAt).toBe('2026-12-15T01:00:00.000Z');
  });

  it('defaults endedAt to the current ISO time', () => {
    useFixedClock();
    const record = makeRecord();
    finalizeTrajectory(record, { ok: false, reason: 'failed' });
    expect(record.endedAt).toBe(FIXED_NOW);
  });
});

describe('parseTrajectory', () => {
  it('round-trips a full record through JSON', () => {
    const record = makeRecord();
    appendStep(record, { type: 'message', role: 'system', content: 'be terse' });
    appendStep(record, { type: 'tool_call', toolName: 'read', toolInput: { path: 'a.txt' } });
    appendStep(record, { type: 'tool_result', toolOutput: 'contents', ok: true });
    appendStep(record, { type: 'usage', usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.5 } });
    appendStep(record, { type: 'error', content: 'boom', ok: false });
    addUsage(record, { inputTokens: 1, outputTokens: 2, costUsd: 0.5 });
    finalizeTrajectory(record, { ok: false, reason: 'error', endedAt: FIXED_NOW });
    record.provider = 'fixture-provider';
    record.fingerprint = { gitSha: 'abc123', dirty: false, tasks: 5 };

    const parsed = parseTrajectory(JSON.parse(JSON.stringify(record)));
    expect(parsed).toEqual(record);
  });

  it('accepts a minimal record with only required fields', () => {
    const parsed = parseTrajectory({
      schemaVersion: 1,
      runId: 'run-1',
      taskId: 'task-1',
      suite: 'unit',
      model: 'fixture-model',
      startedAt: FIXED_NOW,
      steps: [],
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    });
    expect(parsed.steps).toEqual([]);
    expect(parsed.ok).toBeUndefined();
    expect(parsed.endedAt).toBeUndefined();
    expect(parsed.fingerprint).toBeUndefined();
  });

  it('rejects non-object input', () => {
    for (const raw of [null, undefined, 42, 'x', []]) {
      expect(() => parseTrajectory(raw)).toThrow(TrajectoryError);
    }
  });

  it('rejects an unsupported schema version', () => {
    expect(() => parseTrajectory({ ...validRaw(), schemaVersion: 2 })).toThrow(/schemaVersion/);
  });

  it('names a missing required string', () => {
    const raw = validRaw();
    delete raw.model;
    expect(() => parseTrajectory(raw)).toThrow(TrajectoryError);
    expect(() => parseTrajectory(raw)).toThrow(/model/);
  });

  it('rejects an empty required string', () => {
    expect(() => parseTrajectory({ ...validRaw(), runId: '   ' })).toThrow(/runId/);
  });

  it('rejects a non-array steps field', () => {
    expect(() => parseTrajectory({ ...validRaw(), steps: {} })).toThrow(/steps/);
  });

  it('rejects a malformed step with its path', () => {
    const raw = validRaw();
    (raw.steps as unknown[])[1] = { index: 1, at: FIXED_NOW, type: 'thinking' };
    expect(() => parseTrajectory(raw)).toThrow(/steps\[1\]\.type/);
  });

  it('rejects a negative step index', () => {
    const raw = validRaw();
    (raw.steps as Array<Record<string, unknown>>)[0].index = -1;
    expect(() => parseTrajectory(raw)).toThrow(/steps\[0\]\.index/);
  });

  it('rejects an unknown step role', () => {
    const raw = validRaw();
    (raw.steps as Array<Record<string, unknown>>)[0].role = 'human';
    expect(() => parseTrajectory(raw)).toThrow(/steps\[0\]\.role/);
  });

  it('rejects a non-boolean step ok', () => {
    const raw = validRaw();
    (raw.steps as Array<Record<string, unknown>>)[2].ok = 'yes';
    expect(() => parseTrajectory(raw)).toThrow(/steps\[2\]\.ok/);
  });

  it('rejects invalid record usage with its path', () => {
    const raw = validRaw();
    (raw.usage as Record<string, unknown>).costUsd = -1;
    expect(() => parseTrajectory(raw)).toThrow(/usage\.costUsd/);
  });

  it('rejects invalid step usage with its path', () => {
    const raw = validRaw();
    const steps = raw.steps as Array<Record<string, unknown>>;
    (steps[4].usage as Record<string, unknown>).outputTokens = Number.NaN;
    expect(() => parseTrajectory(raw)).toThrow(/steps\[4\]\.usage\.outputTokens/);
  });

  it('rejects a non-boolean record ok', () => {
    expect(() => parseTrajectory({ ...validRaw(), ok: 'yes' })).toThrow(/ok/);
  });

  it('rejects a fingerprint with unsupported values', () => {
    expect(() =>
      parseTrajectory({ ...validRaw(), fingerprint: { nested: { a: 1 } } }),
    ).toThrow(/fingerprint\.nested/);
  });
});
