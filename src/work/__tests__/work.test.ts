import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  branchNameForWorkItem,
  createGitHubProvider,
  createLinearProvider,
  createLocalProvider,
  extractAcceptance,
  parseWorkItemRef,
  workItemToMarkdown,
  type WorkItem,
} from '../index.js';

const LINEAR_ISSUE = {
  id: 'uuid-1',
  identifier: 'ENG-123',
  title: 'Fix the parser edge case',
  description: 'The parser drops trailing commas.\n\n## Acceptance criteria\n- [ ] trailing commas parse\n- [ ] existing tests pass\n',
  url: 'https://linear.app/acme/issue/ENG-123',
  priority: 2,
  updatedAt: '2026-12-27T10:00:00.000Z',
  state: { name: 'In Progress', type: 'started' },
  team: { key: 'ENG', name: 'Engineering' },
  project: { name: 'Parser' },
  assignee: { name: 'Salik' },
  labels: { nodes: [{ name: 'bug' }, { name: 'parser' }] },
};

describe('work item helpers', () => {
  it('parses prefixed and bare references', () => {
    expect(parseWorkItemRef('linear:ENG-123')).toEqual({ source: 'linear', id: 'ENG-123' });
    expect(parseWorkItemRef('github:acme/app#42')).toEqual({ source: 'github', id: 'acme/app#42' });
    expect(parseWorkItemRef('local:local-3')).toEqual({ source: 'local', id: 'local-3' });
    expect(parseWorkItemRef('ENG-123')).toEqual({ source: 'linear', id: 'ENG-123' });
    expect(parseWorkItemRef('acme/app#42')).toEqual({ source: 'github', id: 'acme/app#42' });
    expect(parseWorkItemRef('local-3')).toEqual({ id: 'local-3' });
  });

  it('extracts acceptance criteria from a heading and checkboxes', () => {
    const text = 'Intro line.\n\n## Acceptance criteria\n- [ ] first\n- [x] second\n* third\n\n## Notes\nignored\n';
    expect(extractAcceptance(text)).toEqual(['first', 'second', 'third']);
    expect(extractAcceptance('Acceptance:\n1. one\n2. two\n')).toEqual(['one', 'two']);
    expect(extractAcceptance('No criteria here.')).toEqual([]);
  });

  it('builds deterministic branch names', () => {
    expect(branchNameForWorkItem({ externalId: 'ENG-123', title: 'Fix the parser edge case!', team: 'ENG' })).toBe(
      'eng-eng-123-fix-the-parser-edge-case',
    );
    expect(branchNameForWorkItem({ externalId: '42', title: 'Docs', team: undefined })).toBe('42-docs');
  });

  it('renders markdown context with acceptance criteria', () => {
    const markdown = workItemToMarkdown({
      source: 'linear',
      id: 'linear:ENG-123',
      externalId: 'ENG-123',
      title: 'Fix the parser edge case',
      description: 'Body',
      status: 'in_progress',
      labels: ['bug'],
      acceptance: ['trailing commas parse'],
      team: 'ENG',
    });
    expect(markdown).toContain('# Fix the parser edge case');
    expect(markdown).toContain('- **Source:** linear (ENG-123)');
    expect(markdown).toContain('## Acceptance criteria');
    expect(markdown).toContain('- trailing commas parse');
  });
});

