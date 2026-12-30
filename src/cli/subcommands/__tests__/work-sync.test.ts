import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import type { CommandRunner } from '../../../git/runner.js';
import type { WorkItem } from '../../../work/index.js';

const REPO = 'Dirgha-AI/dirgha';

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

async function runJson(
  cmd: ReturnType<typeof createWorkSubcommand>,
  args: string[],
  cwd: string,
): Promise<{ code: number; json: any; stdout: string; stderr: string }> {
  const cap = captureOutput();
  try {
    const code = await cmd.run(args, { cwd });
    let json: unknown;
    try {
      json = JSON.parse(cap.stdout);
    } catch {
      json = undefined;
    }
    return { code, json, stdout: cap.stdout, stderr: cap.stderr };
  } finally {
    cap.restore();
  }
}

async function seedItems(cwd: string, items: WorkItem[]): Promise<void> {
  await mkdir(join(cwd, '.dirgha/work'), { recursive: true });
  await writeFile(join(cwd, '.dirgha/work/items.json'), `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8');
}

async function readItems(cwd: string): Promise<WorkItem[]> {
  const raw = JSON.parse(await readFile(join(cwd, '.dirgha/work/items.json'), 'utf8')) as { items: WorkItem[] };
  return raw.items;
}

function localItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    source: 'local',
    id: 'local:local-1',
    externalId: 'local-1',
    title: 'Fix parser',
    description: 'Handle empty input.',
    status: 'in_progress',
    labels: [],
    acceptance: [],
    ...overrides,
  };
}

function syncedItem(number: number, overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    source: 'github',
    id: `github:${REPO}#${number}`,
    externalId: String(number),
    title: `Issue ${number}`,
    description: `Body ${number}`,
    status: 'planned',
    labels: [],
    repo: REPO,
    acceptance: [],
    updatedAt: '2026-12-29T00:00:00.000Z',
    externalUpdatedAt: '2026-12-29T00:00:00.000Z',
    lastSyncedAt: '2026-12-29T00:00:00.000Z',
    lastSyncedStatus: 'planned',
    lastSyncedLabels: [],
    ...overrides,
  };
}

interface FakeRunnerOptions {
  pr?: Record<string, unknown>;
  issues?: unknown[];
  openPrs?: unknown[];
  failOn?: string;
}

function fakeRunner(options: FakeRunnerOptions = {}): { runner: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    const key = `${args[0]} ${args[1]}`;
    if (key === 'pr view') {
      if (options.failOn === 'pr view') return { exitCode: 1, stdout: '', stderr: 'not found' };
      return { exitCode: 0, stdout: JSON.stringify(options.pr ?? {}), stderr: '' };
    }
    if (key === 'pr list') return { exitCode: 0, stdout: JSON.stringify(options.openPrs ?? []), stderr: '' };
    if (key === 'issue list') return { exitCode: 0, stdout: JSON.stringify(options.issues ?? []), stderr: '' };
    if (options.failOn === key) return { exitCode: 1, stdout: '', stderr: 'boom' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  return { runner, calls };
}

function prPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 123,
    url: `https://github.com/${REPO}/pull/123`,
    state: 'OPEN',
    isDraft: false,
    reviewDecision: 'REVIEW_REQUIRED',
    baseRefName: 'main',
    headSha: 'abcdef1234567890',
    mergedAt: null,
    headRefName: 'local-1-fix-parser',
    title: 'Fix parser',
    body: 'Preview: https://preview.example.com/pr-123',
    comments: [],
    statusCheckRollup: [],
    ...overrides,
  };
}

