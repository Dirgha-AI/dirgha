import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLinearProvider } from '../linear-provider.js';

interface RecordedRequest {
  query: string;
  variables: Record<string, unknown>;
}

const current = {
  id: 'cycle-current', number: 4, name: 'Current sprint',
  createdAt: '2026-12-01T00:00:00.000Z', isActive: true,
  startsAt: '2026-12-25T00:00:00.000Z', endsAt: '2027-01-08T00:00:00.000Z',
};
const future = {
  id: 'cycle-future', number: 5, name: null, createdAt: '2026-12-01T00:00:00.000Z',
  isActive: false, completedAt: '2026-12-30T00:00:00.000Z',
  startsAt: '2027-01-08T00:00:00.000Z', endsAt: '2027-01-22T00:00:00.000Z',
};
const later = {
  id: 'cycle-later', number: 6, name: 'Later sprint',
  createdAt: '2026-12-01T00:00:00.000Z', isActive: false,
  startsAt: '2027-01-22T00:00:00.000Z', endsAt: '2027-02-05T00:00:00.000Z',
};
const issue = {
  id: 'issue-1', identifier: 'ENG-1', title: 'Ship cycles', description: '',
  priority: 1, estimate: 3, updatedAt: '2026-12-27T00:00:00.000Z',
  state: { name: 'Done', type: 'completed' }, team: { key: 'ENG', name: 'Engineering' },
  project: null, assignee: null, labels: { nodes: [] },
};

function response(data: unknown): Response {
  return new Response(JSON.stringify({ data }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

describe('Linear cycle reads', () => {
  const requests: RecordedRequest[] = [];
  let provider: ReturnType<typeof createLinearProvider>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T00:00:00.000Z'));
    requests.length = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as RecordedRequest;
      requests.push(request);
      if (request.query.includes('cycles(')) {
        return response(request.variables.after === 'cycles-page-2'
          ? { cycles: { nodes: [later], pageInfo: { hasNextPage: false, endCursor: null } } }
          : { cycles: { nodes: [future, current], pageInfo: { hasNextPage: true, endCursor: 'cycles-page-2' } } });
      }
      if (request.query.includes('cycle(id:')) {
        const secondPage = request.variables.after === 'issues-page-2';
        return response({
          cycle: {
            ...current, progress: 0.6, scopeHistory: [0, 3, 6],
            completedScopeHistory: [0, 0, 3], issueCountHistory: [0, 1, 3],
            completedIssueCountHistory: [0, 0, 1],
            issues: {
              nodes: secondPage ? [{ ...issue, id: 'issue-3', identifier: 'ENG-3', estimate: 1 }]
                : [issue, { ...issue, id: 'issue-2', identifier: 'ENG-2', estimate: 2, state: { name: 'Todo', type: 'unstarted' } }],
              pageInfo: { hasNextPage: !secondPage, endCursor: secondPage ? null : 'issues-page-2' },
            },
          },
        });
      }
      return new Response(JSON.stringify({ errors: [{ message: 'Unexpected query' }] }), { status: 400 });
    });
    provider = createLinearProvider({ apiKey: 'offline-test-key', fetchImpl: fetchMock as typeof fetch });
  });

  afterEach(() => { vi.useRealTimers(); });

  it('paginates cycles and respects native current/completed fields', async () => {
    const cycles = await provider.listCycles!();
    expect(cycles).toEqual([
      expect.objectContaining({ id: current.id, status: 'active', createdAt: current.createdAt }),
      expect.objectContaining({ id: future.id, status: 'completed', completedAt: future.completedAt }),
      expect.objectContaining({ id: later.id, name: 'Later sprint', status: 'upcoming' }),
    ]);
    expect((await provider.getCycle!('current')).id).toBe(current.id);
    expect((await provider.getCycle!('Current sprint')).id).toBe(current.id);
    expect((await provider.getCycle!('Later sprint')).id).toBe(later.id);
    expect(requests.some((request) => request.variables.after === 'cycles-page-2')).toBe(true);
  });

  it('maps all issues and native history, treating each returned issue as cycle-associated', async () => {
    const report = await provider.getCycleReport!('Current sprint');
    expect(report.cycle).toMatchObject({ id: current.id, status: 'active' });
    expect(report.items).toEqual([
      expect.objectContaining({ externalId: 'ENG-1', cycle: current.id, estimate: 3, status: 'done' }),
      expect.objectContaining({ externalId: 'ENG-2', cycle: current.id, estimate: 2, status: 'planned' }),
      expect.objectContaining({ externalId: 'ENG-3', cycle: current.id, estimate: 1 }),
    ]);
    expect(report.history).toEqual({
      scope: [0, 3, 6], completedScope: [0, 0, 3], issueCount: [0, 1, 3], completedIssueCount: [0, 0, 1],
    });
    expect(report.progress).toEqual({
      total: 3, completed: 1, scope: 6, completedScope: 3, percent: 33.33, scopePercent: 50,
    });
    expect(report.scopeChanges).toBeUndefined();
    expect(provider.rolloverCycle).toBeUndefined();
    expect(provider.createCycle).toBeUndefined();
    const details = requests.filter((request) => request.query.includes('cycle(id:'));
    expect(details).toHaveLength(2);
    expect(details).toEqual([
      expect.objectContaining({ variables: { id: current.id, first: 100 } }),
      expect.objectContaining({ variables: { id: current.id, first: 100, after: 'issues-page-2' } }),
    ]);
    expect(details[0]?.query).toContain('issues(first: $first, after: $after)');
  });

  it('surfaces GraphQL errors and missing credentials', async () => {
    expect(() => createLinearProvider({})).toThrow('Linear provider requires an API key');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ errors: [{ message: 'Authentication required' }] }), { status: 401 })) as typeof fetch;
    const failing = createLinearProvider({ apiKey: 'bad', fetchImpl });
    await expect(failing.list()).rejects.toThrow('Authentication required');
  });
});
