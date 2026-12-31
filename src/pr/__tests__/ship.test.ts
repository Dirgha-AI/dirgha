import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execCommandRunner, type CommandResult, type CommandRunner } from '../../git/runner.js';
import type { GhRunner } from '../forge.js';
import { renderShipResult, runShip } from '../ship.js';

const DIFF = [
  'diff --git a/a.txt b/a.txt',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1 +1 @@',
  '-one',
  '+two',
  '',
].join('\n');

const ok = (stdout = ''): CommandResult => ({ stdout, stderr: '', exitCode: 0 });
const HEAD = 'a'.repeat(40);
const BASE = 'c'.repeat(40);

function fakeGit(overrides: { push?: CommandResult } = {}): { runner: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: CommandRunner = async (_command, args) => {
    calls.push(args);
    if (args[0] === 'branch' && args[1] === '--show-current') return ok('feat/x\n');
    if (args[0] === 'log') return ok('feat: change a\n');
    if (args[0] === 'rev-parse') {
      if (args[3] === 'feat/x^{commit}') return ok(`${HEAD}\n`);
      if (args[3] === 'main^{commit}') return ok(`${BASE}\n`);
      return ok();
    }
    if (args[0] === 'diff' && args[1] === '--stat') return ok(' a.txt | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n');
    if (args[0] === 'diff') return ok(DIFF);
    if (args[0] === 'push') return overrides.push ?? ok();
    return ok();
  };
  return { runner, calls };
}

function fakeGh(options: { existing?: Array<{ number: number; url?: string }>; createUrl?: string; commentUrl?: string } = {}): {
  runner: GhRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runner: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'list') return ok(JSON.stringify(options.existing ?? []));
    if (args[0] === 'pr' && args[1] === 'create') {
      return ok(options.createUrl ?? 'https://github.com/o/r/pull/42\n');
    }
    if (args[0] === 'pr' && args[1] === 'comment') {
      return ok(options.commentUrl ?? 'https://github.com/o/r/pull/42#issuecomment-1\n');
    }
    return ok();
  };
  return { runner, calls };
}

describe('runShip', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-ship-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('plans push, open, review and post without changing anything in dry run', async () => {
    const git = fakeGit();
    const gh = fakeGh();
    const result = await runShip({
      cwd: directory,
      base: 'main',
      gitRunner: git.runner,
      ghRunner: gh.runner,
    });
    expect(result.dryRun).toBe(true);
    expect(result.branch).toBe('feat/x');
    expect(result.steps.map((step) => `${step.id}:${step.status}`)).toEqual([
      'push:planned',
      'open:planned',
      'review:done',
      'post:planned',
    ]);
    expect(result.pullRequest.created).toBe(false);
    expect(result.review.files).toBe(1);
    expect(result.review.hunks).toBe(1);
    expect(git.calls).toContainEqual(['rev-parse', '--verify', '--end-of-options', 'feat/x^{commit}']);
    expect(git.calls).toContainEqual(['rev-parse', '--verify', '--end-of-options', 'main^{commit}']);
    expect(git.calls.some((args) => args[0] === 'diff' && args.includes(`${BASE}...${HEAD}`))).toBe(true);
    expect(git.calls.some((args) => args[0] === 'push')).toBe(false);
    expect(gh.calls.some((args) => args[1] === 'create')).toBe(false);
    expect(gh.calls.some((args) => args[1] === 'comment')).toBe(false);
    const rendered = renderShipResult(result);
    expect(rendered).toContain('Ship plan (dry run)');
    expect(rendered).toContain('$ git push -u origin feat/x');
    expect(rendered).toContain('$ gh pr create');
    expect(rendered).toContain('Nothing was pushed, opened or posted');
  });

  it('performs push, open, review and post in order when apply is true', async () => {
    const git = fakeGit();
    const gh = fakeGh();
    const result = await runShip({
      cwd: directory,
      base: 'main',
      apply: true,
      gitRunner: git.runner,
      ghRunner: gh.runner,
    });
    expect(result.dryRun).toBe(false);
    expect(result.steps.map((step) => `${step.id}:${step.status}`)).toEqual([
      'push:done',
      'open:done',
      'review:done',
      'post:done',
    ]);
    expect(result.pullRequest).toEqual({
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      created: true,
      existing: false,
    });
    expect(git.calls.some((args) => args[0] === 'push' && args[1] === '-u')).toBe(true);
    const createIndex = gh.calls.findIndex((args) => args[1] === 'create');
    const commentIndex = gh.calls.findIndex((args) => args[1] === 'comment');
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(commentIndex).toBeGreaterThan(createIndex);
    expect(gh.calls[commentIndex]!.slice(0, 3)).toEqual(['pr', 'comment', '42']);
  });

  it('reuses an existing pull request instead of opening a second one', async () => {
    const git = fakeGit();
    const gh = fakeGh({ existing: [{ number: 12, url: 'https://github.com/o/r/pull/12' }] });
    const result = await runShip({
      cwd: directory,
      base: 'main',
      gitRunner: git.runner,
      ghRunner: gh.runner,
    });
    expect(result.steps.find((step) => step.id === 'open')!.status).toBe('skipped');
    expect(result.pullRequest.existing).toBe(true);
    expect(result.pullRequest.number).toBe(12);
    expect(gh.calls.some((args) => args[1] === 'create')).toBe(false);
    expect(gh.calls.some((args) => args[1] === 'review')).toBe(false);
    expect(result.steps.find((step) => step.id === 'post')!.detail).toContain('PR #12');
  });

  it('skips the review comment when postReview is false', async () => {
    const git = fakeGit();
    const gh = fakeGh();
    const result = await runShip({
      cwd: directory,
      base: 'main',
      postReview: false,
      gitRunner: git.runner,
      ghRunner: gh.runner,
    });
    expect(result.steps.find((step) => step.id === 'post')!.status).toBe('skipped');
    expect(gh.calls.some((args) => args[1] === 'comment')).toBe(false);
  });

  it('stops with an error when the push fails during apply', async () => {
    const git = fakeGit({ push: { stdout: '', stderr: 'rejected: non-fast-forward', exitCode: 1 } });
    const gh = fakeGh();
    await expect(
      runShip({ cwd: directory, base: 'main', apply: true, gitRunner: git.runner, ghRunner: gh.runner }),
    ).rejects.toThrow(/git push failed/);
    expect(gh.calls.some((args) => args[1] === 'create')).toBe(false);
  });

  it('works against a real temporary git repository in dry run', async () => {
    const git = (args: string[]) => execCommandRunner('git', args, { cwd: directory });
    expect((await git(['init', '-q', '-b', 'main'])).exitCode).toBe(0);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test']);
    await writeFile(join(directory, 'a.txt'), 'one\n');
    await git(['add', '.']);
    await git(['commit', '-q', '-m', 'init']);
    await git(['checkout', '-q', '-b', 'feat/x']);
    await writeFile(join(directory, 'a.txt'), 'two\n');
    await git(['add', '.']);
    await git(['commit', '-q', '-m', 'feat: change a']);

    const gh = fakeGh();
    const result = await runShip({
      cwd: directory,
      base: 'main',
      ghRunner: gh.runner,
      gitRunner: execCommandRunner,
    });
    expect(result.dryRun).toBe(true);
    expect(result.draft.head).toBe('feat/x');
    expect(result.draft.title).toBe('feat: x');
    expect(result.review.files).toBe(1);
    expect(result.steps.find((step) => step.id === 'push')!.status).toBe('planned');
  });
});
