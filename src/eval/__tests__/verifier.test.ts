// Licensed under the Apache License, Version 2.0.
/**
 * Contract tests for the eval verifiers.
 *
 * `verifyArtifact` must contain the artifact inside the task root, require a
 * regular file, and apply the content constraints. `verifyCommand` must run in
 * the task root, capture both streams, map a timeout to exit code 124, and
 * never reject for a non-zero exit.
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyArtifact, verifyCommand } from '../verifier.js';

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
});
