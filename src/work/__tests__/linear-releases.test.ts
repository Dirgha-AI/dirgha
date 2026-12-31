// Licensed under the Apache License, Version 2.0.
import { describe, expect, it } from 'vitest';
import { createLinearProvider, type WorkRelease } from '../index.js';

const WIRE_RELEASE = {
  id: 'release-uuid-1',
  name: '1.0',
  version: '1.0.0',
  url: 'https://linear.app/acme/release/release-uuid-1',
  targetDate: '2027-01-15',
  pipeline: {
    id: 'pipeline-1',
    name: 'Production',
    slugId: 'production',
    type: 'scheduled',
    isProduction: true,
    rolloverIssuesOnCompletion: true,
    url: 'https://linear.app/acme/release/pipeline-1',
  },
  stage: { id: 'stage-1', name: 'Planned', type: 'planned', position: 1, frozen: false },
};
const WIRE_OTHER = {
  ...WIRE_RELEASE,
  id: 'release-uuid-2',
  name: 'Canary',
  pipeline: { ...WIRE_RELEASE.pipeline, id: 'pipeline-2', name: 'Canary', slugId: 'canary', type: 'continuous' },
  stage: { id: 'stage-2', name: 'Completed', type: 'completed', position: 3, frozen: true },
};
function normalizeRelease(raw: typeof WIRE_RELEASE): WorkRelease {
  const { slugId, ...pipeline } = raw.pipeline;
  return { ...raw, pipeline: { ...pipeline, slug: slugId } };
}
const RELEASE = normalizeRelease(WIRE_RELEASE);
const OTHER_RELEASE = normalizeRelease(WIRE_OTHER);
const ISSUE = {
  id: 'issue-uuid-1',
  identifier: 'ENG-1',
  title: 'Ship the parser fix',
  description: '## Acceptance\n- [ ] trailing commas parse',
  priority: 2,
  state: { name: 'In Progress', type: 'started' },
  team: { key: 'ENG', name: 'Engineering' },
  releases: { nodes: [WIRE_RELEASE], pageInfo: { hasNextPage: false, endCursor: null } },
};
const SECOND_ISSUE = {
  ...ISSUE,
  id: 'issue-uuid-2',
  identifier: 'ENG-2',
  title: 'Canary parser fix',
  state: { name: 'Done', type: 'completed' },
  releases: { nodes: [WIRE_RELEASE, WIRE_OTHER], pageInfo: { hasNextPage: false, endCursor: null } },
};

