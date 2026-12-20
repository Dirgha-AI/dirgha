import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { execCommandRunner, type CommandResult, type CommandRunner } from '../../git/runner.js';
import {
  deriveStacks,
  renderStackStatus,
  restackStacks,
} from '../stack.js';
import { DirtyWorktreeError, StackModelError, type StackPullRequest } from '../types.js';

interface FakeGit {
  runner: CommandRunner;
  calls: string[][];
}

function ok(stdout = ''): CommandResult {
  return { stdout, stderr: '', exitCode: 0 };
}

function fail(stderr = '', exitCode = 1): CommandResult {
  return { stdout: '', stderr, exitCode };
}

function fakeGit(handler: (args: string[]) => CommandResult | undefined): FakeGit {
  const calls: string[][] = [];
  const runner: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    const result = handler(args);
    if (!result) throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    return result;
  };
  return { runner, calls };
}

const chainPrs: StackPullRequest[] = [
  { branch: 'feat/one', base: 'main', number: 1, title: 'One', state: 'merged' },
  { branch: 'feat/two', base: 'feat/one', number: 2, title: 'Two', state: 'open' },
  { branch: 'feat/three', base: 'feat/two', number: 3, title: 'Three', state: 'draft' },
];

describe('stack derivation', () => {
  it('derives chains oldest -> newest with state', () => {
    const chains = deriveStacks([...chainPrs].reverse());
    expect(chains).toHaveLength(1);
    expect(chains[0]!.base).toBe('main');
    expect(chains[0]!.nodes.map((node) => [node.branch, node.state, node.position])).toEqual([
      ['feat/one', 'merged', 0],
      ['feat/two', 'open', 1],
      ['feat/three', 'draft', 2],
    ]);
  });

  it('splits independent stacks deterministically', () => {
    const chains = deriveStacks([
      { branch: 'b', base: 'a', number: 2, state: 'open' },
      { branch: 'a', base: 'main', number: 1, state: 'open' },
      { branch: 'z', base: 'main', number: 3, state: 'closed' },
    ]);
    expect(chains.map((chain) => chain.nodes.map((node) => node.branch))).toEqual([
      ['a', 'b'],
      ['z'],
    ]);
    expect(renderStackStatus(chains)).toContain('Stack on main (2 PRs)');
    expect(renderStackStatus(chains).indexOf('a -> main')).toBeLessThan(
      renderStackStatus(chains).indexOf('b -> a'),
    );
  });

  it('fails closed on duplicate branches and cycles', () => {
    expect(() =>
      deriveStacks([
        { branch: 'a', base: 'main' },
        { branch: 'a', base: 'main' },
      ]),
    ).toThrow(StackModelError);
    expect(() =>
      deriveStacks([
        { branch: 'a', base: 'b' },
        { branch: 'b', base: 'a' },
      ]),
    ).toThrow(/Cycle detected/);
  });

  it('renders deterministic status text', () => {
    const chains = deriveStacks(chainPrs);
    const first = renderStackStatus(chains);
    expect(first).toBe(renderStackStatus(deriveStacks(chainPrs)));
    expect(first).toContain('#1 merged  feat/one -> main');
    expect(first).toContain('#3 draft   feat/three -> feat/two');
    expect(renderStackStatus([])).toBe('No stacked pull requests found.\n');
  });
});

