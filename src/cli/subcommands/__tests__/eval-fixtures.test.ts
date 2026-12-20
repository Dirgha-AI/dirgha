// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for `dirgha eval fixtures`: recorded run-trace fixtures
 * replay through the loop with no network, produce a JSON report and exit
 * non-zero on drift.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../kernel/types.js';
import {
  recordRunFixture,
  saveRunFixture,
  type RunTraceFixture,
} from '../../../eval/run-fixture.js';
import { evalSubcommand } from '../eval.js';

const TURNS: AgentEvent[][] = [
  [
    { type: 'text_delta', delta: 'done' },
    { type: 'text_end' },
    { type: 'usage', inputTokens: 3, outputTokens: 2 },
  ],
];

let dir: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-eval-fixtures-cli-'));
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function stdoutText(): string {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
}

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
}

async function writeFixture(name: string, fixture: RunTraceFixture): Promise<string> {
  const path = join(dir, name);
  await saveRunFixture(path, fixture);
  return path;
}

async function fixture(): Promise<RunTraceFixture> {
  return recordRunFixture({
    id: 'fixture-cli',
    model: 'fixture-model',
    providerId: 'fixture-provider',
    task: { id: 'task-cli', prompt: 'say done' },
    turns: TURNS,
  });
}

describe('dirgha eval fixtures', () => {
  it('replays recorded fixtures offline and prints a JSON report', async () => {
    const path = await writeFixture('fixture.json', await fixture());

    const code = await evalSubcommand.run(['fixtures', path, '--json'], { cwd: dir });

    expect(code).toBe(0);
    const payload = JSON.parse(stdoutText()) as {
      report: { total: number; passed: number; failed: number; results: Array<{ taskId: string }> };
    };
    expect(payload.report).toMatchObject({ total: 1, passed: 1, failed: 0 });
    expect(payload.report.results[0]?.taskId).toBe('task-cli');
    expect(stderrText()).toBe('');
  });

  it('writes the report JSON to --out', async () => {
    const path = await writeFixture('fixture.json', await fixture());

    const code = await evalSubcommand.run(
      ['fixtures', path, '--out', 'report.json'],
      { cwd: dir },
    );

    expect(code).toBe(0);
    const written = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8')) as {
      report: { passed: number };
    };
    expect(written.report.passed).toBe(1);
  });

  it('exits non-zero when a fixture drifts and reports the drift reason', async () => {
    const drifted = await fixture();
    drifted.expected.digest = '0'.repeat(64);
    const path = await writeFixture('drifted.json', drifted);

    const code = await evalSubcommand.run(['fixtures', path, '--json'], { cwd: dir });

    expect(code).toBe(1);
    const payload = JSON.parse(stdoutText()) as {
      report: { passed: number; failed: number; results: Array<{ reason: string }> };
    };
    expect(payload.report).toMatchObject({ passed: 0, failed: 1 });
    expect(payload.report.results[0]?.reason).toContain('replay drift: output drift');
  });

  it('rejects a fixtures call without paths and a malformed fixture', async () => {
    expect(await evalSubcommand.run(['fixtures'], { cwd: dir })).toBe(2);
    const bad = join(dir, 'bad.json');
    await writeFile(bad, '{"schemaVersion": 1}', 'utf8');
    expect(await evalSubcommand.run(['fixtures', bad], { cwd: dir })).toBe(1);
    expect(stderrText()).toContain('EVAL_ERROR');
  });
});