describe('local work provider', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-local-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('creates, lists, gets, updates and comments on local items', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const created = await provider.create({
      title: 'Add work items',
      description: '## Acceptance\n- [ ] list works\n- [ ] show works\n',
      labels: ['feature'],
    });
    expect(created.id).toBe('local:local-1');
    expect(created.status).toBe('planned');
    expect(created.acceptance).toEqual(['list works', 'show works']);

    const second = await provider.create({ title: 'Second item' });
    expect(second.id).toBe('local:local-2');

    const listed = await provider.list();
    expect(listed.map((item) => item.id)).toEqual(['local:local-1', 'local:local-2']);
    expect((await provider.list({ status: 'planned', limit: 1 })).map((item) => item.id)).toEqual(['local:local-1']);

    const updated = await provider.update('local-1', { status: 'in_progress', comment: 'started' });
    expect(updated.status).toBe('in_progress');
    expect(updated.comments?.[0]?.body).toBe('started');

    await provider.comment('local:local-1', 'second comment');
    const fetched = await provider.get('local-1');
    expect(fetched.comments?.map((entry) => entry.body)).toEqual(['started', 'second comment']);

    const raw = JSON.parse(await readFile(join(directory, '.dirgha/work/items.json'), 'utf8')) as { version: number; items: WorkItem[] };
    expect(raw.version).toBe(1);
    expect(raw.items).toHaveLength(2);
  });

  it('fails closed on a malformed work file and missing items', async () => {
    const provider = createLocalProvider({ cwd: directory });
    await expect(provider.get('local-9')).rejects.toThrow("Local work item 'local-9' not found");
    await provider.create({ title: 'seed' });
    await writeFile(join(directory, '.dirgha/work/items.json'), '{"nope":true}', 'utf8');
    await expect(provider.list()).rejects.toThrow('not a valid work file');
  });
});

