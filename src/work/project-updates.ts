/**
 * work/project-updates.ts — read-only project updates from recorded activity.
 *
 * Reports are assembled on demand from the provider's project, item and
 * activity snapshots. No project data is copied into another store, and
 * rendering a report cannot post an update or change its source records.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { projectProgress } from './board.js';
import {
  WorkItemError,
  type WorkActivityEntry as WorkActivity,
  type WorkItem,
  type WorkItemProvider,
  type WorkProject,
} from './types.js';

export type ProjectUpdatePeriod = 'daily' | 'weekly';

export interface ProjectUpdateSummary {
  /** Distinct items created, started or completed during the range. */
  created: number;
  started: number;
  completed: number;
  comments: number;
  events: number;
}

export interface ProjectUpdateBucket {
  /** UTC calendar date, or ISO week year/number. */
  period: string;
  start: string;
  end: string;
  summary: ProjectUpdateSummary;
  activity: WorkActivity[];
}

export interface ProjectUpdateReport {
  schema: 'dirgha.project-updates/1';
  /** Inclusive start and exclusive end, both ISO timestamps. */
  range: { since: string; until: string };
  cadence: ProjectUpdatePeriod;
  /** Local activity is a snapshot, not a scheduled or remote delivery feed. */
  source: 'local-activity';
  delivery: 'not-posted';
  project: WorkProject;
  /** Current project state, not the state at the end of the range. */
  progress: ReturnType<typeof projectProgress>;
  summary: ProjectUpdateSummary;
  periods: ProjectUpdateBucket[];
}

