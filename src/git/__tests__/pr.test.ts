import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  draftPullRequest,
  submitPullRequest,
  titleFromBranch,
  type GhRunner,
} from '../pr.js';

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

describe('pull-request helpers', () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-pr-'));
    repo = join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');
    await writeFile(join(repo, 'README.md'), '# test\n', 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');
    git(repo, 'checkout', '-b', 'feat/git-bridge');
    await writeFile(join(repo, 'one.txt'), 'one\n', 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'add one');
    await writeFile(join(repo, 'two.txt'), 'two\n', 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'add two');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('turns a branch name into a title', () => {
    expect(titleFromBranch('feat/cli-git-ide-bridge')).toBe('feat: cli git ide bridge');
    expect(titleFromBranch('fix_gateway-auth')).toBe('fix: gateway auth');
    expect(titleFromBranch('topic')).toBe('Topic');
  });

  it('drafts title, body, commits and diffstat from the branch', async () => {
    const draft = await draftPullRequest({ cwd: repo, base: 'main' });

    expect(draft.head).toBe('feat/git-bridge');
    expect(draft.base).toBe('main');
    expect(draft.title).toBe('feat: git bridge');
    expect(draft.commits).toEqual(['add one', 'add two']);
    expect(draft.diffstat).toContain('one.txt');
    expect(draft.diffstat).toContain('two.txt');
    expect(draft.body).toContain('## Summary');
    expect(draft.body).toContain('- add one');
    expect(draft.body).toContain('`feat/git-bridge` → `main`');
    expect(draft.command).toEqual([
      'pr',
      'create',
      '--base',
      'main',
      '--head',
      'feat/git-bridge',
      '--title',
      'feat: git bridge',
      '--body',
      draft.body,
    ]);
  });

  it('honours explicit title, body and summary overrides', async () => {
    const draft = await draftPullRequest({
      cwd: repo,
      base: 'main',
      title: 'Custom title',
      summary: '- custom summary',
    });
    expect(draft.title).toBe('Custom title');
    expect(draft.body).toContain('- custom summary');
  });

  it('refuses a branch with no commits ahead of the base', async () => {
    git(repo, 'checkout', 'main');
    await expect(draftPullRequest({ cwd: repo, base: 'main', branch: 'main' })).rejects.toThrow(
      /nothing to open/,
    );
  });

  it('is dry-run by default and never calls the forge runner', async () => {
    const draft = await draftPullRequest({ cwd: repo, base: 'main' });
    const gh = vi.fn<GhRunner>();

    const result = await submitPullRequest(draft, gh, { cwd: repo });
    expect(result).toEqual({ dryRun: true, draft });
    expect(gh).not.toHaveBeenCalled();
  });

  it('runs the forge runner only when dry-run is disabled', async () => {
    const draft = await draftPullRequest({ cwd: repo, base: 'main' });
    const gh = vi.fn<GhRunner>().mockResolvedValue({
      stdout: 'https://example.invalid/pr/1\n',
      stderr: '',
      exitCode: 0,
    });

    const result = await submitPullRequest(draft, gh, { cwd: repo, dryRun: false });
    expect(result).toEqual({ dryRun: false, url: 'https://example.invalid/pr/1' });
    expect(gh).toHaveBeenCalledWith(draft.command, { cwd: repo });
  });

  it('surfaces forge failures instead of pretending success', async () => {
    const draft = await draftPullRequest({ cwd: repo, base: 'main' });
    const gh = vi.fn<GhRunner>().mockResolvedValue({ stdout: '', stderr: 'not logged in', exitCode: 4 });

    await expect(submitPullRequest(draft, gh, { cwd: repo, dryRun: false })).rejects.toThrow(
      /gh pr create failed.*not logged in/,
    );
  });

  it('works with an injected git runner', async () => {
    const calls: string[][] = [];
    const draft = await draftPullRequest({
      cwd: '/fake',
      base: 'main',
      branch: 'feat/injected',
      gitRunner: async (command, args) => {
        calls.push([command, ...args]);
        if (args.includes('--show-current')) return { stdout: 'feat/injected\n', stderr: '', exitCode: 0 };
        if (args[0] === 'log') return { stdout: 'subject two\nsubject one\n', stderr: '', exitCode: 0 };
        if (args[0] === 'diff') return { stdout: ' one.ts | 2 ++\n', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    expect(draft.commits).toEqual(['subject one', 'subject two']);
    expect(draft.diffstat).toBe('one.ts | 2 ++');
    expect(calls.every((call) => call[0] === 'git')).toBe(true);
  });
});
