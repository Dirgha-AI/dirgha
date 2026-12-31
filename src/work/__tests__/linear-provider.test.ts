/** Licensed under the Apache License, Version 2.0. */
import { describe, expect, it, vi } from 'vitest';
import { createLinearProvider, LINEAR_GRAPHQL_ENDPOINT } from '../linear-provider.js';

function response(data: unknown): Response {
  return new Response(JSON.stringify({ data }), { status: 200 });
}

interface IssueFixture {
  id: string;
  identifier: string;
  title: string;
  state: { name: string; type: string };
  relations?: { nodes: unknown[]; pageInfo?: { hasNextPage: boolean; endCursor: string | null } };
  inverseRelations?: { nodes: unknown[]; pageInfo?: { hasNextPage: boolean; endCursor: string | null } };
}

function issue(
  identifier: string,
  type: string,
  relations: { nodes: unknown[] } = { nodes: [] },
  inverseRelations: { nodes: unknown[] } = { nodes: [] },
): IssueFixture {
  return {
    id: `uuid-${identifier}`,
    identifier,
    title: `Issue ${identifier}`,
    state: { name: type, type },
    relations,
    inverseRelations,
  };
}

function linearFetch(issues: IssueFixture[]) {
  return vi.fn<typeof fetch>(async (_url, init) => {
    const { variables } = JSON.parse(String(init?.body)) as { variables: { filter?: unknown } };
    const filtered = JSON.stringify(variables.filter ?? null) === JSON.stringify({ state: { type: { eq: 'triage' } } })
      ? issues.filter((entry) => entry.state.type === 'triage')
      : issues;
    return response({ issues: { nodes: filtered } });
  });
}

