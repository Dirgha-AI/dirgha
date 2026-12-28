import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommandResult, CommandRunner } from '../../git/runner.js';
import { createLocalTicketSource } from '../board.js';
import {
  defaultLoopConfig,
  loopBranchName,
  planLoop,
  readRuns,
  runLoopTick,
  type WorktreeFactory,
} from '../dispatcher.js';
import { readLocks } from '../locks.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-loop-dispatch-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function ok(stdout = ''): CommandResult {
  return { exitCode: 0, stdout, stderr: '' };
}

interface FakeState {
  prState: string;
  lintExit: number;
  removed: string[];
  commands: string[][];
}

function fakeRunner(state: FakeState): CommandRunner {
  return async (command, args) => {
    state.commands.push([command, ...args]);
    const joined = `${command} ${args.join(' ')}`;
    if (command === 'git' && args[0] === 'status') return ok(' M src/work/agent.ts\n?? src/work/__tests__/agent.test.ts\n');
    if (command === 'git' && args[0] === 'add') return ok();
    if (command === 'git' && args[0] === 'commit') return ok();
    if (command === 'git' && args[0] === 'push') return ok();
    if (command === 'git' && args[0] === 'diff') return ok('src/work/agent.ts\nsrc/work/__tests__/agent.test.ts\n');
    if (command === '/bin/sh' && args[1] === 'npm run lint') {
      return state.lintExit === 0 ? ok('lint ok') : { exitCode: 1, stdout: '', stderr: 'eslint error' };
    }
    if (command === '/bin/sh' && (args[1] === 'npm run typecheck' || args[1]?.startsWith('npx vitest'))) return ok('ok');
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'create') {
      return ok('https://github.com/Dirgha-AI/dirgha/pull/999\n');
    }
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'edit') return ok();
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      return ok(JSON.stringify({ state: state.prState, url: 'https://github.com/Dirgha-AI/dirgha/pull/999' }));
    }
    return { exitCode: 1, stdout: '', stderr: `unexpected command: ${joined}` };
  };
}