export interface ProjectUpdateOptions {
  cadence?: ProjectUpdatePeriod;
  /**
   * Inclusive ISO date or timestamp. Defaults to the current UTC day/week;
   * an exact period boundary selects the preceding complete period.
   */
  since?: string;
  /** Exclusive ISO date or timestamp; defaults to referenceDate or now. */
  until?: string;
  /** Deterministic end of the default range. */
  referenceDate?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

function utcDay(epoch: number): number {
  return Math.floor(epoch / DAY_MS);
}

/** Date-only values stay UTC; timestamps require an explicit offset. */
export function parseProjectUpdateTimestamp(value: string, flag = '--since'): string {
  const trimmed = value.trim();
  if (!trimmed) throw new WorkItemError(`${flag} requires an ISO date or timestamp.`);
  const isDate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const isTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed);
  if (!isDate && !isTimestamp) {
    throw new WorkItemError(`${flag} must be an ISO date (YYYY-MM-DD) or timestamp with Z/offset.`);
  }
  const calendarDay = Date.parse(`${trimmed.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(calendarDay) || new Date(calendarDay).toISOString().slice(0, 10) !== trimmed.slice(0, 10)) {
    throw new WorkItemError(`${flag} is not a valid ISO date or timestamp.`);
  }
  if (isTimestamp && !/T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(trimmed)) {
    throw new WorkItemError(`${flag} is not a valid ISO date or timestamp.`);
  }
  const time = Date.parse(trimmed);
  const parsed = new Date(time);
  if (!Number.isFinite(time) || (isDate && parsed.toISOString().slice(0, 10) !== trimmed)) {
    throw new WorkItemError(`${flag} is not a valid ISO date or timestamp.`);
  }
  return parsed.toISOString();
}

/** Start of the Monday-based ISO week containing a UTC timestamp. */
export function utcWeekStart(value: string | number): number {
  const epoch = typeof value === 'number' ? value : Date.parse(value);
  const day = utcDay(epoch);
  // 1970-01-01 was a Thursday; the nonnegative modulo works pre-epoch too.
  const offset = (((day + 3) % 7) + 7) % 7;
  return (day - offset) * DAY_MS;
}

export function isoWeekStart(value: string | number): string {
  return new Date(utcWeekStart(value)).toISOString();
}

function isoWeekLabel(epoch: number): string {
  const monday = utcWeekStart(epoch);
  const thursday = new Date(monday + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const firstThursday = Date.UTC(year, 0, 4);
  const firstMonday = utcWeekStart(firstThursday);
  const week = Math.floor((monday - firstMonday) / WEEK_MS) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function resolveRange(options: ProjectUpdateOptions): { since: number; until: number; cadence: ProjectUpdatePeriod } {
  const cadence = options.cadence ?? 'daily';
  if (cadence !== 'daily' && cadence !== 'weekly') {
    throw new WorkItemError(`Unknown update period '${String(cadence)}'. Use daily or weekly.`);
  }
  const until = parseProjectUpdateTimestamp(options.until ?? options.referenceDate ?? new Date().toISOString(), '--until');
  const end = Date.parse(until);
  const defaultStart = cadence === 'weekly' ? utcWeekStart(end) : utcDay(end) * DAY_MS;
  const since = options.since
    ? Date.parse(parseProjectUpdateTimestamp(options.since))
    // At an exact period boundary, report the preceding complete period.
    : defaultStart - (defaultStart === end ? (cadence === 'weekly' ? WEEK_MS : DAY_MS) : 0);
  if (since >= end) throw new WorkItemError('--since must be before --until.');
  return { cadence, since, until: end };
}

function statusChangeTo(event: WorkActivity): string | undefined {
  const fromData = event.data?.to;
  if (typeof fromData === 'string') return fromData;
  // Local providers persist status transitions as "old -> new" in detail.
  return /^\s*\S+\s+->\s+(\S+)\s*$/.exec(event.detail ?? '')?.[1];
}

/** Count events without treating repeated status changes as separate items. */
export function summarizeProjectUpdateEvents(events: readonly WorkActivity[]): ProjectUpdateSummary {
  const created = new Set<string>();
  const started = new Set<string>();
  const completed = new Set<string>();
  let comments = 0;
  for (const event of events) {
    if (event.type === 'created') created.add(event.item);
    const statusTo = statusChangeTo(event);
    if (event.type === 'started' || (event.type === 'status_changed' && statusTo === 'in_progress')) {
      started.add(event.item);
    }
    if (event.type === 'closed' || (event.type === 'status_changed' && statusTo === 'done')) {
      completed.add(event.item);
    }
    if (event.type === 'commented') comments += 1;
  }
  return {
    created: created.size,
    started: started.size,
    completed: completed.size,
    comments,
    events: events.length,
  };
}

function bucketEvents(
  activity: readonly WorkActivity[],
  cadence: ProjectUpdatePeriod,
  since: number,
  until: number,
): ProjectUpdateBucket[] {
  const buckets = new Map<number, WorkActivity[]>();
  // listActivity is newest-first; digests read chronologically.
  const sorted = [...activity]
    .map((event, index) => ({ event, index, time: Date.parse(event.at) }))
    .filter(({ time }) => Number.isFinite(time) && time >= since && time < until)
    .sort((a, b) => a.time - b.time || b.index - a.index);
  for (const entry of sorted) {
    const start = cadence === 'weekly' ? utcWeekStart(entry.time) : utcDay(entry.time) * DAY_MS;
    const events = buckets.get(start) ?? [];
    events.push(entry.event);
    buckets.set(start, events);
  }
  return [...buckets.entries()].map(([start, events]) => ({
    period: cadence === 'weekly' ? isoWeekLabel(start) : new Date(start).toISOString().slice(0, 10),
    start: new Date(start).toISOString(),
    end: new Date(start + (cadence === 'weekly' ? WEEK_MS : DAY_MS)).toISOString(),
    summary: summarizeProjectUpdateEvents(events),
    activity: events,
  }));
}

function canonicalRef(ref: string): string {
  return ref.trim().toLowerCase().replace(/^(?:(?:local|linear|github):)+/, '');
}

export function buildProjectUpdateReport(input: {
  project: WorkProject;
  items: readonly WorkItem[];
  activity: readonly WorkActivity[];
  options?: ProjectUpdateOptions;
}): ProjectUpdateReport {
  const { cadence, since, until } = resolveRange(input.options ?? {});
  const projectName = input.project.name.trim().toLowerCase();
  const items = input.items.filter((item) => item.project?.trim().toLowerCase() === projectName);
  const aliases = new Map<string, string>();
  for (const item of items) {
    for (const ref of [
      item.id,
      item.externalId,
      `${item.source}:${item.externalId}`,
      `${item.source}:${item.id}`,
      `local:${item.id}`,
    ]) {
      aliases.set(canonicalRef(ref), item.id);
    }
  }
  // Historical activity can reference a legacy provider-prefixed id.
  const activity = input.activity
    .map((event) => {
      const id = aliases.get(canonicalRef(event.item));
      return id ? { ...event, item: id } : undefined;
    })
    .filter((event): event is WorkActivity => event !== undefined);
  return {
    schema: 'dirgha.project-updates/1',
    range: { since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    cadence,
    source: 'local-activity',
    delivery: 'not-posted',
    project: input.project,
    progress: projectProgress(items, input.project.name),
    summary: summarizeProjectUpdateEvents(activity.filter((event) => {
      const time = Date.parse(event.at);
      return Number.isFinite(time) && time >= since && time < until;
    })),
    periods: bucketEvents(activity, cadence, since, until),
  };
}

/** An empty result is correct when the provider recorded no changes. */
export async function createProjectUpdate(
  provider: WorkItemProvider,
  idOrName: string,
  options: ProjectUpdateOptions = {},
): Promise<ProjectUpdateReport> {
  if (!idOrName.trim()) throw new WorkItemError('Usage: dirgha work project updates <id|name>.');
  if (!provider.getProject || !provider.listActivity) {
    throw new WorkItemError(
      `Provider '${provider.source}' does not expose project activity. ` +
        'Project updates currently read the local project/activity snapshot; Linear remains the source of truth for its Pulse feed.',
    );
  }
  const project = await provider.getProject(idOrName);
  const [items, activity] = await Promise.all([
    provider.list({ project: project.name }),
    provider.listActivity(),
  ]);
  return buildProjectUpdateReport({ project, items, activity, options });
}

function englishCount(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`;
}

function appendSummary(lines: string[], summary: ProjectUpdateSummary): void {
  lines.push(
    `${englishCount(summary.events, 'recorded event')}: ${englishCount(summary.created, 'creation')}, ` +
      `${englishCount(summary.started, 'start')}, ${englishCount(summary.completed, 'completion')}, ` +
      `${englishCount(summary.comments, 'comment')}.`,
  );
}

/** Render a deterministic, postable digest without performing delivery. */
export function renderProjectUpdateDigest(report: ProjectUpdateReport): string {
  const lines = [
    `# ${report.project.name} — ${report.cadence} update`,
    '',
    `Range: ${report.range.since} (inclusive) to ${report.range.until} (exclusive), UTC.`,
    `Current progress: ${report.progress.done}/${report.progress.total - report.progress.canceled} active items done ` +
      `(${report.progress.percent}%); ${report.progress.open} unfinished; ${report.progress.canceled} canceled.`,
  ];
  if (report.project.targetDate) lines.push(`Target: ${report.project.targetDate}.`);
  lines.push('Not posted. Generated from recorded activity; Linear owns its native Pulse feed.', '');
  appendSummary(lines, report.summary);
  if (report.periods.length === 0) {
    lines.push('', 'No project activity was recorded in this range.');
    return `${lines.join('\n')}\n`;
  }
  for (const bucket of report.periods) {
    lines.push('', `## ${bucket.period}`, '');
    appendSummary(lines, bucket.summary);
    for (const event of bucket.activity) {
      lines.push(`- ${event.at} — ${event.item}: ${event.type}${event.detail ? ` — ${event.detail}` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
