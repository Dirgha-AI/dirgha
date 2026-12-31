/**
 * work/board.ts — the local board view: columns by workflow state.
 *
 * Pure functions so the CLI, the keyboard-first TUI and tests share one
 * rendering and one column model.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  WORK_STATUS_LABELS,
  WORK_STATUS_ORDER,
  sortWorkItems,
} from './query.js';
import type { WorkCycleProgress, WorkItem, WorkItemSort, WorkItemStatus } from './types.js';

export interface BoardColumn {
  status: WorkItemStatus;
  title: string;
  items: WorkItem[];
}

export interface BoardOptions {
  statuses?: readonly WorkItemStatus[];
  sort?: WorkItemSort;
}

export interface BoardRenderOptions {
  color?: boolean;
  width?: number;
}

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  blue: '\u001b[34m',
  magenta: '\u001b[35m',
  cyan: '\u001b[36m',
  gray: '\u001b[90m',
} as const;

const STATUS_COLOR: Record<WorkItemStatus, keyof typeof ANSI> = {
  triage: 'magenta',
  backlog: 'gray',
  planned: 'blue',
  in_progress: 'yellow',
  in_review: 'cyan',
  done: 'green',
  canceled: 'dim',
};

export function buildBoard(items: readonly WorkItem[], options: BoardOptions = {}): BoardColumn[] {
  const statuses = options.statuses ?? WORK_STATUS_ORDER;
  const sort = options.sort ?? { field: 'priority', order: 'asc' };
  return statuses.map((status) => ({
    status,
    title: WORK_STATUS_LABELS[status],
    items: sortWorkItems(
      items.filter((item) => item.status === status),
      sort,
    ),
  }));
}

function paint(text: string, color: keyof typeof ANSI, enabled: boolean): string {
  return enabled ? `${ANSI[color]}${text}${ANSI.reset}` : text;
}

function priorityTag(item: WorkItem): string {
  switch (item.priority) {
    case 1:
      return 'P1';
    case 2:
      return 'P2';
    case 3:
      return 'P3';
    case 4:
      return 'P4';
    default:
      return '--';
  }
}

function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text;
  if (width === 1) return '…';
  return `${text.slice(0, width - 1)}…`;
}

export function formatBoardItem(item: WorkItem, width?: number): string {
  const parts = [`${priorityTag(item)} ${item.id}`, item.title];
  if (item.assignee) parts.push(`@${item.assignee}`);
  if (item.labels.length > 0) parts.push(item.labels.map((label) => `#${label}`).join(' '));
  const line = parts.join('  ');
  return width ? truncate(line, width) : line;
}

/** Render the board as text; ANSI colour is opt-in so piped output stays clean. */
export function renderBoard(columns: readonly BoardColumn[], options: BoardRenderOptions = {}): string {
  const color = options.color === true;
  const width = options.width;
  const lines: string[] = [];
  for (const column of columns) {
    const header = `${column.title} (${column.items.length})`;
    lines.push(paint(header, STATUS_COLOR[column.status], color));
    if (column.items.length === 0) {
      lines.push(paint('  (empty)', 'dim', color));
    } else {
      for (const item of column.items) {
        lines.push(`  ${formatBoardItem(item, width)}`);
      }
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function boardToJson(columns: readonly BoardColumn[]): {
  columns: Array<{ status: WorkItemStatus; title: string; count: number; items: WorkItem[] }>;
} {
  return {
    columns: columns.map((column) => ({
      status: column.status,
      title: column.title,
      count: column.items.length,
      items: column.items,
    })),
  };
}

/** Item-count and estimate-weighted progress for a cycle. Canceled items are terminal, not pending work. */
export function cycleProgress(items: readonly WorkItem[]): WorkCycleProgress {
  const estimated = items.filter((item) => Number.isFinite(item.estimate) && (item.estimate ?? -1) >= 0);
  const scope = estimated.reduce((sum, item) => sum + item.estimate!, 0);
  const completedScope = estimated
    .filter((item) => item.status === 'done' || item.status === 'canceled')
    .reduce((sum, item) => sum + item.estimate!, 0);
  const completed = items.filter((item) => item.status === 'done' || item.status === 'canceled').length;
  return {
    total: items.length,
    completed,
    scope,
    completedScope,
    percent: items.length > 0 ? Math.round((completed / items.length) * 10000) / 100 : 0,
    scopePercent: scope > 0 ? Math.round((completedScope / scope) * 10000) / 100 : null,
  };
}

/** Project progress from its work items. */
export function projectProgress(
  items: readonly WorkItem[],
  project: string,
): { total: number; done: number; canceled: number; open: number; percent: number } {
  const wanted = project.trim().toLowerCase();
  const matching = items.filter((item) => (item.project ?? '').trim().toLowerCase() === wanted);
  const done = matching.filter((item) => item.status === 'done').length;
  const canceled = matching.filter((item) => item.status === 'canceled').length;
  const open = matching.length - done - canceled;
  const denominator = matching.length - canceled;
  const percent = denominator > 0 ? Math.round((done / denominator) * 100) : 0;
  return { total: matching.length, done, canceled, open, percent };
}
