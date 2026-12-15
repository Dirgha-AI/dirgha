/**
 * Tests for the eval sandbox helpers (src/eval/sandbox.ts).
 *
 * Every fixture is a throwaway directory under os.tmpdir(); nothing here
 * touches the real worktree or the network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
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

async function initRepo(prefix: string): Promise<string> {
  const repo = await scratchDir(prefix);
  await run('git', ['init', '--quiet'], repo);
  await run('git', ['config', 'user.email', 'eval@example.com'], repo);
  await run('git', ['config', 'user.name', 'Eval Sandbox'], repo);
  await run('git', ['config', 'commit.gpgsign', 'false'], repo);
  return repo;
}

async function commitAll(repo: string, message: string): Promise<string> {
  await run('git', ['add', '.'], repo);
  await run('git', ['commit', '--quiet', '-m', message], repo);
  return (await run('git', ['rev-parse', 'HEAD'], repo)).trim();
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

  it('does not throw when concurrent cleanups race', async () => {
    const sandbox = await createSandbox();
    await writeFile(join(sandbox.dir, 'file.txt'), 'data');

    await Promise.all([sandbox.cleanup(), sandbox.cleanup()]);
    await expect(access(sandbox.dir)).rejects.toThrow();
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

  it('rejects a symlink that escapes the root even though the lexical path is inside', async () => {
    const base = await scratchDir('dirgha-inside-');
    const rootDir = join(base, 'root');
    const outside = join(base, 'outside');
    await mkdir(rootDir);
    await mkdir(outside);
    await writeFile(join(outside, 'secret.txt'), 'secret');
    await symlink(outside, join(rootDir, 'link'), 'dir');

    expect(() => assertInside(rootDir, 'link/secret.txt')).toThrow(/escapes sandbox root/);
    // The leaf does not exist yet; the nearest existing ancestor is the escaping link.
    expect(() => assertInside(rootDir, 'link/not-created-yet.txt')).toThrow(/escapes sandbox root/);
  });

  it('accepts a symlink that stays inside the root', async () => {
    const base = await scratchDir('dirgha-inside-ok-');
    const rootDir = join(base, 'root');
    await mkdir(join(rootDir, 'real'), { recursive: true });
    await symlink(join(rootDir, 'real'), join(rootDir, 'link'), 'dir');

    expect(assertInside(rootDir, 'link/file.txt')).toBe(join(resolve(rootDir), 'link', 'file.txt'));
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

  it('rejects option-like and non-oid commits before git can act on them', async () => {
    const repo = await initRepo('dirgha-archive-opt-repo-');
    await writeFile(join(repo, 'file.txt'), 'content\n');
    const commit = await commitAll(repo, 'one');
    const dest = join(await scratchDir('dirgha-archive-opt-dest-'), 'materialized');
    const stolen = join(await scratchDir('dirgha-archive-opt-out-'), 'pwn.tar');

    await expect(materializeGitArchive(repo, `--output=${stolen}`, dest)).rejects.toThrow(/invalid commit/);
    await expect(materializeGitArchive(repo, '--add-file=/etc/hostname', dest)).rejects.toThrow(/invalid commit/);
    await expect(materializeGitArchive(repo, 'HEAD', dest)).rejects.toThrow(/invalid commit/);
    await expect(materializeGitArchive(repo, commit.slice(0, 12), dest)).rejects.toThrow(/invalid commit/);

    await expect(access(stolen)).rejects.toThrow();
    await expect(access(dest)).rejects.toThrow();
  });

  it('creates the destination directory with 0700 permissions', async () => {
    const repo = await initRepo('dirgha-archive-mode-repo-');
    await writeFile(join(repo, 'file.txt'), 'content\n');
    const commit = await commitAll(repo, 'one');
    const dest = join(await scratchDir('dirgha-archive-mode-dest-'), 'materialized');

    await materializeGitArchive(repo, commit, dest);

    expect((await stat(dest)).mode & 0o777).toBe(0o700);
  });

  it('removes symlinks that escape the destination and fails loudly', async () => {
    const repo = await initRepo('dirgha-archive-link-repo-');
    const outside = await scratchDir('dirgha-archive-link-outside-');
    await writeFile(join(outside, 'secret.txt'), 'secret');
    await writeFile(join(repo, 'kept.txt'), 'kept\n');
    await symlink(outside, join(repo, 'escape'), 'dir');
    await symlink('kept.txt', join(repo, 'inside-link'));
    const commit = await commitAll(repo, 'links');
    const dest = join(await scratchDir('dirgha-archive-link-dest-'), 'materialized');

    await expect(materializeGitArchive(repo, commit, dest)).rejects.toThrow(/escaping the destination/);

    await expect(lstat(join(dest, 'escape'))).rejects.toThrow();
    expect(await readFile(join(dest, 'kept.txt'), 'utf8')).toBe('kept\n');
    expect(await readFile(join(dest, 'inside-link'), 'utf8')).toBe('kept\n');
  });

  it('cleans the archive temp dir after a failed extraction', async () => {
    const repo = await initRepo('dirgha-archive-fail-repo-');
    await mkdir(join(repo, 'sub'));
    await writeFile(join(repo, 'sub', 'file.txt'), 'content\n');
    const commit = await commitAll(repo, 'one');
    const dest = join(await scratchDir('dirgha-archive-fail-dest-'), 'materialized');
    // A non-empty directory where tar wants to write a file makes extraction fail.
    await mkdir(join(dest, 'sub', 'file.txt'), { recursive: true });
    await writeFile(join(dest, 'sub', 'file.txt', 'occupied'), 'x');

    // Redirect TMPDIR so the archive temp dir is observable in isolation.
    const isolatedTmp = await scratchDir('dirgha-archive-tmp-');
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = isolatedTmp;
    try {
      // Prove the redirect is live, otherwise the emptiness assertion below is trivial.
      expect(resolve(tmpdir())).toBe(resolve(isolatedTmp));
      await expect(materializeGitArchive(repo, commit, dest)).rejects.toThrow();
      expect(await readdir(isolatedTmp)).toEqual([]);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
  });

  it('cleans a sandbox after a failed extraction', async () => {
    const repo = await initRepo('dirgha-archive-sandbox-repo-');
    await mkdir(join(repo, 'sub'));
    await writeFile(join(repo, 'sub', 'file.txt'), 'content\n');
    const commit = await commitAll(repo, 'one');
    const sandbox = await createSandbox({ prefix: 'dirgha-eval-fail-' });
    await mkdir(join(sandbox.dir, 'sub', 'file.txt'), { recursive: true });
    await writeFile(join(sandbox.dir, 'sub', 'file.txt', 'occupied'), 'x');

    await expect(materializeGitArchive(repo, commit, sandbox.dir)).rejects.toThrow();

    await sandbox.cleanup();
    await expect(access(sandbox.dir)).rejects.toThrow();
    await sandbox.cleanup();
  });
});
