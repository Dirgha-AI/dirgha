// Copyright 2026 Dirgha Authors. Licensed under Apache-2.0.

import { describe, expect, it, vi } from 'vitest';
import { createWorkItemProvider } from '../index.js';
import { JiraWorkItemProvider, jiraAdfToText, adfFromText, type JiraIssue } from '../jira-provider.js';
import { parseWorkItemRef } from '../types.js';

const baseUrl = 'https://example.atlassian.net/';

function fixtureIssue(key = 'ENG-42'): JiraIssue {
  return {
    id: '10042',
    key,
    fields: {
      summary: 'Implement Jira issue sync',
      description: {
        version: 1,
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Read and write Jira issues.' }] },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Acceptance criteria:' },
              { type: 'hardBreak' },
              { type: 'text', text: '- [ ] REST operations work offline' },
            ],
          },
        ],
      },
      status: { name: 'In Review', statusCategory: { key: 'indeterminate' } },
      priority: { name: 'High' },
      project: { key: 'ENG' },
      issuetype: { name: 'Task' },
      assignee: { displayName: 'Salik', accountId: 'account-1' },
      labels: ['integration', 'jira'],
      parent: { key: 'ENG-1' },
      created: '2026-12-29T10:00:00.000Z',
      updated: '2026-12-30T10:00:00.000Z',
    },
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function fakeTransport(handler: (url: URL, init: RequestInit, call: number) => Response): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: URL; init: RequestInit }>;
} {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    const requestInit: RequestInit = { ...init };
    calls.push({ url, init: requestInit });
    return handler(url, requestInit, calls.length);
  };
  return { fetchImpl, calls };
}

function provider(fetchImpl: typeof fetch): JiraWorkItemProvider {
  return new JiraWorkItemProvider({
    baseUrl,
    email: 'agent@example.com',
    apiToken: 'test-token-not-a-secret',
    projectKey: 'ENG',
    fetchImpl,
  });
}

const projectWithoutDefault = (fetchImpl: typeof fetch) => new JiraWorkItemProvider({
  baseUrl, email: 'agent@example.com', apiToken: 'test-token-not-a-secret', fetchImpl,
});

function body(call: { init: RequestInit }): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

