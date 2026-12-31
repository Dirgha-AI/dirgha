/** Licensed under the Apache License, Version 2.0. */
import { describe, expect, it, vi } from 'vitest';
import { createLinearProvider, type LinearIssueNode } from '../../../work/linear-provider.js';
import type { WorkItem, WorkItemProvider } from '../../../work/index.js';
import { createWorkSubcommand } from '../work.js';

interface Request { query: string; variables: Record<string, unknown>; }
interface TestIssue extends LinearIssueNode {
  children?: { nodes: TestIssue[]; pageInfo: { hasNextPage: boolean; endCursor?: string } } | null;
}

async function run(cmd: ReturnType<typeof createWorkSubcommand>, args: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
  try {
    const code = await cmd.run(args, { cwd: process.cwd() });
    return { code, json: stdout.join('') ? JSON.parse(stdout.join('')) as unknown : undefined, error: stderr.join('') };
  } finally { vi.restoreAllMocks(); }
}

describe('Linear work-item CLI hierarchy', () => {
  it('exercises new, show, filtered list, reparent, detach and validation end to end', async () => {
    const requests: Request[] = [];
    const issues = new Map<string, TestIssue>();
    const team = { id: 'team-eng', key: 'ENG', name: 'Engineering' };
    function issue(id: string, uuid: string, title: string): TestIssue {
      return { id: uuid, identifier: id, title, description: `${title} description`, team,
        state: { id: 'todo', name: 'Todo', type: 'unstarted' }, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z' };
    }
    const parentId = '11111111-1111-4111-8111-111111111111';
    const otherId = '22222222-2222-4222-8222-222222222222';
    const childId = '33333333-3333-4333-8333-333333333333';
    issues.set('ENG-1', issue('ENG-1', parentId, 'Root'));
    issues.set('ENG-2', issue('ENG-2', otherId, 'Other root'));
    const find = (ref: string) => [...issues.values()].find((item) => item.id === ref || item.identifier === ref);
    const read = (ref: string): TestIssue | null => {
      const item = find(ref);
      if (!item) return null;
      return { ...item, parent: item.parent ? find(item.parent.id) ?? item.parent : null,
        children: { nodes: [...issues.values()].filter((entry) => entry.parent?.id === item.id).map((entry) => ({ ...entry, children: undefined })), pageInfo: { hasNextPage: false } } };
    };
    const fetchImpl: typeof fetch = async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as Request;
      requests.push(request);
      const input = (request.variables.input ?? {}) as Record<string, unknown>;
      let result: Record<string, unknown>;
      if (request.query.includes('query WorkItemRef')) {
        result = { issue: read(String(request.variables.id)) };
      } else if (request.query.includes('mutation IssueCreate')) {
        issues.set('ENG-3', {
          ...issue('ENG-3', childId, String(input.title)),
          description: String(input.description ?? ''),
          parent: input.parentId ? { id: parentId, identifier: 'ENG-1', team } : null,
          priority: Number(input.priority ?? 0),
          estimate: input.estimate as number | undefined,
          assignee: input.assigneeId ? { id: 'user-1', name: 'Salik' } : null,
          project: input.projectId ? { id: 'project-1', name: 'Parser' } : null,
          cycle: input.cycleId ? { id: 'cycle-1', name: 'Sprint 1', number: 1 } : null,
          labels: { nodes: (input.labelIds as string[] | undefined)?.map((id) => ({ id, name: 'bug' })) ?? [] },
          ...(input.stateId ? { state: { id: 'in_review', name: 'In Review', type: 'started' } } : {}),
        });
        result = { issueCreate: { success: true, issue: issues.get('ENG-3') } };
      } else if (request.query.includes('query WorkItemRef') === false && request.query.includes('query WorkItems')) {
        const filter = request.variables.filter as { parent?: { id: { eq: string } } } | undefined;
        result = { issues: { nodes: [...issues.values()].filter((entry) => !filter?.parent || entry.parent?.id === filter.parent.id.eq), pageInfo: { hasNextPage: false } } };
      } else if (request.query.includes('mutation IssueUpdate')) {
        const item = find(String(request.variables.id))!;
        if (input.parentId === null) item.parent = null;
        else if (input.parentId) item.parent = { id: String(input.parentId), identifier: find(String(input.parentId))!.identifier, team };
        if (input.teamId !== undefined) item.team = null;
        if (input.stateId) item.state = { id: String(input.stateId), name: 'Done', type: 'completed' };
        if (input.title !== undefined) item.title = String(input.title);
        if (input.description !== undefined) item.description = String(input.description);
        if (input.priority !== undefined) item.priority = Number(input.priority);
        if ('estimate' in input) item.estimate = input.estimate as number | undefined;
        if (input.assigneeId !== undefined)
          item.assignee = input.assigneeId === null ? null : { id: String(input.assigneeId), name: 'Salik' };
        if (input.projectId !== undefined)
          item.project = input.projectId === null ? null : { id: String(input.projectId), name: 'Parser' };
        if (input.labelIds) item.labels = { nodes: (input.labelIds as string[]).map((id) => ({ id, name: 'bug' })) };
        if (input.cycleId) item.cycle = { id: String(input.cycleId), name: 'Sprint 1', number: 1 };
        result = { issueUpdate: { success: true, issue: item } };
      } else if (request.query.includes('query WorkflowTeam')) {
        result = { issue: { team } };
      } else if (request.query.includes('query WorkflowStates')) {
        result = { workflowStates: { nodes: [{ id: 'done', name: 'Done', type: 'completed' }, { id: 'in_review', name: 'In Review', type: 'started' }] } };
      } else if (request.query.includes('query TeamLabels')) {
        result = { team: { labels: { nodes: [{ id: 'label-bug', name: 'bug' }, { id: 'label-feature', name: 'feature' }] } } };
      } else if (request.query.includes('query TeamCycles')) {
        result = { team: { cycles: { nodes: [{ id: 'cycle-1', name: 'Sprint 1', number: 1 }] } } };
      } else if (request.query.includes('query Teams')) {
        result = { teams: { nodes: [...new Set([...issues.values()].map((item) => item.team).filter(Boolean))] } };
      } else if (request.query.includes('query Users')) result = { users: { nodes: [{ id: 'user-1', name: 'Salik' }] } };
      else if (request.query.includes('query Projects')) result = { projects: { nodes: [{ id: 'project-1', name: 'Parser' }] } };
      else result = { issue: read(String(request.variables.id)) };
      return new Response(JSON.stringify({ data: result }), { status: 200 });
    };
    const providers = new Map<string, ReturnType<typeof createLinearProvider>>();
    const cmd = createWorkSubcommand({ createProvider: ({ source, cwd, linear }) => {
      const key = `${source}:${cwd}`;
      if (!providers.has(key)) providers.set(key, createLinearProvider({ apiKey: 'test', ...linear, fetchImpl }));
      return providers.get(key)!;
    } });
    const newArgs = ['new', '--provider', 'linear', '--team', 'Engineering', '--parent', 'linear:ENG-1', '--title', 'Child', '--priority', '2', '--estimate', '5', '--label', 'BUG', '--cycle', '1', '--assignee', 'Salik', '--project', 'Parser', '--status', 'in_review', '--json'];
    const created = await run(cmd, newArgs);
    expect(created.code).toBe(0); expect(created.error).toBe('');
    const aliasCreated = await run(cmd, ['new', ...newArgs.slice(5), '--description', 'inherited team']);
    // Omitting --team inherits the parent's native team id without resolving an alias.
    expect(aliasCreated.error).toBe('');
    expect(aliasCreated.code).toBe(0);

    expect((created.json as WorkItem).id).toBe('linear:ENG-3');
    expect(created.json).toMatchObject({
      parent: 'linear:ENG-1', priority: 2, estimate: 5, status: 'in_review',
      assignee: 'Salik', project: 'Parser', cycle: 'Sprint 1', labels: ['bug'],
    });
    const show = await run(cmd, ['show', 'linear:ENG-1', '--json']);
    expect(show.code).toBe(0); expect((show.json as WorkItem).children?.map((entry) => entry.id)).toEqual(['linear:ENG-3']);
    const cleared = await run(cmd, [
      'update', 'linear:ENG-3', '--assignee', 'none', '--project', 'none', '--json',
    ]);
    expect(cleared.code).toBe(0);
    expect(cleared.json).not.toHaveProperty('assignee');
    expect(cleared.json).not.toHaveProperty('project');
    const clearingMutation = requests.filter((request) => request.query.includes('mutation IssueUpdate')).at(-1)!;
    expect(clearingMutation.variables.input).toEqual({ assigneeId: null, projectId: null });
    const list = await run(cmd, ['list', '--provider', 'linear', '--parent', 'linear:ENG-1', '--json']);
    expect(list.code).toBe(0); expect((list.json as { items: WorkItem[] }).items.map((entry) => entry.id)).toEqual(['linear:ENG-3']);
    for (const parent of ['ENG-1', parentId]) {
      const byParent = await run(cmd, ['list', '--provider', 'linear', '--parent', parent, '--json']);
      expect(byParent.code).toBe(0);
      expect((byParent.json as { items: WorkItem[] }).items.map((entry) => entry.id)).toEqual(['linear:ENG-3']);
    }
    expect((await run(cmd, ['update', 'linear:ENG-3', '--parent', 'linear:ENG-2', '--json'])).code).toBe(0);
    expect(issues.get('ENG-3')?.parent?.id).toBe(otherId);
    expect((await run(cmd, ['update', 'linear:ENG-3', '--parent', 'linear:ENG-3', '--json'])).code).toBe(1);
    expect(issues.get('ENG-3')?.parent?.id).toBe(otherId);
    expect((await run(cmd, ['update', 'linear:ENG-3', '--parent', 'none', '--json'])).code).toBe(0);
    expect(issues.get('ENG-3')?.parent).toBeNull();
    expect((await run(cmd, ['update', 'linear:ENG-3', '--team', 'eng', '--json'])).code).toBe(0);
    expect(requests.some((request) => request.variables.filter !== undefined && JSON.stringify(request.variables.filter).includes(parentId))).toBe(true);
  });

  it('does not list unrelated GitHub issues as children', async () => {
    const item: WorkItem = {
      source: 'github', id: 'github:org/repo#14', externalId: 'org/repo#14', repo: 'org/repo',
      title: 'Issue', description: '', status: 'planned', priority: 0, labels: [], acceptance: [],
    };
    let lists = 0;
    const provider: WorkItemProvider = {
      source: 'github', get: async () => item,
      list: async () => { lists += 1; return [{ ...item, id: 'github:org/repo#99' }]; },
      create: async () => item, update: async () => item, comment: async () => {},
    };
    const cmd = createWorkSubcommand({ createProvider: () => provider });
    const shown = await run(cmd, ['show', 'org/repo#14', '--json']);
    expect(shown.code).toBe(0);
    expect((shown.json as WorkItem).children).toEqual([]);
    expect(lists).toBe(0);
  });
});
