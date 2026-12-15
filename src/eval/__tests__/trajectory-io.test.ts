// Licensed under the Apache License, Version 2.0.
/**
 * Tests for the trajectory persistence boundary: written records are always
 * redacted, and read records are always validated.
 *
 * All secrets below are obviously fake values.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendStep,
  createTrajectory,
  finalizeTrajectory,
  TrajectoryError,
  type TrajectoryRecord,
} from '../trajectory.js';
import { readTrajectoriesJsonl, writeTrajectoriesJsonl } from '../trajectory-io.js';

const FIXED_NOW = '2026-12-15T00:00:00.000Z';
const FAKE_SK_KEY = 'sk-fake-1234567890abcdef';
const FAKE_AWS_KEY = 'AKIAFAKEFAKEFAKE1234';
const FAKE_GITHUB_TOKEN = 'ghp_fakefakefakefakefakefakefake123456';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.fake-signature_123';
const FAKE_PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEfakefakefakefakefake',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trajectory-io-'));
  path = join(dir, 'trajectories.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeRecord(overrides: { content?: string; reason?: string } = {}): TrajectoryRecord {
  const record = createTrajectory({
    runId: 'run-1',
    taskId: 'task-1',
    suite: 'unit',
    model: 'fixture-model',
    startedAt: FIXED_NOW,
  });
  appendStep(record, {
    type: 'message',
    role: 'assistant',
    content: overrides.content ?? 'hello',
    at: FIXED_NOW,
  });
  return record;
}

function recordWithSecrets(): TrajectoryRecord {
  const record = makeRecord({ content: `here is the key ${FAKE_SK_KEY}` });
  appendStep(record, {
    type: 'tool_result',
    toolOutput: `GITHUB_TOKEN=${FAKE_GITHUB_TOKEN}`,
    at: FIXED_NOW,
  });
  appendStep(record, {
    type: 'tool_call',
    toolName: 'read',
    toolInput: {
      nested: { aws: FAKE_AWS_KEY, jwt: `Bearer ${FAKE_JWT}`, pem: FAKE_PEM },
      error: Object.assign(new Error(`boom ${FAKE_SK_KEY}`), { apiKey: FAKE_SK_KEY }),
      buffer: Buffer.from(`API_KEY=${FAKE_AWS_KEY}`),
    },
    at: FIXED_NOW,
  });
  record.fingerprint = { gitSha: 'abc123', note: FAKE_SK_KEY };
  finalizeTrajectory(record, { ok: false, reason: `provider rejected ${FAKE_SK_KEY}` });
  return record;
}

describe('writeTrajectoriesJsonl', () => {
  it('writes one JSON object per line with a trailing newline', async () => {
    await writeTrajectoriesJsonl(path, [makeRecord(), makeRecord({ content: 'second' })]);

    const text = await readFile(path, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(JSON.parse(lines[0]).steps[0].content).toBe('hello');
  });

  it('never writes a planted secret to disk', async () => {
    await writeTrajectoriesJsonl(path, [recordWithSecrets()]);

    const text = await readFile(path, 'utf8');
    for (const secret of [FAKE_SK_KEY, FAKE_GITHUB_TOKEN, FAKE_AWS_KEY, FAKE_JWT, 'MIIEfake']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain('"type":"Buffer"');
  });

  it('redacts errors and buffers inside nested tool inputs', async () => {
    await writeTrajectoriesJsonl(path, [recordWithSecrets()]);

    const [record] = await readTrajectoriesJsonl(path);
    const toolInput = record.steps[2].toolInput as {
      error: Record<string, unknown>;
      buffer: unknown;
    };
    expect(toolInput.error.message).toBe('boom [REDACTED]');
    expect(toolInput.error.apiKey).toBe('[REDACTED]');
    expect(toolInput.buffer).toBe('API_KEY=[REDACTED]');
  });

  it('collapses deeply nested values instead of leaking them', async () => {
    const record = makeRecord();
    let deep: unknown = FAKE_SK_KEY;
    for (let i = 0; i < 20; i += 1) deep = { child: deep };
    appendStep(record, { type: 'tool_call', toolName: 'deep', toolInput: deep, at: FIXED_NOW });

    await writeTrajectoriesJsonl(path, [record]);

    const text = await readFile(path, 'utf8');
    expect(text).not.toContain(FAKE_SK_KEY);
    expect(text).toContain('[DEPTH_LIMIT]');
  });

  it('honors custom redaction options', async () => {
    const record = makeRecord({ content: 'value custom-secret-abc end' });
    await writeTrajectoriesJsonl(path, [record], { patterns: [/custom-secret-[a-z]+/g] });

    const text = await readFile(path, 'utf8');
    expect(text).not.toContain('custom-secret-abc');
    expect(text).toContain('[REDACTED]');
  });

  it('does not mutate the caller records', async () => {
    const record = recordWithSecrets();
    await writeTrajectoriesJsonl(path, [record]);
    expect(record.steps[0].content).toContain(FAKE_SK_KEY);
  });

  it('creates missing parent directories and writes an empty file', async () => {
    const nested = join(dir, 'a', 'b', 'trajectories.jsonl');
    await writeTrajectoriesJsonl(nested, []);
    expect(await readFile(nested, 'utf8')).toBe('');
  });
});

describe('readTrajectoriesJsonl', () => {
  it('round-trips written records as validated trajectories', async () => {
    const original = makeRecord({ content: 'round trip' });
    finalizeTrajectory(original, { ok: true, reason: 'passed', endedAt: FIXED_NOW });
    await writeTrajectoriesJsonl(path, [original]);

    const records = await readTrajectoriesJsonl(path);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(original);
  });

  it('skips blank lines and tolerates CRLF line endings', async () => {
    const line = JSON.stringify(makeRecord());
    await writeFile(path, `\r\n${line}\r\n\r\n${line}\r\n`, 'utf8');

    const records = await readTrajectoriesJsonl(path);
    expect(records).toHaveLength(2);
  });

  it('returns an empty list for an empty file', async () => {
    await writeFile(path, '', 'utf8');
    expect(await readTrajectoriesJsonl(path)).toEqual([]);
  });

  it('rejects invalid JSON with the line number', async () => {
    await writeFile(path, `${JSON.stringify(makeRecord())}\nnot json\n`, 'utf8');
    await expect(readTrajectoriesJsonl(path)).rejects.toThrow(TrajectoryError);
    await expect(readTrajectoriesJsonl(path)).rejects.toThrow(/line 2: invalid JSON/);
  });

  it('rejects an invalid trajectory with the line number and field path', async () => {
    await writeFile(path, `${JSON.stringify({ schemaVersion: 2 })}\n`, 'utf8');
    await expect(readTrajectoriesJsonl(path)).rejects.toThrow(TrajectoryError);
    await expect(readTrajectoriesJsonl(path)).rejects.toThrow(/line 1: schemaVersion/);
  });
});
