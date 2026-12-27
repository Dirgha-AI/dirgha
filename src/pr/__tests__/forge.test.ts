import { describe, expect, it } from 'vitest';
import type { CommandResult } from '../../git/runner.js';
import {
  findPullRequestForBranch,
  postPullRequestComment,
  resolvePullRequestNumber,
  type GhRunner,
} from '../forge.js';
import { StackModelError } from '../types.js';

const ok = (stdout = ''): CommandResult => ({ stdout, stderr: '', exitCode: 0 });
const fail = (stderr: string, exitCode = 1): CommandResult => ({ stdout: '', stderr, exitCode });

describe('findPullRequestForBranch', () => {
  it('returns the open pull request for the branch', async () => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      return ok(JSON.stringify([{ number: 12, url: 'https://github.com/o/r/pull/12' }]));
    };
    const ref = await findPullRequestForBranch(gh, '/repo', 'feat/x');
    expect(ref).toEqual({ number: 12, url: 'https://github.com/o/r/pull/12' });
    expect(calls[0]).toEqual([
      'pr',
      'list',
      '--head',
      'feat/x',
      '--state',
      'open',
      '--limit',
      '1',
      '--json',
      'number,url',
    ]);
  });

  it('returns null when no pull request is open for the branch', async () => {
    const gh: GhRunner = async () => ok('[]');
    expect(await findPullRequestForBranch(gh, '/repo', 'feat/x')).toBeNull();
  });

  it('throws a named error when the forge CLI fails', async () => {
    const gh: GhRunner = async () => fail('not logged in');
    await expect(findPullRequestForBranch(gh, '/repo', 'feat/x')).rejects.toBeInstanceOf(
      StackModelError,
    );
  });
});

describe('resolvePullRequestNumber', () => {
  it('uses an explicit number without calling the forge', async () => {
    let called = false;
    const gh: GhRunner = async () => {
      called = true;
      return ok('{}');
    };
    expect(await resolvePullRequestNumber(gh, '/repo', 7)).toBe(7);
    expect(called).toBe(false);
  });

  it('rejects a non-positive explicit number', async () => {
    const gh: GhRunner = async () => ok('{}');
    await expect(resolvePullRequestNumber(gh, '/repo', 0)).rejects.toBeInstanceOf(StackModelError);
  });

  it('reads the number of the current branch pull request', async () => {
    const gh: GhRunner = async (args) => {
      expect(args).toEqual(['pr', 'view', '--json', 'number']);
      return ok('{"number":31}');
    };
    expect(await resolvePullRequestNumber(gh, '/repo')).toBe(31);
  });

  it('explains how to pass --pr when the branch has no pull request', async () => {
    const gh: GhRunner = async () => fail('no pull requests found for branch');
    await expect(resolvePullRequestNumber(gh, '/repo')).rejects.toThrow(/--pr <number>/);
  });
});

describe('postPullRequestComment', () => {
  it('is a dry run by default and never calls the forge', async () => {
    let called = false;
    const gh: GhRunner = async () => {
      called = true;
      return ok();
    };
    const result = await postPullRequestComment(gh, '/repo', { pr: 5, body: '# Review\n' });
    expect(result.posted).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(result.command).toEqual(['pr', 'comment', '5', '--body-file', '<body.md>']);
    expect(called).toBe(false);
  });

  it('posts the body through a temp file when dryRun is false', async () => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      return ok('https://github.com/o/r/pull/5#issuecomment-9');
    };
    const result = await postPullRequestComment(gh, '/repo', {
      pr: 5,
      body: '# Review\n\nNo findings.\n',
      dryRun: false,
    });
    expect(result.posted).toBe(true);
    expect(result.detail).toContain('issuecomment-9');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 3)).toEqual(['pr', 'comment', '5']);
    expect(calls[0]![3]).toBe('--body-file');
  });

  it('throws a named error when the forge rejects the comment', async () => {
    const gh: GhRunner = async () => fail('HTTP 403');
    await expect(
      postPullRequestComment(gh, '/repo', { pr: 5, body: '# Review\n', dryRun: false }),
    ).rejects.toBeInstanceOf(StackModelError);
  });

  it('refuses an empty body or a missing pull-request number', async () => {
    const gh: GhRunner = async () => ok();
    await expect(postPullRequestComment(gh, '/repo', { pr: 0, body: 'x' })).rejects.toBeInstanceOf(
      StackModelError,
    );
    await expect(postPullRequestComment(gh, '/repo', { pr: 5, body: '  ' })).rejects.toBeInstanceOf(
      StackModelError,
    );
  });
});
