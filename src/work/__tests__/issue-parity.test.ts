import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createGitHubProvider,
  createLinearProvider,
  createLocalProvider,
  type WorkItem,
} from '../index.js';
import { toLinearWorkItem, type LinearIssueNode } from '../linear-provider.js';
import type { CommandRunner } from '../../git/runner.js';

const NOW = '2026-01-02T03:04:05.000Z';

interface FakeRequest {
  query: string;
  variables: Record<string, unknown>;
}

function linearIssue(): LinearIssueNode {
  return {
    id: 'uuid-1',
    identifier: 'ENG-123',
    title: 'Mapped issue',
    description: '## Acceptance\n- [ ] real fields\n',
    url: 'https://linear.invalid/ENG-123',
    priority: 2,
    estimate: 5,
    state: { name: 'In Progress', type: 'started' },
    team: { id: 'team-1', key: 'ENG', name: 'Engineering' },
    project: { id: 'project-1', name: 'Tracker' },
    cycle: { id: 'cycle-1', name: 'Winter', number: 7, startsAt: '2026-01-01', isActive: true },
    labels: { nodes: [{ id: 'label-1', name: 'Bug' }] },
    assignee: { id: 'person-1', name: 'Ada', email: 'ada@example.test' },
    creator: { id: 'person-2', name: 'Lin' },
    delegate: { id: 'person-3', name: 'Grace' },
    parent: { id: 'uuid-parent', identifier: 'ENG-100' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: NOW,
    slaBreachesAt: '2026-01-08T10:00:00+02:00',
    slaStartedAt: '2026-01-01T10:00:00+02:00',
    slaMediumRiskAt: '2026-01-07T10:00:00+02:00',
    slaType: 'all',
    comments: { nodes: [{ id: 'comment-1', body: 'Remote note', createdAt: NOW, user: { name: 'Ada' } }] },
  };
}

function fetchWithData(
  requests: FakeRequest[],
  resolve: (request: FakeRequest) => unknown,
): typeof fetch {
  return async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as FakeRequest;
    requests.push(request);
    return new Response(JSON.stringify({ data: resolve(request) }));
  };
}

function linearFetch(requests: FakeRequest[]): typeof fetch {
  return fetchWithData(requests, ({ query }) => {
    if (query.includes('query WorkItem(') || query.includes('query WorkItemFields') || query.includes('query WorkComments')) return { issue: linearIssue() };
    if (query.includes('query Team(')) return { team: { id: 'team-1', key: 'ENG', name: 'Engineering' } };
    if (query.includes('query TeamMembers')) {
      return { team: { members: { nodes: [{ id: 'person-1', name: 'Ada', email: 'ada@example.test' }] } } };
    }
    if (query.includes('query TeamLabels')) {
      return { team: { labels: { nodes: [{ id: 'label-1', name: 'Bug' }] } } };
    }
    if (query.includes('query TeamCycles')) {
      return { team: { cycles: { nodes: [{ id: 'cycle-1', name: 'Winter', number: 7 }] } } };
    }
    if (query.includes('mutation IssueUpdate')) return { issueUpdate: { success: true, issue: linearIssue() } };
    if (query.includes('mutation IssueRelationCreate')) return { issueRelationCreate: { success: true } };
    if (query.includes('mutation IssueRelationDelete')) return { issueRelationDelete: { success: true } };
    if (query.includes('mutation CommentCreate')) return { commentCreate: { success: true } };
    throw new Error(`Unhandled Linear fixture query: ${query}`);
  });
}

