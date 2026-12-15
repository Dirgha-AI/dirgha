/**
 * Tests for the eval sandbox helpers (src/eval/sandbox.ts).
 *
 * Every fixture is a throwaway directory under os.tmpdir(); nothing here
 * touches the real worktree or the network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertInside, createSandbox, materializeGitArchive } from '../sandbox.js';

const scratch: string[] = [];

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function run(file: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, { cwd }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolvePromise(stdout);
    });
  });
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('createSandbox', () => {
  it('creates unique directories under the requested parent', async () => {
    const parent = await scratchDir('dirgha-sandbox-parent-');
    const first = await createSandbox({ parent, prefix: 'eval-' });
    const second = await createSandbox({ parent, prefix: 'eval-' });

    expect(first.dir.startsWith(join(parent, 'eval-'))).toBe(true);
    expect(second.dir.startsWith(join(parent, 'eval-'))).toBe(true);
    expect(first.dir).not.toBe(second.dir);

    await first.cleanup();
    await second.cleanup();
  });

  it('defaults to the OS temp directory', async () => {
    const sandbox = await createSandbox({ prefix: 'dirgha-eval-default-' });
    expect(sandbox.dir.startsWith(join(resolve(tmpdir()), 'dirgha-eval-default-'))).toBe(true);
    await sandbox.cleanup();
  });

  it('cleans up recursively and idempotently', async () => {
    const sandbox = await createSandbox();
    await mkdir(join(sandbox.dir, 'nested'), { recursive: true });
    await writeFile(join(sandbox.dir, 'nested', 'file.txt'), 'data');

    await sandbox.cleanup();
    await expect(access(sandbox.dir)).rejects.toThrow();

    await sandbox.cleanup();
  });
});

describe('assertInside', () => {
  const root = join(tmpdir(), 'dirgha-root');

  it('resolves relative targets inside the root', () => {
    expect(assertInside(root, 'a/b.txt')).toBe(join(resolve(root), 'a', 'b.txt'));
  });

  it('accepts absolute targets inside the root', () => {
    const target = join(root, 'a', 'b.txt');
    expect(assertInside(root, target)).toBe(target);
  });

  it('accepts the root itself', () => {
    expect(assertInside(root, '.')).toBe(resolve(root));
  });

  it('rejects .. escapes', () => {
    expect(() => assertInside(root, '../outside.txt')).toThrow(/escapes sandbox root/);
    expect(() => assertInside(root, 'a/../../outside.txt')).toThrow(/escapes sandbox root/);
  });

  it('rejects absolute targets outside the root', () => {
    expect(() => assertInside(root, join(tmpdir(), 'elsewhere', 'file.txt'))).toThrow(/escapes sandbox root/);
  });

  it('rejects sibling paths that share the root prefix', () => {
    expect(() => assertInside(root, `${root}-other/file.txt`)).toThrow(/escapes sandbox root/);
  });
});

describe('materializeGitArchive', () => {
  it('materializes exactly the requested commit and leaves the source repo untouched', async () => {
    const repo = await scratchDir('dirgha-archive-repo-');
    await run('git', ['init', '--quiet'], repo);
    await run('git', ['config', 'user.email', 'eval@example.com'], repo);
    await run('git', ['config', 'user.name', 'Eval Sandbox'], repo);
    await run('git', ['config', 'commit.gpgsign', 'false'], repo);

    await writeFile(join(repo, 'first.txt'), 'first\n');
    await run('git', ['add', 'first.txt'], repo);
    await run('git', ['commit', '--quiet', '-m', 'first'], repo);
    const firstCommit = (await run('git', ['rev-parse', 'HEAD'], repo)).trim();

    await writeFile(join(repo, 'second.txt'), 'second\n');
    await run('git', ['add', 'second.txt'], repo);
    await run('git', ['commit', '--quiet', '-m', 'second'], repo);

    const dest = join(await scratchDir('dirgha-archive-dest-'), 'materialized');
    await materializeGitArchive(repo, firstCommit, dest);

    expect(await readFile(join(dest, 'first.txt'), 'utf8')).toBe('first\n');
    await expect(access(join(dest, 'second.txt'))).rejects.toThrow();
    expect(await readFile(join(repo, 'second.txt'), 'utf8')).toBe('second\n');
  });
});