describe('dirgha work sync', () => {
  let directory: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-sync-'));
    savedEnv.DIRGHA_WORK_REPO = process.env.DIRGHA_WORK_REPO;
    savedEnv.GITHUB_REPO = process.env.GITHUB_REPO;
    delete process.env.DIRGHA_WORK_REPO;
    delete process.env.GITHUB_REPO;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  it('syncs a merged PR in dry-run then --apply, idempotently', async () => {
    await seedItems(directory, [localItem()]);
    const { runner, calls } = fakeRunner({
      pr: prPayload({
        state: 'MERGED',
        reviewDecision: 'APPROVED',
        mergedAt: '2026-12-30T10:00:00.000Z',
        statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      }),
    });
    const cmd = createWorkSubcommand({ runner });

    const dry = await runJson(cmd, ['sync', 'local-1', '--pr', '123', '--repo', REPO, '--json'], directory);
    expect(dry.code).toBe(0);
    expect(dry.json).toMatchObject({
      dry_run: true,
      mode: 'pr',
      repo: REPO,
      work_item: 'local:local-1',
      status: { nextStatus: 'done', changed: true, completedAt: '2026-12-30T10:00:00.000Z' },
      review: {
        reviewDecision: 'approved',
        previewUrl: 'https://preview.example.com/pr-123',
        previewSource: 'pr-body',
        checks: { total: 1, passing: 1, failing: 0, pending: 0, state: 'success' },
      },
      linked_prs: [123],
      commands: [],
    });
    expect(calls).toEqual([
      [
        'gh',
        'pr',
        'view',
        '123',
        '--repo',
        REPO,
        '--json',
        'number,url,state,isDraft,reviewDecision,baseRefName,headSha,mergedAt,headRefName,title,body,comments,statusCheckRollup',
      ],
    ]);
    expect((await readItems(directory))[0]!.status).toBe('in_progress');

    calls.length = 0;
    const applied = await runJson(cmd, ['sync', 'local-1', '--pr', '123', '--repo', REPO, '--apply', '--json'], directory);
    expect(applied.code).toBe(0);
    expect(applied.json).toMatchObject({
      dry_run: false,
      applied: {
        status_changed: true,
        commented: true,
        preview_url: 'https://preview.example.com/pr-123',
        closed_prs: 0,
      },
    });
    const stored = (await readItems(directory))[0]!;
    expect(stored).toMatchObject({
      status: 'done',
      linkedPrs: [123],
      previewUrl: 'https://preview.example.com/pr-123',
    });
    expect(stored.completedAt).toBe('2026-12-30T10:00:00.000Z');
    expect(stored.comments?.map((entry) => entry.body)).toEqual([
      'PR #123 merged into main; in_progress -> done',
      'PR #123 (head abcdef123456) review: approved; checks: 1/1 checks passing; preview: https://preview.example.com/pr-123',
    ]);

    const again = await runJson(cmd, ['sync', 'local-1', '--pr', '123', '--repo', REPO, '--apply', '--json'], directory);
    expect(again.code).toBe(0);
    expect(again.json).toMatchObject({
      status: { nextStatus: 'done', changed: false },
      review: { changed: false },
      applied: { status_changed: false, commented: false, preview_url: null, closed_prs: 0 },
    });
    expect((await readItems(directory))[0]!.comments).toHaveLength(2);
  });

  it('keeps status on a closed PR and cancels linked PRs with --rule closed:canceled', async () => {
    await seedItems(directory, [localItem({ status: 'in_review' })]);
    const { runner, calls } = fakeRunner({
      pr: prPayload({ state: 'CLOSED', reviewDecision: null, body: '', statusCheckRollup: [] }),
      openPrs: [
        { number: 200, title: 'PR 200', body: '', headRefName: 'local-1-fix-parser', state: 'OPEN', url: `https://github.com/${REPO}/pull/200` },
        { number: 201, title: 'Other', body: 'nothing', headRefName: 'other', state: 'OPEN', url: `https://github.com/${REPO}/pull/201` },
      ],
    });
    const cmd = createWorkSubcommand({ runner });

    const keep = await runJson(cmd, ['sync', 'local-1', '--pr', '123', '--repo', REPO, '--json'], directory);
    expect(keep.code).toBe(0);
    expect(keep.json.status).toMatchObject({ nextStatus: 'in_review', changed: false });
    expect(keep.json.status.activity.type).toBe('pr-closed');
    expect(keep.json.cancel_linked_prs).toBeNull();

    const keepApplied = await runJson(cmd, ['sync', 'local-1', '--pr', '123', '--repo', REPO, '--apply', '--json'], directory);
    expect(keepApplied.code).toBe(0);
    expect(keepApplied.json.applied).toMatchObject({ status_changed: false, commented: true });
    const afterFirstApply = (await readItems(directory))[0]!;
    expect(afterFirstApply.status).toBe('in_review');
    expect(afterFirstApply.comments?.filter((entry) => entry.body.includes('closed unmerged'))).toHaveLength(1);

    const keepAgain = await runJson(cmd, ['sync', 'local-1', '--pr', '123', '--repo', REPO, '--apply', '--json'], directory);
    expect(keepAgain.code).toBe(0);
    expect(keepAgain.json.status).toMatchObject({ nextStatus: 'in_review', changed: false, comment: false });
    expect(keepAgain.json.applied).toMatchObject({ status_changed: false, commented: false });
    const afterSecondApply = (await readItems(directory))[0]!;
    expect(afterSecondApply.comments?.filter((entry) => entry.body.includes('closed unmerged'))).toHaveLength(1);
    expect(afterSecondApply.comments).toHaveLength(afterFirstApply.comments!.length);

    calls.length = 0;
    const dry = await runJson(
      cmd,
      ['sync', 'local-1', '--pr', '123', '--repo', REPO, '--rule', 'closed:canceled', '--json'],
      directory,
    );
    expect(dry.code).toBe(0);
    expect(dry.json.status).toMatchObject({ nextStatus: 'canceled', changed: true });
    expect(dry.json.cancel_linked_prs.prs.map((entry: { number: number }) => entry.number)).toEqual([200]);
    expect(dry.json.commands).toEqual([
      ['pr', 'close', '200', '--repo', REPO, '--comment', 'Linked issue local-1 was cancelled'],
    ]);
    expect(calls.map((call) => call.slice(1, 3).join(' '))).toEqual(['pr view', 'pr list']);
    expect((await readItems(directory))[0]!.status).toBe('in_review');

    calls.length = 0;
    const applied = await runJson(
      cmd,
      ['sync', 'local-1', '--pr', '123', '--repo', REPO, '--rule', 'closed:canceled', '--apply', '--json'],
      directory,
    );
    expect(applied.code).toBe(0);
    expect(applied.json.applied).toMatchObject({ status_changed: true, closed_prs: 1 });
    expect(calls.map((call) => call.slice(1, 3).join(' '))).toEqual(['pr view', 'pr list', 'pr close']);
    const stored = (await readItems(directory))[0]!;
    expect(stored.status).toBe('canceled');
    expect(stored.comments?.some((entry) => entry.body.includes('closed unmerged'))).toBe(true);
  });

  it('syncs issues one-way and two-way with dry-run and --apply', async () => {
    await seedItems(directory, [
      syncedItem(1),
      syncedItem(2, { title: 'Old title', externalUpdatedAt: '2026-12-28T00:00:00.000Z' }),
    ]);
    const issues = [
      { number: 1, title: 'Issue 1', body: 'Body 1', state: 'OPEN', labels: [], assignees: [], updatedAt: '2026-12-29T00:00:00.000Z', url: `https://github.com/${REPO}/issues/1` },
      { number: 2, title: 'New title', body: 'Body 2', state: 'OPEN', labels: [], assignees: [], updatedAt: '2026-12-30T08:00:00.000Z', url: `https://github.com/${REPO}/issues/2` },
      { number: 3, title: 'Brand new', body: 'Body 3', state: 'OPEN', labels: [{ name: 'bug' }], assignees: [], updatedAt: '2026-12-29T00:00:00.000Z', url: `https://github.com/${REPO}/issues/3` },
    ];
    const { runner, calls } = fakeRunner({ issues });
    const cmd = createWorkSubcommand({ runner });

    const dry = await runJson(cmd, ['sync', '--issues', '--repo', REPO, '--json'], directory);
    expect(dry.code).toBe(0);
    expect(dry.json).toMatchObject({
      schema: 'dirgha.work-github-sync.v1',
      dry_run: true,
      repo: REPO,
      direction: 'one-way',
      applied: { created: 0, updated: 0, pushed: 0 },
    });
    expect(dry.json.plan.create).toHaveLength(1);
    expect(dry.json.plan.update).toHaveLength(1);
    expect(dry.json.plan.push).toEqual([]);
    expect(dry.json.plan.skipped).toHaveLength(1);
    expect(calls).toEqual([
      [
        'gh',
        'issue',
        'list',
        '--repo',
        REPO,
        '--state',
        'all',
        '--limit',
        '100',
        '--json',
        'number,title,body,state,labels,assignees,updatedAt,url',
      ],
    ]);
    expect((await readItems(directory)).map((entry) => entry.id)).toEqual([`github:${REPO}#1`, `github:${REPO}#2`]);

    const applied = await runJson(cmd, ['sync', '--issues', '--repo', REPO, '--apply', '--json'], directory);
    expect(applied.code).toBe(0);
    expect(applied.json).toMatchObject({ dry_run: false, applied: { created: 1, updated: 1, pushed: 0 } });
    expect((await readItems(directory)).map((entry) => entry.id)).toEqual([
      `github:${REPO}#1`,
      `github:${REPO}#2`,
      `github:${REPO}#3`,
    ]);

    await seedItems(directory, [
      syncedItem(4, { status: 'in_progress', lastSyncedStatus: 'planned', lastSyncedLabels: [], labels: [] }),
    ]);
    const twoWayRunner = fakeRunner({
      issues: [
        { number: 4, title: 'Issue 4', body: 'Body 4', state: 'OPEN', labels: [], assignees: [], updatedAt: '2026-12-29T00:00:00.000Z', url: `https://github.com/${REPO}/issues/4` },
      ],
    });
    const twoWayCmd = createWorkSubcommand({ runner: twoWayRunner.runner });
    const twoWayDry = await runJson(
      twoWayCmd,
      ['sync', '--issues', '--direction', 'two-way', '--repo', REPO, '--json'],
      directory,
    );
    expect(twoWayDry.code).toBe(0);
    expect(twoWayDry.json.plan.push).toHaveLength(1);
    expect(twoWayDry.json.plan.push[0].commands).toEqual([
      ['issue', 'edit', '4', '--repo', REPO, '--add-label', 'status:in-progress'],
    ]);
    expect(twoWayDry.json.commands).toEqual(twoWayDry.json.plan.push[0].commands);
    expect(twoWayRunner.calls.map((call) => call.slice(1, 3).join(' '))).toEqual(['issue list']);
    expect((await readItems(directory))[0]!.lastSyncedStatus).toBe('planned');

    twoWayRunner.calls.length = 0;
    const twoWayApplied = await runJson(
      twoWayCmd,
      ['sync', '--issues', '--direction', 'two-way', '--repo', REPO, '--apply', '--json'],
      directory,
    );
    expect(twoWayApplied.code).toBe(0);
    expect(twoWayApplied.json).toMatchObject({ dry_run: false, applied: { created: 0, updated: 0, pushed: 1 } });
    expect(twoWayRunner.calls.map((call) => call.slice(1, 3).join(' '))).toEqual(['issue list', 'issue edit']);
    expect((await readItems(directory))[0]!.lastSyncedStatus).toBe('in_progress');
  });

  it('reports errors for missing, conflicting or invalid flags', async () => {
    const { runner } = fakeRunner();
    const cmd = createWorkSubcommand({ runner });

    const noMode = await runJson(cmd, ['sync'], directory);
    expect(noMode.code).toBe(1);
    expect(noMode.stderr).toContain('work sync requires --pr <number> or --issues');

    const both = await runJson(cmd, ['sync', '--pr', '1', '--issues'], directory);
    expect(both.code).toBe(1);
    expect(both.stderr).toContain('either --pr <number> or --issues');

    const noRepo = await runJson(cmd, ['sync', '--issues'], directory);
    expect(noRepo.code).toBe(1);
    expect(noRepo.stderr).toContain('requires --repo owner/name');

    const badDirection = await runJson(cmd, ['sync', '--issues', '--repo', REPO, '--direction', 'sideways'], directory);
    expect(badDirection.code).toBe(1);
    expect(badDirection.stderr).toContain("Unknown sync direction 'sideways'");

    const badRule = await runJson(cmd, ['sync', '--issues', '--repo', REPO, '--rule', 'main:nope'], directory);
    expect(badRule.code).toBe(1);
    expect(badRule.stderr).toContain("Unknown status 'nope'");

    const ruleWithIssues = await runJson(cmd, ['sync', '--issues', '--repo', REPO, '--rule', 'main:done'], directory);
    expect(ruleWithIssues.code).toBe(1);
    expect(ruleWithIssues.stderr).toContain('--rule is only supported with --pr');

    const badPr = await runJson(cmd, ['sync', 'local-1', '--pr', 'abc'], directory);
    expect(badPr.code).toBe(1);
    expect(badPr.stderr).toContain('--pr must be a PR number');

    const missingItem = await runJson(cmd, ['sync', '--pr', '123', '--repo', REPO], directory);
    expect(missingItem.code).toBe(1);
    expect(missingItem.stderr).toContain('requires a work item id');

    await seedItems(directory, [localItem()]);
    const noItemRepo = await runJson(cmd, ['sync', 'local-1', '--pr', '123'], directory);
    expect(noItemRepo.code).toBe(1);
    expect(noItemRepo.stderr).toContain('requires --repo owner/name');

    const failing = createWorkSubcommand({ runner: fakeRunner({ failOn: 'pr view' }).runner });
    const ghFailure = await runJson(failing, ['sync', 'local-1', '--pr', '123', '--repo', REPO], directory);
    expect(ghFailure.code).toBe(1);
    expect(ghFailure.stderr).toContain('gh pr view failed (exit 1): not found');
  });

  it('documents sync in the help text', async () => {
    const cmd = createWorkSubcommand();
    const cap = captureOutput();
    try {
      expect(await cmd.run(['--help'], { cwd: directory })).toBe(0);
      expect(cap.stdout).toContain('sync [<id>] --pr <number>');
      expect(cap.stdout).toContain('sync --issues');
    } finally {
      cap.restore();
    }
  });
});
