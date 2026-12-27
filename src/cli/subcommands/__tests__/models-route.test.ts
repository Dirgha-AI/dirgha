// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for `dirgha models route`.
 *
 * The router is pure, so these tests only exercise argument parsing, the
 * text/JSON output and the exit codes; no provider or network is touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelsSubcommand } from '../models.js';

let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function stdoutText(): string {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
}

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
}

describe('dirgha models route', () => {
  it('prints a ranked decision as text', async () => {
    const code = await modelsSubcommand.run(['route', '--task', 'code', '--budget', 'cheap'], { cwd: '.' });
    expect(code).toBe(0);
    const text = stdoutText();
    expect(text).toContain('route: task=code budget=cheap');
    expect(text).toContain('needs: tools');
    expect(text).toContain('chosen: ');
    expect(text).toContain('ranked:');
    expect(text).toContain('rejected: ');
  });

  it('emits the JSON envelope with --json', async () => {
    const code = await modelsSubcommand.run(
      ['route', '--task', 'vision', '--budget', 'best', '--limit', '2', '--json'],
      { cwd: '.' },
    );
    expect(code).toBe(0);
    const payload = JSON.parse(stdoutText());
    expect(payload.ok).toBe(true);
    expect(payload.data.task).toBe('vision');
    expect(payload.data.budget).toBe('best');
    expect(payload.data.needs).toEqual(['vision']);
    expect(payload.data.chosen.vision).toBe(true);
    expect(payload.data.ranked).toHaveLength(2);
    expect(payload.data.ranked[0].model).toBe(payload.data.chosen.model);
  });

  it('applies needs, price caps and the provider filter', async () => {
    const needs = await modelsSubcommand.run(
      ['route', '--task', 'chat', '--needs', 'tools,vision', '--json'],
      { cwd: '.' },
    );
    expect(needs).toBe(0);
    const needsPayload = JSON.parse(stdoutText());
    expect(needsPayload.data.chosen.tools).toBe(true);
    expect(needsPayload.data.chosen.vision).toBe(true);

    stdout.mockClear();
    const capped = await modelsSubcommand.run(
      ['route', '--task', 'chat', '--max-input-price', '0.5', '--json'],
      { cwd: '.' },
    );
    expect(capped).toBe(0);
    const cappedPayload = JSON.parse(stdoutText());
    expect(cappedPayload.data.chosen.inputPerM).toBeLessThanOrEqual(0.5);
    expect(cappedPayload.data.ranked.every((entry: { inputPerM: number }) => entry.inputPerM <= 0.5)).toBe(true);

    stdout.mockClear();
    const provider = await modelsSubcommand.run(
      ['route', '--task', 'code', '--provider', 'anthropic', '--json'],
      { cwd: '.' },
    );
    expect(provider).toBe(0);
    const providerPayload = JSON.parse(stdoutText());
    expect(providerPayload.data.chosen.provider).toBe('anthropic');
    expect(providerPayload.data.ranked.every((entry: { provider: string }) => entry.provider === 'anthropic')).toBe(true);
  });

  it('exits 1 when no candidate meets the requirements', async () => {
    const code = await modelsSubcommand.run(['route', '--task', 'code', '--provider', 'nope'], { cwd: '.' });
    expect(code).toBe(1);
    expect(stdoutText()).toContain('chosen: none — no candidate meets the requirements');
  });

  it('rejects invalid options with exit code 2', async () => {
    expect(await modelsSubcommand.run(['route', '--task', 'nope'], { cwd: '.' })).toBe(2);
    expect(stderrText()).toContain('unknown task: nope');
    expect(await modelsSubcommand.run(['route', '--budget', 'nope'], { cwd: '.' })).toBe(2);
    expect(stderrText()).toContain('unknown budget: nope');
    expect(await modelsSubcommand.run(['route', '--needs', 'telepathy'], { cwd: '.' })).toBe(2);
    expect(stderrText()).toContain('unknown need: telepathy');
    expect(await modelsSubcommand.run(['route', '--limit', '0'], { cwd: '.' })).toBe(2);
    expect(stderrText()).toContain('--limit must be a positive integer');
    expect(await modelsSubcommand.run(['route', '--max-input-price', 'abc'], { cwd: '.' })).toBe(2);
    expect(stderrText()).toContain('--max-input-price must be a non-negative number');
    expect(await modelsSubcommand.run(['route', '--bogus'], { cwd: '.' })).toBe(2);
    expect(stderrText()).toContain('unknown option: --bogus');
    expect(await modelsSubcommand.run(['route', 'extra'], { cwd: '.' })).toBe(2);
    expect(stderrText()).toContain('unexpected argument: extra');
  });

  it('shows route help', async () => {
    const code = await modelsSubcommand.run(['route', '--help'], { cwd: '.' });
    expect(code).toBe(0);
    expect(stdoutText()).toContain('usage: dirgha models route');
    expect(stdoutText()).toContain('--configured-only');
  });
});
