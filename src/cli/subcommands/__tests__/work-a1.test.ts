import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import { type WorkItem, type WorkItemCreateInput, type WorkItemProvider } from '../../../work/index.js';

// The injected factory must be the only route to a remote provider in these tests.
vi.mock('../../../work/github-provider.js', () => ({
  createGitHubProvider: () => { throw new Error('production GitHub provider must not run'); },
}));

const captureOutput = (): { stdout: () => string; stderr: () => string; restore: () => void } => {
  let out = '';
  let err = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err += String(chunk);
    return true;
  });
  return { stdout: () => out, stderr: () => err, restore: () => { outSpy.mockRestore(); errSpy.mockRestore(); } };
};

async function invoke(
  cmd: ReturnType<typeof createWorkSubcommand>, args: string[], cwd: string,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const cap = captureOutput();
  try {
    return { status: await cmd.run(args, { cwd }), stdout: cap.stdout(), stderr: cap.stderr() };
  } finally {
    cap.restore();
  }
}

describe('A1 work CLI fields and relations', () => {
  beforeEach(() => {
    vi.stubEnv('DIRGHA_CLI_TEST', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('creates estimates, local children and relations, and reads real comments', async () => {
    const path = await mkdtemp(join(tmpdir(), 'dirgha-a1-cli-'));
    try {
      const cmd = createWorkSubcommand();
      expect((await invoke(cmd, ['new', '--title', 'Parent', '--json'], path)).status).toBe(0);
      const child = await invoke(cmd, ['new', '--title', 'Child', '--parent', 'local-1', '--estimate', '3', '--label', 'bug', '--json'], path);
      expect(child).toMatchObject({ status: 0, stderr: '' });
      expect(JSON.parse(child.stdout)).toMatchObject({ parent: 'local:local-1', estimate: 3, labels: ['bug'] });
      expect((await invoke(cmd, ['relate', 'local-2', 'blocks', 'local-1', '--json'], path)).status).toBe(0);
      const shown = await invoke(cmd, ['show', 'local-1', '--children', '--json'], path);
      expect(shown.status).toBe(0);
      expect(JSON.parse(shown.stdout)).toMatchObject({ id: 'local:local-1', children: [{ id: 'local:local-2', estimate: 3 }] });
      expect((await invoke(cmd, ['comment', 'local-2', '--message', 'Real note', '--json'], path)).status).toBe(0);
      const comments = await invoke(cmd, ['comments', 'local-2', '--json'], path);
      expect(comments.status).toBe(0);
      expect(JSON.parse(comments.stdout)).toMatchObject({ work_item: 'local-2', comments: [{ body: 'Real note' }], hasMore: false });
      const invalid = await invoke(cmd, ['update', 'local-1', '--parent', 'local-1', '--json'], path);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain('cannot be its own parent');
      const clear = await invoke(cmd, ['new', '--title', 'Independent', '--clear-parent', '--clear-cycle', '--json'], path);
      expect(clear.status, clear.stderr).toBe(0);
      expect(JSON.parse(clear.stdout)).not.toHaveProperty('parent');
      expect(JSON.parse(clear.stdout)).not.toHaveProperty('cycle');
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  });

  it('routes remote fields, comment listing, and relations through the provider', async () => {
    const creates: WorkItemCreateInput[] = [];
    const updates: Parameters<WorkItemProvider['update']>[] = [];
    const relations: string[][] = [];
    let listed = false;
    const listInputs: Parameters<WorkItemProvider['list']>[0][] = [];
    const item: WorkItem = {
      source: 'linear', id: 'linear:ENG-123', externalId: 'ENG-123', title: 'Remote issue', status: 'planned',
      team: 'ENG', labels: ['bug'], comments: [{ id: 'c1', at: '2026-01-02T03:04:05.000Z', body: 'Remote note' }],
    };
    const provider: WorkItemProvider = {
      source: 'linear',
      list: async (input) => { listInputs.push(input); return [item]; },
      get: async () => item,
      create: async (input) => { creates.push(input); return { ...item, ...input } as WorkItem; },
      update: async (id, input) => { updates.push([id, input]); return item; },
      comment: async () => undefined,
      relate: async (id, type, other) => { relations.push([id, type, other, 'add']); return item; },
      unrelate: async (id, type, other) => { relations.push([id, type, other, 'remove']); return item; },
      listComments: async () => { listed = true; return { comments: item.comments ?? [], hasMore: false }; },
    };
    const sources: WorkItem['source'][] = [];
    const cmd = createWorkSubcommand({ createProvider: vi.fn((input: { source: WorkItem['source'] }) => {
      sources.push(input.source);
      return { ...provider, source: input.source };
    }) });
    for (const args of [
      ['new', '--provider', 'linear', '--team', 'ENG', '--title', 'Created remote', '--description', 'Detail', '--delegate', 'delegate@example.com', '--parent', 'ENG-100', '--estimate', '8', '--team', 'ENG', '--label', 'a,b', '--json'],
      ['update', 'linear:ENG-123', '--estimate', 'none', '--add-label', 'Critical', '--clear-delegate', '--json'],
      ['relate', 'linear:ENG-123', 'blocked_by', 'linear:ENG-122', '--remove', '--json'],
      ['comments', 'linear:ENG-123', '--limit', '1', '--json'],
      ['show', 'linear:ENG-123', '--children', '--json'],
      ['comments', 'github:custom#42', '--repo', 'acme/app', '--json'],
      ['show', 'github:custom#42', '--repo', 'acme/app', '--children', '--json'],
    ]) {
      const result = await invoke(cmd, args, 'unused');
      if (result.status !== 0) throw new Error(`Failed: ${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
      expect(result.stderr).toBe('');
    }
    expect(creates[0]).toMatchObject({ title: 'Created remote', description: 'Detail', team: 'ENG', parent: 'ENG-100', estimate: 8, delegate: 'delegate@example.com', labels: ['a', 'b'] });
    expect(updates[0]?.[1]).toMatchObject({ estimate: null, labels: ['bug', 'Critical'], delegate: '' });
    expect(relations.at(-1)).toEqual(['ENG-123', 'blocked_by', 'linear:ENG-122', 'remove']);
    expect(listed).toBe(true);
    expect(sources).toContain('github');
    expect(listInputs).toEqual([{ parent: 'linear:ENG-123' }]);
  });

  it('pages stored local comments without changing their timestamps', async () => {
    const path = await mkdtemp(join(tmpdir(), 'dirgha-a1-pages-'));
    try {
      const cmd = createWorkSubcommand();
      expect((await invoke(cmd, ['new', '--title', 'Stored', '--json'], path)).status).toBe(0);
      expect((await invoke(cmd, ['comment', 'local-1', '--message', 'First', '--json'], path)).status).toBe(0);
      const stored = JSON.parse(await readFile(join(path, '.dirgha/work/items.json'), 'utf8')) as { items: WorkItem[] };
      expect(stored.items[0]?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const result = await invoke(cmd, ['comments', 'local-1', '--limit', '1', '--json'], path);
      expect(result.status, result.stderr).toBe(0);
      const page = JSON.parse(result.stdout) as { work_item: string; nextCursor?: string; hasMore: boolean };
      expect(page).toMatchObject({ work_item: 'local-1', comments: [{ body: 'First' }], hasMore: false });
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  });
});
