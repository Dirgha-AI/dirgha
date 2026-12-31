import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWorkSubcommand } from '../work.js';
import { createLocalProvider } from '../../../work/local-provider.js';
import type { WorkProject } from '../../../work/types.js';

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
    stdout: () => out.join(''),
    stderr: () => err.join(''),
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

async function run(cmd: ReturnType<typeof createWorkSubcommand>, args: string[], cwd: string) {
  const capture = captureOutput();
  const code = await cmd.run(args, { cwd });
  const result = { code, stdout: capture.stdout(), stderr: capture.stderr() };
  capture.restore();
  return result;
}

async function storageSnapshot(cwd: string): Promise<string> {
  const root = join(cwd, '.dirgha', 'work');
  let snapshot = '';
  for (const name of (await readdir(root)).sort()) {
    if (name.endsWith('.json') || name.endsWith('.jsonl')) {
      snapshot += `${name}\n${await readFile(join(root, name), 'utf8')}`;
    }
  }
  return snapshot;
}

interface Report {
  schema: string;
  cadence: string;
  delivery: string;
  project: WorkProject;
  summary: { created: number; started: number; completed: number; comments: number; events: number };
  progress: { total: number; done: number; canceled: number; open: number; percent: number };
  periods: Array<{ period: string; activity: Array<{ at: string }> }>;
}

describe('dirgha work project updates (A13)', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-a13-cli-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('renders real local activity, reports progress, and never posts or mutates storage', async () => {
    const provider = createLocalProvider({ cwd: directory, now: () => new Date('2026-12-07T12:00:00.000Z') });
    await provider.createProject!({ name: 'Launch', targetDate: '2027-01-15' });
    const item = await provider.create({ title: 'Ship the update', project: 'Launch' });
    await provider.update(item.id, { status: 'in_progress' });
    await provider.comment(item.id, 'Working through the acceptance checks');
    const before = await storageSnapshot(directory);
    const cmd = createWorkSubcommand();

    const result = await run(cmd, [
      'project', 'updates', 'launch', '--since', '2026-12-07', '--until', '2026-12-08', '--json',
    ], directory);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    const report = JSON.parse(result.stdout) as Report;
    expect(report).toMatchObject({
      schema: 'dirgha.project-updates/1',
      cadence: 'daily',
      delivery: 'not-posted',
      summary: { created: 1, started: 1, completed: 0, comments: 1, events: 3 },
      progress: { total: 1, done: 0, percent: 0 },
      periods: [{ period: '2026-12-07' }],
    });

    const markdown = await run(cmd, [
      'project', 'updates', report.project.id, '--period', 'daily', '--since', '2026-12-07',
      '--until', '2026-12-08',
    ], directory);
    expect(markdown.code).toBe(0);
    expect(markdown.stdout).toContain('# Launch — daily update');
    expect(markdown.stdout).toContain('Not posted.');
    expect(markdown.stdout).toContain('Target: 2027-01-15.');
    expect(markdown.stdout).toContain('1 creation, 1 start, 0 completions, 1 comment');

    const empty = await run(cmd, [
      'project', 'updates', 'Launch', '--since', '2026-12-08', '--until', '2026-12-09', '--apply', '--json',
    ], directory);
    expect((JSON.parse(empty.stdout) as Report).periods).toEqual([]);
    expect(await storageSnapshot(directory)).toBe(before);
  });

  it('groups UTC weeks and filters other projects and out-of-range events from fixtures', async () => {
    const projects = [{ id: 'project-1', name: 'Launch', status: 'started', createdAt: '2026-01-01T00:00:00.000Z' }];
    const items = ['local-1', 'local-2'].map((id, index) => ({
      id, externalId: id, source: 'local', title: id, description: '', acceptance: [],
      status: index === 0 ? 'done' : 'in_progress', labels: [],
      project: index === 0 ? 'Launch' : 'Other',
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z',
    }));
    const events = [
      { item: 'local-1', at: '2026-12-06T23:59:59.999Z', type: 'created', actor: 'test' },
      { item: 'local-1', at: '2026-12-07T00:00:00.000Z', type: 'created', actor: 'test' },
      { item: 'local-1', at: '2026-12-08T12:00:00.000Z', type: 'status_changed', detail: 'in_progress -> done', actor: 'test' },
      { item: 'local-1', at: '2026-12-08T14:00:00.000Z', type: 'commented', detail: 'A reviewer comment', actor: 'test' },
      { item: 'local-1', at: '2026-12-14T00:00:00.000Z', type: 'status_changed', detail: 'backlog -> in_progress', actor: 'test' },
      { item: 'local-2', at: '2026-12-07T12:00:00.000Z', type: 'created', actor: 'test' },
      { item: 'local-1', at: '2026-12-15T00:00:00.000Z', type: 'created', actor: 'test' },
      { item: 'local-1', at: 'not-a-date', type: 'created', actor: 'test' },
    ];
    const root = join(directory, '.dirgha', 'work');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'projects.json'), JSON.stringify({ version: 1, projects }));
    await writeFile(join(root, 'items.json'), JSON.stringify({ version: 1, items }));
    await writeFile(join(root, 'activity.jsonl'), `${events.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    const before = await storageSnapshot(directory);
    const result = await run(createWorkSubcommand(), [
      'project', 'updates', 'Launch', '--period', 'weekly', '--since', '2026-12-07',
      '--until', '2026-12-15T00:00:00Z', '--json',
    ], directory);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as Report;
    expect(report.periods.map((entry) => entry.period)).toEqual(['2026-W50', '2026-W51']);
    expect(report.summary).toEqual({ created: 1, started: 1, completed: 1, comments: 1, events: 4 });
    expect(report.progress).toEqual({ total: 1, done: 1, canceled: 0, open: 0, percent: 100 });
    expect(await storageSnapshot(directory)).toBe(before);
  });

  it('rejects unknown projects and invalid ranges without writes', async () => {
    const cmd = createWorkSubcommand();
    const missing = await run(cmd, [
      'project', 'updates', 'missing', '--since', '2026-12-07', '--until', '2026-12-08', '--json',
    ], directory);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Project 'missing' not found");

    const provider = createLocalProvider({ cwd: directory });
    await provider.createProject!({ name: 'Launch' });
    const before = await storageSnapshot(directory);
    for (const [args, message] of [
      [['project', 'updates', 'Launch', '--since', '2026-12-08', '--until', '2026-12-07'], '--since must be before --until'],
      [['project', 'updates', 'Launch', '--since', '2026-12-07T00:00:00'], 'timestamp with Z/offset'],
      [['project', 'updates', 'Launch', '--period', 'monthly'], "Unknown update period 'monthly'"],
    ] as const) {
      const result = await run(cmd, [...args, '--json'], directory);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(message);
    }
    expect(await storageSnapshot(directory)).toBe(before);
  });
});
