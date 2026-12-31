import { describe, expect, it } from 'vitest';
import {
  createGitLabProvider,
  formatGitLabLabels,
  gitlabStatusLabel,
  isGitLabStatusLabel,
  nextGitLabLabels,
  statusFromGitLabIssue,
  type GitLabIssue,
} from '../gitlab-provider.js';
import { createWorkItemProvider, parseWorkItemRef, providerForRef, WorkItemError } from '../index.js';

const ISSUE: GitLabIssue = {
  id: 9001,
  iid: 12,
  project_id: 7,
  title: 'Fix parser edge case',
  description: 'Crash on empty input\n\n## Acceptance\n- handles empty input',
  state: 'opened',
  labels: ['bug', 'status::in_progress'],
  assignees: [{ name: 'Salik Shah', username: 'salik' }],
  web_url: 'https://gitlab.example.com/group/project/-/issues/12',
  updated_at: '2026-12-30T10:00:00.000Z',
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}

function fakeFetch(responder: (call: Call) => { status?: number; body: unknown } | string) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
    };
    calls.push(call);
    const result = responder(call);
    const status = typeof result === 'string' ? 200 : result.status ?? 200;
    const text = typeof result === 'string' ? result : JSON.stringify(result.body);
    return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('GitLab status mapping', () => {
  it('maps state and scoped status labels to work statuses', () => {
    expect(statusFromGitLabIssue({ state: 'opened', labels: [] })).toBe('planned');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status::triage'] })).toBe('triage');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status::backlog'] })).toBe('backlog');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status::in_progress'] })).toBe('in_progress');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status::in-progress'] })).toBe('in_progress');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status::in_review'] })).toBe('in_review');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status::done'] })).toBe('done');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status::cancelled'] })).toBe('canceled');
    expect(statusFromGitLabIssue({ state: 'closed', labels: ['bug'] })).toBe('done');
    expect(statusFromGitLabIssue({ state: 'closed', labels: ['status::canceled'] })).toBe('canceled');
    expect(statusFromGitLabIssue({ state: 'closed', labels: ['status::triage'] })).toBe('done');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['triage'] })).toBe('triage');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['backlog'] })).toBe('backlog');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status::blocked'] })).toBe('planned');
    expect(statusFromGitLabIssue({ state: 'closed', labels: ['status::blocked'] })).toBe('done');
    expect(statusFromGitLabIssue({ state: 'opened', labels: ['status:in_review'] })).toBe('in_review');
  });

  it('builds and swaps provider-owned status labels', () => {
    expect(gitlabStatusLabel('in_progress')).toBe('status::in_progress');
    expect(gitlabStatusLabel('canceled')).toBe('status::canceled');
    expect(isGitLabStatusLabel('status::done')).toBe(true);
    expect(isGitLabStatusLabel('status:done')).toBe(true);
    expect(isGitLabStatusLabel('status')).toBe(false);
    expect(isGitLabStatusLabel('bug')).toBe(false);
    expect(isGitLabStatusLabel('status::blocked')).toBe(false);
    expect(isGitLabStatusLabel('status::icebox')).toBe(false);
    expect(isGitLabStatusLabel('status:urgent')).toBe(false);
    expect(nextGitLabLabels(['bug', 'status::planned'], 'in_review', undefined)).toEqual(['bug', 'status::in_review']);
    expect(nextGitLabLabels(['bug', 'status::blocked', 'status::planned'], 'in_review', undefined)).toEqual([
      'bug',
      'status::blocked',
      'status::in_review',
    ]);
    expect(nextGitLabLabels(['bug', 'status:done'], 'backlog', undefined)).toEqual(['bug', 'status::backlog']);
    expect(formatGitLabLabels(['bug', 'docs'])).toBe('bug,docs');
    expect(() => formatGitLabLabels(['ui, ux'])).toThrow(/comma or double quote/);
    expect(() => formatGitLabLabels(['say "hi"'])).toThrow(/comma or double quote/);
    expect(nextGitLabLabels(['bug', 'status::planned'], undefined, ['docs'])).toEqual(['docs']);
    expect(nextGitLabLabels(['bug'], 'done', ['docs', 'docs'])).toEqual(['docs', 'status::done']);
    expect(nextGitLabLabels([' bug ', ''], undefined, undefined)).toEqual(['bug']);
  });
});