function fakeWorktrees(state: FakeState): WorktreeFactory {
  return {
    async create(options) {
      return {
        path: join(dir, '.dirgha', 'worktrees', options.branch.replace(/\//g, '_')),
        branch: options.branch,
        repoRoot: options.repoRoot,
        baseCommit: '0'.repeat(40),
      };
    },
    async remove(handle) {
      state.removed.push(handle.path);
    },
  };
}

async function seedTicket(
  source: ReturnType<typeof createLocalTicketSource>,
  title: string,
  scope: string,
  priority = 2,
) {
  return source.create({
    title,
    description: `## Scope\n- ${scope}`,
    labels: ['auto-merge', 'risk:low'],
    priority,
  });
}

describe('loop dispatcher', () => {
  it('plans ready tickets and blocks overlapping scopes', async () => {
    const source = createLocalTicketSource({ cwd: dir });
    const first = await seedTicket(source, 'feat(work): first change', 'src/work/**', 1);
    const second = await seedTicket(source, 'feat(work): second change', 'src/work/agent.ts', 2);
    const third = await seedTicket(source, 'feat(pr): third change', 'src/pr/**', 3);
    const config = defaultLoopConfig(dir);
    const plan = await planLoop({ config, source });
    expect(plan.plans.map((entry) => entry.ticket.externalId)).toEqual([
      first.externalId,
      second.externalId,
      third.externalId,
    ]);
    expect(plan.plans.every((entry) => entry.eligible)).toBe(true);
    expect(loopBranchName(first)).toBe('loop/local-1-feat-work-first-change');
  });

  it('dry run plans without mutating the tracker or locks', async () => {
    const source = createLocalTicketSource({ cwd: dir });
    const ticket = await seedTicket(source, 'feat(work): dry run', 'src/work/**');
    const state: FakeState = { prState: 'OPEN', lintExit: 0, removed: [], commands: [] };
    const config = defaultLoopConfig(dir);
    const result = await runLoopTick(
      { config, source, runner: fakeRunner(state), worktrees: fakeWorktrees(state), worker: async () => ({ exitCode: 0, stdout: 'done', stderr: '' }) },
      { apply: false },
    );
    expect(result.dryRun).toBe(true);
    expect(result.started).toHaveLength(1);
    expect(result.started[0]!.status).toBe('claimed');
    expect(await readLocks(join(dir, '.dirgha', 'loop', 'locks.json'))).toHaveLength(0);
    expect((await source.listReady()).map((entry) => entry.id)).toEqual([ticket.id]);
  });

  it('claims, builds, pre-flights, opens a PR and cleans up after merge', async () => {
    const source = createLocalTicketSource({ cwd: dir });
    const ticket = await seedTicket(source, 'feat(work): add branch to next json', 'src/work/**');
    const state: FakeState = { prState: 'OPEN', lintExit: 0, removed: [], commands: [] };
    const config = defaultLoopConfig(dir, { workerCommand: 'echo implemented' });
    const deps = {
      config,
      source,
      runner: fakeRunner(state),
      worktrees: fakeWorktrees(state),
      worker: async () => ({ exitCode: 0, stdout: 'implemented the change', stderr: '' }),
    };
    const first = await runLoopTick(deps, { apply: true });
    expect(first.started).toHaveLength(1);
    expect(first.started[0]).toMatchObject({ ticket: ticket.id, status: 'pr_open', pr: 999 });
    const locks = await readLocks(join(dir, '.dirgha', 'loop', 'locks.json'));
    expect(locks.map((lock) => lock.ticket)).toEqual([ticket.id]);
    const runs = await readRuns(join(dir, '.dirgha', 'loop', 'runs.jsonl'));
    expect(runs[0]).toMatchObject({ ticket: ticket.id, status: 'pr_open', pr: 999 });
    const open = await source.listOpen();
    expect(open.find((entry) => entry.id === ticket.id)?.status).toBe('in_review');
    const commands = state.commands.map((entry) => entry.join(' '));
    expect(commands.some((line) => line.startsWith('gh pr create'))).toBe(true);
    expect(commands.some((line) => line.includes('--add-label auto-merge'))).toBe(true);
    expect(commands.some((line) => line.includes('git commit -s -m feat(work): add branch to next json (local-1)'))).toBe(true);

    state.prState = 'MERGED';
    const second = await runLoopTick(deps, { apply: true });
    expect(second.synced).toEqual([{ ticket: ticket.id, pr: 999, outcome: 'merged' }]);
    expect(await readLocks(join(dir, '.dirgha', 'loop', 'locks.json'))).toHaveLength(0);
    expect(state.removed).toHaveLength(1);
    const done = await source.listOpen();
    expect(done.find((entry) => entry.id === ticket.id)).toBeUndefined();
    const finalRuns = await readRuns(join(dir, '.dirgha', 'loop', 'runs.jsonl'));
    expect(finalRuns[0]!.status).toBe('merged');
  });

  it('releases the lock and ticket when pre-flight fails', async () => {
    const source = createLocalTicketSource({ cwd: dir });
    const ticket = await seedTicket(source, 'feat(work): broken change', 'src/work/**');
    const state: FakeState = { prState: 'OPEN', lintExit: 1, removed: [], commands: [] };
    const config = defaultLoopConfig(dir, { workerCommand: 'echo implemented' });
    const result = await runLoopTick(
      {
        config,
        source,
        runner: fakeRunner(state),
        worktrees: fakeWorktrees(state),
        worker: async () => ({ exitCode: 0, stdout: 'changed', stderr: '' }),
      },
      { apply: true },
    );
    expect(result.started[0]!.status).toBe('failed');
    expect(result.started[0]!.detail).toContain('pre-flight failed');
    expect(await readLocks(join(dir, '.dirgha', 'loop', 'locks.json'))).toHaveLength(0);
    expect(state.removed).toHaveLength(1);
    const ready = await source.listReady();
    expect(ready.map((entry) => entry.id)).toEqual([ticket.id]);
  });

  it('skips tickets without a declared scope or auto-merge label', async () => {
    const source = createLocalTicketSource({ cwd: dir });
    await source.create({ title: 'no scope', description: 'nothing', labels: ['auto-merge'], priority: 1 });
    await source.create({ title: 'no label', description: '## Scope\n- src/**', labels: ['risk:low'], priority: 2 });
    const config = defaultLoopConfig(dir);
    const plan = await planLoop({ config, source });
    expect(plan.plans.map((entry) => entry.eligible)).toEqual([false, false]);
    expect(plan.plans.map((entry) => entry.reason)).toEqual([
      'no declared scope (add a "## Scope" section or scope:<glob> labels)',
      'auto-merge label missing',
    ]);
  });
});