describe('linear work provider', () => {
  it('lists issues, maps state, and sends the API key header', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ data: { issues: { nodes: [LINEAR_ISSUE] } } }), { status: 200 });
    }) as typeof fetch;
    const provider = createLinearProvider({ apiKey: 'lin_test', fetchImpl });
    const items = await provider.list({ limit: 5 });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      source: 'linear',
      id: 'linear:ENG-123',
      externalId: 'ENG-123',
      status: 'in_progress',
      team: 'ENG',
      project: 'Parser',
      labels: ['bug', 'parser'],
      acceptance: ['trailing commas parse', 'existing tests pass'],
    });
    expect(calls[0]!.url).toBe('https://api.linear.app/graphql');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('lin_test');
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ variables: { first: 5 } });
  });

  it('gets, creates, updates and comments through GraphQL', async () => {
    const queries: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      queries.push(body);
      if (body.query.includes('query Teams')) {
        return new Response(JSON.stringify({ data: { teams: { nodes: [{ id: 'team-1', key: 'ENG', name: 'Engineering' }] } } }));
      }
      if (body.query.includes('query IssueTeam')) {
        return new Response(JSON.stringify({ data: { issue: { team: { id: 'team-1' } } } }));
      }
      if (body.query.includes('query WorkflowStates')) {
        return new Response(
          JSON.stringify({
            data: {
              workflowStates: {
                nodes: [
                  { id: 'state-todo', name: 'Todo', type: 'unstarted' },
                  { id: 'state-progress', name: 'In Progress', type: 'started' },
                  { id: 'state-review', name: 'In Review', type: 'started' },
                  { id: 'state-done', name: 'Done', type: 'completed' },
                ],
              },
            },
          }),
        );
      }
      if (body.query.includes('mutation IssueCreate')) {
        return new Response(JSON.stringify({ data: { issueCreate: { success: true, issue: LINEAR_ISSUE } } }));
      }
      if (body.query.includes('mutation IssueUpdate')) {
        return new Response(
          JSON.stringify({
            data: { issueUpdate: { success: true, issue: { ...LINEAR_ISSUE, state: { name: 'In Review', type: 'started' } } } },
          }),
        );
      }
      if (body.query.includes('mutation CommentCreate')) {
        return new Response(JSON.stringify({ data: { commentCreate: { success: true } } }));
      }
      return new Response(JSON.stringify({ data: { issue: LINEAR_ISSUE } }));
    }) as typeof fetch;

    const provider = createLinearProvider({ accessToken: 'oauth-token', fetchImpl });
    const fetched = await provider.get('linear:ENG-123');
    expect(fetched.title).toBe('Fix the parser edge case');

    const created = await provider.create({ title: 'New issue', description: 'Body', team: 'ENG', priority: 3 });
    expect(created.id).toBe('linear:ENG-123');
    const createCall = queries.find((entry) => entry.query.includes('mutation IssueCreate'));
    expect(createCall?.variables.input).toMatchObject({ teamId: 'team-1', title: 'New issue', priority: 3 });

    const updated = await provider.update('linear:ENG-123', { status: 'in_review', comment: 'PR #7 opened' });
    expect(updated.status).toBe('in_review');
    const updateCall = queries.find((entry) => entry.query.includes('mutation IssueUpdate'));
    expect(updateCall?.variables.input).toEqual({ stateId: 'state-review' });
    const commentCall = queries.find((entry) => entry.query.includes('mutation CommentCreate'));
    expect(commentCall?.variables.input).toEqual({ issueId: 'ENG-123', body: 'PR #7 opened' });
  });

  it('reads native Linear cycles, progress and scope history', async () => {
    const queries: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const cycle = {
      id: 'cycle-42',
      number: 42,
      name: 'Sprint 42',
      startsAt: '2020-01-01T00:00:00.000Z',
      endsAt: '2099-01-01T00:00:00.000Z',
      progress: 2 / 3,
      scopeHistory: [0, 6],
      completedScopeHistory: [0, 3],
      issueCountHistory: [0, 3],
      completedIssueCountHistory: [0, 1],
    };
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      queries.push(body);
      if (body.query.includes('query WorkCycles')) {
        return new Response(JSON.stringify({ data: { cycles: { nodes: [cycle] } } }));
      }
      if (body.query.includes('query WorkCycle')) {
        return new Response(JSON.stringify({ data: { cycle: { ...cycle, issues: { nodes: [
          { ...LINEAR_ISSUE, identifier: 'ENG-1', title: 'Done', estimate: 3, state: { name: 'Done', type: 'completed' } },
          { ...LINEAR_ISSUE, identifier: 'ENG-2', title: 'Open', estimate: 3, state: { name: 'Started', type: 'started' } },
          { ...LINEAR_ISSUE, identifier: 'ENG-3', title: 'Unestimated', state: { name: 'Todo', type: 'unstarted' } },
        ] } } } }));
      }
      throw new Error(`Unexpected query: ${body.query}`);
    }) as typeof fetch;
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl });
    expect(await provider.listCycles!()).toEqual([{
      id: 'cycle-42', number: 42, name: 'Sprint 42', startDate: cycle.startsAt,
      endDate: cycle.endsAt, status: 'active', createdAt: cycle.startsAt,
    }]);
    expect((await provider.getCycle!('Sprint 42')).id).toBe('cycle-42');
    const report = await provider.getCycleReport!('42');
    expect(report.cycle.status).toBe('active');
    expect(report.progress).toEqual({ total: 3, completed: 1, scope: 6, completedScope: 3, percent: 33.33, scopePercent: 50 });
    expect(report.items.map((item) => item.id)).toEqual(['linear:ENG-1', 'linear:ENG-2', 'linear:ENG-3']);
    expect(report.items[0]).toMatchObject({ cycle: 'cycle-42', estimate: 3, status: 'done' });
    expect(report.history).toEqual({ scope: [0, 6], completedScope: [0, 3], issueCount: [0, 3], completedIssueCount: [0, 1] });
    expect(report.scopeChanges).toBeUndefined();
    expect(provider.rolloverCycle).toBeUndefined();
    expect(provider.createCycle).toBeUndefined();
    const detail = queries.filter((entry) => entry.query.includes('query WorkCycle('));
    expect(detail).toHaveLength(1);
    expect(detail[0]?.variables).toEqual({ id: 'cycle-42', first: 100 });
    expect(detail[0]?.query).toContain('scopeHistory');
    expect(detail[0]?.query).toContain('estimate');
    await expect(provider.getCycle!('missing')).rejects.toThrow("Linear cycle 'missing' not found");
  });

  it('surfaces GraphQL errors and missing credentials', async () => {
    expect(() => createLinearProvider({})).toThrow('Linear provider requires an API key');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ errors: [{ message: 'Authentication required' }] }), { status: 401 })) as typeof fetch;
    const provider = createLinearProvider({ apiKey: 'bad', fetchImpl });
    await expect(provider.list()).rejects.toThrow('Authentication required');
  });
});

