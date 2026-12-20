import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTaskWorktree,
  listTaskWorktrees,
  removeTaskWorktree,
  WorktreeIsolationError,
} from '../worktrees.js';
import { DEFAULT_TASK_WORKTREE_BASE } from '../worktrees.js';

const gitEnv = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...gitEnv },
  });
}

describe('task worktrees', () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-task-worktree-'));
    repo = join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');
    await writeFile(join(repo, 'README.md'), '# test\n', 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('gives each branch a distinct checkout under the task base', async () => {
    const a = await createTaskWorktree({ repoRoot: repo, branch: 'task/alpha' });
    const b = await createTaskWorktree({ repoRoot: repo, branch: 'task/beta' });

    expect(a.path).not.toBe(b.path);
    expect(a.path.startsWith(realpathSync.native(join(repo, DEFAULT_TASK_WORKTREE_BASE)))).toBe(true);
    expect(b.path.startsWith(realpathSync.native(join(repo, DEFAULT_TASK_WORKTREE_BASE)))).toBe(true);
    expect(git(a.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('task/alpha');
    expect(git(b.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('task/beta');

    await removeTaskWorktree(a, { force: true });
    await removeTaskWorktree(b, { force: true });
  });

  it('keeps working-tree, index and HEAD state independent', async () => {
    const a = await createTaskWorktree({ repoRoot: repo, branch: 'task/isolated-a' });
    const b = await createTaskWorktree({ repoRoot: repo, branch: 'task/isolated-b' });

    await writeFile(join(a.path, 'only-in-a.txt'), 'a\n', 'utf8');
    expect(existsSync(join(b.path, 'only-in-a.txt'))).toBe(false);
    expect(git(a.path, 'status', '--porcelain').trim()).not.toBe('');
    expect(git(b.path, 'status', '--porcelain').trim()).toBe('');

    git(a.path, 'add', '.');
    git(a.path, 'commit', '-m', 'a only');
    const aHead = git(a.path, 'rev-parse', 'HEAD').trim();
    const bHead = git(b.path, 'rev-parse', 'HEAD').trim();
    expect(aHead).not.toBe(bHead);

    await removeTaskWorktree(a, { force: true });
    expect(existsSync(a.path)).toBe(false);
    // Removing a sibling never touches the other checkout.
    expect(existsSync(join(b.path, 'README.md'))).toBe(true);
    expect(git(b.path, 'rev-parse', 'HEAD').trim()).toBe(bHead);

    await removeTaskWorktree(b, { force: true });
  });

  it('lists only task worktrees, not the primary checkout', async () => {
    const handle = await createTaskWorktree({ repoRoot: repo, branch: 'task/listed' });
    const listed = await listTaskWorktrees(repo);

    expect(listed.map((worktree) => worktree.path)).toContain(handle.path);
    expect(listed.some((worktree) => worktree.branch === 'main')).toBe(false);

    await removeTaskWorktree(handle, { force: true });
    expect(await listTaskWorktrees(repo)).toEqual([]);
  });

  it('refuses to reuse a directory owned by a different branch', async () => {
    const first = await createTaskWorktree({ repoRoot: repo, branch: 'task_collision' });
    // `task/collision` slugs to the same directory name as `task_collision`.
    await expect(
      createTaskWorktree({ repoRoot: repo, branch: 'task/collision' }),
    ).rejects.toBeInstanceOf(WorktreeIsolationError);

    await removeTaskWorktree(first, { force: true });
  });

  it('refuses to check the same branch out twice', async () => {
    const first = await createTaskWorktree({ repoRoot: repo, branch: 'task/once' });
    await expect(
      createTaskWorktree({ repoRoot: repo, branch: 'task/once', worktreeBase: 'other-base' }),
    ).rejects.toBeInstanceOf(WorktreeIsolationError);

    await removeTaskWorktree(first, { force: true });
  });
});
