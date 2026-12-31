import { describe, expect, it, vi } from 'vitest';

import type { WorkActivityEntry as WorkActivity, WorkItem, WorkItemProvider, WorkProject } from '../types.js';
import {
  buildProjectUpdateReport,
  createProjectUpdate,
  isoWeekStart,
  parseProjectUpdateTimestamp,
  renderProjectUpdateDigest,
  summarizeProjectUpdateEvents,
} from '../project-updates.js';

const project: WorkProject = {
  id: 'proj-1',
  name: 'Launch',
  description: '',
  status: 'started',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-05T00:00:00.000Z',
  targetDate: '2026-02-01',
};

function item(id: string, status: WorkItem['status'] = 'in_progress', projectName = 'Launch'): WorkItem {
  return {
    id,
    externalId: id.toUpperCase(),
    source: 'local',
    title: id,
    description: '',
    project: projectName,
    acceptance: [],
    status,
    labels: [],
    createdAt: '2025-12-30T00:00:00.000Z',
    updatedAt: '2026-01-05T00:00:00.000Z',
  };
}

function event(itemId: string, at: string, type: string, extra: Partial<WorkActivity> = {}): WorkActivity {
  return { item: itemId, at, type, actor: 'test', ...extra };
}

describe('A13 project updates', () => {
  it('anchors daily and Monday-starting weekly ranges in UTC', () => {
    const items = [item('local-1')];
    const daily = buildProjectUpdateReport({
      project,
      items,
      activity: [],
      options: { referenceDate: '2026-01-07T12:00:00.000Z' },
    });
    const weekly = buildProjectUpdateReport({
      project,
      items,
      activity: [],
      options: { cadence: 'weekly', referenceDate: '2026-01-07T12:00:00.000Z' },
    });
    expect(daily.range).toEqual({ since: '2026-01-07T00:00:00.000Z', until: '2026-01-07T12:00:00.000Z' });
    expect(weekly.range).toEqual({ since: '2026-01-05T00:00:00.000Z', until: '2026-01-07T12:00:00.000Z' });
    expect(weekly.progress).toEqual({ total: 1, done: 0, canceled: 0, open: 1, percent: 0 });
    expect(weekly.periods).toEqual([]);
  });

  it('returns an empty preceding period at exact default range boundaries', () => {
    const daily = buildProjectUpdateReport({
      project,
      items: [],
      activity: [],
      options: { referenceDate: '2026-01-07T00:00:00.000Z' },
    });
    const weekly = buildProjectUpdateReport({
      project,
      items: [],
      activity: [],
      options: { cadence: 'weekly', referenceDate: '2026-01-05T00:00:00.000Z' },
    });
    expect(daily.range).toEqual({ since: '2026-01-06T00:00:00.000Z', until: '2026-01-07T00:00:00.000Z' });
    expect(weekly.range).toEqual({ since: '2025-12-29T00:00:00.000Z', until: '2026-01-05T00:00:00.000Z' });
    expect(renderProjectUpdateDigest(daily)).toContain('No project activity was recorded in this range.');
    expect(weekly.periods).toEqual([]);
  });

  it('handles the ISO week across a year boundary and POSIX epoch', () => {
    expect(isoWeekStart('2026-01-01T23:00:00.000Z')).toBe('2025-12-29T00:00:00.000Z');
    expect(isoWeekStart(0)).toBe('1969-12-29T00:00:00.000Z');
    expect(isoWeekStart('1969-12-28T00:00:00.000Z')).toBe('1969-12-22T00:00:00.000Z');
    expect(isoWeekStart('1969-12-29T00:00:00.000Z')).toBe('1969-12-29T00:00:00.000Z');
    const report = buildProjectUpdateReport({
      project,
      items: [item('local-1')],
      activity: [
        event('local-1', '2025-12-29T00:00:00.000Z', 'created'),
        event('local-1', '2026-01-05T00:00:00.000Z', 'created'),
      ],
      options: {
        cadence: 'weekly',
        since: '2025-12-29',
        until: '2026-01-07T00:00:00.000Z',
      },
    });
    expect(report.periods.map((bucket) => bucket.period)).toEqual(['2026-W01', '2026-W02']);
  });

  it('partitions activity into chronological buckets and normalizes provider aliases', () => {
    const report = buildProjectUpdateReport({
      project,
      items: [item('local-1', 'done'), item('local-2', 'backlog', 'Other')],
      activity: [
        event('LINEAR:LOCAL-1', 'invalid', 'updated'),
        event('LINEAR:LOCAL-1', '2026-01-03T00:00:00.000Z', 'created'),
        event('local-2', '2026-01-02T00:00:00.000Z', 'created'),
        event('local:local-1', '2026-01-02T02:00:00.000Z', 'status_changed', { detail: 'triage -> in_progress' }),
        event('local-1', '2026-01-09T00:00:00.000Z', 'created'),
        event('local-1', '2026-01-02T03:00:00.000Z', 'status_changed', { detail: 'in_progress -> done' }),
        event('local-1', '2026-01-02T03:00:00.000Z', 'closed'),
      ],
      options: { since: '2026-01-02', until: '2026-01-04' },
    });
    expect(report.periods.map((bucket) => bucket.period)).toEqual(['2026-01-02', '2026-01-03']);
    // Equal timestamps retain the provider's newest-first order.
    expect(report.periods[0]!.activity.map((entry) => entry.type)).toEqual(['status_changed', 'closed', 'status_changed']);
    expect(report.summary).toEqual({ created: 1, started: 1, completed: 1, comments: 0, events: 4 });
    expect(report.periods[0]!.activity.every((entry) => entry.item === 'local-1')).toBe(true);
    expect(report.periods[0]!.activity.every((entry) => !Object.hasOwn(entry, 'id'))).toBe(true);
  });

  it('deduplicates item transitions while counting all comment events', () => {
    expect(summarizeProjectUpdateEvents([
      event('local-1', '2026-01-02T00:00:00.000Z', 'started'),
      event('local-1', '2026-01-02T01:00:00.000Z', 'status_changed', { detail: 'backlog -> in_progress' }),
      event('local-1', '2026-01-02T02:00:00.000Z', 'commented'),
      event('local-1', '2026-01-02T03:00:00.000Z', 'commented'),
      event('local-2', '2026-01-02T04:00:00.000Z', 'status_changed', { detail: 'backlog -> canceled' }),
    ])).toEqual({ created: 0, started: 1, completed: 0, comments: 2, events: 5 });
  });

  it('validates dates, offsets and ranges instead of accepting host-local dates', () => {
    expect(parseProjectUpdateTimestamp('2026-01-02T01:00:00+01:00')).toBe('2026-01-02T00:00:00.000Z');
    for (const value of ['', '2026-02-30', 'yesterday', '2026-01-02T00:00:00', '2026-02-30T00:00:00Z', '2026-01-02T24:00:00Z']) {
      expect(() => parseProjectUpdateTimestamp(value)).toThrow();
    }
    expect(() => buildProjectUpdateReport({
      project,
      items: [],
      activity: [],
      options: { since: '2026-01-03', until: '2026-01-02' },
    })).toThrow('--since must be before --until');
  });

  it('renders an explicit non-posted update including target, empty state and event evidence', () => {
    const report = buildProjectUpdateReport({
      project,
      items: [item('local-1', 'done'), item('local-2', 'canceled')],
      activity: [event('local-1', '2026-01-02T00:00:00.000Z', 'status_changed', { detail: 'in_progress -> done' })],
      options: { since: '2026-01-02', until: '2026-01-03' },
    });
    const markdown = renderProjectUpdateDigest(report);
    expect(markdown).toContain('# Launch — daily update');
    expect(markdown).toContain('Current progress: 1/1 active items done (100%); 0 unfinished; 1 canceled.');
    expect(markdown).toContain('Target: 2026-02-01.');
    expect(markdown).toContain('Not posted.');
    expect(markdown).toContain('1 completion');
    expect(markdown).toContain('local-1: status_changed — in_progress -> done');
    expect(JSON.parse(JSON.stringify(report)).delivery).toBe('not-posted');

    const empty = buildProjectUpdateReport({
      project,
      items: [],
      activity: [],
      options: { since: '2026-01-02', until: '2026-01-03' },
    });
    expect(renderProjectUpdateDigest(empty)).toContain('No project activity was recorded in this range.');
  });

  it('reads local provider data without mutations and supports id lookup', async () => {
    const provider = {
      source: 'local',
      list: vi.fn().mockResolvedValue([item('local-1')]),
      getProject: vi.fn().mockResolvedValue(project),
      listActivity: vi.fn().mockResolvedValue([]),
    } as const;
    const report = await createProjectUpdate(
      provider as unknown as WorkItemProvider,
      'launch',
      { referenceDate: '2026-01-02T12:00:00.000Z' },
    );
    expect(provider.getProject).toHaveBeenCalledWith('launch');
    expect(provider.list).toHaveBeenCalledWith({ project: 'Launch' });
    expect(provider.listActivity).toHaveBeenCalledWith();
    expect(report.project.name).toBe('Launch');
    expect((provider as Record<string, unknown>).update).toBeUndefined();
  });

  it('requires a project reference and a provider with project activity', async () => {
    await expect(createProjectUpdate({ source: 'github', list: vi.fn() } as unknown as WorkItemProvider, 'Launch')).rejects.toThrow(
      'Project updates currently read the local project/activity snapshot',
    );
    await expect(createProjectUpdate({ source: 'local', list: vi.fn() } as unknown as WorkItemProvider, '')).rejects.toThrow(
      'Usage: dirgha work project updates',
    );
  });
});