describe('github work provider', () => {
  it('lists, gets, creates, updates and comments through gh', async () => {
    const calls: string[][] = [];
    const runner = async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (args[0] === 'issue' && args[1] === 'list') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify([
            { number: 42, title: 'Fix login', body: '## Acceptance\n- [ ] login works\n', state: 'OPEN', url: 'https://github.com/acme/app/issues/42', labels: [{ name: 'bug' }], assignees: [{ login: 'salik' }], updatedAt: '2026-12-27T10:00:00Z' },
          ]),
        };
      }
      if (args[0] === 'issue' && args[1] === 'view') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ number: 42, title: 'Fix login', body: 'Body', state: 'OPEN', url: 'https://github.com/acme/app/issues/42', labels: [{ name: 'status:in-review' }], assignees: [] }),
        };
      }
      if (args[0] === 'issue' && args[1] === 'create') {
        return { exitCode: 0, stderr: '', stdout: 'https://github.com/acme/app/issues/42\n' };
      }
      return { exitCode: 0, stderr: '', stdout: '' };
    };
    const provider = createGitHubProvider({ repo: 'acme/app', runner, cwd: '/tmp' });
    const items = await provider.list();
    expect(items[0]).toMatchObject({ id: 'github:acme/app#42', status: 'planned', labels: ['bug'], assignee: 'salik', acceptance: ['login works'] });
    const fetched = await provider.get('github:acme/app#42');
    expect(fetched.status).toBe('in_review');
    const created = await provider.create({ title: 'New', description: 'Body', labels: ['triage'] });
    expect(created.id).toBe('github:acme/app#42');
    await provider.update('github:acme/app#42', { status: 'in_progress', comment: 'working' });
    await provider.comment('github:acme/app#42', 'done');
    expect(calls.some((call) => call[0] === 'gh' && call[1] === 'issue' && call[2] === 'comment')).toBe(true);
    expect(calls.some((call) => call.includes('--add-label') && call.includes('status:in-progress'))).toBe(true);
  });

  it('maps done and canceled to close and other statuses to labels', async () => {
    const calls: string[][] = [];
    const runner = async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (args[0] === 'issue' && args[1] === 'view') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ number: 42, title: 'Fix login', body: 'Body', state: 'OPEN', url: 'https://github.com/acme/app/issues/42', labels: [], assignees: [] }),
        };
      }
      return { exitCode: 0, stderr: '', stdout: '' };
    };
    const provider = createGitHubProvider({ repo: 'acme/app', runner, cwd: '/tmp' });
    await provider.update('github:acme/app#42', { status: 'canceled' });
    await provider.update('github:acme/app#42', { status: 'done' });
    await provider.update('github:acme/app#42', { status: 'triage' });
    expect(calls).toContainEqual(['gh', 'issue', 'close', '42', '--repo', 'acme/app', '--reason', 'not planned']);
    expect(calls).toContainEqual(['gh', 'issue', 'close', '42', '--repo', 'acme/app']);
    expect(calls).toContainEqual(['gh', 'issue', 'edit', '42', '--repo', 'acme/app', '--add-label', 'status:triage']);
    expect(calls.some((call) => call[1] === 'issue' && call[2] === 'reopen')).toBe(false);
  });

  it('fails closed on a bad repo or gh error', async () => {
    expect(() => createGitHubProvider({ repo: 'not-a-repo' })).toThrow('requires --repo owner/name');
    const runner = async () => ({ exitCode: 1, stderr: 'not logged in', stdout: '' });
    const provider = createGitHubProvider({ repo: 'acme/app', runner, cwd: '/tmp' });
    await expect(provider.list()).rejects.toThrow('gh issue failed');
  });
});
