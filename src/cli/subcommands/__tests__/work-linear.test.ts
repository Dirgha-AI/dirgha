import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import type { CommandRunner } from '../../../git/runner.js';
import type { WorkItem, WorkItemProvider } from '../../../work/index.js';

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

async function runJson(
  cmd: ReturnType<typeof createWorkSubcommand>,
  args: string[],
  cwd: string,
): Promise<{ code: number; json: unknown; stdout: string; stderr: string }> {
  const cap = captureOutput();
  try {
    const code = await cmd.run(args, { cwd });
    let json: unknown;
    try {
      json = JSON.parse(cap.stdout);
    } catch {
      json = undefined;
    }
    return { code, json, stdout: cap.stdout, stderr: cap.stderr };
  } finally {
    cap.restore();
  }
}

describe('dirgha work — native Linear-like CLI', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-cli-linear-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it('creates items with cycle, parent, assignee, estimate and status', async () => {
    const cmd = createWorkSubcommand();
    const cycle = await runJson(cmd, ['cycle', 'create', '--name', 'Sprint 1', '--json'], directory);
    expect(cycle.code).toBe(0);
    expect(cycle.json).toMatchObject({ id: 'cycle-1', name: 'Sprint 1', status: 'active' });

    const parent = await runJson(
      cmd,
      ['new', '--title', 'Parent', '--assignee', 'salik', '--priority', '1', '--label', 'bug,parser', '--project', 'Parser', '--team', 'ENG', '--estimate', '3', '--cycle', 'Sprint 1', '--json'],
      directory,
    );
    expect(parent.code).toBe(0);
    expect(parent.json).toMatchObject({
      id: 'local:local-1',
      assignee: 'salik',
      priority: 1,
      labels: ['bug', 'parser'],
      project: 'Parser',
      team: 'ENG',
      estimate: 3,
      cycle: 'cycle-1',
    });

    const child = await runJson(cmd, ['new', '--title', 'Child', '--parent', 'local-1', '--status', 'backlog', '--json'], directory);
    expect(child.code).toBe(0);
    expect(child.json).toMatchObject({ id: 'local:local-2', parent: 'local:local-1', status: 'backlog' });

    const shown = await runJson(cmd, ['show', 'local-1', '--json'], directory);
    expect(shown.code).toBe(0);
    expect(shown.json).toMatchObject({ id: 'local:local-1', cycle: 'cycle-1' });
    expect((shown.json as { children: Array<{ id: string }> }).children.map((entry) => entry.id)).toEqual(['local:local-2']);
    expect((shown.json as { activity: Array<{ type: string }> }).activity[0]!.type).toBe('created');
  });

  it('updates fields, labels, relations, closes and records activity', async () => {
    const cmd = createWorkSubcommand();
    await runJson(cmd, ['new', '--title', 'A', '--label', 'bug', '--json'], directory);
    await runJson(cmd, ['new', '--title', 'B', '--json'], directory);

    const updated = await runJson(
      cmd,
      ['update', 'local-1', '--status', 'in_progress', '--priority', '2', '--assignee', 'salik', '--add-label', 'urgent', '--remove-label', 'bug', '--estimate', '5', '--message', 'picked up', '--json'],
      directory,
    );
    expect(updated.code).toBe(0);
    expect(updated.json).toMatchObject({
      status: 'in_progress',
      priority: 2,
      assignee: 'salik',
      labels: ['urgent'],
      estimate: 5,
    });
    expect((updated.json as { comments: Array<{ body: string }> }).comments[0]!.body).toBe('picked up');

    const related = await runJson(cmd, ['relate', 'local-1', 'blocks', 'local-2', '--json'], directory);
    expect(related.code).toBe(0);
    expect((related.json as { relations: Array<{ type: string; item: string }> }).relations).toEqual([
      { type: 'blocks', item: 'local:local-2' },
    ]);
    const inverse = await runJson(cmd, ['show', 'local-2', '--json'], directory);
    expect((inverse.json as { relations: Array<{ type: string; item: string }> }).relations).toEqual([
      { type: 'blocked_by', item: 'local:local-1' },
    ]);

    const removed = await runJson(cmd, ['relate', 'local-1', 'blocks', 'local-2', '--remove', '--json'], directory);
    expect(removed.code).toBe(0);
    expect((removed.json as { relations?: unknown }).relations).toBeUndefined();

    const cleared = await runJson(cmd, ['update', 'local-1', '--clear-estimate', '--json'], directory);
    expect(cleared.code).toBe(0);
    expect((cleared.json as { estimate?: number }).estimate).toBeUndefined();

    const closed = await runJson(cmd, ['close', 'local-1', '--message', 'shipped', '--json'], directory);
    expect(closed.code).toBe(0);
    expect(closed.json).toMatchObject({ status: 'done' });
    expect((closed.json as { completedAt?: string }).completedAt).toBeTruthy();

    const activity = await runJson(cmd, ['activity', 'local-1', '--limit', '3', '--json'], directory);
    expect(activity.code).toBe(0);
    const entries = (activity.json as { activity: Array<{ type: string }> }).activity;
    expect(entries.map((entry) => entry.type)).toEqual(['closed', 'commented', 'status_changed']);
  });

  it('manages cycles and projects from the CLI', async () => {
    const cmd = createWorkSubcommand();
    await runJson(cmd, ['cycle', 'create', '--name', 'Sprint 1', '--start', '2026-12-20', '--end', '2027-01-02', '--json'], directory);
    await runJson(cmd, ['new', '--title', 'Item', '--json'], directory);
    const added = await runJson(cmd, ['cycle', 'add', 'local-1', '--cycle', 'Sprint 1', '--json'], directory);
    expect(added.code).toBe(0);
    expect((added.json as { cycle: string }).cycle).toBe('cycle-1');

    const current = await runJson(cmd, ['cycle', 'current', '--json'], directory);
    expect(current.code).toBe(0);
    expect(current.json).toMatchObject({ id: 'cycle-1', name: 'Sprint 1' });
    const listed = await runJson(cmd, ['cycle', 'list', '--json'], directory);
    expect((listed.json as { cycles: Array<{ id: string }> }).cycles.map((entry) => entry.id)).toEqual(['cycle-1']);
    const closed = await runJson(cmd, ['cycle', 'close', 'cycle-1', '--json'], directory);
    expect(closed.json).toMatchObject({ status: 'completed' });

    const project = await runJson(
      cmd,
      ['project', 'create', '--name', 'Parser', '--lead', 'salik', '--status', 'started', '--target-date', '2027-01-15', '--json'],
      directory,
    );
    expect(project.code).toBe(0);
    expect(project.json).toMatchObject({ id: 'project-1', name: 'Parser', lead: 'salik', status: 'started' });
    const assigned = await runJson(cmd, ['update', 'local-1', '--project', 'project-1', '--status', 'done', '--json'], directory);
    expect(assigned.json).toMatchObject({ project: 'Parser', status: 'done' });
    const shown = await runJson(cmd, ['project', 'show', 'Parser', '--json'], directory);
    expect(shown.code).toBe(0);
    expect(shown.json).toMatchObject({ progress: { total: 1, done: 1, percent: 100 } });
    const projects = await runJson(cmd, ['project', 'list', '--json'], directory);
    expect((projects.json as { projects: Array<{ progress: { percent: number } }> }).projects[0]!.progress.percent).toBe(100);
    const updated = await runJson(cmd, ['project', 'update', 'Parser', '--status', 'completed', '--name', 'Parser v2', '--json'], directory);
    expect(updated.json).toMatchObject({ status: 'completed', name: 'Parser v2' });
    const renamed = await runJson(cmd, ['project', 'show', 'Parser v2', '--json'], directory);
    expect(renamed.json).toMatchObject({ project: { name: 'Parser v2' }, progress: { total: 1, done: 1, percent: 100 } });
  });

  it('filters, searches, sorts and runs saved views', async () => {
    const cmd = createWorkSubcommand();
    await runJson(cmd, ['new', '--title', 'Fix parser crash', '--label', 'bug', '--priority', '1', '--assignee', 'salik', '--project', 'Parser', '--json'], directory);
    await runJson(cmd, ['new', '--title', 'Write docs', '--label', 'docs', '--priority', '4', '--assignee', 'alex', '--project', 'Docs', '--json'], directory);
    await runJson(cmd, ['new', '--title', 'Parser cleanup', '--label', 'bug', '--priority', '2', '--assignee', 'salik', '--project', 'Parser', '--json'], directory);

    const byQuery = await runJson(cmd, ['list', '--query', 'parser', '--json'], directory);
    expect((byQuery.json as { items: Array<{ title: string }> }).items.map((item) => item.title)).toEqual([
      'Fix parser crash',
      'Parser cleanup',
    ]);
    const byLabel = await runJson(cmd, ['list', '--label', 'bug', '--assignee', 'salik', '--json'], directory);
    expect((byLabel.json as { items: Array<{ title: string }> }).items.map((item) => item.title)).toEqual([
      'Fix parser crash',
      'Parser cleanup',
    ]);
    const sorted = await runJson(cmd, ['list', '--sort', 'priority', '--order', 'asc', '--json'], directory);
    expect((sorted.json as { items: Array<{ priority: number }> }).items.map((item) => item.priority)).toEqual([1, 2, 4]);
    const searched = await runJson(cmd, ['search', 'docs', '--json'], directory);
    expect((searched.json as { items: Array<{ title: string }> }).items.map((item) => item.title)).toEqual(['Write docs']);

    const saved = await runJson(
      cmd,
      ['view', 'save', 'Salik bugs', '--label', 'bug', '--assignee', 'salik', '--sort', 'priority', '--order', 'asc', '--json'],
      directory,
    );
    expect(saved.code).toBe(0);
    expect(saved.json).toMatchObject({ name: 'Salik bugs', sort: { field: 'priority', order: 'asc' } });
    const views = await runJson(cmd, ['view', 'list', '--json'], directory);
    expect((views.json as { views: Array<{ name: string }> }).views.map((view) => view.name)).toEqual(['Salik bugs']);
    const ran = await runJson(cmd, ['view', 'run', 'Salik bugs', '--json'], directory);
    expect((ran.json as { items: Array<{ title: string }> }).items.map((item) => item.title)).toEqual([
      'Fix parser crash',
      'Parser cleanup',
    ]);
    const viaList = await runJson(cmd, ['list', '--view', 'Salik bugs', '--json'], directory);
    expect((viaList.json as { items: Array<{ title: string }> }).items).toHaveLength(2);
    const deleted = await runJson(cmd, ['view', 'delete', 'Salik bugs', '--json'], directory);
    expect(deleted.json).toEqual({ deleted: 'Salik bugs' });
  });

  it('renders a board, a non-TTY TUI frame and picks the next item', async () => {
    const cmd = createWorkSubcommand();
    await runJson(cmd, ['new', '--title', 'Low', '--priority', '4', '--json'], directory);
    await runJson(cmd, ['new', '--title', 'Urgent', '--priority', '1', '--json'], directory);
    await runJson(cmd, ['update', 'local-2', '--status', 'in_progress', '--json'], directory);

    const board = await runJson(cmd, ['board', '--json'], directory);
    expect(board.code).toBe(0);
    const columns = (board.json as { columns: Array<{ status: string; count: number }> }).columns;
    expect(columns.find((column) => column.status === 'planned')!.count).toBe(1);
    expect(columns.find((column) => column.status === 'in_progress')!.count).toBe(1);

    const textCap = captureOutput();
    try {
      expect(await cmd.run(['board'], { cwd: directory })).toBe(0);
      expect(textCap.stdout).toContain('Planned (1)');
      expect(textCap.stdout).toContain('In Progress (1)');
    } finally {
      textCap.restore();
    }

    const tuiCap = captureOutput();
    try {
      expect(await cmd.run(['tui'], { cwd: directory })).toBe(0);
      expect(tuiCap.stdout).toContain('Dirgha Work');
      expect(tuiCap.stdout).toContain('Planned (1)');
    } finally {
      tuiCap.restore();
    }

    const next = await runJson(cmd, ['next', '--json'], directory);
    expect(next.code).toBe(0);
    expect((next.json as { item: { title: string } }).item.title).toBe('Low');
  });

  it('dry-runs and applies the agent loop against local work items', async () => {
    const gitCalls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      gitCalls.push([command, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    let commandCalls = 0;
    const cmd = createWorkSubcommand({
      runner,
      runCommand: async (command) => {
        commandCalls += 1;
        if (command.includes('exit 3')) return { exitCode: 3, stdout: '', stderr: 'boom' };
        return {
          exitCode: 0,
          stdout: 'Implemented\nhttps://github.com/Dirgha-AI/dirgha/pull/777\n',
          stderr: '',
        };
      },
    });
    await runJson(cmd, ['new', '--title', 'Fix parser', '--description', '## Acceptance\n- [ ] tests pass\n', '--json'], directory);

    const dry = await runJson(cmd, ['agent', 'local-1', '--command', 'echo hi', '--json'], directory);
    expect(dry.code).toBe(0);
    expect(dry.json).toMatchObject({ dry_run: true, picked: true, branch: 'local-1-fix-parser' });
    expect(gitCalls).toHaveLength(0);
    expect(commandCalls).toBe(0);
    expect((dry.json as { steps: Array<{ step: string }> }).steps.map((step) => step.step)).toEqual([
      'pick',
      'plan',
      'start',
      'run',
      'comment',
      'close',
    ]);

    const applied = await runJson(
      cmd,
      ['agent', 'local-1', '--command', 'echo "Implemented"; echo "https://github.com/Dirgha-AI/dirgha/pull/777"', '--apply', '--json'],
      directory,
    );
    expect(applied.code).toBe(0);
    expect(applied.json).toMatchObject({
      dry_run: false,
      picked: true,
      pr: 777,
      pr_url: 'https://github.com/Dirgha-AI/dirgha/pull/777',
      status: 'done',
    });
    expect(gitCalls).toEqual([['git', 'checkout', '-b', 'local-1-fix-parser', 'main']]);
    expect(commandCalls).toBe(1);
    const raw = JSON.parse(await readFile(join(directory, '.dirgha/work/items.json'), 'utf8')) as {
      items: Array<{ status: string; comments: Array<{ body: string }> }>;
    };
    expect(raw.items[0]!.status).toBe('done');
    expect(raw.items[0]!.comments.some((entry) => entry.body.includes('PR #777'))).toBe(true);

    await runJson(cmd, ['new', '--title', 'Failing item', '--json'], directory);
    const failed = await runJson(cmd, ['agent', 'local-2', '--command', 'exit 3', '--apply', '--no-branch', '--json'], directory);
    expect(failed.code).toBe(1);
    expect(failed.json).toMatchObject({ exit_code: 3, status: 'in_progress' });
  });

  it('filters, sorts and limits locally for providers that ignore query flags', async () => {
    const items: WorkItem[] = [
      {
        source: 'linear',
        id: 'linear:ENG-1',
        externalId: 'ENG-1',
        title: 'Fix parser',
        description: '',
        status: 'planned',
        priority: 3,
        labels: [],
        acceptance: [],
      },
      {
        source: 'linear',
        id: 'linear:ENG-2',
        externalId: 'ENG-2',
        title: 'Write docs',
        description: '',
        status: 'planned',
        priority: 1,
        labels: [],
        acceptance: [],
      },
    ];
    const fake: WorkItemProvider = {
      source: 'linear',
      list: async () => items,
      get: async (id) => items.find((item) => item.id === id || item.externalId === id) ?? items[0]!,
      create: async () => items[0]!,
      update: async () => items[0]!,
      comment: async () => {},
    };
    const cmd = createWorkSubcommand({ createProvider: () => fake });
    const filtered = await runJson(cmd, ['list', '--provider', 'linear', '--query', 'parser', '--json'], directory);
    expect(filtered.code).toBe(0);
    expect((filtered.json as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['linear:ENG-1']);

    const sorted = await runJson(
      cmd,
      ['list', '--provider', 'linear', '--sort', 'priority', '--order', 'asc', '--limit', '1', '--json'],
      directory,
    );
    expect((sorted.json as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['linear:ENG-2']);

    const searched = await runJson(cmd, ['search', 'docs', '--provider', 'linear', '--json'], directory);
    expect((searched.json as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['linear:ENG-2']);
  });

  it('filters only explicit duplicate relations in local queues and saved views', async () => {
    const cmd = createWorkSubcommand();
    for (const title of ['Same title', 'Different title', 'Same title again']) {
      expect((await runJson(cmd, ['new', '--title', title, '--status', 'triage', '--json'], directory)).code).toBe(0);
    }
    expect((await runJson(cmd, ['relate', 'local-2', 'duplicate', 'local-1', '--json'], directory)).code).toBe(0);

    const duplicates = await runJson(cmd, ['list', '--status', 'triage', '--duplicates', '--json'], directory);
    expect((duplicates.json as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['local:local-1', 'local:local-2']);
    const ordinary = await runJson(cmd, ['list', '--status', 'triage', '--duplicates', 'no', '--json'], directory);
    expect((ordinary.json as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['local:local-3']);
    const all = await runJson(cmd, ['list', '--status', 'triage', '--json'], directory);
    expect((all.json as { items: unknown[] }).items).toHaveLength(3);

    expect((await runJson(cmd, ['view', 'save', 'Recorded duplicates', '--duplicates', '--status', 'triage', '--json'], directory)).code).toBe(0);
    const saved = await runJson(cmd, ['view', 'run', 'Recorded duplicates', '--json'], directory);
    expect((saved.json as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['local:local-1', 'local:local-2']);
  });

  it('consumes recorded Linear triage duplicates through list, show and saved-view filters', async () => {
    const original = {
      id: 'uuid-1', identifier: 'ENG-1', title: 'Original report', state: { name: 'Triage', type: 'triage' },
      inverseRelations: { nodes: [{ type: 'duplicate', issue: { id: 'uuid-2', identifier: 'ENG-2' } }] },
    };
    const duplicate = {
      id: 'uuid-2', identifier: 'ENG-2', title: 'Different words', state: { name: 'Triage', type: 'triage' },
      relations: { nodes: [{ type: 'duplicate', relatedIssue: { id: 'uuid-1', identifier: 'ENG-1' } }] },
    };
    const similarButSeparate = { ...original, id: 'uuid-3', identifier: 'ENG-3', title: 'Original report — another', inverseRelations: undefined };
    const issues = [original, duplicate, similarButSeparate];
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `uuid-${index + 101}`, identifier: `ENG-${index + 101}`, title: `Unrelated ${index + 101}`, state: { name: 'Triage', type: 'triage' },
    }));
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { id?: string; after?: string; first?: number } };
      const selected = query.includes('query WorkItem(')
        ? issues.find((entry) => entry.identifier.toLowerCase() === variables.id?.toLowerCase()) ?? null
        : undefined;
      const firstRead = variables.first !== 100;
      const nodes = firstRead ? firstPage.slice(0, variables.first) : variables.after === undefined ? firstPage : issues;
      return new Response(JSON.stringify({ data: query.includes('query WorkItem(') ? { issue: selected } : {
        issues: { nodes, pageInfo: { hasNextPage: firstRead || variables.after === undefined, endCursor: 'cursor-2' } },
      } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchImpl);
    vi.stubEnv('LINEAR_API_KEY', 'offline-test-key');
    const cmd = createWorkSubcommand();
    const args = ['list', '--provider', 'linear', '--status', 'triage'];

    const duplicates = await runJson(cmd, [...args, '--duplicates', '--json'], directory);
    expect(duplicates.code).toBe(0);
    expect((duplicates.json as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['linear:ENG-1', 'linear:ENG-2']);
    const ordinary = await runJson(cmd, [...args, '--duplicates=no', '--json'], directory);
    expect((ordinary.json as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([
      'linear:ENG-3',
      ...firstPage.map((entry) => `linear:${entry.identifier}`),
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body)).variables.after).toBe('cursor-2');
    const unfiltered = await runJson(cmd, [...args, '--json'], directory);
    expect((unfiltered.json as { items: unknown[] }).items).toHaveLength(25);

    const shown = await runJson(cmd, ['show', 'ENG-2', '--json'], directory);
    expect(shown.json).toMatchObject({ id: 'linear:ENG-2', status: 'triage', relations: [{ type: 'duplicate', item: 'linear:ENG-1' }] });
    const text = await runJson(cmd, [...args, '--duplicates', '--limit', '1'], directory);
    expect(text.stdout).toContain('linear:ENG-1');
    expect(text.stdout).toContain('duplicate link: linear:ENG-2');
    expect(text.stdout).not.toContain('linear:ENG-3');

    const saved = await runJson(cmd, ['view', 'save', 'Recorded duplicates', '--duplicates', '--status', 'triage', '--json'], directory);
    expect(saved.code).toBe(0);
    const invalid = await runJson(cmd, [...args, '--duplicates=perhaps', '--json'], directory);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain('--duplicates must be a boolean');
    expect(saved.stdout).not.toContain('simulated');
  });

  it('reports local capabilities in providers', async () => {
    const cmd = createWorkSubcommand();
    const result = await runJson(cmd, ['providers', '--json'], directory);
    expect(result.code).toBe(0);
    const providers = (result.json as { providers: Array<{ source: string; capabilities?: string[] }> }).providers;
    expect(providers[0]!.source).toBe('local');
    expect(providers[0]!.capabilities).toContain('cycles');
    expect(providers[0]!.capabilities).toContain('tui');
  });
});