describe('GitLab provider', () => {
  it('lists issues with the encoded project path, token header and status filter', async () => {
    const { impl, calls } = fakeFetch(() => ({ body: [ISSUE, { ...ISSUE, iid: 13, state: 'closed', labels: [] }] }));
    const provider = createGitLabProvider({
      project: 'group/project',
      token: 'glpat-secret',
      baseUrl: 'https://gitlab.example.com/',
      fetchImpl: impl,
    });
    const items = await provider.list({ limit: 10 });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      source: 'gitlab',
      id: 'gitlab:group/project#12',
      externalId: '12',
      title: 'Fix parser edge case',
      status: 'in_progress',
      assignee: 'Salik Shah',
      labels: ['bug', 'status::in_progress'],
      repo: 'group/project',
      url: 'https://gitlab.example.com/group/project/-/issues/12',
      updatedAt: '2026-12-30T10:00:00.000Z',
    });
    expect(items[0]!.acceptance).toEqual(['handles empty input']);
    expect(items[1]!.status).toBe('done');
    expect(calls[0]!.url).toBe('https://gitlab.example.com/api/v4/projects/group%2Fproject/issues?per_page=10&state=all&order_by=updated_at');
    expect(calls[0]!.headers['PRIVATE-TOKEN']).toBe('glpat-secret');
    expect(calls[0]!.method).toBe('GET');

    const closed = await provider.list({ status: 'done' });
    expect(closed.map((item) => item.iid ?? item.externalId)).toEqual(['13']);
    expect(calls[1]!.url).toContain("per_page=100");
  });

  it('reads a single issue by project path or numeric id and rejects malformed ids', async () => {
    const { impl, calls } = fakeFetch(() => ({ body: ISSUE }));
    const numeric = createGitLabProvider({ project: '7', fetchImpl: impl });
    const item = await numeric.get('gitlab:7#12');
    expect(item.id).toBe('gitlab:7#12');
    expect(item.repo).toBeUndefined();
    expect(calls[0]!.url).toBe('https://gitlab.com/api/v4/projects/7/issues/12');
    expect(calls[0]!.headers['PRIVATE-TOKEN']).toBeUndefined();
    await expect(numeric.get('gitlab:7#abc')).rejects.toThrow(/Invalid GitLab issue id/);
  });

  it('creates an issue with labels and a status marker, and requires a token for writes', async () => {
    const { impl, calls } = fakeFetch(() => ({ body: { ...ISSUE, iid: 20, labels: ['docs', 'status::planned'] } }));
    const provider = createGitLabProvider({ project: 'group/project', token: 't', fetchImpl: impl });
    const created = await provider.create({ title: ' New doc ', description: 'Body', labels: ['docs'] });
    expect(created.id).toBe('gitlab:group/project#20');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe('https://gitlab.com/api/v4/projects/group%2Fproject/issues');
    expect(calls[0]!.body).toEqual({ title: 'New doc', description: 'Body', labels: 'docs,status::planned' });
    await expect(provider.create({ title: '  ' })).rejects.toThrow(/title is required/);
    await expect(provider.create({ title: 'x', labels: ['ui, ux'] })).rejects.toThrow(/comma or double quote/);
    expect(calls).toHaveLength(1);

    const readOnly = createGitLabProvider({ project: 'group/project', fetchImpl: impl });
    await expect(readOnly.create({ title: 'x' })).rejects.toThrow(/requires a token/);
    await expect(readOnly.update('gitlab:group/project#12', { status: 'done' })).rejects.toThrow(/requires a token/);
    await expect(readOnly.comment('gitlab:group/project#12', 'hi')).rejects.toThrow(/requires a token/);
  });

  it('updates status labels and state, posts comments and closes issues', async () => {
    let current: GitLabIssue = { ...ISSUE };
    const { impl, calls } = fakeFetch((call) => {
      if (call.method === 'GET') return { body: current };
      if (call.method === 'POST' && call.url.endsWith('/notes')) return { status: 201, body: { id: 1 } };
      if (call.method === 'PUT') {
        current = {
          ...current,
          state: call.body?.state_event === 'close' ? 'closed' : 'opened',
          labels: String(call.body?.labels ?? '').split(',').filter(Boolean),
          ...(typeof call.body?.title === 'string' ? { title: call.body.title } : {}),
          ...(typeof call.body?.description === 'string' ? { description: call.body.description } : {}),
        };
        return { body: current };
      }
      return { body: {} };
    });
    const provider = createGitLabProvider({ project: 'group/project', token: 't', fetchImpl: impl });

    const moved = await provider.update('gitlab:group/project#12', { status: 'done', comment: 'Shipped in !5' });
    expect(moved.status).toBe('done');
    expect(calls[1]).toMatchObject({ method: 'POST', url: 'https://gitlab.com/api/v4/projects/group%2Fproject/issues/12/notes', body: { body: 'Shipped in !5' } });
    expect(calls[2]).toMatchObject({ method: 'PUT', url: 'https://gitlab.com/api/v4/projects/group%2Fproject/issues/12' });
    expect(calls[2]!.body).toEqual({ labels: 'bug,status::done', state_event: 'close' });

    calls.length = 0;
    const reopened = await provider.update('gitlab:group/project#12', { status: 'in_progress', title: 'Retitled', description: 'New body' });
    expect(reopened.status).toBe('in_progress');
    expect(reopened.title).toBe('Retitled');
    expect(calls.find((call) => call.method === 'PUT')!.body).toEqual({
      title: 'Retitled',
      description: 'New body',
      labels: 'bug,status::in_progress',
      state_event: 'reopen',
    });

    calls.length = 0;
    const unchanged = await provider.update('gitlab:group/project#12', { labels: ['docs'] });
    expect(unchanged.labels).toEqual(['docs']);
    expect(calls.find((call) => call.method === 'PUT')!.body).toEqual({ labels: 'docs' });

    calls.length = 0;
    await expect(
      provider.update('gitlab:group/project#12', { status: 'in_review', labels: ['docs', 'ui, ux'], comment: 'note' }),
    ).rejects.toThrow(/comma or double quote/);
    expect(calls.some((call) => call.method === 'POST' || call.method === 'PUT')).toBe(false);

    calls.length = 0;
    await provider.comment('gitlab:group/project#12', 'hello');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', body: { body: 'hello' } });

    calls.length = 0;
    const closed = await provider.close('gitlab:group/project#12', { comment: 'closing' });
    expect(closed.status).toBe('done');
    expect(calls.some((call) => call.url.endsWith('/notes') && call.body?.body === 'closing')).toBe(true);
  });

  it('fails closed on HTTP errors, GraphQL-style messages and non-JSON responses', async () => {
    const bad = fakeFetch(() => ({ status: 404, body: { message: '404 Project Not Found' } }));
    const provider = createGitLabProvider({ project: 'g/p', token: 'glpat-secret-token', fetchImpl: bad.impl });
    await expect(provider.get('gitlab:g/p#1')).rejects.toThrow(/GitLab API error \(HTTP 404\): 404 Project Not Found/);
    await provider.get('gitlab:g/p#1').catch((error: Error) => {
      expect(error.message).not.toContain('glpat-secret-token');
    });

    const notJson = fakeFetch(() => '<html>bad gateway</html>');
    await expect(createGitLabProvider({ project: 'g/p', fetchImpl: notJson.impl }).get('gitlab:g/p#1')).rejects.toThrow(
      /non-JSON \(HTTP 200\)/,
    );

    const detail = fakeFetch(() => ({ status: 400, body: { message: { title: ['is too long'] } } }));
    await expect(
      createGitLabProvider({ project: 'g/p', token: 't', fetchImpl: detail.impl }).create({ title: 'x' }),
    ).rejects.toThrow(/\{"title":\["is too long"\]\}/);
  });
});

