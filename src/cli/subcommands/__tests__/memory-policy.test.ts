// Licensed under the Apache License, Version 2.0.

/**
 * CLI memory write policy: `dirgha memory add` is blocked by default, can be
 * opted in by env or config, and redacts secrets/PII on write.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memorySubcommand } from '../memory.js';

let home: string;
let cwd: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
const savedEnv = {
  HOME: process.env.HOME,
  DIRGHA_MEMORY_WRITES: process.env.DIRGHA_MEMORY_WRITES,
  DIRGHA_MEMORY_REDACT: process.env.DIRGHA_MEMORY_REDACT,
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dirgha-memory-cli-home-'));
  cwd = await mkdtemp(join(tmpdir(), 'dirgha-memory-cli-cwd-'));
  process.env.HOME = home;
  delete process.env.DIRGHA_MEMORY_WRITES;
  delete process.env.DIRGHA_MEMORY_REDACT;
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
}

describe('dirgha memory write policy', () => {
  it('blocks memory add by default with a clear opt-in message', async () => {
    const code = await memorySubcommand.run(['add', 'note', 'desc'], { cwd });

    expect(code).toBe(1);
    expect(stderrText()).toContain('memory writes are disabled');
    await expect(readFile(join(home, '.dirgha', 'memory', 'note.md'), 'utf8')).rejects.toThrow();
  });

  it('opts in via DIRGHA_MEMORY_WRITES=1 and redacts secrets/PII', async () => {
    process.env.DIRGHA_MEMORY_WRITES = '1';
    const code = await memorySubcommand.run(
      ['add', 'note', 'mail person@example.com key sk-abcdefghijklmnop'],
      { cwd },
    );

    expect(code).toBe(0);
    const raw = await readFile(join(home, '.dirgha', 'memory', 'note.md'), 'utf8');
    expect(raw).not.toContain('person@example.com');
    expect(raw).not.toContain('sk-abcdefghijklmnop');
    expect(raw).toContain('[REDACTED]');
  });

  it('opts in via config memory.writes=true', async () => {
    await mkdir(join(home, '.dirgha'), { recursive: true });
    await writeFile(
      join(home, '.dirgha', 'config.json'),
      JSON.stringify({ memory: { writes: true } }),
      'utf8',
    );

    const code = await memorySubcommand.run(['add', 'cfg-note', 'hello'], { cwd });

    expect(code).toBe(0);
    const raw = await readFile(join(home, '.dirgha', 'memory', 'cfg-note.md'), 'utf8');
    expect(raw).toContain('hello');
  });
});
