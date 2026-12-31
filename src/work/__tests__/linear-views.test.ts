import { describe, expect, it } from 'vitest';
import { createLinearProvider } from '../linear-provider.js';

const VIEW = {
  id: 'view-uuid',
  slugId: 'agent-ready',
  name: 'Agent-ready',
  description: 'Tracker-owned selection',
  modelName: 'Issue',
  shared: true,
  updatedAt: '2026-12-31T00:00:00.000Z',
  filterData: {
    and: [
      { state: { type: { eq: 'unstarted' } } },
      { assignee: { id: { null: true } } },
    ],
  },
  viewPreferencesValues: { layout: 'board', issueGrouping: 'priority' },
};

const ISSUE = {
  id: 'issue-uuid',
  identifier: 'ENG-6',
  title: 'Consume a tracker view',
  description: 'Use the saved selection without copying its UI.',
  url: 'https://linear.app/acme/issue/ENG-6',
  priority: 2,
  updatedAt: '2026-12-31T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' },
  team: { key: 'ENG', name: 'Engineering' },
  labels: { nodes: [] },
};

type Request = { query: string; variables: Record<string, unknown> };
type Responder = (request: Request) => unknown;

function mockFetch(respond: Responder) {
  const requests: Request[] = [];
  const fetchImpl = (async (_url: string | URL | globalThis.Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as Request;
    requests.push(request);
    return new Response(JSON.stringify(respond(request)), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe('Linear custom-view references (A6)', () => {
  it('discovers accessible custom views, preserving the opaque filter and display settings', async () => {
    const projectView = {
      ...VIEW,
      id: 'project-view-uuid',
      slugId: 'projects',
      name: 'Projects',
      modelName: 'Project',
      shared: false,
      projectFilterData: { status: { type: { eq: 'started' } } },
      // The issue-only filter is not a project selection and is omitted from
      // the public reference even if a compat response supplies an empty one.
      filterData: {},
      viewPreferencesValues: null,
    };
    const { fetchImpl, requests } = mockFetch((request) => {
      expect(request.query).toContain('customViews(first: $first, after: $after)');
      expect(request.query).toContain('filterData');
      expect(request.query).toContain('viewPreferencesValues { layout issueGrouping }');
      return {
        data: {
          customViews: {
            nodes: request.variables.after ? [projectView] : [VIEW],
            pageInfo: request.variables.after
              ? { hasNextPage: false, endCursor: 'cursor-2' }
              : { hasNextPage: true, endCursor: 'cursor-1' },
          },
        },
      };
    });
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl });
    expect(provider.listViewReferences).toBeDefined();
    const views = await provider.listViewReferences!();

    expect(views).toHaveLength(2);
    expect(views[0]).toEqual({
      source: 'linear',
      id: VIEW.id,
      slugId: VIEW.slugId,
      name: VIEW.name,
      description: VIEW.description,
      modelName: 'Issue',
      shared: true,
      filterData: VIEW.filterData,
      preferences: { layout: 'board', grouping: 'priority' },
      updatedAt: VIEW.updatedAt,
    });
    expect(views[1]).not.toHaveProperty('preferences');
    expect(views[1]).not.toHaveProperty('filterData');
    expect(requests.map((request) => request.variables)).toEqual([{ first: 100 }, { first: 100, after: 'cursor-1' }]);
  });

  it('reads every issue page selected by the authoritative saved view', async () => {
    const { fetchImpl, requests } = mockFetch((request) => {
      if (request.query.includes('query WorkCustomView(')) {
        expect(request.variables).toEqual({ id: VIEW.slugId });
        return { data: { customView: VIEW } };
      }
      expect(request.query).toContain('customView(id: $id)');
      expect(request.query).toContain('issues(first: $first, after: $after)');
      expect(request.query).not.toContain('customViewUpdate');
      expect(request.query).not.toContain('viewPreferencesCreate');
      return {
        data: {
          customView: {
            issues: {
              nodes: [
                request.variables.after
                  ? { ...ISSUE, id: 'issue-uuid-2', identifier: 'ENG-7', title: 'Later page' }
                  : ISSUE,
              ],
              pageInfo: request.variables.after
                ? { hasNextPage: false, endCursor: 'issue-cursor-2' }
                : { hasNextPage: true, endCursor: 'issue-cursor-1' },
            },
          },
        },
      };
    });
    const provider = createLinearProvider({ accessToken: 'test-token', fetchImpl });
    const items = await provider.runView!(VIEW.slugId);

    expect(items.map((item) => item.externalId)).toEqual(['ENG-6', 'ENG-7']);
    expect(items[0]).toMatchObject({ source: 'linear', team: 'ENG', status: 'planned', priority: 2 });
    expect(requests.at(-1)?.variables).toEqual({ id: VIEW.slugId, first: 100, after: 'issue-cursor-1' });
    expect((requests[0]?.query ?? '').length).toBeGreaterThan(0);
  });

  it('trims references and honors a direct-provider limit without another page', async () => {
    const { fetchImpl, requests } = mockFetch((request) => {
      expect(request.variables.id).toBe(VIEW.slugId);
      if (request.query.includes('query WorkCustomView(')) return { data: { customView: VIEW } };
      return {
        data: {
          customView: {
            issues: {
              nodes: [ISSUE, { ...ISSUE, identifier: 'ENG-7' }],
              pageInfo: { hasNextPage: true, endCursor: 'unused' },
            },
          },
        },
      };
    });
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl });
    const items = await provider.runView!(`  ${VIEW.slugId}  `, { limit: 1 });

    expect(items.map((item) => item.externalId)).toEqual(['ENG-6']);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.variables).toEqual({ id: VIEW.slugId, first: 100 });
    const noItems = await provider.runView!(VIEW.slugId, { limit: 0 });
    expect(noItems).toEqual([]);
    expect(requests).toHaveLength(3);
  });

  it('rejects non-issue selections without fetching or translating them as issues', async () => {
    const { fetchImpl, requests } = mockFetch(() => ({
      data: { customView: { ...VIEW, modelName: 'FeedItem', feedItemFilterData: { type: { eq: 'update' } } } },
    }));
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl });

    await expect(provider.runView!(VIEW.id)).rejects.toThrow('selects FeedItem, not issues');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.query).toContain('query WorkCustomView(');
  });

  it('fails closed on a repeated continuation cursor and an empty view reference', async () => {
    const { fetchImpl } = mockFetch(() => ({
      data: {
        customViews: {
          nodes: [],
          pageInfo: { hasNextPage: true, endCursor: 'repeated' },
        },
      },
    }));
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl });

    await expect(provider.listViewReferences!()).rejects.toThrow('invalid cursor');
    await expect(provider.getViewReference!('  ')).rejects.toThrow('non-empty id or slug');
  });
});
