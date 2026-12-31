import { describe, expect, it, vi } from 'vitest';
import { createLinearInitiativeReader, type LinearGraphQL } from '../linear-initiatives.js';
import { createLinearProvider } from '../linear-provider.js';

function connection(nodes: unknown[], hasNextPage = false, endCursor: string | null = null) {
  return { nodes, pageInfo: { hasNextPage, endCursor } };
}

function project(id: string, name: string, type: string, progress: number) {
  return {
    id,
    name,
    progress,
    targetDate: null,
    url: `https://linear.example/project/${id}`,
    status: { name: type, type },
    lead: { id: 'owner-1', name: 'lin', displayName: 'Lin' },
    teams: connection([{ id: 'team-cli', key: 'CLI', name: 'Agent CLI' }]),
  };
}

function initiative(id: string, name: string, projectNodes: unknown[] = [], children: unknown[] = []) {
  return {
    id,
    name,
    description: `${name} outcome`,
    health: 'onTrack',
    status: 'active',
    targetDate: '2027-01-15',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    url: `https://linear.example/initiative/${id}`,
    owner: { id: 'owner-1', name: 'lin', displayName: 'Lin' },
    parentInitiative: null,
    projects: connection(projectNodes),
    subInitiatives: connection(children),
  };
}

function mockLinearFetch(handler: (query: string, variables: Record<string, unknown>) => unknown) {
  const calls: Array<{ url: string; authorization: unknown; query: string; variables: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    calls.push({
      url: String(url),
      authorization: (init?.headers as Record<string, string>).authorization,
      query: payload.query,
      variables: payload.variables,
    });
    return new Response(JSON.stringify(handler(payload.query, payload.variables)), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe('Linear initiatives (parity A5: Refer)', () => {
  it('lists live initiatives through the existing provider with an API key, pagination and an explicit limit', async () => {
    const { fetchImpl, calls } = mockLinearFetch((_query, variables) => ({
      data: {
        initiatives: variables.after === 'page-1'
          ? connection([initiative('i2', 'Second')], true, 'page-2')
          : connection([initiative('i1', 'First'), initiative('i3', 'Third')], true, 'page-1'),
      },
    }));
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl });
    const result = await provider.listInitiatives!({ limit: 3, includeArchived: true });
    expect(result.map((entry) => entry.id)).toEqual(['i1', 'i3', 'i2']);
    expect(result[0]?.subInitiativeCount).toBe(0);
    expect(result[0]?.projectProgress).toMatchObject({ total: 0, byType: {} });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.authorization).toBe('test-key');
    expect(calls[0]?.url).toBe('https://api.linear.app/graphql');
    expect(calls[1]?.variables).toMatchObject({ after: 'page-1', first: 1, includeArchived: true });
    expect(calls[1]?.query).toContain('query DirghaLinearInitiatives');
    expect(calls[0]?.query).toContain('includeSubInitiatives: false');
    expect(calls[0]?.query).not.toContain('mutation');
  });

  it('authenticates with an OAuth bearer token and reads project progress and cross-team links', async () => {
    const raw = initiative('i1', 'Goal', [
      { ...project('p1', 'Parser', 'started', 0.35), teams: connection([
        { id: 'team-cli', key: 'CLI', name: 'Agent CLI' },
        { id: 'team-infra', key: 'INFRA', name: 'Infrastructure' },
      ]) },
    ]);
    const { fetchImpl, calls } = mockLinearFetch(() => ({ data: { initiative: raw } }));
    const provider = createLinearProvider({ accessToken: 'oauth-token', endpoint: 'https://linear.test/graphql', fetchImpl });
    const result = await provider.getInitiative!('i1');
    expect(calls[0]?.authorization).toBe('Bearer oauth-token');
    expect(calls[0]?.url).toBe('https://linear.test/graphql');
    expect(result.projects[0]).toMatchObject({ id: 'p1', progress: 0.35, status: 'started', teams: [{ key: 'CLI' }, { key: 'INFRA' }] });
    expect(result.initiative.projectProgress).toMatchObject({ total: 1, inProgress: 1, meanProjectProgress: 0.35 });
    expect(result.progress).toEqual(result.initiative.projectProgress);
  });

  it('walks sub-initiatives, paginates direct projects and deduplicates counted projects', async () => {
    const nodes = new Map<string, unknown>([
      ['root', {
        ...initiative('root', 'Root', [project('p1', 'CLI', 'completed', 1)], [{ id: 'child' }]),
        projects: connection([{ ...project('p1', 'CLI', 'completed', 1), teams: connection([{ id: 'team-cli', key: 'CLI', name: 'Agent CLI' }], true, 'team-page-1') }]),
        subInitiatives: connection([{ id: 'child' }], true, 'child-page-1'),
      }],
      ['child', initiative('child', 'Child', [project('p2', 'Console', 'started', 0.5)], [{ id: 'leaf' }])],
      ['leaf', {
        ...initiative('leaf', 'Leaf', [project('p2', 'Console', 'started', 0.5), project('p3', 'New view', 'planned', 0)]),
        projects: connection([project('p2', 'Console', 'started', 0.5)], true, 'leaf-projects-1'),
      }],
    ]);
    const execute: LinearGraphQL = async (field, query, variables) => {
      if (field === 'project') {
        expect(variables).toMatchObject({ id: 'p1', after: 'team-page-1' });
        return { teams: connection([{ id: 'team-infra', key: 'INFRA', name: 'Infrastructure' }]) };
      }
      if (query.includes('query DirghaLinearInitiativeChildren')) {
        expect(variables).toMatchObject({ id: 'root', after: 'child-page-1', includeArchived: false });
        return { subInitiatives: connection([{ id: 'leaf' }]) };
      }
      if (field === 'initiative' && query.includes('query DirghaLinearInitiativeProjects')) {
        return { id: 'leaf', projects: connection([project('p3', 'New view', 'planned', 0), project('p4', 'Canceled', 'canceled', 0.8)]) };
      }
      if (field === 'initiative') return nodes.get(String(variables.id));
      throw new Error(`Unexpected query ${query}`);
    };
    const result = await createLinearInitiativeReader(execute).get('root');
    expect(result.subInitiatives[0]?.subInitiatives[0]?.initiative.name).toBe('Leaf');
    expect(result.initiative.subInitiativeCount).toBe(2);
    expect(result.projects.find((entry) => entry.id === 'p1')?.teams.map((team) => team.key)).toEqual(['CLI', 'INFRA']);
    expect(result.progress.total).toBe(4);
    expect(result.progress).toMatchObject({ completed: 1, inProgress: 1, planned: 1, canceled: 1, meanProjectProgress: 0.5 });
    expect(result.progress.percent).toBe(25.0);
    expect(result.directProgress.total).toBe(1);
    expect(result.subInitiatives[0]?.progress.total).toBe(3);
  });

  it('resolves public slugs and human-readable IDs without conflating aliases with canonical UUIDs', async () => {
    const execute = vi.fn<LinearGraphQL>(async () => initiative('018f1234-5678-7abc-8def-0123456789ab', 'Platform outcome'));
    const reader = createLinearInitiativeReader(execute);
    for (const reference of ['I-1', 'platform-agent-outcomes']) {
      const result = await reader.get(reference);
      expect(result.initiative.id).toBe('018f1234-5678-7abc-8def-0123456789ab');
    }
    expect(execute.mock.calls.map(([, , variables]) => variables.id)).toEqual(['I-1', 'platform-agent-outcomes']);
  });

  it('accepts a root alias but rejects a mismatched canonical child response', async () => {
    const execute: LinearGraphQL = async (_field, _query, variables) => variables.id === 'I-1'
      ? { ...initiative('018f1234-5678-7abc-8def-0123456789ab', 'Root'), subInitiatives: connection([{ id: 'canonical-child' }]) }
      : initiative('unexpected-child', 'Wrong response');
    await expect(createLinearInitiativeReader(execute).get('I-1')).rejects.toThrow("requested initiative 'canonical-child' but received 'unexpected-child'");
  });

  it('filters root goals from live parent references without a local initiative copy', async () => {
    const execute: LinearGraphQL = async () => connection([
      { ...initiative('root', 'Root'), parentInitiative: null },
      { ...initiative('child', 'Child'), parentInitiative: { id: 'root', name: 'Root' } },
    ]);
    const roots = await createLinearInitiativeReader(execute).list({ rootsOnly: true, includeArchived: true });
    expect(roots.map((entry) => entry.id)).toEqual(['root']);
    expect(roots[0]?.parent).toBeUndefined();
  });

  it('stops root-only pagination once the requested number of roots is collected', async () => {
    const execute = vi.fn<LinearGraphQL>(async (_field, _query, variables) => {
      if (variables.after === 'child-page') {
        return connection([{ ...initiative('root-2', 'Root 2'), parentInitiative: null }], true, 'unused-page');
      }
      return connection([
        { ...initiative('child', 'Child'), parentInitiative: { id: 'root-1', name: 'Root 1' } },
        { ...initiative('root-1', 'Root 1'), parentInitiative: null },
      ], true, 'child-page');
    });
    const roots = await createLinearInitiativeReader(execute).list({ rootsOnly: true, limit: 1 });
    expect(roots.map((entry) => entry.id)).toEqual(['root-1']);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rejects a top-level pagination cursor that does not advance', async () => {
    const execute = vi.fn<LinearGraphQL>(async () => connection([initiative('next', 'Next')], true, 'repeated-cursor'));
    await expect(createLinearInitiativeReader(execute).list()).rejects.toThrow('pagination cursor did not advance');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('reports API, shape, missing resource and pagination failures rather than inventing results', async () => {
    const errors: LinearGraphQL = async () => { throw new Error('Linear GraphQL error: forbidden'); };
    await expect(createLinearInitiativeReader(errors).list()).rejects.toThrow('forbidden');
    const missing: LinearGraphQL = async () => null;
    await expect(createLinearInitiativeReader(missing).get('i1')).rejects.toThrow("Initiative 'i1' not found");
    for (const malformed of [
      { ...initiative('i1', 'One'), projects: null },
      { ...initiative('i1', 'One'), projects: connection([{ ...project('p1', 'P', 'started', 0.2), progress: 'nearly done' }]) },
      { ...initiative('i1', 'One'), status: null },
    ]) {
      await expect(createLinearInitiativeReader(async () => connection([malformed])).list()).rejects.toThrow('Invalid Linear');
    }
    const pagination: LinearGraphQL = async () => connection([initiative('next', 'Next')], true, null);
    await expect(createLinearInitiativeReader(pagination).list()).rejects.toThrow('cursor');
  });

  it('fails on cyclic hierarchy from a mocked response instead of recursing forever', async () => {
    const execute: LinearGraphQL = async (_field, _query, variables) => {
      const id = String(variables.id);
      const parent = id === 'a' ? 'b' : 'a';
      return initiative(id, id.toUpperCase(), [], [{ id: parent }]);
    };
    await expect(createLinearInitiativeReader(execute).get('a')).rejects.toThrow('hierarchy cycle');
  });

  it('returns live data only; no local initiative store or mutations are introduced', async () => {
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl: vi.fn(async () => new Response(JSON.stringify({ data: { initiatives: connection([]) } }))) as unknown as typeof fetch });
    expect('createInitiative' in provider).toBe(false);
    expect('updateInitiative' in provider).toBe(false);
    expect((provider as { file?: unknown }).file).toBeUndefined();
    expect(await provider.listInitiatives!()).toEqual([]);
    await expect(createLinearInitiativeReader(vi.fn()).list({ limit: 0 })).resolves.toEqual([]);
    await expect(createLinearInitiativeReader(vi.fn()).list({ limit: -1 })).rejects.toThrow('limit');
  });
});