describe('GitLab provider registry', () => {
  it('parses gitlab refs and builds the provider from options', async () => {
    expect(parseWorkItemRef('gitlab:group/project#12')).toEqual({ source: 'gitlab', id: 'group/project#12' });
    expect(parseWorkItemRef('group/project#12').source).toBe('github');
    const { impl, calls } = fakeFetch(() => ({ body: ISSUE }));
    const provider = createWorkItemProvider({
      source: 'gitlab',
      cwd: '/tmp',
      repo: 'group/project',
      gitlab: { token: 't', baseUrl: 'https://gl.test', fetchImpl: impl },
    });
    expect(provider.source).toBe('gitlab');
    await provider.get('gitlab:group/project#12');
    expect(calls[0]!.url).toBe('https://gl.test/api/v4/projects/group%2Fproject/issues/12');

    const resolved = providerForRef('gitlab:group/project#12', undefined, {
      cwd: '/tmp',
      repo: 'group/project',
      gitlab: { token: 't', fetchImpl: impl },
    });
    expect(resolved.provider.source).toBe('gitlab');
    expect(resolved.id).toBe('group/project#12');
    expect(() => createWorkItemProvider({ source: 'gitlab', cwd: '/tmp' })).toThrow(WorkItemError);

    const fromRef = providerForRef('gitlab:group/project#12', undefined, { cwd: '/tmp', gitlab: { token: 't', fetchImpl: impl } });
    expect((await fromRef.provider.get(fromRef.id)).id).toBe('gitlab:group/project#12');
    expect(calls[calls.length - 1]!.url).toBe('https://gitlab.com/api/v4/projects/group%2Fproject/issues/12');
  });

  it('does not reuse DIRGHA_WORK_REPO for gitlab and skips blank env values', async () => {
    const saved = { ...process.env };
    try {
      process.env.DIRGHA_WORK_REPO = 'owner/github-repo';
      delete process.env.GITLAB_PROJECT;
      expect(() => createWorkItemProvider({ source: 'gitlab', cwd: '/tmp' })).toThrow(/requires --repo group\/project/);

      process.env.GITLAB_PROJECT = 'group/project';
      process.env.DIRGHA_GITLAB_TOKEN = '';
      process.env.GITLAB_TOKEN = 'glpat-from-gitlab-token';
      const { impl, calls } = fakeFetch(() => ({ body: ISSUE }));
      const provider = createWorkItemProvider({ source: 'gitlab', cwd: '/tmp', gitlab: { fetchImpl: impl } });
      await provider.get('gitlab:group/project#12');
      expect(calls[0]!.headers['PRIVATE-TOKEN']).toBe('glpat-from-gitlab-token');
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  });
});
