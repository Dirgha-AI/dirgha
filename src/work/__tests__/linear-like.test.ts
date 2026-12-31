import { appendFile, chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boardToJson,
  buildBoard,
  createLocalProvider,
  createTuiState,
  parsePullRequest,
  pickNextWorkItem,
  projectProgress,
  reduceTuiKey,
  renderBoard,
  renderTui,
  runWorkItemAgentSession,
  createWorkItemAgentHandler,
  selectedTuiItem,
  updateTuiColumns,
} from '../index.js';
import type { CommandRunner } from '../../git/runner.js';

function clock(start = '2026-12-27T10:00:00.000Z') {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    advance(ms: number) {
      current += ms;
    },
  };
}

describe('local work tracker — Linear-like native features', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-linear-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('manages cycles: create, list, current, assign and close', async () => {
    const time = clock();
    const provider = createLocalProvider({ cwd: directory, now: time.now });
    const first = await provider.createCycle!({ name: 'Sprint 1', startDate: '2026-12-20', endDate: '2027-01-02' });
    expect(first).toMatchObject({ id: 'cycle-1', number: 1, name: 'Sprint 1', status: 'active' });
    const second = await provider.createCycle!({ startDate: '2027-01-03', endDate: '2027-01-16' });
    expect(second).toMatchObject({ id: 'cycle-2', number: 2, name: 'Cycle 2', status: 'upcoming' });

    expect((await provider.listCycles!()).map((cycle) => cycle.id)).toEqual(['cycle-1', 'cycle-2']);
    expect((await provider.getCycle!('current')).id).toBe('cycle-1');
    expect((await provider.getCycle!('Sprint 1')).id).toBe('cycle-1');

    const item = await provider.create({ title: 'Cycle item', cycle: 'Sprint 1' });
    expect(item.cycle).toBe('cycle-1');
    expect((await provider.list({ cycle: 'Sprint 1' })).map((entry) => entry.id)).toEqual([item.id]);
    expect((await provider.list({ cycle: 'cycle-1' })).map((entry) => entry.id)).toEqual([item.id]);

    await expect(provider.create({ title: 'Bad cycle', cycle: 'nope' })).rejects.toThrow("Cycle 'nope' not found");
    const closed = await provider.closeCycle!('cycle-1');
    expect(closed.status).toBe('completed');
    expect(closed.completedAt).toBeTruthy();
    await expect(provider.getCycle!('current')).rejects.toThrow('No active cycle');
  });

  it('reports cycle progress and scope history from real activity', async () => {
    const time = clock();
    const provider = createLocalProvider({ cwd: directory, now: time.now });
    const source = await provider.createCycle!({ name: 'Sprint 1', startDate: '2026-12-20', endDate: '2027-01-02' });
    const done = await provider.create({ title: 'Done', cycle: source.id, estimate: 2, status: 'in_progress' });
    const open = await provider.create({ title: 'Open', cycle: source.id, estimate: 3 });
    await provider.create({ title: 'Canceled', cycle: source.id, estimate: 1, status: 'canceled' });
    await provider.create({ title: 'Unestimated', cycle: source.id });
    time.advance(1000);
    await provider.update(done.id, { status: 'done' });
    await provider.update(open.id, { cycle: null });
    await provider.update(open.id, { cycle: source.id });

    const report = await provider.getCycleReport!(source.id);
    expect(report.progress).toEqual({ total: 4, completed: 2, scope: 6, completedScope: 3, percent: 50, scopePercent: 50 });
    expect(report.scopeChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ item: done.id, kind: 'completed' }),
      expect.objectContaining({ item: open.id, kind: 'removed', fromCycle: source.id }),
      expect.objectContaining({ item: open.id, kind: 'added', toCycle: source.id }),
    ]));
  });

  it('plans and applies rollover without losing history or terminal items', async () => {
    const time = clock();
    const provider = createLocalProvider({ cwd: directory, now: time.now });
    const source = await provider.createCycle!({ name: 'Sprint 1', startDate: '2026-12-20', endDate: '2027-01-02' });
    const target = await provider.createCycle!({ name: 'Sprint 2', startDate: '2027-01-03', endDate: '2027-01-16' });
    await provider.create({ title: 'Done', cycle: source.id, estimate: 2, status: 'done' });
    const open = await provider.create({ title: 'Open', cycle: source.id, estimate: 3 });
    const canceled = await provider.create({ title: 'Canceled', cycle: source.id, status: 'canceled' });
    const cyclesBefore = await readFile(join(directory, '.dirgha', 'work', 'cycles.json'), 'utf8');
    const itemsBefore = await readFile(join(directory, '.dirgha', 'work', 'items.json'), 'utf8');

    const plan = await provider.rolloverCycle!(source.id, { into: target.name });
    expect(plan).toMatchObject({ applied: false, closesSource: true });
    expect(plan.carriedOver.map((item) => item.id)).toEqual([open.id]);
    expect(plan.retained.map((item) => item.title)).toEqual(['Done', 'Canceled']);
    expect(await readFile(join(directory, '.dirgha', 'work', 'cycles.json'), 'utf8')).toBe(cyclesBefore);
    expect(await readFile(join(directory, '.dirgha', 'work', 'items.json'), 'utf8')).toBe(itemsBefore);

    time.advance(1000);
    const result = await provider.rolloverCycle!(source.id, { into: target.name, dryRun: false });
    expect(result.applied).toBe(true);
    expect(result.source.status).toBe('completed');
    expect(result.target).toMatchObject({ id: target.id, name: target.name });
    expect(result.carriedOver[0]).toMatchObject({ id: open.id, cycle: target.id });
    expect((await provider.list({ cycle: source.id })).map((item) => item.title)).toEqual(['Done', 'Canceled']);
    expect((await provider.list({ cycle: target.id })).map((item) => item.id)).toEqual([open.id]);
    expect((await provider.get(open.id)).status).toBe('planned');
    expect((await provider.get(canceled.id)).cycle).toBe(source.id);

    const sourceReport = await provider.getCycleReport!(source.id);
    expect((await provider.listActivity()).filter((event) => event.item === open.id && event.type === 'cycle_rolled_over')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ previousCycle: source.id, cycle: target.id }) }),
    ]);
    const destinationReport = await provider.getCycleReport!(target.id);
    expect(sourceReport.progress).toMatchObject({ total: 2, completed: 2, percent: 100, scope: 2, completedScope: 2 });
    expect(sourceReport.scopeChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ item: open.id, kind: 'rolled-over', fromCycle: source.id, toCycle: target.id, title: 'Open' }),
    ]));
    expect(sourceReport.scopeChanges?.filter((event) => event.item === open.id && event.kind === 'rolled-over')).toHaveLength(1);
    expect(destinationReport.scopeChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ item: open.id, kind: 'added', fromCycle: source.id, toCycle: target.id }),
    ]));
    await expect(provider.rolloverCycle!(source.id, { into: target.id, dryRun: false })).rejects.toThrow('already explicitly closed');
  });

  it('rolls over date-elapsed cycles, validates dates and preserves historical item snapshots', async () => {
    const time = clock('2027-01-15T10:00:00.000Z');
    const provider = createLocalProvider({ cwd: directory, now: time.now });
    const source = await provider.createCycle!({ name: 'Elapsed sprint', startDate: '2027-01-01', endDate: '2027-01-14' });
    const target = await provider.createCycle!({ name: 'Following sprint', startDate: '2027-01-15', endDate: '2027-01-28' });
    const item = await provider.create({ title: 'Original title', cycle: source.id, estimate: 3 });
    expect((await provider.getCycle!(source.id)).status).toBe('completed');
    await expect(provider.rolloverCycle!(source.id, { into: target.id, startDate: 'invalid' })).rejects.toThrow('--start must be an ISO date');
    const result = await provider.rolloverCycle!(source.id, { into: target.id, dryRun: false });
    expect(result.applied).toBe(true);
    expect(result.source.completedAt).toBe(time.now().toISOString());
    await provider.update(item.id, { title: 'Changed later', estimate: 99 });
    expect((await provider.getCycleReport!(source.id)).scopeChanges?.filter((event) => event.kind === 'rolled-over')).toEqual([
      expect.objectContaining({ title: 'Original title', estimate: 3 }),
    ]);
    const changes = (await provider.getCycleReport!(source.id)).scopeChanges;
    const original = changes?.find((event) => event.kind === 'rolled-over');
    expect(original?.id).toEqual(expect.any(String));
    expect(changes?.indexOf(original!)).toBe(0);
    expect((await provider.getCycleReport!(target.id)).scopeChanges).toEqual([
      expect.objectContaining({ kind: 'added', title: 'Original title', estimate: 3 }),
    ]);
  });

  it('serializes concurrent cycle creation and repeated rollover attempts', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const source = await provider.createCycle!({ name: 'Source' });
    const target = await provider.createCycle!({ name: 'Target' });
    const item = await provider.create({ title: 'Unfinished', cycle: source.id });
    const created = await Promise.all([provider.createCycle!({ name: 'Third' }), provider.createCycle!({ name: 'Fourth' })]);
    expect(new Set(created.map((cycle) => cycle.id)).size).toBe(2);
    const attempts = await Promise.allSettled([
      provider.rolloverCycle!(source.id, { into: target.id, dryRun: false }),
      provider.rolloverCycle!(source.id, { into: target.id, dryRun: false }),
    ]);
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ message: expect.stringContaining('already explicitly closed') });
    expect(await provider.list({ cycle: source.id })).toEqual([]);
    expect((await provider.list({ cycle: target.id })).map((entry) => entry.id)).toEqual([item.id]);
  });

  it('reports current progress without inventing cycle attribution for legacy activity', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const cycle = await provider.createCycle!({ name: 'Legacy sprint' });
    await provider.create({ title: 'Already finished', cycle: cycle.id, status: 'done' });
    await appendFile(join(directory, '.dirgha', 'work', 'activity.jsonl'), `${JSON.stringify({
      at: new Date().toISOString(), item: 'local:local-1', type: 'status_changed', detail: 'in_progress -> done',
    })}\nnot-json\n`, 'utf8');
    const report = await provider.getCycleReport!(cycle.id);
    expect(report.progress.total).toBe(1);
    expect(report.progress.completed).toBe(1);
    expect(report.scopeChanges?.some((event) => event.kind === 'completed')).toBe(false);
    expect(report.scopeChanges?.some((event) => event.kind === 'added')).toBe(true);
  });

  it('does not move work or close the source when a rollover write fails', { skip: process.platform === 'win32' }, async () => {
    const root = join(directory, '.dirgha', 'work');
    const provider = createLocalProvider({ cwd: directory });
    const source = await provider.createCycle!({ name: 'Write failure source' });
    const target = await provider.createCycle!({ name: 'Existing target' });
    const item = await provider.create({ title: 'Must not be lost', cycle: source.id });
    await chmod(root, 0o500);
    try {
      await expect(provider.rolloverCycle!(source.id, { into: target.id, dryRun: false })).rejects.toThrow('Cycle rollover failed');
      expect((await provider.get(item.id)).cycle).toBe(source.id);
      expect((await provider.getCycle!(source.id)).completedAt).toBeUndefined();
      expect((await provider.list({ cycle: target.id }))).toEqual([]);
    } finally {
      await chmod(root, 0o700);
    }
  });

  it('manages projects with lead, status, target date and progress', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const project = await provider.createProject!({
      name: 'Parser',
      description: 'Parser rewrite',
      lead: 'Salik',
      status: 'started',
      targetDate: '2027-01-15',
    });
    expect(project).toMatchObject({ id: 'project-1', name: 'Parser', lead: 'Salik', status: 'started' });
    const updated = await provider.updateProject!('Parser', { status: 'paused' });
    expect(updated.status).toBe('paused');
    expect((await provider.listProjects!()).map((entry) => entry.name)).toEqual(['Parser']);
    expect((await provider.getProject!('project-1')).name).toBe('Parser');
    await expect(provider.createProject!({ name: '  ' })).rejects.toThrow('Project name is required');
    await expect(provider.updateProject!('missing', { status: 'started' })).rejects.toThrow("Project 'missing' not found");

    const a = await provider.create({ title: 'A', project: 'Parser' });
    const b = await provider.create({ title: 'B', project: 'project-1' });
    const c = await provider.create({ title: 'C', project: 'Parser' });
    expect(b.project).toBe('Parser');
    await provider.update(a.id, { status: 'done' });
    await provider.update(b.id, { status: 'canceled' });
    const items = await provider.list();
    expect(projectProgress(items, 'Parser')).toEqual({ total: 3, done: 1, canceled: 1, open: 1, percent: 50 });
    expect(c.project).toBe('Parser');
    expect((await provider.list({ project: 'project-1' })).map((item) => item.id)).toEqual([a.id, b.id, c.id]);

    const renamed = await provider.updateProject!('Parser', { name: 'Parser v2' });
    expect(renamed.name).toBe('Parser v2');
    expect((await provider.get(a.id)).project).toBe('Parser v2');
    expect((await provider.list({ project: 'Parser v2' })).map((item) => item.id)).toEqual([a.id, b.id, c.id]);
    expect(projectProgress(await provider.list(), 'Parser v2')).toEqual({
      total: 3,
      done: 1,
      canceled: 1,
      open: 1,
      percent: 50,
    });
  });

  it('adds and removes bidirectional relations and rejects bad targets', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const a = await provider.create({ title: 'A' });
    const b = await provider.create({ title: 'B' });
    const related = await provider.relate!(a.id, 'blocks', b.id);
    expect(related.relations).toEqual([{ type: 'blocks', item: b.id }]);
    expect((await provider.get(b.id)).relations).toEqual([{ type: 'blocked_by', item: a.id }]);

    const removed = await provider.unrelate!(a.id, 'blocks', b.id);
    expect(removed.relations).toBeUndefined();
    expect((await provider.get(b.id)).relations).toBeUndefined();

    const viaUpdate = await provider.update(a.id, { addRelations: [{ type: 'related', item: b.id }] });
    expect(viaUpdate.relations).toEqual([{ type: 'related', item: b.id }]);
    expect((await provider.get(b.id)).relations).toEqual([{ type: 'related', item: a.id }]);
    const removedViaUpdate = await provider.update(a.id, { removeRelations: [{ type: 'related', item: b.id }] });
    expect(removedViaUpdate.relations).toBeUndefined();
    expect((await provider.get(b.id)).relations).toBeUndefined();

    await expect(provider.relate!(a.id, 'blocks', a.id)).rejects.toThrow('cannot relate to itself');
    await expect(provider.relate!(a.id, 'blocks', 'local-99')).rejects.toThrow("Related work item 'local-99' not found");
    await expect(provider.relate!(a.id, 'bogus' as never, b.id)).rejects.toThrow("Unknown relation type 'bogus'");
  });

  it('supports sub-items with parent validation and cycle prevention', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const parent = await provider.create({ title: 'Parent' });
    const child = await provider.create({ title: 'Child', parent: parent.id });
    expect(child.parent).toBe(parent.id);
    expect((await provider.list({ parent: parent.id })).map((item) => item.id)).toEqual([child.id]);
    expect((await provider.list({ parent: 'local-1' })).map((item) => item.id)).toEqual([child.id]);

    await expect(provider.update(parent.id, { parent: child.id })).rejects.toThrow('would create a parent cycle');
    await expect(provider.update(parent.id, { parent: parent.id })).rejects.toThrow('cannot be its own parent');
    await expect(provider.create({ title: 'Orphan', parent: 'local-99' })).rejects.toThrow("Parent work item 'local-99' not found");

    const cleared = await provider.update(child.id, { parent: null });
    expect(cleared.parent).toBeUndefined();
    expect(await provider.list({ parent: parent.id })).toEqual([]);
  });

  it('records activity for create, update, comment, relate and close', async () => {
    const time = clock();
    const provider = createLocalProvider({ cwd: directory, now: time.now, actor: 'tester' });
    const a = await provider.create({ title: 'A' });
    time.advance(1000);
    const b = await provider.create({ title: 'B' });
    time.advance(1000);
    await provider.update(a.id, { status: 'in_progress', assignee: 'salik', priority: 1, labels: ['bug'] });
    time.advance(1000);
    await provider.comment(a.id, 'working on it');
    time.advance(1000);
    await provider.relate!(a.id, 'related', b.id);
    time.advance(1000);
    await provider.close!(a.id, { comment: 'done' });

    const activity = await provider.listActivity!({ item: a.id });
    expect(activity.map((entry) => entry.type)).toEqual([
      'closed',
      'commented',
      'status_changed',
      'relation_added',
      'commented',
      'labels_changed',
      'assigned',
      'priority_changed',
      'status_changed',
      'created',
    ]);
    expect(activity.every((entry) => entry.actor === 'tester')).toBe(true);
    expect((await provider.listActivity!({ limit: 2 })).length).toBe(2);
    const raw = await readFile(join(directory, '.dirgha/work/activity.jsonl'), 'utf8');
    expect(raw.trim().split('\n').length).toBeGreaterThanOrEqual(9);
  });

  it('searches, filters and sorts across fields', async () => {
    const time = clock();
    const provider = createLocalProvider({ cwd: directory, now: time.now });
    const cycle = await provider.createCycle!({ name: 'Sprint 1' });
    const a = await provider.create({
      title: 'Fix parser crash',
      description: 'Trailing commas break the parser',
      labels: ['bug', 'parser'],
      priority: 1,
      assignee: 'salik',
      project: 'Parser',
      team: 'ENG',
      cycle: cycle.id,
    });
    time.advance(1000);
    const b = await provider.create({
      title: 'Add docs',
      description: 'Write the guide',
      labels: ['docs'],
      priority: 4,
      assignee: 'alex',
      project: 'Docs',
      team: 'ENG',
    });
    time.advance(1000);
    const c = await provider.create({
      title: 'Parser cleanup',
      labels: ['parser'],
      priority: 2,
      assignee: 'salik',
      project: 'Parser',
      team: 'OPS',
    });
    await provider.comment(c.id, 'needs a benchmark');

    expect((await provider.list({ query: 'parser' })).map((item) => item.id)).toEqual([a.id, c.id]);
    expect((await provider.list({ query: 'benchmark' })).map((item) => item.id)).toEqual([c.id]);
    expect((await provider.list({ label: 'parser' })).map((item) => item.id)).toEqual([a.id, c.id]);
    expect((await provider.list({ assignee: 'salik' })).map((item) => item.id)).toEqual([a.id, c.id]);
    expect((await provider.list({ priority: 1 })).map((item) => item.id)).toEqual([a.id]);
    expect((await provider.list({ project: 'parser' })).map((item) => item.id)).toEqual([a.id, c.id]);
    expect((await provider.list({ team: 'ops' })).map((item) => item.id)).toEqual([c.id]);
    expect((await provider.list({ cycle: 'Sprint 1' })).map((item) => item.id)).toEqual([a.id]);
    expect((await provider.list({ sort: 'priority', order: 'asc' })).map((item) => item.id)).toEqual([a.id, c.id, b.id]);
    expect((await provider.list({ sort: 'priority', order: 'desc' })).map((item) => item.id)).toEqual([b.id, c.id, a.id]);
    expect((await provider.list({ sort: 'title', order: 'asc' })).map((item) => item.id)).toEqual([b.id, a.id, c.id]);
    expect((await provider.list({ sort: 'updated', order: 'desc' })).map((item) => item.id)).toEqual([c.id, b.id, a.id]);
    expect((await provider.list({ sort: 'priority', order: 'asc', limit: 1 })).map((item) => item.id)).toEqual([a.id]);
  });

  it('saves, lists, runs and deletes views', async () => {
    const provider = createLocalProvider({ cwd: directory });
    await provider.create({ title: 'Urgent bug', labels: ['bug'], priority: 1, assignee: 'salik' });
    await provider.create({ title: 'Low docs', labels: ['docs'], priority: 4, assignee: 'alex' });
    const view = await provider.saveView!({
      name: 'My urgent bugs',
      filter: { labels: ['bug'], assignee: 'salik' },
      sort: { field: 'priority', order: 'asc' },
    });
    expect(view.name).toBe('My urgent bugs');
    expect((await provider.listViews!()).map((entry) => entry.name)).toEqual(['My urgent bugs']);
    expect((await provider.getView!('my urgent bugs')).name).toBe('My urgent bugs');
    expect((await provider.runView!('My urgent bugs')).map((item) => item.title)).toEqual(['Urgent bug']);

    const updated = await provider.saveView!({ name: 'My urgent bugs', filter: { priority: 4 } });
    expect(updated.createdAt).toBe(view.createdAt);
    expect((await provider.runView!('My urgent bugs')).map((item) => item.title)).toEqual(['Low docs']);

    await provider.deleteView!('My urgent bugs');
    expect(await provider.listViews!()).toEqual([]);
    await expect(provider.getView!('My urgent bugs')).rejects.toThrow("View 'My urgent bugs' not found");
  });

  it('builds and renders a board and computes project progress', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const a = await provider.create({ title: 'Urgent', priority: 1, status: 'planned' });
    const b = await provider.create({ title: 'Low', priority: 4, status: 'planned' });
    const c = await provider.create({ title: 'Doing', priority: 2, status: 'in_progress' });
    const items = await provider.list();
    const columns = buildBoard(items);
    expect(columns.map((column) => column.status)).toEqual([
      'triage',
      'backlog',
      'planned',
      'in_progress',
      'in_review',
      'done',
      'canceled',
    ]);
    expect(columns.find((column) => column.status === 'planned')!.items.map((item) => item.id)).toEqual([a.id, b.id]);
    expect(columns.find((column) => column.status === 'in_progress')!.items.map((item) => item.id)).toEqual([c.id]);
    const text = renderBoard(columns);
    expect(text).toContain('Planned (2)');
    expect(text).toContain('P1 local:local-1  Urgent');
    expect(text).toContain('In Progress (1)');
    const json = boardToJson(columns);
    expect(json.columns.find((column) => column.status === 'planned')!.count).toBe(2);
    expect(projectProgress(items, 'Missing')).toEqual({ total: 0, done: 0, canceled: 0, open: 0, percent: 0 });
  });

  it('drives the keyboard-first TUI reducer and renderer', async () => {
    const provider = createLocalProvider({ cwd: directory });
    await provider.create({ title: 'First', priority: 1, status: 'planned' });
    await provider.create({ title: 'Second', priority: 2, status: 'planned' });
    await provider.create({ title: 'Doing', priority: 1, status: 'in_progress' });
    let state = createTuiState(buildBoard(await provider.list()));
    // planned is column index 2; move right twice.
    state = reduceTuiKey(state, { name: 'l' }).state;
    state = reduceTuiKey(state, { name: 'right' }).state;
    expect(state.columnIndex).toBe(2);
    expect(selectedTuiItem(state)?.title).toBe('First');
    state = reduceTuiKey(state, { name: 'j' }).state;
    expect(selectedTuiItem(state)?.title).toBe('Second');
    state = reduceTuiKey(state, { name: 'k' }).state;
    expect(selectedTuiItem(state)?.title).toBe('First');
    state = reduceTuiKey(state, { name: 'G' }).state;
    expect(selectedTuiItem(state)?.title).toBe('Second');
    state = reduceTuiKey(state, { name: 'g' }).state;
    expect(selectedTuiItem(state)?.title).toBe('First');

    const statusMove = reduceTuiKey(state, { name: 's' });
    expect(statusMove.action).toMatchObject({ type: 'set_status', status: 'in_progress' });
    const digitMove = reduceTuiKey(state, { name: '5' });
    expect(digitMove.action).toMatchObject({ type: 'set_status', status: 'in_review' });

    const detail = reduceTuiKey(state, { name: 'return' });
    expect(detail.state.mode).toBe('detail');
    expect(renderTui(detail.state)).toContain('# First');
    const back = reduceTuiKey(detail.state, { name: 'q' });
    expect(back.state.mode).toBe('board');

    const detailMove = reduceTuiKey(detail.state, { name: 's' });
    expect(detailMove.action).toMatchObject({ type: 'set_status', item: { id: 'local:local-1' }, status: 'in_progress' });
    expect(detailMove.state.detail?.item.status).toBe('in_progress');
    await provider.update('local:local-1', { status: 'in_progress' });
    const refreshed = updateTuiColumns(detailMove.state, buildBoard(await provider.list()));
    expect(refreshed.detail?.item.status).toBe('in_progress');
    const detailCommentStart = reduceTuiKey(refreshed, { name: 'c' });
    expect(detailCommentStart.state.mode).toBe('comment');
    let detailCommentState = detailCommentStart.state;
    for (const char of 'ok') detailCommentState = reduceTuiKey(detailCommentState, { name: char, sequence: char }).state;
    const detailCommentSubmit = reduceTuiKey(detailCommentState, { name: 'return' });
    expect(detailCommentSubmit.action).toMatchObject({ type: 'comment', item: { id: 'local:local-1' }, body: 'ok' });
    expect(detailCommentSubmit.state.mode).toBe('detail');

    const commentStart = reduceTuiKey(state, { name: 'c' });
    expect(commentStart.state.mode).toBe('comment');
    let commentState = commentStart.state;
    for (const char of 'looks good') {
      commentState = reduceTuiKey(commentState, { name: char === ' ' ? 'space' : char, sequence: char }).state;
    }
    const commentSubmit = reduceTuiKey(commentState, { name: 'return' });
    expect(commentSubmit.action).toMatchObject({ type: 'comment', body: 'looks good' });

    const searchStart = reduceTuiKey(state, { name: '/' });
    expect(searchStart.state.mode).toBe('search');
    let searchState = searchStart.state;
    for (const char of 'first') searchState = reduceTuiKey(searchState, { name: char, sequence: char }).state;
    const searchSubmit = reduceTuiKey(searchState, { name: 'return' });
    expect(searchSubmit.action).toEqual({ type: 'search', query: 'first' });

    const help = reduceTuiKey(state, { name: '?' });
    expect(help.state.mode).toBe('help');
    expect(renderTui(help.state)).toContain('Keys:');
    const quit = reduceTuiKey(state, { name: 'q' });
    expect(quit.state.quit).toBe(true);
    expect(quit.action).toEqual({ type: 'quit' });

    const frame = renderTui(updateTuiColumns(state, state.columns, 'hello'), { width: 200, height: 20 });
    expect(frame).toContain('Dirgha Work');
    expect(frame).toContain('Planned (2)');
    expect(frame).toContain('> P1 local:local-1  First');
  });
});