describe('A1 remote work-item fields', () => {
  it('maps fields, SLA references, threaded comments and both relation directions', () => {
    const item = toLinearWorkItem({
      ...linearIssue(),
      relations: { nodes: [{ id: 'r1', type: 'blocks', relatedIssue: { id: 'uuid-2', identifier: 'ENG-124' } }] },
      inverseRelations: { nodes: [{ id: 'r2', type: 'blocks', issue: { id: 'uuid-3', identifier: 'ENG-125' } }] },
      comments: {
        nodes: [{
          id: 'c1', body: 'Head', createdAt: NOW,
          children: { nodes: [{ id: 'c2', body: 'Reply', createdAt: NOW, user: { id: 'person-1', name: 'Ada', email: 'ada@example.test' } }] },
        }],
      },
    });
    expect(item).toMatchObject({
      source: 'linear', id: 'linear:ENG-123', externalId: 'ENG-123', nativeId: 'uuid-1',
      description: '## Acceptance\n- [ ] real fields\n',
      estimate: 5, priority: 2, team: 'ENG', project: 'Tracker', cycle: 'Winter', assignee: 'Ada',
      creator: { name: 'Lin', id: 'person-2' }, delegate: { name: 'Grace', id: 'person-3' },
      labels: ['Bug'], parent: 'linear:ENG-100', parentNativeId: 'uuid-parent', acceptance: ['real fields'],
      assigneeActor: { id: 'person-1', name: 'Ada', email: 'ada@example.test' },
      relations: [{ type: 'blocks', item: 'linear:ENG-124' }, { type: 'blocked_by', item: 'linear:ENG-125' }],
      comments: [{ id: 'c1', replies: [{ id: 'c2', parentId: 'c1', author: 'Ada' }] }],
      sla: { startedAt: '2026-01-01T10:00:00+02:00', mediumRiskAt: '2026-01-07T10:00:00+02:00', breachesAt: '2026-01-08T10:00:00+02:00', type: 'all' },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: NOW,
    });
    expect(item.comments?.[0]?.replies?.[0]).toMatchObject({ actor: { id: 'person-1', name: 'Ada', email: 'ada@example.test' } });
    expect(toLinearWorkItem({
      ...linearIssue(),
      assignee: { id: 'uuid-only' },
      creator: { id: 'creator-only' },
      delegate: { id: 'delegate-only', email: 'delegate@example.test' },
    })).toMatchObject({
      assignee: 'uuid-only', assigneeActor: { id: 'uuid-only' },
      creator: { id: 'creator-only' }, delegate: { id: 'delegate-only', email: 'delegate@example.test' },
    });
  });

  it('resolves identities and updates estimates, labels, parent and cycle', async () => {
    const requests: FakeRequest[] = [];
    const provider = createLinearProvider({ apiKey: 'test', fetchImpl: linearFetch(requests) });
    await provider.update('linear:ENG-123', {
      estimate: 8, labels: ['Bug'], assignee: 'ada@example.test', parent: null, cycle: null,
    });
    expect(requests.find((request) => request.query.includes('mutation IssueUpdate'))?.variables.input).toEqual({
      estimate: 8, assigneeId: 'person-1', parentId: null, cycleId: null, labelIds: ['label-1'],
    });
    await expect(provider.update('linear:ENG-123', { estimate: 65 })).rejects.toThrow('Linear estimate');
    await expect(provider.update('linear:ENG-123', { parent: 'ENG-123' })).rejects.toThrow('own parent');
    await provider.update('linear:ENG-123', { team: 'ENG' });
    expect(requests.findLast((request) => request.query.includes('mutation IssueUpdate'))?.variables).toMatchObject({ id: 'ENG-123', input: { teamId: 'team-1' } });
  });

  it('creates, deletes and inverts blocked_by Linear relations', async () => {
    const requests: FakeRequest[] = [];
    const provider = createLinearProvider({ apiKey: 'test', fetchImpl: linearFetch(requests) });
    await provider.relate('linear:ENG-123', 'blocked_by', 'linear:ENG-122');
    expect(requests.find((request) => request.query.includes('mutation IssueRelationCreate'))?.variables.input)
      .toEqual({ issueId: 'ENG-122', relatedIssueId: 'ENG-123', type: 'blocks' });
    const blocking = linearFetch(requests);
    const withRelations = createLinearProvider({
      apiKey: 'test',
      fetchImpl: async (input, init) => {
        const request = JSON.parse(String(init?.body)) as FakeRequest;
        if (!request.query.includes('query WorkItemFields')) return blocking(input, init);
        requests.push(request);
        return new Response(JSON.stringify({ data: { issue: {
          ...linearIssue(),
          inverseRelations: { nodes: [{ id: 'relation-7', type: 'blocks', issue: { identifier: 'ENG-122' } }] },
        } } }));
      },
    });
    await withRelations.unrelate('linear:ENG-123', 'blocked_by', 'linear:ENG-122');
    const deletion = requests.findLast((request) => request.query.includes('mutation IssueRelationDelete'));
    expect(deletion?.variables).toEqual({ id: 'relation-7' });

    const symmetric = createLinearProvider({
      apiKey: 'test',
      fetchImpl: async (input, init) => {
        const request = JSON.parse(String(init?.body)) as FakeRequest;
        if (!request.query.includes('query WorkItemFields')) return blocking(input, init);
        requests.push(request);
        return new Response(JSON.stringify({ data: { issue: {
          ...linearIssue(),
          // Linear may return a symmetric relation through its inverse connection.
          inverseRelations: { nodes: [{ id: 'relation-8', type: 'related', issue: { id: 'uuid-122', identifier: 'ENG-122' } }] },
        } } }));
      },
    });
    await symmetric.unrelate('ENG-123', 'related', 'linear:ENG-122');
    expect(requests.findLast((request) => request.query.includes('mutation IssueRelationDelete'))?.variables).toEqual({ id: 'relation-8' });
  });

  it('creates a Linear comment without recursing into the provider method', async () => {
    const requests: FakeRequest[] = [];
    const provider = createLinearProvider({ apiKey: 'test', fetchImpl: linearFetch(requests) });
    await provider.comment('linear:ENG-123', 'A real note');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.query).toContain('mutation CommentCreate');
    expect(requests[0]?.variables).toEqual({ input: { issueId: 'ENG-123', body: 'A real note' } });
  });

  it('reads all Linear comments, including an empty terminal page', async () => {
    const requests: FakeRequest[] = [];
    const provider = createLinearProvider({
      apiKey: 'test',
      fetchImpl: fetchWithData(requests, ({ variables }) => {
        const page = variables.commentsAfter;
        const comments = page === undefined
          ? { nodes: [{ id: 'c1', body: 'one', createdAt: NOW }], pageInfo: { hasNextPage: true, endCursor: 'next' } }
          : page === 'next'
            ? { nodes: [{ id: 'c2', body: 'two', createdAt: NOW }], pageInfo: { hasNextPage: true, endCursor: 'end' } }
            : { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
        return { issue: { ...linearIssue(), comments } };
      }),
    });
    expect((await provider.get('linear:ENG-123')).comments?.map((comment) => comment.id)).toEqual(['c1', 'c2']);
    expect(requests).toHaveLength(3);
    expect(requests[1]?.variables).toMatchObject({ commentsAfter: 'next', commentsFirst: 100 });
  });

  it('maps GitHub timestamps and edits fields without duplicating current labels', async () => {
    const calls: string[][] = [];
    const issue = {
      number: 42, title: 'Sparse issue', body: 'Body', state: 'OPEN',
      url: 'https://example.invalid/issues/42', author: { login: 'octocat', name: null },
      projectItems: [
        { project: { name: 'Old project' } },
        { project: { name: 'Unrelated project' } },
      ],
      labels: [{ name: 'keep' }, { name: 'drop' }], assignees: [{ login: 'old-user' }],
      comments: [{ id: 1, body: 'Hello', created_at: NOW, author: { login: 'octocat' } }],
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', closedAt: null,
    };
    const runner: CommandRunner = async (_command, args) => {
      calls.push(args);
      const stdout = args[0] === 'issue' && args[1] === 'create' ? 'https://example.invalid/issues/42' : JSON.stringify(issue);
      return { exitCode: 0, stdout, stderr: '' };
    };
    const provider = createGitHubProvider({ repo: 'acme/app', runner });
    const created = await provider.create({ title: 'Created', labels: ['bug'], assignee: 'ada' });
    expect(calls[0]?.[1]).toBe('create');
    expect(calls[0]).toEqual(expect.arrayContaining(['--label', 'bug', '--assignee', 'ada']));
    expect(created).toMatchObject({ creator: { name: 'octocat' }, project: 'Old project', comments: [{ author: 'octocat', at: NOW }] });
    await provider.update('acme/app#42', { title: 'New title', description: 'New body', labels: ['keep', 'new'], assignee: '', project: 'New project' });
    const edit = calls.find((call) => call.includes('edit'));
    expect(edit).toEqual(expect.arrayContaining(['--add-label', 'new', '--remove-label', 'drop', '--title', 'New title', '--body', 'New body', '--remove-assignee', 'old-user', '--add-project', 'New project']));
    expect(edit).not.toContain('--remove-project');
    await provider.update('github:acme/app#42', { project: '' });
    const clear = calls.findLast((call) => call[1] === 'edit');
    expect(clear).toEqual(expect.arrayContaining(['--remove-project', 'Old project', '--remove-project', 'Unrelated project']));
    await expect(provider.update('42', { estimate: 3 })).rejects.toThrow('no native estimate');
    await expect(provider.relate('42', 'blocks', '43')).rejects.toThrow('native relations');
  });

  it('reopens a closed GitHub issue for an active state and replaces stale status labels', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_command, args) => {
      calls.push(args);
      if (args[0] === 'issue' && args[1] === 'view') {
        return { exitCode: 0, stdout: JSON.stringify({
          number: 42, title: 'Reopen', state: 'CLOSED', labels: [{ name: 'status:done' }, { name: 'keep' }],
        }), stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    };
    const provider = createGitHubProvider({ repo: 'acme/app', runner });
    await provider.update('42', { status: 'in_progress' });
    expect(calls).toContainEqual(['issue', 'reopen', '42', '--repo', 'acme/app']);
    expect(calls).toContainEqual(['issue', 'edit', '42', '--repo', 'acme/app', '--add-label', 'status:in-progress', '--remove-label', 'status:done']);
    expect(calls.find((call) => call[1] === 'edit')).not.toEqual(expect.arrayContaining(['--remove-label', 'keep']));
  });

  it('keeps GitHub not-planned closures canceled', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_command, args) => {
      calls.push(args);
      return {
        exitCode: 0, stderr: '',
        stdout: args[1] === 'view'
          ? JSON.stringify({ number: 42, title: 'Wont do', state: 'CLOSED', stateReason: 'NOT_PLANNED' })
          : '',
      };
    };
    const provider = createGitHubProvider({ repo: 'acme/app', runner });
    expect(await provider.update('42', { status: 'canceled' })).toMatchObject({ status: 'canceled' });
    expect(calls).toContainEqual(['issue', 'close', '42', '--repo', 'acme/app', '--reason', 'not planned']);
    expect((await provider.get('42')).status).toBe('canceled');
  });

  it('round-trips between GitHub terminal states without stale lifecycle labels', async () => {
    const calls: string[][] = [];
    let issue = {
      number: 42,
      title: 'Track state',
      state: 'CLOSED',
      stateReason: 'NOT_PLANNED',
      labels: [{ name: 'status:canceled' }, { name: 'keep' }],
    };
    const runner: CommandRunner = async (_command, args) => {
      calls.push(args);
      if (args[1] === 'view') return { exitCode: 0, stdout: JSON.stringify(issue), stderr: '' };
      if (args[1] === 'reopen') issue = { ...issue, state: 'OPEN', stateReason: '' };
      if (args[1] === 'edit') {
        const removed = args.flatMap((arg, index) => arg === '--remove-label' ? [args[index + 1] ?? ''] : []);
        issue = { ...issue, labels: issue.labels.filter((label) => !removed.includes(label.name)) };
      }
      if (args[1] === 'close') {
        issue = { ...issue, state: 'CLOSED', stateReason: args.at(-1) === 'not planned' ? 'NOT_PLANNED' : 'COMPLETED' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const provider = createGitHubProvider({ repo: 'acme/app', runner });
    expect(await provider.update('42', { status: 'done' })).toMatchObject({ status: 'done', labels: ['keep'] });
    expect(calls).toContainEqual(['issue', 'reopen', '42', '--repo', 'acme/app']);
    expect(calls).toContainEqual(['issue', 'close', '42', '--repo', 'acme/app', '--reason', 'completed']);
    expect(calls).toContainEqual(['issue', 'edit', '42', '--repo', 'acme/app', '--remove-label', 'status:canceled']);
    expect(await provider.update('42', { status: 'canceled' })).toMatchObject({ status: 'canceled', labels: ['keep'] });
    expect(calls).toContainEqual(['issue', 'close', '42', '--repo', 'acme/app', '--reason', 'not planned']);
    expect((await provider.get('42')).status).toBe('canceled');
  });

  it('follows cursors in GitHub comment reads', async () => {
    const comments = Array.from({ length: 102 }, (_, index) => ({ id: index, body: `Comment ${index}`, created_at: NOW, user: { login: 'octocat' } }));
    const runner: CommandRunner = async () => ({ exitCode: 0, stdout: JSON.stringify([comments]), stderr: '' });
    const provider = createGitHubProvider({ repo: 'acme/app', runner });
    const page = await provider.listComments('42', { limit: 100 });
    expect(page.comments).toHaveLength(100);
    expect(page.hasMore).toBe(true);
    const tail = await provider.listComments('42', { cursor: page.nextCursor, limit: 100 });
    expect(tail.comments.map((comment) => comment.id)).toEqual(['100', '101']);
    expect(tail.nextCursor).toBeUndefined();
  });

  it('reads through the embedded GitHub comment boundary in a detail view', async () => {
    const embedded = Array.from({ length: 100 }, (_, id) => ({ id, body: `Embedded ${id}`, createdAt: NOW, author: { login: 'octocat' } }));
    const history = [...embedded.map(({ id, body }) => ({ id, body, created_at: NOW, user: { login: 'octocat' } })), { id: 100, body: 'Last comment', created_at: NOW, user: { login: 'octocat' } }];
    let paginated = 0;
    const runner: CommandRunner = async (_command, args) => {
      if (args.includes('--paginate')) {
        if (args[0] === 'api') {
          paginated += 1;
          return { exitCode: 0, stdout: JSON.stringify([history]), stderr: '' };
        }
        expect(args).toEqual(expect.arrayContaining(['-f', 'page=1', '-f', 'per_page=100']));
        return { exitCode: 0, stdout: JSON.stringify({ number: 42, comments: embedded, comments_endpoint: { pages: [history] } }), stderr: '' };
      }
      return { exitCode: 0, stdout: JSON.stringify({ number: 42, title: 'Threaded', comments: embedded }), stderr: '' };
    };
    const provider = createGitHubProvider({ repo: 'acme/app', runner });
    const item = await provider.get('42');
    expect(item.comments?.map((comment) => comment.at)).toEqual(Array(101).fill(NOW));
    expect(item.comments?.at(-1)).toMatchObject({ id: '100', body: 'Last comment', author: 'octocat' });
    expect(paginated).toBe(1);
  });

  it('keeps real timestamps through local, Linear and GitHub comment paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dirgha-work-a1-'));
    try {
      const local = createLocalProvider({ cwd: directory });
      const item = await local.create({ title: 'Local comments' });
      await local.comment(item.id, 'recorded');
      const store = JSON.parse(await readFile(join(directory, '.dirgha/work/items.json'), 'utf8')) as { items: WorkItem[] };
      expect(store.items[0]?.comments?.[0]?.at).toBe(store.items[0]?.updatedAt);
      await expect(local.relate(item.id, 'related', item.id)).rejects.toThrow('itself');
      expect(await local.listComments(item.id, { limit: 1 })).toMatchObject({ hasMore: false, comments: [{ body: 'recorded' }] });
      for (const provider of [
        createLinearProvider({ apiKey: 'test', fetchImpl: linearFetch([]) }),
        createGitHubProvider({ repo: 'acme/app', runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ number: 42, title: 'Issue', comments: [{ id: 42, body: 'Note', created_at: NOW, author: { login: 'octocat' } }] }), stderr: '' }) }),
      ]) {
        const remote = await provider.get(provider.source === 'linear' ? 'ENG-123' : '42');
        expect(remote.comments?.[0]?.at).toBe(NOW);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
