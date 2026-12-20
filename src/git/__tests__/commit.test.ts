import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  commitStaged,
  draftCommitMessage,
  formatSignoff,
  summarizeStagedChanges,
} from '../commit.js';
import { execCommandRunner } from '../runner.js';

const identity = { name: 'Test Author', email: 'test@example.com' };
const gitEnv = {
  GIT_AUTHOR_NAME: identity.name,
  GIT_AUTHOR_EMAIL: identity.email,
  GIT_COMMITTER_NAME: identity.name,
  GIT_COMMITTER_EMAIL: identity.email,
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...gitEnv },
  });
}

describe('commit helpers', () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-commit-'));
    repo = join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', identity.name);
    git(repo, 'config', 'user.email', identity.email);
    await writeFile(join(repo, 'base.txt'), 'base\n', 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('summarises only staged changes', async () => {
    await writeFile(join(repo, 'staged.txt'), 'one\ntwo\n', 'utf8');
    await writeFile(join(repo, 'unstaged.txt'), 'nope\n', 'utf8');
    git(repo, 'add', 'staged.txt');

    const summary = await summarizeStagedChanges(execCommandRunner, repo);
    expect(summary.files).toEqual([{ status: 'A', path: 'staged.txt' }]);
    expect(summary.insertions).toBe(2);
    expect(summary.deletions).toBe(0);
    expect(summary.binaryFiles).toBe(0);
  });

  it('tracks modifications and deletions', async () => {
    await writeFile(join(repo, 'gone.txt'), 'x\n', 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'add gone');
    await writeFile(join(repo, 'base.txt'), 'changed\n', 'utf8');
    git(repo, 'rm', 'gone.txt');
    git(repo, 'add', 'base.txt');

    const summary = await summarizeStagedChanges(execCommandRunner, repo);
    expect(summary.files).toEqual(
      expect.arrayContaining([
        { status: 'M', path: 'base.txt' },
        { status: 'D', path: 'gone.txt' },
      ]),
    );
  });

  it('tracks renames and binary files', async () => {
    git(repo, 'mv', 'base.txt', 'renamed.txt');
    await writeFile(join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
    git(repo, 'add', '.');

    const summary = await summarizeStagedChanges(execCommandRunner, repo);
    expect(summary.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: expect.stringMatching(/^R/), path: 'renamed.txt', from: 'base.txt' }),
        expect.objectContaining({ status: 'A', path: 'blob.bin' }),
      ]),
    );
    expect(summary.binaryFiles).toBe(1);
  });

  it('renders a signed-off conventional message from the summary', async () => {
    await writeFile(join(repo, 'feature.ts'), 'export const x = 1;\n', 'utf8');
    git(repo, 'add', 'feature.ts');
    const summary = await summarizeStagedChanges(execCommandRunner, repo);

    const message = draftCommitMessage({
      summary,
      identity,
      subject: 'add feature module',
      scope: 'git',
      body: 'Why: covered by the staged summary.',
      trailers: ['Refs: C14'],
    });

    expect(message).toBe(
      [
        'feat(git): add feature module',
        '',
        'Why: covered by the staged summary.',
        '',
        'Signed-off-by: Test Author <test@example.com>',
        'Refs: C14',
      ].join('\n'),
    );
  });

  it('derives a subject and body when none are supplied', async () => {
    await writeFile(join(repo, 'a.txt'), 'a\n', 'utf8');
    await writeFile(join(repo, 'b.txt'), 'b\n', 'utf8');
    git(repo, 'add', '.');
    const summary = await summarizeStagedChanges(execCommandRunner, repo);

    const message = draftCommitMessage({ summary, identity });
    expect(message.split('\n')[0]).toBe('feat: update 2 files');
    expect(message).toContain('- A: a.txt');
    expect(message).toContain('- A: b.txt');
    expect(message).toContain('2 insertion(s), 0 deletion(s)');
    expect(message.trimEnd().endsWith('Signed-off-by: Test Author <test@example.com>')).toBe(true);
  });

  it('commits the staged tree with the rendered trailer', async () => {
    await writeFile(join(repo, 'c.txt'), 'c\n', 'utf8');
    git(repo, 'add', 'c.txt');
    const summary = await summarizeStagedChanges(execCommandRunner, repo);
    const message = draftCommitMessage({ summary, identity, subject: 'add c' });

    const result = await commitStaged(execCommandRunner, repo, message);
    expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/);
    const log = git(repo, 'log', '-1', '--format=%B');
    expect(log).toContain('Signed-off-by: Test Author <test@example.com>');
    expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('feat: add c');
  });

  it('rejects an empty message and an invalid identity', async () => {
    await expect(commitStaged(execCommandRunner, repo, '   ')).rejects.toThrow(/empty message/);
    expect(() => formatSignoff({ name: '', email: 'x@example.com' })).toThrow(/name and an email/);
  });
});