describe('work-item agent loop', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-agent-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('picks the next ready item by priority then recency', async () => {
    const time = clock();
    const provider = createLocalProvider({ cwd: directory, now: time.now });
    const low = await provider.create({ title: 'Low', priority: 4 });
    time.advance(1000);
    const urgent = await provider.create({ title: 'Urgent', priority: 1 });
    time.advance(1000);
    const done = await provider.create({ title: 'Done', priority: 1 });
    await provider.update(done.id, { status: 'done' });
    const picked = await pickNextWorkItem(provider);
    expect(picked?.id).toBe(urgent.id);
    expect(picked?.id).not.toBe(low.id);
  });

  it('parses PR URLs and PR numbers from command output', () => {
    expect(parsePullRequest('Opened https://github.com/Dirgha-AI/dirgha/pull/541')).toEqual({
      pr: 541,
      prUrl: 'https://github.com/Dirgha-AI/dirgha/pull/541',
    });
    expect(parsePullRequest('PR #77 ready')).toEqual({ pr: 77 });
    expect(parsePullRequest('see https://github.com/o/r/pull/12.')).toEqual({
      pr: 12,
      prUrl: 'https://github.com/o/r/pull/12',
    });
    expect(parsePullRequest('no pull request here')).toEqual({});
  });

  it('dry-runs the full pick → start → run → link → comment → close flow', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const item = await provider.create({ title: 'Fix parser', description: '## Acceptance\n- [ ] tests pass\n' });
    const gitCalls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      gitCalls.push([command, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    let commandRan = false;
    const result = await runWorkItemAgentSession({
      provider,
      cwd: directory,
      itemId: item.id,
      command: 'echo hello',
      runner,
      runCommand: async () => {
        commandRan = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(result.dry_run).toBe(true);
    expect(result.picked).toBe(true);
    expect(result.branch).toBe('local-1-fix-parser');
    expect(result.steps.map((step) => step.step)).toEqual(['pick', 'plan', 'start', 'run', 'comment', 'close']);
    expect(gitCalls).toHaveLength(0);
    expect(commandRan).toBe(false);
    expect((await provider.get(item.id)).status).toBe('planned');
  });

  it('applies the full flow: starts, links the PR, comments and closes', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const item = await provider.create({ title: 'Fix parser', description: '## Acceptance\n- [ ] tests pass\n' });
    const gitCalls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      gitCalls.push([command, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const result = await runWorkItemAgentSession({
      provider,
      cwd: directory,
      itemId: item.id,
      command: 'dirgha run',
      apply: true,
      runner,
      runCommand: async (_command, options) => {
        seenEnv = options.env;
        return {
          exitCode: 0,
          stdout: 'Implemented and tested.\nhttps://github.com/Dirgha-AI/dirgha/pull/600\n',
          stderr: '',
        };
      },
    });
    expect(result.dry_run).toBe(false);
    expect(result.pr).toBe(600);
    expect(result.pr_url).toBe('https://github.com/Dirgha-AI/dirgha/pull/600');
    expect(result.status).toBe('done');
    expect(gitCalls).toEqual([['git', 'checkout', '-b', 'local-1-fix-parser', 'main']]);
    expect(seenEnv?.DIRGHA_WORK_ITEM_ID).toBe(item.id);
    expect(seenEnv?.DIRGHA_WORK_ITEM_TITLE).toBe('Fix parser');
    expect(seenEnv?.DIRGHA_WORK_ITEM_BRANCH).toBe('local-1-fix-parser');
    expect(JSON.parse(seenEnv?.DIRGHA_WORK_ITEM_ACCEPTANCE ?? '[]')).toEqual(['tests pass']);

    const final = await provider.get(item.id);
    expect(final.status).toBe('done');
    expect(final.comments?.map((entry) => entry.body)).toEqual([
      'Dirgha started work on branch `local-1-fix-parser` (base `main`).',
      'PR #600 linked to local:local-1: https://github.com/Dirgha-AI/dirgha/pull/600',
      'Implemented and tested.\nhttps://github.com/Dirgha-AI/dirgha/pull/600',
      'Dirgha agent closed local:local-1.',
    ]);
    const activity = await provider.listActivity!({ item: item.id });
    expect(activity.map((entry) => entry.type)).toContain('closed');
  });

  it('comments a failure and leaves the item in progress when the command fails', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const item = await provider.create({ title: 'Broken build' });
    const runner: CommandRunner = async () => ({ exitCode: 0, stdout: '', stderr: '' });
    const result = await runWorkItemAgentSession({
      provider,
      cwd: directory,
      itemId: item.id,
      command: 'false',
      apply: true,
      runner,
      runCommand: async () => ({ exitCode: 2, stdout: '', stderr: 'boom' }),
    });
    expect(result.error).toContain('exit 2');
    expect(result.status).toBe('in_progress');
    const final = await provider.get(item.id);
    expect(final.status).toBe('in_progress');
    expect(final.comments?.at(-1)?.body).toContain('boom');
  });

  it('builds an onSession-shaped handler that resolves a work item or picks the next one', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const item = await provider.create({ title: 'Handler item' });
    const runner: CommandRunner = async () => ({ exitCode: 0, stdout: '', stderr: '' });
    const handler = createWorkItemAgentHandler({
      provider,
      cwd: directory,
      command: 'dirgha run',
      apply: true,
      runner,
      runCommand: async () => ({ exitCode: 0, stdout: 'done\nPR #12', stderr: '' }),
    });
    const outcome = await handler({ sessionId: 's-1', issue: { identifier: item.id } });
    expect(outcome.summary).toBe('done\nPR #12');
    expect((await provider.get(item.id)).status).toBe('done');

    const second = await provider.create({ title: 'Next item' });
    const picked = await handler({ sessionId: 's-2' });
    expect(picked.summary).toBe('done\nPR #12');
    expect((await provider.get(second.id)).status).toBe('done');

    await expect(handler({ sessionId: 's-3', issue: { identifier: 'missing-id' } })).rejects.toThrow(
      'refusing to pick an unrelated item',
    );
  });

  it('dry-runs by default in the onSession handler', async () => {
    const provider = createLocalProvider({ cwd: directory });
    const item = await provider.create({ title: 'Dry item' });
    const handler = createWorkItemAgentHandler({
      provider,
      cwd: directory,
      command: 'dirgha run',
      runner: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      runCommand: async () => ({ exitCode: 0, stdout: 'PR #1', stderr: '' }),
    });
    const outcome = await handler({ sessionId: 's-dry', issue: { identifier: item.id } });
    expect(outcome.summary).toContain('Dirgha finished');
    expect((await provider.get(item.id)).status).toBe('planned');
  });
});