describe('Linear work provider — recorded triage results', () => {
  it('consumes triage state and recorded duplicate relations without suggesting matches', async () => {
    const fetchImpl = linearFetch([
      issue('ENG-1', 'triage', {
        nodes: [
          { type: 'duplicate', relatedIssue: { id: 'uuid-ENG-9', identifier: 'ENG-9' } },
          { type: 'blocks', relatedIssue: { id: 'uuid-ENG-8', identifier: 'ENG-8' } },
          null,
        ],
      }),
      issue('ENG-9', 'triage', undefined, {
        nodes: [{ type: 'duplicate', issue: { id: 'uuid-ENG-1', identifier: 'ENG-1' } }],
      }),
      issue('ENG-2', 'triage', { nodes: [{ type: 'duplictae', relatedIssue: { id: 'uuid-ENG-8' } }] }),
      issue('ENG-3', 'started'),
    ]);
    const provider = createLinearProvider({ apiKey: 'offline-test-key', fetchImpl });

    const triage = await provider.list({ status: 'triage', duplicates: true, limit: 10 });
    expect(triage.map((item) => item.id)).toEqual(['linear:ENG-1', 'linear:ENG-9']);
    expect(triage[0]).toMatchObject({
      status: 'triage',
      relations: [{ type: 'duplicate', item: 'linear:ENG-9' }],
    });
    expect(triage[1]?.relations).toEqual([{ type: 'duplicate', item: 'linear:ENG-1' }]);
    expect(triage[0]?.relations?.some((relation) => relation.type === 'blocks')).toBe(false);

    const request = fetchImpl.mock.calls[0]!;
    expect(request[0]).toBe(LINEAR_GRAPHQL_ENDPOINT);
    expect(JSON.parse(String(request[1]?.body))).toMatchObject({
      variables: { first: 100, filter: { state: { type: { eq: 'triage' } } } },
    });
    expect(JSON.parse(String(request[1]?.body)).query).toContain('inverseRelations');
  });

  it('keeps unrelated queue items distinct from recorded duplicate links and supports get', async () => {
    const original = issue('ENG-9', 'triage', undefined, {
      nodes: [{ type: 'DUPLICATE', issue: { id: 'uuid-ENG-1', identifier: 'eng-1' } }],
    });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { id?: string } };
      const selected = variables.id?.toLowerCase() === 'eng-2' ? issue('ENG-2', 'triage') : original;
      return response(query.includes('query WorkItem(')
        ? { issue: selected }
        : { issues: { nodes: [original, issue('ENG-2', 'triage')] } });
    });
    const provider = createLinearProvider({ accessToken: 'offline-test-token', fetchImpl });

    const all = await provider.list({ status: 'triage' });
    expect(all).toHaveLength(2);
    expect((await provider.list({ duplicates: true })).map((item) => item.id)).toEqual(['linear:ENG-9']);
    expect((await provider.list({ duplicates: false })).map((item) => item.id)).toEqual(['linear:ENG-2']);
    expect((await provider.get('eng-9')).relations).toEqual([{ type: 'duplicate', item: 'linear:ENG-1' }]);
    expect((await provider.get('eng-2')).relations).toBeUndefined();
  });

  it('follows Linear cursor pages before applying recorded duplicate filters', async () => {
    const unrelated = Array.from({ length: 100 }, (_, index) => issue(`ENG-${index + 1}`, 'triage'));
    const linked = issue('ENG-200', 'triage', {
      nodes: [{ type: 'duplicate', relatedIssue: { id: 'uuid-ENG-1', identifier: 'ENG-1' } }],
    });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { after?: string } };
      return response({ issues: variables.after === 'cursor-2'
        ? { nodes: [linked], pageInfo: { hasNextPage: false, endCursor: null } }
        : { nodes: unrelated, pageInfo: { hasNextPage: true, endCursor: 'cursor-2' } } });
    });
    const provider = createLinearProvider({ apiKey: 'offline-test-key', fetchImpl });

    expect((await provider.list({ duplicates: true, limit: 1 })).map((item) => item.id)).toEqual(['linear:ENG-200']);
    expect((await provider.list({ duplicates: false })).map((item) => item.id)).toEqual(unrelated.map((entry) => `linear:${entry.identifier}`));
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body)).variables).toMatchObject({ first: 100, after: 'cursor-2' });
  });

  it('follows outgoing and incoming relation pages before classifying duplicates', async () => {
    const outgoing = issue('ENG-1', 'triage');
    outgoing.relations = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'outgoing-2' } };
    const incoming = issue('ENG-2', 'triage');
    incoming.inverseRelations = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'incoming-2' } };
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      if (query.includes('query OutgoingDuplicatePage(')) return response({ issue: {
        relations: { nodes: [
          { type: 'duplicate', relatedIssue: { id: 'uuid-ENG-9', identifier: 'eng-9' } },
          { type: 'duplicate', relatedIssue: { id: 'uuid-ENG-9', identifier: 'ENG-9' } },
        ], pageInfo: { hasNextPage: false, endCursor: null } },
      } });
      if (query.includes('query IncomingDuplicatePage(')) return response({ issue: {
        inverseRelations: { nodes: [{ type: 'duplicate', issue: { id: 'uuid-ENG-1', identifier: 'ENG-1' } }], pageInfo: { hasNextPage: false, endCursor: null } },
      } });
      return response({ issues: { nodes: [outgoing, incoming] } });
    });
    const provider = createLinearProvider({ apiKey: 'offline-test-key', fetchImpl });

    const duplicates = await provider.list({ duplicates: true });
    expect(duplicates.map((item) => item.id)).toEqual(['linear:ENG-1', 'linear:ENG-2']);
    expect(duplicates[0]?.relations).toEqual([{ type: 'duplicate', item: 'linear:ENG-9' }]);
    expect(duplicates[1]?.relations).toEqual([{ type: 'duplicate', item: 'linear:ENG-1' }]);
    expect(await provider.list({ duplicates: false })).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('fails instead of presenting an unread continuation as a complete result', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      if (query.includes('query WorkItem(')) {
        const found = issue('ENG-1', 'triage');
        found.relations = { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } };
        return response({ issue: found });
      }
      return response({ issues: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } });
    });
    const provider = createLinearProvider({ apiKey: 'offline-test-key', fetchImpl });

    await expect(provider.list({ duplicates: true })).rejects.toThrow('no continuation cursor');
    await expect(provider.get('ENG-1')).rejects.toThrow('no continuation cursor');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('stops rather than looping when Linear repeats a cursor', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response({
      issues: { nodes: [issue('ENG-1', 'triage')], pageInfo: { hasNextPage: true, endCursor: 'same-cursor' } },
    }));
    const provider = createLinearProvider({ apiKey: 'offline-test-key', fetchImpl });

    await expect(provider.list({ duplicates: true })).rejects.toThrow('repeated cursor');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
