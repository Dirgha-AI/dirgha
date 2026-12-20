// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for deterministic run-trace fixtures: recording a loop run,
 * byte-identical replay with the injected clock/RNG, and named drift errors
 * when the fixture or the loop output changes.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '../../kernel/types.js';
import {
  loadRunFixture,
  parseRunFixture,
  recordRunFixture,
  ReplayDriftError,
  ReplayFixtureError,
  replayRunFixture,
  saveRunFixture,
  serializeReplayOutput,
  type RecordRunFixtureInput,
  type RunTraceFixture,
} from '../run-fixture.js';

const TOOL_TURNS: AgentEvent[][] = [
  [
    { type: 'toolcall_start', id: 'call-1', name: 'fs_read' },
    { type: 'toolcall_end', id: 'call-1', name: 'fs_read', input: { path: 'a.txt' } },
    { type: 'usage', inputTokens: 10, outputTokens: 5 },
  ],
  [
    { type: 'text_delta', delta: 'read it' },
    { type: 'text_end' },
    { type: 'usage', inputTokens: 8, outputTokens: 3 },
  ],
];

function fixtureInput(overrides: Partial<RecordRunFixtureInput> = {}): RecordRunFixtureInput {
  return {
    id: 'fixture-tool-read',
    model: 'fixture-model',
    providerId: 'fixture-provider',
    task: { id: 'task-tool', prompt: 'read a.txt', system: 'be brief', maxTurns: 4 },
    turns: TOOL_TURNS,
    toolResults: [
      { name: 'fs_read', input: { path: 'a.txt' }, content: 'file body', isError: false },
    ],
    ...overrides,
  };
}

async function recorded(overrides: Partial<RecordRunFixtureInput> = {}): Promise<RunTraceFixture> {
  return recordRunFixture(fixtureInput(overrides));
}

function tamper(fixture: RunTraceFixture, mutate: (copy: RunTraceFixture) => void): RunTraceFixture {
  const copy = JSON.parse(JSON.stringify(fixture)) as RunTraceFixture;
  mutate(copy);
  return copy;
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-run-fixture-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('recordRunFixture', () => {
  it('records provider requests/events, tool results and deterministic timestamps', async () => {
    const fixture = await recorded();

    expect(fixture.schemaVersion).toBe(1);
    expect(fixture.id).toBe('fixture-tool-read');
    expect(fixture.provider).toBe('fixture-provider');
    expect(fixture.turns).toHaveLength(2);
    expect(fixture.turns[0].request.messages[0]).toMatchObject({ role: 'system', content: 'be brief' });
    expect(fixture.turns[0].request.messages[1]).toMatchObject({ role: 'user', content: 'read a.txt' });
    const toolMessage = fixture.turns[1].request.messages.at(-1);
    expect(Array.isArray(toolMessage?.content)).toBe(true);
    expect(JSON.stringify(toolMessage?.content)).toContain('file body');
    expect(fixture.toolResults).toEqual([
      { name: 'fs_read', input: { path: 'a.txt' }, content: 'file body', isError: false },
    ]);
    expect(fixture.expected).toMatchObject({
      ok: true,
      reason: 'agent loop stopped: end_turn',
      usage: { inputTokens: 18, outputTokens: 8, costUsd: 0 },
    });
    expect(fixture.expected.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a missing scripted tool result by name', async () => {
    await expect(recorded({ toolResults: [] })).rejects.toThrow(ReplayFixtureError);
  });
});

describe('replayRunFixture', () => {
  it('replays byte-identically across runs with the injected clock/RNG', async () => {
    const fixture = await recorded();

    const first = await replayRunFixture(fixture);
    const second = await replayRunFixture(fixture);

    expect(serializeReplayOutput(first)).toBe(serializeReplayOutput(second));
    expect(first.digest).toBe(fixture.expected.digest);
    expect(first.result).toMatchObject({
      taskId: 'task-tool',
      ok: true,
      reason: 'agent loop stopped: end_turn',
      usage: { inputTokens: 18, outputTokens: 8, costUsd: 0 },
    });
    expect(first.trajectory.runId).toMatch(/^id-/);
    expect(first.trajectory.startedAt).toMatch(/^2026-01-01T00:00:00\.\d{3}Z$/);
    expect(first.trajectory.steps.every((step) => step.at.startsWith('2026-01-01T00:00:00.'))).toBe(true);
  });

  it('fails with ReplayDriftError when the recorded provider request drifts', async () => {
    const fixture = await recorded();
    const drifted = tamper(fixture, (copy) => {
      copy.task.prompt = 'read b.txt';
    });

    await expect(replayRunFixture(drifted)).rejects.toMatchObject({
      name: 'ReplayDriftError',
      kind: 'provider',
    });
    await expect(replayRunFixture(drifted)).rejects.toThrow(/provider request drift at turn 0/);
  });

  it('fails with ReplayDriftError when a recorded tool call drifts', async () => {
    const fixture = await recorded();
    const drifted = tamper(fixture, (copy) => {
      copy.toolResults[0].input = { path: 'other.txt' };
    });

    await expect(replayRunFixture(drifted)).rejects.toThrow(ReplayDriftError);
    await expect(replayRunFixture(drifted)).rejects.toThrow(/tool call drift at call 0/);
  });

  it('fails with ReplayDriftError when the replayed output digest drifts', async () => {
    const fixture = await recorded();
    const drifted = tamper(fixture, (copy) => {
      copy.turns[1].events[0] = { type: 'text_delta', delta: 'changed output' };
    });

    await expect(replayRunFixture(drifted)).rejects.toMatchObject({
      name: 'ReplayDriftError',
      kind: 'output',
    });
    await expect(replayRunFixture(drifted)).rejects.toThrow(/output drift/);
  });

  it('fails with ReplayDriftError when a provider turn is missing', async () => {
    const fixture = await recorded();
    const drifted = tamper(fixture, (copy) => {
      copy.turns.pop();
    });

    await expect(replayRunFixture(drifted)).rejects.toThrow(ReplayDriftError);
    await expect(replayRunFixture(drifted)).rejects.toThrow(/provider response drift at turn 1/);
  });

  it('fails with ReplayDriftError when the expected digest is tampered with', async () => {
    const fixture = await recorded();
    const drifted = tamper(fixture, (copy) => {
      copy.expected.digest = '0'.repeat(64);
    });

    await expect(replayRunFixture(drifted)).rejects.toThrow(/output drift/);
  });
});

describe('fixture persistence and validation', () => {
  it('saves and loads a fixture round-trip', async () => {
    const fixture = await recorded();
    const path = join(dir, 'fixture.json');

    await saveRunFixture(path, fixture);
    const loaded = await loadRunFixture(path);

    expect(loaded).toEqual(fixture);
    expect((await replayRunFixture(loaded)).digest).toBe(fixture.expected.digest);
  });

  it('rejects malformed fixtures with ReplayFixtureError', () => {
    expect(() => parseRunFixture({ schemaVersion: 2 })).toThrow(ReplayFixtureError);
    expect(() => parseRunFixture({ schemaVersion: 1 })).toThrow(ReplayFixtureError);
  });
});