describe('stack restack with fake git runner', () => {
  it('plans in dry-run by default without rebasing', async () => {
    const chains = deriveStacks([
      { branch: 'feat/one', base: 'main', state: 'open' },
      { branch: 'feat/two', base: 'feat/one', state: 'open' },
    ]);
    const git = fakeGit((args) => {
      if (args[0] === 'merge-base') return fail('', 1);
      return undefined;
    });
    const result = await restackStacks({ chains, gitRunner: git.runner, cwd: '/repo' });
    expect(result.dryRun).toBe(true);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({
      branch: 'feat/two',
      target: 'feat/one',
      status: 'needs-restack',
      command: ['git', 'rebase', 'feat/one', 'feat/two'],
    });
    expect(git.calls.some((call) => call[1] === 'rebase')).toBe(false);
    expect(git.calls.some((call) => call[1] === 'status')).toBe(false);
    expect(result.message).toContain('Dry run');
  });

  it('applies rebases onto the updated parent', async () => {
    const chains = deriveStacks([
      { branch: 'feat/one', base: 'main', state: 'open' },
      { branch: 'feat/two', base: 'feat/one', state: 'open' },
    ]);
    const git = fakeGit((args) => {
      if (args[0] === 'status') return ok('');
      if (args[0] === 'merge-base') return fail('', 1);
      if (args[0] === 'rebase') return ok('');
      return undefined;
    });
    const result = await restackStacks({ chains, gitRunner: git.runner, cwd: '/repo', apply: true });
    expect(result.dryRun).toBe(false);
    expect(result.steps[0]!.status).toBe('rebased');
    expect(git.calls).toContainEqual(['git', 'rebase', 'feat/one', 'feat/two']);
    expect(result.message).toContain('1 rebased');
  });

  it('reports already up-to-date children without rebasing', async () => {
    const chains = deriveStacks([
      { branch: 'feat/one', base: 'main', state: 'open' },
      { branch: 'feat/two', base: 'feat/one', state: 'open' },
    ]);
    const git = fakeGit((args) => {
      if (args[0] === 'status') return ok('');
      if (args[0] === 'merge-base') return ok('');
      return undefined;
    });
    const result = await restackStacks({ chains, gitRunner: git.runner, cwd: '/repo', apply: true });
    expect(result.steps[0]!.status).toBe('up-to-date');
    expect(git.calls.some((call) => call[1] === 'rebase')).toBe(false);
    expect(result.message).toContain('0 rebased');
  });

  it('retargets children of a merged parent onto trunk', async () => {
    const chains = deriveStacks([
      { branch: 'feat/one', base: 'main', state: 'merged' },
      { branch: 'feat/two', base: 'feat/one', state: 'open' },
    ]);
    const git = fakeGit((args) => {
      if (args[0] === 'merge-base') {
        expect(args).toEqual(['merge-base', '--is-ancestor', 'main', 'feat/two']);
        return fail('', 1);
      }
      return undefined;
    });
    const result = await restackStacks({ chains, gitRunner: git.runner, cwd: '/repo' });
    expect(result.steps[0]).toMatchObject({
      branch: 'feat/two',
      target: 'main',
      command: ['git', 'rebase', 'main', 'feat/two'],
    });
  });

  it('refuses a dirty worktree before applying', async () => {
    const chains = deriveStacks([
      { branch: 'feat/one', base: 'main', state: 'open' },
      { branch: 'feat/two', base: 'feat/one', state: 'open' },
    ]);
    const git = fakeGit((args) => {
      if (args[0] === 'status') return ok(' M src/a.ts\n?? scratch.txt\n');
      return undefined;
    });
    await expect(
      restackStacks({ chains, gitRunner: git.runner, cwd: '/repo', apply: true }),
    ).rejects.toBeInstanceOf(DirtyWorktreeError);
    expect(git.calls.some((call) => call[1] === 'rebase')).toBe(false);
  });

  it('stops on conflict, aborts the rebase, and does not process later branches', async () => {
    const chains = deriveStacks(chainPrs);
    const git = fakeGit((args) => {
      if (args[0] === 'status') return ok('');
      if (args[0] === 'merge-base') return fail('', 1);
      if (args[0] === 'rebase' && args[1] === '--abort') return ok('');
      if (args[0] === 'rebase') return fail('CONFLICT (content): Merge conflict in src/a.ts\n', 1);
      return undefined;
    });
    const result = await restackStacks({ chains, gitRunner: git.runner, cwd: '/repo', apply: true });
    expect(result.stoppedAt).toMatchObject({ branch: 'feat/two', target: 'main' });
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]!.status).toBe('conflict');
    expect(result.message).toContain("stopped on conflict while rebasing 'feat/two' onto 'main'");
    expect(result.message).toContain('rebase was aborted');
    expect(git.calls).toContainEqual(['git', 'rebase', '--abort']);
    expect(git.calls.some((call) => call.includes('feat/three'))).toBe(false);
  });
});

describe('restack real temp repository', () => {
  it('dry-runs then rebases a child branch onto an advanced parent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dirgha-restack-'));
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    try {
      git('init', '-b', 'main');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test User');
      await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8');
      git('add', 'base.txt');
      git('commit', '-m', 'base');

      git('checkout', '-b', 'feat/one');
      await writeFile(join(dir, 'one.txt'), 'one\n', 'utf8');
      git('add', 'one.txt');
      git('commit', '-m', 'one');

      git('checkout', '-b', 'feat/two');
      await writeFile(join(dir, 'two.txt'), 'two\n', 'utf8');
      git('add', 'two.txt');
      git('commit', '-m', 'two');

      git('checkout', 'feat/one');
      await writeFile(join(dir, 'one-more.txt'), 'more\n', 'utf8');
      git('add', 'one-more.txt');
      git('commit', '-m', 'advance one');

      const chains = deriveStacks([
        { branch: 'feat/one', base: 'main', state: 'open', number: 1 },
        { branch: 'feat/two', base: 'feat/one', state: 'open', number: 2 },
      ]);

      const dry = await restackStacks({ chains, gitRunner: execCommandRunner, cwd: dir });
      expect(dry.dryRun).toBe(true);
      expect(dry.steps.map((step) => step.status)).toEqual(['needs-restack']);

      const applied = await restackStacks({
        chains,
        gitRunner: execCommandRunner,
        cwd: dir,
        apply: true,
      });
      expect(applied.dryRun).toBe(false);
      expect(applied.steps.map((step) => step.status)).toEqual(['rebased']);

      const ancestor = await execCommandRunner(
        'git',
        ['merge-base', '--is-ancestor', 'feat/one', 'feat/two'],
        { cwd: dir },
      );
      expect(ancestor.exitCode).toBe(0);
      expect(git('show', 'feat/two:one-more.txt').trim()).toBe('more');
      expect(git('show', 'feat/two:two.txt').trim()).toBe('two');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
