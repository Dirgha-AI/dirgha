// Licensed under the Apache License, Version 2.0.
/**
 * Contract tests for the eval verifiers.
 *
 * `verifyArtifact` must contain the artifact inside the task root, require a
 * single-linked regular file, cap the read, and apply the content constraints.
 * `verifyCommand` must run in the task root with a minimal environment, capture
 * both streams, map a timeout to exit code 124 while killing grandchildren, and
 * never reject for a non-zero exit.
 */

import { readFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_ARTIFACT_BYTES, verifyArtifact, verifyCommand } from '../verifier.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'verifier-test-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('verifyArtifact', () => {
  it('passes an existing file with no constraints', async () => {
    await writeFile(join(root, 'artifact.txt'), 'hello world');
    const result = await verifyArtifact(root, { path: 'artifact.txt' });
    expect(result).toEqual({ ok: true, reason: 'artifact passed' });
  });

  it('passes a nested relative path', async () => {
    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'nested', 'out.txt'), 'value=42');
    const result = await verifyArtifact(root, { path: join('nested', 'out.txt') });
    expect(result.ok).toBe(true);
  });

  it('passes containsAnyOf when any token is present', async () => {
    await writeFile(join(root, 'artifact.txt'), 'alpha beta');
    const result = await verifyArtifact(root, {
      path: 'artifact.txt',
      containsAnyOf: ['missing', 'beta'],
    });
    expect(result.ok).toBe(true);
  });

  it('fails containsAnyOf when no token is present', async () => {
    await writeFile(join(root, 'artifact.txt'), 'alpha beta');
    const result = await verifyArtifact(root, {
      path: 'artifact.txt',
      containsAnyOf: ['gamma', 'delta'],
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('lacks any of');
  });

  it('fails excludes when a forbidden token is present', async () => {
    await writeFile(join(root, 'artifact.txt'), 'alpha secret beta');
    const result = await verifyArtifact(root, { path: 'artifact.txt', excludes: ['secret'] });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('forbidden token: secret');
  });

  it('passes excludes when no forbidden token is present', async () => {
    await writeFile(join(root, 'artifact.txt'), 'alpha beta');
    const result = await verifyArtifact(root, { path: 'artifact.txt', excludes: ['secret'] });
    expect(result.ok).toBe(true);
  });

  it('fails without throwing for a missing file', async () => {
    const result = await verifyArtifact(root, { path: 'nope.txt' });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('missing');
  });

  it('fails for a directory', async () => {
    await mkdir(join(root, 'dir'));
    const result = await verifyArtifact(root, { path: 'dir' });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('not a file');
  });

  it('rejects an absolute path outside root', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'verifier-outside-'));
    try {
      await writeFile(join(outside, 'secret.txt'), 'secret');
      const result = await verifyArtifact(root, { path: join(outside, 'secret.txt') });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('escapes root');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects a ../ path that escapes root even when the file exists', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'verifier-outside-'));
    try {
      const target = join(outside, 'secret.txt');
      await writeFile(target, 'secret');
      const result = await verifyArtifact(root, { path: relative(root, target) });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('escapes root');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')('rejects a symlink that points outside root', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'verifier-outside-'));
    try {
      const target = join(outside, 'secret.txt');
      await writeFile(target, 'secret');
      await symlink(target, join(root, 'link.txt'));
      const result = await verifyArtifact(root, { path: 'link.txt' });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('escapes root');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')('rejects a hardlink to a file outside root', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'verifier-outside-'));
    try {
      const target = join(outside, 'secret.txt');
      await writeFile(target, 'TOP SECRET');
      await link(target, join(root, 'hard.txt'));
      const result = await verifyArtifact(root, { path: 'hard.txt' });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('hard links');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects an artifact larger than the default byte cap', async () => {
    await writeFile(join(root, 'big.txt'), Buffer.alloc(MAX_ARTIFACT_BYTES + 1, 0x61));
    const result = await verifyArtifact(root, { path: 'big.txt' });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('exceeds');
  });

  it('honours a per-check byte cap', async () => {
    await writeFile(join(root, 'small.txt'), '0123456789');
    const result = await verifyArtifact(root, { path: 'small.txt', maxBytes: 4 });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('exceeds 4 byte limit');
  });
});

describe('verifyCommand', () => {
  it('captures stdout and passes on exit 0', async () => {
    const result = await verifyCommand(root, 'node -e "process.stdout.write(\'ok\')"');
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('ok');
    expect(result.reason).toBe('command passed');
  });

  it('runs in the task root', async () => {
    await writeFile(join(root, 'marker.txt'), 'from-root');
    const result = await verifyCommand(
      root,
      'node -e "process.stdout.write(require(\'node:fs\').readFileSync(\'marker.txt\', \'utf8\'))"',
    );
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('from-root');
  });

  it('passes the provided env through', async () => {
    const result = await verifyCommand(root, 'node -e "process.stdout.write(process.env.VERIFIER_ENV ?? \'\')"', {
      env: { ...process.env, VERIFIER_ENV: 'from-env' },
    });
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('from-env');
  });

  it('reports a non-zero exit without throwing', async () => {
    const result = await verifyCommand(root, 'node -e "process.exit(3)"');
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.reason).toContain('exit code 3');
  });

  it('captures stderr', async () => {
    const result = await verifyCommand(root, 'node -e "process.stderr.write(\'boom\'); process.exit(2)"');
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('boom');
  });

  it('reports an unknown command without throwing', async () => {
    const result = await verifyCommand(root, 'definitely-not-a-command-xyz');
    expect(result.ok).toBe(false);
    expect(typeof result.exitCode).toBe('number');
    expect(result.exitCode).not.toBe(0);
  });

  it.runIf(process.platform !== 'win32')('kills on timeout with exit code 124', async () => {
    const result = await verifyCommand(root, 'sleep 5', { timeoutMs: 100 });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(124);
    expect(result.reason).toContain('timed out');
  });

  it('does not leak host environment secrets into the command', async () => {
    process.env.VERIFIER_SECRET_PROBE = 'leaked';
    try {
      const result = await verifyCommand(
        root,
        'node -e "process.stdout.write(process.env.VERIFIER_SECRET_PROBE ?? \'absent\')"',
      );
      expect(result.ok).toBe(true);
      expect(result.stdout).toBe('absent');
    } finally {
      delete process.env.VERIFIER_SECRET_PROBE;
    }
  });

  it('passes PATH, HOME and TMPDIR to the command', async () => {
    const result = await verifyCommand(
      root,
      'node -e "process.stdout.write([process.env.PATH, process.env.HOME, process.env.TMPDIR].map(v => v === undefined ? \'unset\' : \'set\').join(\',\'))"',
    );
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('set,set,set');
  });

  it('merges opts.env over the minimal environment', async () => {
    const result = await verifyCommand(
      root,
      'node -e "process.stdout.write(process.env.VERIFIER_ENV ?? \'\')"',
      { env: { VERIFIER_ENV: 'only-extra' } },
    );
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('only-extra');
  });

  it.runIf(process.platform !== 'win32')(
    'kills grandchildren when a command times out',
    async () => {
      const pidFile = join(root, 'grandchild.pid');
      let pid: number | undefined;
      try {
        const result = await verifyCommand(
          root,
          `sleep 30 & echo $! > "${pidFile}"; wait`,
          { timeoutMs: 500 },
        );
        expect(result.ok).toBe(false);
        expect(result.exitCode).toBe(124);
        pid = Number((await readFile(pidFile, 'utf8')).trim());
        expect(Number.isInteger(pid)).toBe(true);
        expect(pid).toBeGreaterThan(0);
        expect(await waitForProcessExit(pid)).toBe(true);
      } finally {
        if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }
    },
  );
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform === 'linux') {
    // Containers whose PID 1 does not reap leave a killed grandchild as a
    // zombie: signal 0 still succeeds, but the process has already exited.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close >= 0) {
        const state = stat.slice(close + 1).trim().split(/\s+/)[0];
        if (state === 'Z' || state === 'X') return false;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    }
  }
  return true;
}

async function waitForProcessExit(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processExists(pid)) {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return !processExists(pid);
}