describe('Jira work provider', () => {
  const originalFetch = globalThis.fetch;

  it('wires credentials through the neutral factory and parses canonical references', () => {
    const transport = fakeTransport((url) => json(fixtureIssue(url.pathname.split('/').at(-1))));
    const work = createWorkItemProvider({
      source: 'jira',
      cwd: '/tmp',
      jira: {
        baseUrl,
        email: 'agent@example.com',
        apiToken: 'token',
        fetchImpl: transport.fetchImpl,
      },
    });
    expect(work.source).toBe('jira');
    expect(parseWorkItemRef('jira:ENG-42')).toEqual({ source: 'jira', id: 'ENG-42' });
    expect(() => createWorkItemProvider({
      source: 'jira',
      cwd: '/tmp',
      jira: { baseUrl: '', email: '', apiToken: '' },
    })).toThrow(/requires a site URL, email, and API token/);
  });

  it('lists with JQL, Basic auth, pagination and normalized work item fields', async () => {
    const transport = fakeTransport((_url, _init, call) => {
      if (call === 1) return json({ issues: [fixtureIssue('ENG-42')], nextPageToken: 'page-2' });
      return json({ issues: [fixtureIssue('ENG-43')] });
    });
    const items = await provider(transport.fetchImpl).list({
      project: 'ENG',
      labels: ['jira'],
      query: 'parity',
      limit: 2,
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'jira:ENG-42',
      externalId: 'ENG-42',
      source: 'jira',
      status: 'in_review',
      priority: 2,
      team: 'ENG',
      project: 'ENG',
      assignee: 'account-1',
      parent: 'jira:ENG-1',
      acceptance: ['REST operations work offline'],
      url: 'https://example.atlassian.net/browse/ENG-42',
    });
    expect(items[0]?.description).toContain('Read and write Jira issues.');
    expect(items[0]?.description).toContain('- [ ] REST operations work offline');
    expect(body(transport.calls[0]!)).toMatchObject({
      jql: 'project = "ENG" AND labels = "jira" AND text ~ "parity" ORDER BY updated DESC',
      maxResults: 100,
      fields: expect.arrayContaining(['summary', 'description', 'status', 'priority']),
    });
    expect(body(transport.calls[1]!)).toMatchObject({ maxResults: 100, nextPageToken: 'page-2' });
    expect(new Headers(transport.calls[0]?.init.headers).get('authorization')).toBe(
      `Basic ${Buffer.from('agent@example.com:test-token-not-a-secret').toString('base64')}`,
    );
    expect(transport.calls.every((call) => call.url.pathname === '/rest/api/3/search/jql')).toBe(true);
  });

  it('gets an issue by key and strips a canonical prefix', async () => {
    const transport = fakeTransport(() => json(fixtureIssue()));
    const item = await provider(transport.fetchImpl).get('jira:ENG-42');
    expect(item.id).toBe('jira:ENG-42');
    expect(transport.calls[0]?.url.pathname).toBe('/rest/api/3/issue/ENG-42');
    expect(transport.calls[0]?.url.searchParams.get('fields')).toContain('summary');
  });

  it('creates Jira field payloads and ADF descriptions, then transitions when requested', async () => {
    const transport = fakeTransport((url, init, call) => {
      if (call === 1) return json({ id: '10042', key: 'ENG-42' }, 201);
      if (url.pathname.endsWith('/transitions') && init.method === 'GET') {
        return json({ transitions: [{ id: '31', name: 'Start Progress', to: { statusCategory: { key: 'indeterminate' } } }] });
      }
      if (init.method === 'PUT' || (init.method === 'POST' && url.pathname.endsWith('/transitions'))) {
        return new Response(null, { status: 204 });
      }
      return json(fixtureIssue());
    });
    const item = await provider(transport.fetchImpl).create({
      title: 'Implement Jira issue sync',
      description: 'First paragraph\nSecond paragraph',
      project: 'ENG',
      labels: ['integration'],
      assignee: 'account-1',
      priority: 1,
      status: 'in_progress',
    });
    expect(item.id).toBe('jira:ENG-42');
    expect(transport.calls).toHaveLength(5);
    const fields = (body(transport.calls[0]!).fields ?? {}) as Record<string, unknown>;
    expect(fields).toMatchObject({
      project: { key: 'ENG' },
      summary: 'Implement Jira issue sync',
      issuetype: { name: 'Task' },
      labels: ['integration'],
      priority: { name: 'Highest' },
      assignee: { accountId: 'account-1' },
    });
    expect(fields.description).toMatchObject({
      version: 1,
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'First paragraph' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Second paragraph' }] },
      ],
    });
    expect(body(transport.calls[3]!)).toEqual({ transition: { id: '31' } });
  });

  it('updates fields, maps workflow transitions, and adds an ADF comment', async () => {
    const transport = fakeTransport((url, init) => {
      if (url.pathname.endsWith('/transitions') && init.method === 'GET') {
        return json({ transitions: [{ id: '41', name: 'In Review', to: { statusCategory: { key: 'indeterminate' } } }] });
      }
      if (url.pathname.endsWith('/comment')) return json({ id: 'comment-1' }, 201);
      if (init.method === 'PUT' || init.method === 'POST') return new Response(null, { status: 204 });
      return json(fixtureIssue());
    });
    const item = await provider(transport.fetchImpl).update('jira:ENG-42', {
      title: 'Updated title',
      description: 'Updated description',
      labels: ['jira'],
      assignee: 'account-2',
      priority: 3,
      status: 'in_review',
      comment: 'PR is ready for review.',
    });
    expect(item.id).toBe('jira:ENG-42');
    expect(transport.calls.map((call) => [call.init.method, call.url.pathname])).toEqual([
      ['PUT', '/rest/api/3/issue/ENG-42'],
      ['GET', '/rest/api/3/issue/ENG-42/transitions'],
      ['POST', '/rest/api/3/issue/ENG-42/transitions'],
      ['POST', '/rest/api/3/issue/ENG-42/comment'],
      ['GET', '/rest/api/3/issue/ENG-42'],
    ]);
    expect(body(transport.calls[0]!)).toMatchObject({
      fields: {
        summary: 'Updated title',
        labels: ['jira'],
        assignee: { accountId: 'account-2' },
        priority: { name: 'Medium' },
      },
    });
    expect(body(transport.calls[3]!)).toMatchObject({
      body: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'PR is ready for review.' }] }],
      },
    });
  });

  it('comments without passing through a workflow transition', async () => {
    const transport = fakeTransport(() => json({ id: 'comment-1' }, 201));
    await provider(transport.fetchImpl).comment('jira:ENG-42', 'Work started.');
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.url.pathname).toBe('/rest/api/3/issue/ENG-42/comment');
    expect(body(transport.calls[0]!).body).toMatchObject({ version: 1, type: 'doc' });
  });

  it('surfaces HTTP errors without leaking credentials or parsing HTML as JSON', async () => {
    const failure = provider(fakeTransport(() => json({
      errorMessages: ['Issue does not exist; test-token-not-a-secret'],
      errors: { project: 'Project is required' },
    }, 404)).fetchImpl);
    await expect(failure.get('ENG-404')).rejects.toThrow('404');
    await expect(failure.get('ENG-404')).rejects.toThrow('Project is required');
    await expect(failure.get('ENG-404')).rejects.not.toThrow('test-token-not-a-secret');
    const redirect = provider(fakeTransport(() => new Response('test-token-not-a-secret', { status: 302 })).fetchImpl);
    await expect(redirect.get('ENG-42')).rejects.toThrow(/refusing to forward credentials/);
    const invalid = provider(fakeTransport(() => new Response('<html>Bad gateway</html>', { status: 200 })).fetchImpl);
    await expect(invalid.get('ENG-42')).rejects.toThrow(/invalid JSON/);
    try {
      await invalid.get('ENG-42');
    } catch (error) {
      expect(String(error)).not.toContain('test-token-not-a-secret');
      expect(String(error)).not.toContain(Buffer.from('agent@example.com:test-token-not-a-secret').toString('base64'));
    }
  });

  it('parses full safe-fetch response bodies instead of truncated text previews', async () => {
    const fetchMock = vi.hoisted(() => vi.fn(async (_url: string, _init?: RequestInit) => {
      const response = json({ issues: [], isLast: true });
      Object.defineProperty(response, 'body', {
        value: Buffer.from(JSON.stringify({ issues: [fixtureIssue()], isLast: true })),
      });
      Object.defineProperty(response, 'text', { value: async () => '{"issues":[]' });
      return response;
    }));
    vi.doMock('../../utils/safe-fetch.js', () => ({ safeFetch: fetchMock }));
    try {
      vi.resetModules();
      const { createWorkItemProvider: safeFetchFactory } = await import('../index.js');
      const p = safeFetchFactory({
        source: 'jira',
        jira: { baseUrl, email: 'agent@example.com', apiToken: 'secret' },
      });
      await expect(p.list()).resolves.toHaveLength(1);
    } finally {
      vi.doUnmock('../../utils/safe-fetch.js');
      vi.resetModules();
    }
  });

  it('filters priorities across pages and treats empty status arrays as no constraint', async () => {
    const medium = fixtureIssue('ENG-1');
    medium.fields.priority = { name: 'Medium' };
    const high = fixtureIssue('ENG-2');
    high.fields.priority = { name: 'High' };
    const transport = fakeTransport((_url, _init, call) => json(call === 1
      ? { issues: [medium], nextPageToken: 'next' }
      : { issues: [high] }));
    const p = provider(transport.fetchImpl);
    await expect(p.list({ priority: 2, priorities: [3] })).resolves.toEqual([]);
    await expect(p.list({ statuses: [] })).resolves.toHaveLength(2);
    await expect(p.list({ priority: 2, priorities: [3, 4], sort: 'priority', limit: 1 })).resolves.toMatchObject([
      { id: 'jira:ENG-2', priority: 2 },
    ]);
  });

  it('fails closed for unsupported mutations, missing projects, and unavailable transitions', async () => {
    const noFetch = vi.fn<typeof fetch>();
    const work = projectWithoutDefault(noFetch);
    await expect(work.create({ title: 'Missing project' })).rejects.toThrow(/requires --project/);
    await expect(work.create({ title: 'Bad cycle', project: 'ENG', cycle: 'sprint-1' })).rejects.toThrow(/does not support/);
    await expect(work.update('ENG-42', { team: 'OPS' })).rejects.toThrow(/does not support/);
    await expect(work.create({ title: 'Subitem', project: 'ENG', parent: 'ENG-1' })).rejects.toThrow(/does not support/);
    await expect(work.create({ title: 'Bad priority', project: 'ENG', priority: 0 })).rejects.toThrow(/priority/);
    await expect(work.create({ title: '' })).rejects.toThrow(/title is required/);
    expect(noFetch).not.toHaveBeenCalled();

    const transport = fakeTransport(() => json({
      transitions: [{ id: '1', name: 'Done', to: { statusCategory: { key: 'done' } } }],
    }));
    await expect(provider(transport.fetchImpl).update('ENG-42', { status: 'in_review' })).rejects.toThrow(
      /No Jira workflow transition.*Available: Done/,
    );
  });

  it('keeps collecting pages until it has enough status matches and bounds token loops', async () => {
    const done = fixtureIssue('ENG-43');
    done.fields.status = { name: 'Done', statusCategory: { key: 'done' } };
    const transport = fakeTransport((_url, _init, call) => json(call === 1
      ? { issues: [fixtureIssue('ENG-42')], nextPageToken: 'page-2' }
      : { issues: [done] }));
    await expect(provider(transport.fetchImpl).list({ status: 'done', limit: 1 })).resolves.toMatchObject([
      { id: 'jira:ENG-43', status: 'done', assignee: 'account-1' },
    ]);
    expect(transport.calls).toHaveLength(2);
    expect(body(transport.calls[0]!).jql).toContain('statusCategory = "done"');
    const looping = provider(fakeTransport(() => json({ issues: [fixtureIssue()], nextPageToken: 'again' })).fetchImpl);
    await expect(looping.list({ status: 'done', limit: 2 })).rejects.toThrow(/repeated next-page token/);
  });

  it('round-trips native Jira checklist ADF and acceptance supplied with a description', async () => {
    const issue = fixtureIssue();
    issue.fields.description = {
      version: 1, type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Acceptance criteria:' }] },
        { type: 'taskList', attrs: { localId: 'task-list' }, content: [
          { type: 'taskItem', attrs: { localId: 'a', state: 'TODO' }, content: [
            { type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@Salik' } }, { type: 'text', text: ' verifies Jira sync' }] },
          ] },
        ] },
      ],
    };
    const created = provider(fakeTransport((url) => url.pathname.endsWith('/ENG-42') ? json(issue) : json({ key: 'ENG-42' })).fetchImpl);
    await created.create({
      title: 'Native checklist', project: 'ENG', description: 'Implement D7.',
      acceptance: ['REST operations work offline'],
    });
    const item = await created.get('ENG-42');
    expect(item.acceptance).toEqual(['@Salik verifies Jira sync']);
    expect(item.description).toBe('Acceptance criteria:\n- [ ] @Salik verifies Jira sync');
    expect(jiraAdfToText(adfFromText(item.description))).toBe(item.description);
  });

  it('emits valid empty ADF, preserves captions, sorts full candidates and intersects priorities', async () => {
    const empty = adfFromText('');
    const multiline = adfFromText('First\n\nThird');
    expect(JSON.stringify({ empty, multiline })).not.toContain('"text":""');
    expect(jiraAdfToText(multiline)).toBe('First\n\nThird');
    expect(jiraAdfToText({ type: 'mediaSingle', content: [{ type: 'caption', content: [{ type: 'text', text: 'Diagram notes' }] }] })).toBe('Diagram notes');
    expect(jiraAdfToText(adfFromText(''))).toBe('');

    const olderLow = fixtureIssue('ENG-1');
    olderLow.fields.priority = { name: 'Low' };
    olderLow.fields.updated = '2026-12-30T11:00:00Z';
    const newestHigh = fixtureIssue('ENG-2');
    newestHigh.fields.priority = { name: 'Highest' };
    newestHigh.fields.updated = '2026-12-30T10:00:00Z';
    const transport = fakeTransport((_url, _init, call) => json(call === 1
      ? { issues: [olderLow], nextPageToken: 'older-high-priority' }
      : { issues: [newestHigh] }));
    const work = provider(transport.fetchImpl);
    await expect(work.list({ sort: 'priority', limit: 1 })).resolves.toMatchObject([{ id: 'jira:ENG-2', priority: 1 }]);
    expect(transport.calls).toHaveLength(2);
    await work.list({ priority: 2, priorities: [2, 4] });
    expect(body(transport.calls[2]!).jql).toContain('priority IN ("High", "Low")');
  });

  it('passes all common Jira filters to JQL and rejects unsupported filtering', async () => {
    const transport = fakeTransport(() => json({ issues: [fixtureIssue()] }));
    await provider(transport.fetchImpl).list({
      project: 'ENG', team: 'ENG', parent: 'ENG-1', assignee: 'account-1',
      priority: 2, label: 'jira', jql: 'resolution IS EMPTY',
    });
    const jql = String(body(transport.calls[0]!).jql);
    expect(jql).toContain('(resolution IS EMPTY)');
    expect(jql).toContain('assignee = "account-1"');
    expect(jql).toContain('priority = "High"');
    expect(jql).toContain('parent = "ENG-1"');
    const noFetch = vi.fn<typeof fetch>();
    await expect(provider(noFetch).list({ cycle: 'sprint-1' })).rejects.toThrow(/does not support cycle/);
    await expect(provider(noFetch).list({ limit: 0 })).rejects.toThrow(/limit/);
    await expect(provider(noFetch).list({ project: 'ENG', team: 'OPS' })).rejects.toThrow(/same project/);
    expect(noFetch).not.toHaveBeenCalled();
    expect(() => new JiraWorkItemProvider({ baseUrl: 'http://example.com', email: 'a@example.com', apiToken: 'token' })).toThrow(/HTTPS/);
  });
});
