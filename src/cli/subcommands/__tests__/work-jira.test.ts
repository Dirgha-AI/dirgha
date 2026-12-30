// Copyright 2026 Dirgha Authors. Licensed under Apache-2.0.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CreateWorkProviderOptions, WorkItem, WorkItemProvider } from '../../work/index.js';
import { createWorkSubcommand } from '../work.js';
import { capture } from './capture-stdio.js';

function jiraItem(): WorkItem {
  return {
    id: 'jira:ENG-42',
    externalId: 'ENG-42',
    source: 'jira',
    title: 'Implement Jira issue sync',
    description: 'Read and write Jira issues.',
    status: 'in_review',
    priority: 2,
    team: 'ENG',
    project: 'ENG',
    assignee: 'account-1',
    labels: ['jira'],
    acceptance: [],
    updatedAt: '2026-12-30T10:00:00.000Z',
  };
}

function fakeProvider(overrides: Partial<WorkItemProvider> = {}): WorkItemProvider {
  return {
    source: 'jira',
    list: vi.fn(async () => [jiraItem()]),
    get: vi.fn(async () => jiraItem()),
    create: vi.fn(async () => jiraItem()),
    update: vi.fn(async () => jiraItem()),
    comment: vi.fn(async () => undefined),
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('dirgha work Jira integration', () => {
  it('dry-runs Jira listing without credentials, provider construction, or network access', async () => {
    const createProvider = vi.fn(() => {
      throw new Error('dry run must not construct a Jira provider');
    });
    const command = createWorkSubcommand({ createProvider });
    const output = await capture(() => command.run([
      'list', '--provider', 'jira', '--project', 'ENG', '--label', 'jira', '--limit', '5', '--dry-run', '--json',
    ]));
    expect(output.code).toBe(0);
    expect(JSON.parse(output.out)).toEqual({
      dry_run: true,
      provider: 'jira',
      operation: 'list',
      filter: { labels: ['jira'], project: 'ENG' },
      limit: 5,
    });
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('passes normalized filters to Jira while retaining common CLI sorting and limits', async () => {
    const work = fakeProvider();
    const command = createWorkSubcommand({ createProvider: () => work });
    const output = await capture(() => command.run([
      'list', '--provider', 'jira', '--project', 'ENG', '--status', 'in_review', '--label', 'jira',
      '--sort', 'priority', '--limit', '1', '--assignee', 'account-1', '--json',
    ]));
    expect(output.code).toBe(0);
    expect(work.list).toHaveBeenCalledWith(expect.objectContaining({
      project: 'ENG',
      status: 'in_review',
      labels: ['jira'], limit: 500, assignee: 'account-1',
      sort: 'priority', order: 'asc',
    }));
    expect(JSON.parse(output.out).items[0]).toMatchObject({ id: 'jira:ENG-42', status: 'in_review' });
  });

  it('resolves canonical Jira refs and forwards CLI Jira options through creation and updates', async () => {
    const work = fakeProvider();
    const createProvider = vi.fn((_options: CreateWorkProviderOptions) => work);
    const command = createWorkSubcommand({ createProvider });
    const created = await capture(() => command.run([
      'new', '--provider', 'jira', '--title', 'New Jira issue', '--project', 'ENG',
      '--base-url', 'https://example.atlassian.net', '--email', 'agent@example.com', '--json',
    ]));
    expect(created.code).toBe(0);
    expect(createProvider).toHaveBeenLastCalledWith(expect.objectContaining({
      source: 'jira',
      jira: {
        baseUrl: 'https://example.atlassian.net',
        email: 'agent@example.com',
        projectKey: 'ENG',
      },
    }));
    expect(work.create).toHaveBeenCalledWith(expect.objectContaining({ title: 'New Jira issue', project: 'ENG' }));

    const updated = await capture(() => command.run([
      'update', 'jira:ENG-42', '--status', 'in_review', '--message', 'PR opened.', '--json',
    ]));
    expect(updated.err).toBe('');
    expect(updated.code).toBe(0);
    expect(createProvider).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'jira' }));
    expect(work.get).toHaveBeenCalledWith('ENG-42');
    expect(work.update).toHaveBeenCalledWith('ENG-42', { status: 'in_review', comment: 'PR opened.' });
    expect(work.comment).not.toHaveBeenCalled();
    expect(JSON.parse(created.out).id).toBe('jira:ENG-42');
    expect(JSON.parse(updated.out).status).toBe('in_review');
  });

  it('reports Jira configuration without exposing the token', async () => {
    vi.stubEnv('DIRGHA_JIRA_BASE_URL', 'https://example.atlassian.net');
    vi.stubEnv('DIRGHA_JIRA_EMAIL', 'agent@example.com');
    vi.stubEnv('DIRGHA_JIRA_API_TOKEN', 'never-print-this-token');
    const command = createWorkSubcommand();
    const output = await capture(() => command.run(['providers', '--json']));
    expect(output.code).toBe(0);
    const providers = JSON.parse(output.out).providers as Array<{ source: string; configured: boolean }>;
    expect(providers.find((provider) => provider.source === 'jira')).toEqual(expect.objectContaining({
      source: 'jira',
      configured: true,
    }));
    expect(output.out).not.toContain('never-print-this-token');
  });
});
