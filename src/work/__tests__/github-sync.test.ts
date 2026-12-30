import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PR_STATUS_RULES,
  WORK_CANCEL_PRS_SCHEMA,
  WORK_GITHUB_SYNC_SCHEMA,
  WORK_PR_REVIEW_SCHEMA,
  WORK_PR_SYNC_SCHEMA,
  extractPreviewUrl,
  loadSyncRules,
  normalizeGitHubPr,
  normalizeReviewDecision,
  parseRuleFlag,
  planCancelLinkedPrs,
  planPrReviewState,
  planPrStatusSync,
  summarizeChecks,
  syncGithubIssues,
  type GitHubPrSnapshot,
} from '../github-sync.js';
import { statusFromIssue } from '../github-provider.js';
import { WorkItemError, type WorkItem } from '../types.js';
import type { CommandRunner } from '../../git/runner.js';

const REPO = 'Dirgha-AI/dirgha';
const NOW = '2026-12-30T12:00:00.000Z';

function item(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    source: 'local',
    id: 'local:local-1',
    externalId: 'local-1',
    title: 'Fix the parser',
    description: 'Handle empty input.',
    status: 'in_progress',
    labels: [],
    acceptance: [],
    ...overrides,
  };
}

function pr(overrides: Partial<GitHubPrSnapshot> = {}): GitHubPrSnapshot {
  return {
    number: 123,
    url: `https://github.com/${REPO}/pull/123`,
    state: 'open',
    isDraft: false,
    reviewDecision: 'REVIEW_REQUIRED',
    baseRefName: 'main',
    headSha: 'abcdef1234567890',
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

async function seedItems(cwd: string, items: WorkItem[]): Promise<void> {
  await mkdir(join(cwd, '.dirgha/work'), { recursive: true });
  await writeFile(join(cwd, '.dirgha/work/items.json'), `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8');
}

async function readItems(cwd: string): Promise<WorkItem[]> {
  const raw = JSON.parse(await readFile(join(cwd, '.dirgha/work/items.json'), 'utf8')) as { items: WorkItem[] };
  return raw.items;
}

function issue(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `Issue ${number}`,
    body: `Body ${number}`,
    state: 'OPEN',
    labels: [],
    assignees: [],
    updatedAt: '2026-12-29T00:00:00.000Z',
    url: `https://github.com/${REPO}/issues/${number}`,
    ...overrides,
  };
}

describe('PR status automation (D2)', () => {
  it('maps draft, open, approved, changes-requested and merged PRs onto statuses', () => {
    const draft = planPrStatusSync({
      item: item({ status: 'planned' }),
      pr: pr({ isDraft: true }),
      now: NOW,
    });
    expect(draft.schema).toBe(WORK_PR_SYNC_SCHEMA);
    expect(draft).toMatchObject({ nextStatus: 'in_progress', changed: true });
    expect(draft.activity.type).toBe('pr-status');
    expect(draft.activity.body).toContain('draft');

    const open = planPrStatusSync({ item: item(), pr: pr(), now: NOW });
    expect(open).toMatchObject({ nextStatus: 'in_review', changed: true });
    expect(open.reason).toContain('awaiting review');
    expect(open.activity.body).toContain('in_progress -> in_review');

    const approved = planPrStatusSync({
      item: item(),
      pr: pr({ reviewDecision: 'APPROVED' }),
      now: NOW,
    });
    expect(approved).toMatchObject({ nextStatus: 'in_review', changed: true });
    expect(approved.reason).toContain('approved');

    const changes = planPrStatusSync({
      item: item({ status: 'in_review' }),
      pr: pr({ reviewDecision: 'CHANGES_REQUESTED' }),
      now: NOW,
    });
    expect(changes).toMatchObject({ nextStatus: 'in_progress', changed: true });
    expect(changes.reason).toContain('changes requested');

    const merged = planPrStatusSync({
      item: item({ status: 'in_review' }),
      pr: pr({ state: 'merged', mergedAt: '2026-12-30T10:00:00.000Z' }),
      now: NOW,
    });
    expect(merged).toMatchObject({
      nextStatus: 'done',
      changed: true,
      completedAt: '2026-12-30T10:00:00.000Z',
    });
    expect(merged.reason).toBe('PR #123 merged into main');
    expect(merged.activity.body).toContain('in_review -> done');
    expect(merged.comment).toBe(true);
  });

  it('is idempotent when the item already has the target status', () => {
    const plan = planPrStatusSync({
      item: item({ status: 'in_review' }),
      pr: pr({ reviewDecision: 'APPROVED' }),
      now: NOW,
    });
    expect(plan).toMatchObject({ nextStatus: 'in_review', changed: false });
    expect(plan.completedAt).toBeUndefined();
    expect(plan.activity.body).toContain('status already in_review');
  });

  it('applies base-branch rules, overrides and the closed rule', () => {
    const staging = planPrStatusSync({
      item: item({ status: 'in_progress' }),
      pr: pr({ state: 'merged', baseRefName: 'staging', mergedAt: '2026-12-30T10:00:00.000Z' }),
      now: NOW,
    });
    expect(staging).toMatchObject({ nextStatus: 'in_review', changed: true });
    expect(staging.completedAt).toBeUndefined();
    expect(staging.reason).toContain('base rule staging -> in_review');

    const custom = planPrStatusSync({
      item: item({ status: 'in_progress' }),
      pr: pr({ state: 'merged', baseRefName: 'release', mergedAt: '2026-12-30T10:00:00.000Z' }),
      rules: { release: 'done' },
      now: NOW,
    });
    expect(custom).toMatchObject({ nextStatus: 'done', changed: true });

    const unmapped = planPrStatusSync({
      item: item({ status: 'in_progress' }),
      pr: pr({ state: 'merged', baseRefName: 'develop', mergedAt: '2026-12-30T10:00:00.000Z' }),
      now: NOW,
    });
    expect(unmapped).toMatchObject({ nextStatus: 'done', changed: true });

    const mainOverride = planPrStatusSync({
      item: item({ status: 'in_progress' }),
      pr: pr({ state: 'merged', baseRefName: 'main', mergedAt: '2026-12-30T10:00:00.000Z' }),
      rules: { main: 'in_review' },
      now: NOW,
    });
    expect(mainOverride).toMatchObject({ nextStatus: 'in_review', changed: true });

    const closed = planPrStatusSync({
      item: item({ status: 'in_review' }),
      pr: pr({ state: 'closed' }),
      now: NOW,
    });
    expect(closed).toMatchObject({ nextStatus: 'in_review', changed: false, comment: true });
    expect(closed.activity.type).toBe('pr-closed');
    expect(closed.activity.body).toBe('PR #123 closed unmerged; status kept at in_review');

    const closedAgain = planPrStatusSync({
      item: item({ status: 'in_review', comments: [{ at: NOW, body: closed.activity.body }] }),
      pr: pr({ state: 'closed' }),
      now: NOW,
    });
    expect(closedAgain).toMatchObject({ nextStatus: 'in_review', changed: false, comment: false });
    expect(closedAgain.activity.body).toBe(closed.activity.body);

    const closedRule = planPrStatusSync({
      item: item({ status: 'in_review' }),
      pr: pr({ state: 'closed' }),
      rules: { closed: 'canceled' },
      now: NOW,
    });
    expect(closedRule).toMatchObject({ nextStatus: 'canceled', changed: true });
    expect(closedRule.activity.type).toBe('pr-status');
  });

  it('preserves terminal states', () => {
    const plan = planPrStatusSync({
      item: item({ status: 'done' }),
      pr: pr(),
      now: NOW,
    });
    expect(plan).toMatchObject({ nextStatus: 'done', changed: false });
    expect(plan.reason).toContain('terminal state preserved: done');
  });

  it('normalizes review decisions and GitHub PR payloads', () => {
    expect(normalizeReviewDecision('APPROVED')).toBe('approved');
    expect(normalizeReviewDecision('ready')).toBe('approved');
    expect(normalizeReviewDecision('CHANGES_REQUESTED')).toBe('changes_requested');
    expect(normalizeReviewDecision('REVIEW_REQUIRED')).toBe('review_required');
    expect(normalizeReviewDecision('review_requested')).toBe('review_required');
    expect(normalizeReviewDecision(null)).toBe('pending');

    const merged = normalizeGitHubPr({
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      state: 'CLOSED',
      mergedAt: '2026-12-30T00:00:00Z',
      baseRefName: 'main',
      headSha: 'abc',
      isDraft: false,
    });
    expect(merged.state).toBe('merged');
    const closed = normalizeGitHubPr({ number: 8, state: 'CLOSED', baseRefName: 'main', headSha: 'abc' });
    expect(closed.state).toBe('closed');
    expect(() => normalizeGitHubPr({ state: 'OPEN' })).toThrow(WorkItemError);
  });
});

describe('sync rules', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-sync-rules-'));
    await mkdir(join(directory, '.dirgha/work'), { recursive: true });
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('starts from the defaults and merges the rules file and --rule flags', async () => {
    expect(await loadSyncRules({ cwd: directory })).toEqual(DEFAULT_PR_STATUS_RULES);

    await writeFile(
      join(directory, '.dirgha/work/sync-rules.json'),
      JSON.stringify({ rules: { release: 'done', main: 'in_review' } }),
      'utf8',
    );
    const withFile = await loadSyncRules({ cwd: directory });
    expect(withFile).toMatchObject({ main: 'in_review', staging: 'in_review', release: 'done' });

    const withFlags = await loadSyncRules({ cwd: directory, rules: ['release:in_review,closed:canceled'] });
    expect(withFlags).toMatchObject({ release: 'in_review', closed: 'canceled', staging: 'in_review' });
  });

  it('accepts a flat rules file and rejects malformed rules', async () => {
    await writeFile(join(directory, '.dirgha/work/sync-rules.json'), JSON.stringify({ hotfix: 'done' }), 'utf8');
    expect(await loadSyncRules({ cwd: directory })).toMatchObject({ hotfix: 'done', main: 'done' });

    await writeFile(join(directory, '.dirgha/work/sync-rules.json'), '{not json', 'utf8');
    await expect(loadSyncRules({ cwd: directory })).rejects.toThrow(WorkItemError);

    await writeFile(
      join(directory, '.dirgha/work/sync-rules.json'),
      JSON.stringify({ rules: { main: 'shipped' } }),
      'utf8',
    );
    await expect(loadSyncRules({ cwd: directory })).rejects.toThrow(/Unknown status 'shipped'/);

    expect(parseRuleFlag('main:done,staging:in_review')).toEqual([
      ['main', 'done'],
      ['staging', 'in_review'],
    ]);
    expect(() => parseRuleFlag('main')).toThrow(/Invalid --rule/);
    expect(() => parseRuleFlag('main:nope')).toThrow(/Unknown status/);
    expect(() => parseRuleFlag('-bad:done')).toThrow(/Invalid --rule base/);
  });
});

describe('PR review state and preview links', () => {
  it('summarizes checks and extracts the first https URL from the PR body', () => {
    const plan = planPrReviewState({
      item: item(),
      pr: pr({
        reviewDecision: 'APPROVED',
        body: 'Preview: https://preview.example.com/pr/123.',
        statusCheckRollup: [
          { name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
          { name: 'deploy', status: 'IN_PROGRESS', conclusion: null },
        ],
      }),
      now: NOW,
    });
    expect(plan.schema).toBe(WORK_PR_REVIEW_SCHEMA);
    expect(plan.reviewDecision).toBe('approved');
    expect(plan.checks).toEqual({
      total: 3,
      passing: 1,
      failing: 1,
      pending: 1,
      state: 'failure',
      summary: '1/3 checks passing, 1 failing, 1 pending',
    });
    expect(plan.previewUrl).toBe('https://preview.example.com/pr/123');
    expect(plan.previewSource).toBe('pr-body');
    expect(plan.comment).toBe(
      'PR #123 (head abcdef123456) review: approved; checks: 1/3 checks passing, 1 failing, 1 pending; preview: https://preview.example.com/pr/123',
    );
    expect(plan.changed).toBe(true);

    const repeated = planPrReviewState({
      item: item({ comments: [{ at: NOW, body: plan.comment }] }),
      pr: pr({
        reviewDecision: 'APPROVED',
        body: 'Preview: https://preview.example.com/pr/123.',
        statusCheckRollup: [
          { name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
          { name: 'deploy', status: 'IN_PROGRESS', conclusion: null },
        ],
      }),
      now: NOW,
    });
    expect(repeated.changed).toBe(false);
  });

  it('falls back to the newest preview/deploy comment and ignores other comments', () => {
    const fromComment = extractPreviewUrl({
      body: 'No link here',
      comments: [
        { body: 'Deploy preview: https://old.example.com/pr-1', createdAt: '2026-12-29T00:00:00Z' },
        { body: 'Unrelated https://docs.example.com', createdAt: '2026-12-30T01:00:00Z' },
        { body: 'Preview ready at https://new.example.com/pr-123', createdAt: '2026-12-30T02:00:00Z' },
      ],
    });
    expect(fromComment).toEqual({ url: 'https://new.example.com/pr-123', source: 'comment' });

    expect(
      extractPreviewUrl({
        body: null,
        comments: [{ body: 'unrelated https://docs.example.com', createdAt: '2026-12-30T00:00:00Z' }],
      }),
    ).toEqual({});
    expect(extractPreviewUrl({ body: 'http://insecure.example.com' })).toEqual({});
    expect(
      extractPreviewUrl({
        body: 'Fixes #12\nSee https://github.com/o/r/issues/12\nPreview: https://app-preview.example.dev/pr/123',
      }),
    ).toEqual({ url: 'https://app-preview.example.dev/pr/123', source: 'pr-body' });
    expect(extractPreviewUrl({ body: 'See https://github.com/o/r/issues/12 for context' })).toEqual({});
    expect(extractPreviewUrl({ body: 'https://deploy.example.com/build/7' })).toEqual({
      url: 'https://deploy.example.com/build/7',
      source: 'pr-body',
    });
  });

  it('reports no checks and normalizes pending review decisions', () => {
    const plan = planPrReviewState({
      item: item(),
      pr: pr({ reviewDecision: null, statusCheckRollup: [] }),
      now: NOW,
    });
    expect(plan.reviewDecision).toBe('pending');
    expect(plan.checks).toEqual({
      total: 0,
      passing: 0,
      failing: 0,
      pending: 0,
      state: 'none',
      summary: 'no checks reported',
    });
    expect(plan.previewUrl).toBeUndefined();
    expect(summarizeChecks([{ state: 'SUCCESS' }, { state: 'PENDING' }])).toMatchObject({
      passing: 1,
      pending: 1,
      state: 'pending',
    });
  });
});

describe('cancel linked PRs', () => {
  it('plans gh pr close for linked, Fixes and branch-matched open PRs', () => {
    const plan = planCancelLinkedPrs({
      item: item({ status: 'canceled', linkedPrs: [10] }),
      repo: REPO,
      now: NOW,
      prs: [
        pr({ number: 10 }),
        pr({ number: 11, body: 'Fixes local-1' }),
        pr({ number: 12, headRefName: 'local-1-fix-parser', body: '' }),
        pr({ number: 13, body: 'Fixes local-2', headRefName: 'other' }),
        pr({ number: 14, state: 'merged', body: 'Fixes local-1' }),
        pr({ number: 15, headRefName: 'team/local-1-fix-parser', body: '' }),
      ],
    });
    expect(plan.schema).toBe(WORK_CANCEL_PRS_SCHEMA);
    expect(plan.canceled).toBe(true);
    expect(plan.prs.map((entry) => [entry.number, entry.reason])).toEqual([
      [10, 'linked'],
      [11, 'fixes'],
      [12, 'branch'],
      [15, 'branch'],
    ]);
    expect(plan.commands[0]).toEqual([
      'pr',
      'close',
      '10',
      '--repo',
      REPO,
      '--comment',
      'Linked issue local-1 was cancelled',
    ]);
    expect(plan.activity?.body).toContain('#10');
  });

  it('matches numeric ids in Fixes #<n> and returns an empty plan when not canceled', () => {
    const numeric = planCancelLinkedPrs({
      item: item({ id: 'github:o/r#42', externalId: '42', title: 'Bug', status: 'canceled' }),
      prs: [pr({ number: 9, body: 'Fixes #42' })],
    });
    expect(numeric.prs.map((entry) => entry.number)).toEqual([9]);
    expect(numeric.commands[0]).toEqual(['pr', 'close', '9', '--comment', 'Linked issue 42 was cancelled']);

    const active = planCancelLinkedPrs({
      item: item({ status: 'in_review' }),
      prs: [pr({ number: 10, body: 'Fixes local-1' })],
    });
    expect(active).toMatchObject({ canceled: false, prs: [], commands: [] });
  });
});

describe('GitHub issue sync (D3)', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-issue-sync-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('plans and applies a one-way pull idempotently', async () => {
    await seedItems(directory, [syncedItem(1), syncedItem(2, { title: 'Old title', externalUpdatedAt: '2026-12-28T00:00:00.000Z' })]);
    const issues = [
      issue(1),
      issue(2, { title: 'New title', state: 'CLOSED', updatedAt: '2026-12-30T08:00:00.000Z' }),
      issue(3, { title: 'Brand new', labels: [{ name: 'bug' }], assignees: [{ login: 'salik' }], body: '## Acceptance\n- [ ] works' }),
    ];
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === 'issue' && args[1] === 'list') return { exitCode: 0, stdout: JSON.stringify(issues), stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const dry = await syncGithubIssues({ cwd: directory, repo: REPO, direction: 'one-way', apply: false, runner, now: NOW });
    expect(dry.schema).toBe(WORK_GITHUB_SYNC_SCHEMA);
    expect(dry.dryRun).toBe(true);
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
    expect(dry.plan.create.map((entry) => entry.item.id)).toEqual([`github:${REPO}#3`]);
    expect(dry.plan.update.map((entry) => entry.issueNumber)).toEqual([2]);
    expect(dry.plan.update[0]!.changes).toEqual(expect.arrayContaining(['title', 'status: planned -> done']));
    expect(dry.plan.push).toEqual([]);
    expect(dry.plan.skipped.map((entry) => entry.issueNumber)).toEqual([1]);
    expect((await readItems(directory)).map((entry) => entry.title)).toEqual(['Issue 1', 'Old title']);

    calls.length = 0;
    const applied = await syncGithubIssues({ cwd: directory, repo: REPO, direction: 'one-way', apply: true, runner, now: NOW });
    expect(applied.dryRun).toBe(false);
    expect(applied.applied).toEqual({ created: 1, updated: 1, pushed: 0 });
    expect(calls.map((call) => call.slice(1, 3).join(' '))).toEqual(['issue list']);
    const items = await readItems(directory);
    expect(items.map((entry) => entry.id)).toEqual([
      `github:${REPO}#1`,
      `github:${REPO}#2`,
      `github:${REPO}#3`,
    ]);
    const created = items[2]!;
    expect(created).toMatchObject({
      source: 'github',
      externalId: '3',
      title: 'Brand new',
      status: 'planned',
      labels: ['bug'],
      assignee: 'salik',
      repo: REPO,
      acceptance: ['works'],
      externalUpdatedAt: '2026-12-29T00:00:00.000Z',
      lastSyncedAt: NOW,
      lastSyncedStatus: 'planned',
      lastSyncedLabels: ['bug'],
    });
    expect(items[1]).toMatchObject({
      title: 'New title',
      status: 'done',
      externalUpdatedAt: '2026-12-30T08:00:00.000Z',
    });

    const again = await syncGithubIssues({ cwd: directory, repo: REPO, direction: 'one-way', apply: true, runner, now: '2026-12-30T13:00:00.000Z' });
    expect(again.plan.create).toEqual([]);
    expect(again.plan.update).toEqual([]);
    expect(again.plan.push).toEqual([]);
    expect(again.plan.skipped.map((entry) => entry.issueNumber).sort()).toEqual([1, 2, 3]);
  });

  it('plans two-way pushes for local status, label and comment changes only with --apply', async () => {
    await seedItems(directory, [
      syncedItem(5, {
        title: 'Issue 5',
        description: 'Body 5',
        status: 'in_progress',
        labels: ['bug'],
        lastSyncedLabels: [],
        comments: [{ at: '2026-12-30T01:00:00.000Z', body: 'local note' }],
      }),
    ]);
    const issues = [issue(5)];
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === 'issue' && args[1] === 'list') return { exitCode: 0, stdout: JSON.stringify(issues), stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const dry = await syncGithubIssues({ cwd: directory, repo: REPO, direction: 'two-way', apply: false, runner, now: NOW });
    expect(dry.plan.update).toEqual([]);
    expect(dry.plan.push).toHaveLength(1);
    const push = dry.plan.push[0]!;
    expect(push.itemId).toBe(`github:${REPO}#5`);
    expect(push.changes).toEqual(
      expect.arrayContaining(['status: planned -> in_progress', 'labels: +bug', 'comment: local note']),
    );
    expect(push.commands).toEqual([
      ['issue', 'comment', '5', '--repo', REPO, '--body', 'local note'],
      ['issue', 'edit', '5', '--repo', REPO, '--add-label', 'status:in-progress', '--add-label', 'bug'],
    ]);
    expect(dry.commands).toEqual(push.commands);
    expect(calls.map((call) => call.slice(1, 3).join(' '))).toEqual(['issue list']);
    expect((await readItems(directory))[0]!.lastSyncedStatus).toBe('planned');

    calls.length = 0;
    const applied = await syncGithubIssues({ cwd: directory, repo: REPO, direction: 'two-way', apply: true, runner, now: NOW });
    expect(applied.applied).toEqual({ created: 0, updated: 0, pushed: 1 });
    expect(calls.map((call) => call.slice(1, 3).join(' '))).toEqual(['issue list', 'issue comment', 'issue edit']);
    expect(applied.commands).toEqual(push.commands);
    const stored = (await readItems(directory))[0]!;
    expect(stored).toMatchObject({
      status: 'in_progress',
      lastSyncedStatus: 'in_progress',
      lastSyncedLabels: ['bug'],
      lastSyncedAt: NOW,
    });

    const again = await syncGithubIssues({
      cwd: directory,
      repo: REPO,
      direction: 'two-way',
      apply: true,
      runner,
      now: '2026-12-30T13:00:00.000Z',
    });
    expect(again.plan.push).toEqual([]);
    expect(again.plan.skipped.map((entry) => entry.issueNumber)).toEqual([5]);
  });

  it('closes the issue and its linked PRs when a two-way push cancels the item', async () => {
    await seedItems(directory, [
      syncedItem(5, {
        status: 'canceled',
        lastSyncedStatus: 'in_progress',
        externalUpdatedAt: '2026-12-29T00:00:00.000Z',
      }),
    ]);
    const result = await syncGithubIssues({
      cwd: directory,
      repo: REPO,
      direction: 'two-way',
      apply: false,
      now: NOW,
      issues: [issue(5)],
      openPrs: [pr({ number: 77, body: 'Fixes 5' }), pr({ number: 78, body: 'unrelated', headRefName: 'other' })],
    });
    expect(result.plan.push).toHaveLength(1);
    expect(result.plan.push[0]!.commands).toEqual([
      ['issue', 'close', '5', '--repo', REPO, '--reason', 'not planned'],
      ['pr', 'close', '77', '--repo', REPO, '--comment', 'Linked issue 5 was cancelled'],
    ]);
    expect(result.plan.push[0]!.changes).toContain('cancel linked PRs: #77');
  });

  it('does not push when the remote also changed (remote wins the conflict)', async () => {
    await seedItems(directory, [
      syncedItem(5, {
        status: 'in_progress',
        lastSyncedStatus: 'planned',
        externalUpdatedAt: '2026-12-29T00:00:00.000Z',
      }),
    ]);
    const result = await syncGithubIssues({
      cwd: directory,
      repo: REPO,
      direction: 'two-way',
      apply: false,
      now: NOW,
      issues: [issue(5, { title: 'Remote title', updatedAt: '2026-12-30T06:00:00.000Z' })],
    });
    expect(result.plan.update).toHaveLength(1);
    expect(result.plan.update[0]!.changes).toEqual(expect.arrayContaining(['title', 'status: in_progress -> planned']));
    expect(result.plan.push).toEqual([]);
    expect(result.plan.skipped[0]!.reason).toContain('conflict: remote changed since last sync');
  });

  it('round-trips status labels and closed issues without reverting the local status', async () => {
    expect(statusFromIssue({ number: 1, title: 't', state: 'OPEN', labels: [{ name: 'status:triage' }] })).toBe('triage');
    expect(statusFromIssue({ number: 1, title: 't', state: 'OPEN', labels: [{ name: 'status:backlog' }] })).toBe('backlog');
    expect(statusFromIssue({ number: 1, title: 't', state: 'OPEN', labels: [{ name: 'status:planned' }] })).toBe('planned');
    expect(statusFromIssue({ number: 1, title: 't', state: 'OPEN', labels: [{ name: 'status:canceled' }] })).toBe('canceled');
    expect(
      statusFromIssue({ number: 1, title: 't', state: 'CLOSED', labels: [{ name: 'status:in-progress' }] }),
    ).toBe('done');
    expect(
      statusFromIssue({ number: 1, title: 't', state: 'CLOSED', labels: [{ name: 'status:canceled' }] }),
    ).toBe('canceled');

    await seedItems(directory, [
      syncedItem(6, { status: 'triage', lastSyncedStatus: 'planned', labels: [], lastSyncedLabels: [] }),
      syncedItem(7, { status: 'backlog', lastSyncedStatus: 'planned', labels: [], lastSyncedLabels: [] }),
      syncedItem(8, {
        status: 'done',
        lastSyncedStatus: 'done',
        labels: ['status:in-progress'],
        lastSyncedLabels: ['status:in-progress'],
      }),
    ]);
    const pushed = await syncGithubIssues({
      cwd: directory,
      repo: REPO,
      direction: 'two-way',
      apply: false,
      now: NOW,
      issues: [issue(6), issue(7), issue(8, { state: 'CLOSED', labels: [{ name: 'status:in-progress' }] })],
    });
    expect(pushed.plan.push.map((entry) => entry.commands)).toEqual([
      [['issue', 'edit', '6', '--repo', REPO, '--add-label', 'status:triage']],
      [['issue', 'edit', '7', '--repo', REPO, '--add-label', 'status:backlog']],
    ]);

    await seedItems(directory, [
      syncedItem(6, { status: 'triage', lastSyncedStatus: 'triage', labels: [], lastSyncedLabels: [] }),
      syncedItem(7, { status: 'backlog', lastSyncedStatus: 'backlog', labels: [], lastSyncedLabels: [] }),
      syncedItem(8, {
        status: 'done',
        lastSyncedStatus: 'done',
        labels: ['status:in-progress'],
        lastSyncedLabels: ['status:in-progress'],
      }),
    ]);
    const pulled = await syncGithubIssues({
      cwd: directory,
      repo: REPO,
      direction: 'two-way',
      apply: false,
      now: '2026-12-30T13:00:00.000Z',
      issues: [
        issue(6, { labels: [{ name: 'status:triage' }], updatedAt: '2026-12-30T12:30:00.000Z' }),
        issue(7, { labels: [{ name: 'status:backlog' }], updatedAt: '2026-12-30T12:30:00.000Z' }),
        issue(8, {
          state: 'CLOSED',
          labels: [{ name: 'status:in-progress' }],
          updatedAt: '2026-12-30T12:30:00.000Z',
        }),
      ],
    });
    expect(pulled.plan.push).toEqual([]);
    expect(pulled.plan.skipped).toEqual([]);
    const byNumber = new Map(pulled.plan.update.map((entry) => [entry.issueNumber, entry]));
    expect(byNumber.get(6)!.item.status).toBe('triage');
    expect(byNumber.get(6)!.changes).not.toEqual(expect.arrayContaining([expect.stringMatching(/^status:/)]));
    expect(byNumber.get(7)!.item.status).toBe('backlog');
    expect(byNumber.get(7)!.changes).not.toEqual(expect.arrayContaining([expect.stringMatching(/^status:/)]));
    expect(byNumber.get(8)!.item.status).toBe('done');
    expect(byNumber.get(8)!.changes).not.toEqual(expect.arrayContaining([expect.stringMatching(/^status:/)]));
  });

  it('ignores local edits in one-way mode and skips invalid input', async () => {
    await seedItems(directory, [
      syncedItem(5, { status: 'in_progress', lastSyncedStatus: 'planned' }),
    ]);
    const oneWay = await syncGithubIssues({
      cwd: directory,
      repo: REPO,
      direction: 'one-way',
      apply: false,
      now: NOW,
      issues: [issue(5)],
    });
    expect(oneWay.plan.push).toEqual([]);
    expect(oneWay.plan.skipped.map((entry) => entry.issueNumber)).toEqual([5]);

    await expect(
      syncGithubIssues({ cwd: directory, repo: 'not-a-repo', issues: [], now: NOW }),
    ).rejects.toThrow(/requires --repo owner\/name/);
  });
});
