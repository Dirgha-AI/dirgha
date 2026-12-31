import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import type { LinearInitiativeSummary, LinearInitiativeTree } from '../../../work/linear-initiatives.js';
import type { WorkItemProvider } from '../../../work/types.js';

describe('dirgha work initiative CLI (A5: Refer)', () => {
  let directory: string;
  let output: string[];
  let errors: string[];
  let summary: LinearInitiativeSummary;
  let detail: LinearInitiativeTree;
  let listInitiatives: ReturnType<typeof vi.fn>;
  let getInitiative: ReturnType<typeof vi.fn>;
  let sourceCalls: string[];
  const progress = { total: 1, completed: 0, inProgress: 1, planned: 0, paused: 0, canceled: 0, percent: 0, meanProjectProgress: 0.35, byType: { started: 1 } };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-initiative-cli-'));
    output = [];
    errors = [];
    sourceCalls = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      output.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      errors.push(String(chunk));
      return true;
    });
    summary = {
      id: 'i1', name: 'Root', description: 'Outcome', health: 'onTrack', status: 'active',
      targetDate: '2027-01-15', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z',
      url: 'https://linear.example/initiative/i1', owner: { id: 'u1', name: 'lin', displayName: 'Lin' },
      subInitiativeCount: 1, projects: [], projectProgress: progress,
    };
    detail = {
      initiative: summary,
      subInitiatives: [],
      projects: [
        { id: 'p1', name: 'Parser', progress: 0.35, targetDate: null, url: null, status: 'started', statusName: 'In progress', teams: [{ id: 't1', key: 'CLI', name: 'Agent CLI' }, { id: 't2', key: 'INFRA', name: 'Infra' }], lead: null },
      ],
      progress,
      directProgress: progress,
    };
    listInitiatives = vi.fn(async () => [summary]);
    getInitiative = vi.fn(async () => detail);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  function command() {
    return createWorkSubcommand({
      createProvider: (options): WorkItemProvider => {
        sourceCalls.push(options.source);
        return {
          source: 'linear',
          list: vi.fn(async () => []), get: vi.fn(), create: vi.fn(), update: vi.fn(),
          listInitiatives, getInitiative,
        } as unknown as WorkItemProvider;
      },
    });
  }

  async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    output = [];
    errors = [];
    const code = await command().run(args, { cwd: directory });
    return { code, stdout: output.join(''), stderr: errors.join('') };
  }

  it('lists initiatives with options and configures the public provider for Linear', async () => {
    const result = await run(['initiative', 'list', '--limit', '10', '--include-archived', '--json']);
    expect(result.code).toBe(0);
    expect(sourceCalls).toEqual(['linear']);
    expect(listInitiatives).toHaveBeenCalledWith({ limit: 10, includeArchived: true });
    expect(JSON.parse(result.stdout).initiatives[0].id).toBe('i1');
    const roots = await run(['initiative', 'list', '--roots']);
    expect(roots.code).toBe(0);
    expect(listInitiatives).toHaveBeenLastCalledWith({ rootsOnly: true });
    expect(roots.stdout).toContain('Root');
  });

  it('shows hierarchy, linked projects, teams, status and progress', async () => {
    const result = await run(['initiative', 'show', 'i1', '--json']);
    expect(result.code).toBe(0);
    expect(getInitiative).toHaveBeenCalledWith('i1', undefined);
    expect(JSON.parse(result.stdout).projects[0].teams.map((team: { key: string }) => team.key)).toEqual(['CLI', 'INFRA']);
    const text = await run(['initiative', 'show', 'i1']);
    expect(text.stdout).toContain('Root');
    expect(text.stdout).toContain('progress');
    expect(text.stdout).toContain('35%');
    const archived = await run(['initiative', 'show', 'i1', '--include-archived']);
    expect(archived.code).toBe(0);
    expect(getInitiative).toHaveBeenLastCalledWith('i1', { includeArchived: true });
  });

  it('requires Linear rather than silently using the local tracker', async () => {
    const local = await run(['initiative', 'list', '--provider', 'local']);
    expect(local.code).toBe(1);
    expect(local.stderr).toContain('Linear-owned');
    expect(sourceCalls).toEqual([]);
  });

  it('surfaces provider errors and rejects unknown actions without writing locally', async () => {
    listInitiatives.mockRejectedValueOnce(new Error('Linear GraphQL error: forbidden'));
    const result = await run(['initiative', 'list']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('forbidden');
    const unknown = await run(['initiative', 'delete', 'i1']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('Unknown work initiative command');
  });
});