type Call = { query: string; variables: Record<string, unknown> };
function fixtureFetch(
  calls: Call[],
  options: { nextPage?: boolean; repeatedCursor?: boolean; missingPaginationCursor?: boolean; fail?: boolean; ambiguous?: boolean } = {},
): typeof fetch {
  return async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = JSON.parse(String(init?.body)) as Call;
    calls.push(call);
    if (options.fail) return new Response(JSON.stringify({ errors: [{ message: 'Release management is unavailable.' }] }), { status: 400 });
    if (call.query.includes('query Teams')) {
      return new Response(JSON.stringify({ data: { teams: { nodes: [{ id: 'team-1', key: 'ENG', name: 'Engineering' }] } } }));
    }
    if (call.query.includes('query WorkReleases')) {
      if (call.variables.after === 'next-release-page' && !options.repeatedCursor) {
        return new Response(JSON.stringify({ data: { releases: { nodes: [WIRE_OTHER], pageInfo: { hasNextPage: false, endCursor: null } } } }));
      }
      return new Response(JSON.stringify({
        data: {
          releases: {
            nodes: options.ambiguous ? [WIRE_RELEASE, { ...WIRE_RELEASE, id: 'different-uuid' }] : options.nextPage ? [WIRE_RELEASE] : [WIRE_RELEASE, WIRE_OTHER],
            pageInfo: {
              hasNextPage: options.nextPage === true || options.repeatedCursor === true,
              endCursor: options.missingPaginationCursor ? null : 'next-release-page',
            },
          },
        },
      }));
    }
    if (call.query.includes('query WorkReleaseIssues')) {
      return new Response(JSON.stringify({
        data: {
          release: {
            issues: {
              nodes: call.variables.id === WIRE_RELEASE.id
                ? (call.variables.after !== null ? [SECOND_ISSUE] : options.nextPage === true ? [ISSUE] : [ISSUE, SECOND_ISSUE])
                : [SECOND_ISSUE],
              pageInfo: {
                hasNextPage: call.variables.id === WIRE_RELEASE.id && call.variables.after === null && options.nextPage === true,
                endCursor: 'last-issue-page',
              },
            },
          },
        },
      }));
    }
    if (call.query.includes('query WorkIssueReleases')) {
      return new Response(JSON.stringify({
        data: {
          issue: {
            releases: {
              nodes: [WIRE_RELEASE, WIRE_OTHER],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }));
    }
    if (call.query.includes('mutation IssueCreate')) return new Response(JSON.stringify({ data: { issueCreate: { success: true, issue: ISSUE } } }));
    if (call.query.includes('mutation IssueUpdate')) {
      const releaseIds = (call.variables.input as { releaseIds?: string[] }).releaseIds ?? [];
      return new Response(JSON.stringify({
        data: {
          issueUpdate: {
            success: true,
            issue: {
              ...ISSUE,
              releases: {
                nodes: releaseIds.map((id) => id === OTHER_RELEASE.id ? WIRE_OTHER : WIRE_RELEASE),
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      }));
    }
    return new Response(JSON.stringify({ data: { issue: ISSUE } }));
  };
}

describe('Linear release pipelines', () => {
  it('reads release connections, filters by pipeline/stage and preserves complete issue links', async () => {
    const calls: Call[] = [];
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl: fixtureFetch(calls) });
    expect(await provider.listReleases!({ pipeline: 'production', stage: 'planned' })).toEqual([RELEASE]);
    expect(await provider.getRelease!('Production/1.0.0')).toEqual(RELEASE);
    expect(await provider.getRelease!('production/1.0')).toEqual(RELEASE);
    const items = await provider.list({ releasePipeline: 'Production', releaseStage: 'planned', limit: 5 });
    expect(items.map((item) => item.externalId)).toEqual(['ENG-1', 'ENG-2']);
    expect(items[0]?.releases?.map((entry) => entry.id)).toEqual([RELEASE.id]);
    expect(items[1]?.releases?.map((entry) => entry.id)).toEqual([RELEASE.id, OTHER_RELEASE.id]);
    expect(items[0]?.acceptance).toEqual(['trailing commas parse']);
    expect(calls.some((call) => call.query.includes('releases(first: $first, after: $after)'))).toBe(true);
    expect(calls.some((call) => call.query.includes('issues(first: $first)') && !call.query.includes('query WorkReleaseIssues'))).toBe(false);
    expect(await provider.list({ release: RELEASE.id })).toHaveLength(2);
    expect(await provider.list({ releasePipeline: 'pipeline-', releaseStage: 'planned' })).toHaveLength(0);
    expect(await provider.list({ releaseStage: 'planned', status: 'done' })).toHaveLength(1);
  });

  it('paginates releases and issues, rejects missing cursors and propagates provider errors', async () => {
    const calls: Call[] = [];
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl: fixtureFetch(calls, { nextPage: true }) });
    expect((await provider.listReleases!()).map((release) => release.id)).toEqual([RELEASE.id, OTHER_RELEASE.id]);
    expect(calls.filter((call) => call.query.includes('query WorkReleases')).map((call) => call.variables.after)).toEqual([null, 'next-release-page']);
    await provider.list({ release: RELEASE.id });
    expect(calls.filter((call) => call.query.includes('query WorkReleaseIssues')).map((call) => call.variables.after)).toEqual([null, 'last-issue-page']);

    const missingCursor = createLinearProvider({ apiKey: 'test-key', fetchImpl: fixtureFetch([], { nextPage: true, missingPaginationCursor: true }) });
    await expect(missingCursor.listReleases!()).rejects.toThrow('no next-page cursor');
    const denied = createLinearProvider({ apiKey: 'test-key', fetchImpl: fixtureFetch([], { fail: true }) });
    await expect(denied.listReleases!()).rejects.toThrow('Release management is unavailable.');
    await expect(provider.getRelease!('missing')).rejects.toThrow('not found');
  });

  it('passes verified release UUIDs to issue create/update and supports explicit unlink', async () => {
    const calls: Call[] = [];
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl: fixtureFetch(calls) });
    const created = await provider.create({ title: 'Fix', team: 'ENG', releases: ['Production/1.0.0', RELEASE.id] });
    expect(calls.filter((call) => call.query.includes('query WorkReleases'))).toHaveLength(1);
    expect(created.releases?.[0]?.pipeline.slug).toBe('production');
    expect(calls.find((call) => call.query.includes('mutation IssueCreate'))?.variables).toMatchObject({ input: { teamId: 'team-1', releaseIds: [RELEASE.id] } });

    await provider.update('ENG-1', { releases: [RELEASE.id, OTHER_RELEASE.id] });
    expect(calls.find((call) => call.query.includes('mutation IssueUpdate'))?.variables).toMatchObject({
      id: 'ENG-1', input: { releaseIds: [RELEASE.id, OTHER_RELEASE.id] },
    });
    await provider.update('linear:ENG-1', { releases: [] });
    expect(calls.filter((call) => call.query.includes('mutation IssueUpdate')).pop()?.variables).toMatchObject({ input: { releaseIds: [] } });
    await provider.update('ENG-1', { releases: [OTHER_RELEASE.id] });
    expect(calls.filter((call) => call.query.includes('mutation IssueUpdate')).pop()?.variables).toMatchObject({
      input: { releaseIds: [OTHER_RELEASE.id] },
    });
  });

  it('continues large issue-release connections and rejects repeated pagination cursors', async () => {
    const issue: Omit<typeof ISSUE, 'releases'> & { releases: { nodes: Array<typeof WIRE_RELEASE>; pageInfo: { hasNextPage: boolean; endCursor: string } } } = {
      ...ISSUE,
      releases: {
        nodes: Array.from({ length: 250 }, (_, index) => ({ ...WIRE_RELEASE, id: `linked-${index}` })),
        pageInfo: { hasNextPage: true, endCursor: 'issue-release-page-2' },
      },
    };
    const provider = createLinearProvider({
      apiKey: 'test-key',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const call = JSON.parse(String(init?.body)) as Call;
        return new Response(JSON.stringify({
          data: {
            issue: {
              ...issue,
              // The continuation query is the second page; the initial issue query carries 250 nodes.
              releases: call.query.includes('query WorkIssueReleases')
                ? {
                  nodes: [WIRE_RELEASE, WIRE_OTHER],
                  pageInfo: { hasNextPage: false, endCursor: null },
                }
                : issue.releases,
            },
          },
        }));
      }) as typeof fetch,
    });
    expect((await provider.get('ENG-1')).releases).toHaveLength(252);
    const invalid = createLinearProvider({ apiKey: 'test-key', fetchImpl: fixtureFetch([], { repeatedCursor: true }) });
    await expect(invalid.listReleases!()).rejects.toThrow('repeated pagination cursor');
  });

  it('does not combine pipeline and stage constraints across different releases', async () => {
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl: fixtureFetch([]) });
    await expect(provider.list({ releasePipeline: 'Production', releaseStage: 'completed' })).resolves.toEqual([]);
    expect((await provider.list({ release: `${RELEASE.id},${OTHER_RELEASE.id}` })).map((item) => item.id)).toEqual(['linear:ENG-1', 'linear:ENG-2']);
  });

  it('rejects unknown, empty and ambiguous refs before issue mutation', async () => {
    const calls: Call[] = [];
    const provider = createLinearProvider({ apiKey: 'test-key', fetchImpl: fixtureFetch(calls, { ambiguous: true }) });
    await expect(provider.update('ENG-1', { releases: [] })).resolves.toBeDefined();
    const mutationsBefore = calls.filter((call) => call.query.includes('mutation ')).length;
    await expect(provider.update('ENG-1', { releases: [''] })).rejects.toThrow('cannot be empty');
    await expect(provider.update('ENG-1', { releases: ['missing'] })).rejects.toThrow('not found');
    await expect(provider.update('ENG-1', { releases: ['1.0.0'] })).rejects.toThrow('ambiguous');
    expect(calls.filter((call) => call.query.includes('mutation ')).length).toBe(mutationsBefore);
  });
});
