/**
 * work/query.ts — pure search, filter and sort over work items.
 *
 * Shared by the local provider, saved views, the board and the TUI so every
 * surface agrees on what "urgent bugs assigned to Salik" means.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  WorkItemError,
  type WorkItem,
  type WorkItemFilter,
  type WorkItemListOptions,
  type WorkItemSort,
  type WorkItemSortField,
  type WorkItemStatus,
} from './types.js';
import { assertDeterminateCustomerMatch, customerMatches } from './customers.js';
export const WORK_STATUS_ORDER: readonly WorkItemStatus[] = [
  'triage',
  'backlog',
  'planned',
  'in_progress',
  'in_review',
  'done',
  'canceled',
];

export const WORK_STATUS_LABELS: Record<WorkItemStatus, string> = {
  triage: 'Triage',
  backlog: 'Backlog',
  planned: 'Planned',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
  canceled: 'Canceled',
};

export const WORK_SORT_FIELDS: readonly WorkItemSortField[] = [
  'id',
  'priority',
  'updated',
  'created',
  'title',
  'status',
  'revenue',
];

function lower(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function matchesText(item: WorkItem, query: string): boolean {
  const needle = lower(query);
  if (!needle) return true;
  const haystack = [
    item.id,
    item.externalId,
    item.title,
    item.description,
    item.project ?? '',
    item.team ?? '',
    item.assignee ?? '',
    item.cycle ?? '',
    item.repo ?? '',
    ...item.labels,
    ...(item.comments ?? []).map((comment) => comment.body),
  ]
    .join('\n')
    .toLowerCase();
  return needle.split(/\s+/).every((token) => haystack.includes(token));
}

function matchesLabel(item: WorkItem, label: string): boolean {
  const wanted = lower(label);
  return item.labels.some((entry) => lower(entry) === wanted);
}

/** True when an item satisfies every supplied filter field. */
export function matchesWorkItemFilter(item: WorkItem, filter: WorkItemFilter): boolean {
  if (filter.status && item.status !== filter.status) return false;
  if (filter.statuses && filter.statuses.length > 0 && !filter.statuses.includes(item.status)) return false;
  if (filter.query && !matchesText(item, filter.query)) return false;
  if (filter.label && !matchesLabel(item, filter.label)) return false;
  if (filter.labels && filter.labels.length > 0 && !filter.labels.every((label) => matchesLabel(item, label))) {
    return false;
  }
  if (filter.assignee !== undefined && lower(item.assignee) !== lower(filter.assignee)) return false;
  if (filter.priority !== undefined && item.priority !== filter.priority) return false;
  if (filter.priorities && filter.priorities.length > 0 && !filter.priorities.includes(item.priority ?? 0)) {
    return false;
  }
  if (filter.project !== undefined && lower(item.project) !== lower(filter.project)) return false;
  if (filter.cycle !== undefined) {
    const wanted = lower(filter.cycle);
    if (lower(item.cycle) !== wanted && lower(item.cycle) !== wanted.replace(/^cycle-/, '')) return false;
  }
  if (filter.team !== undefined && lower(item.team) !== lower(filter.team)) return false;
  if (filter.parent !== undefined) {
    const normalizeRef = (value: string | undefined) => lower(value).replace(/^local:/, '');
    if (normalizeRef(item.parent) !== normalizeRef(filter.parent)) return false;
  }
  assertDeterminateCustomerMatch(item, filter);
  if (filter.customer !== undefined) {
    const requests = item.customerRequests;
    if (requests === undefined) return false; // Missing metadata is not a match.
    const query = filter.customer;
    if (!(item.customers ?? requests.flatMap((request) => request.customer ? [request.customer] : []))
      .some((customer) => customerMatches(customer, query))) return false;
  }
  if (filter.hasCustomer !== undefined) {
    if (item.customerRequestCount === undefined) return false;
    if ((item.customerRequestCount > 0) !== filter.hasCustomer) return false;
  }
  if (filter.importantRequests !== undefined) {
    if (item.customerImportantRequestCount === undefined) return false;
    if ((item.customerImportantRequestCount > 0) !== filter.importantRequests) return false;
  }
  if (filter.repo !== undefined && lower(item.repo) !== lower(filter.repo)) return false;
  return true;
}

export function filterWorkItems(items: readonly WorkItem[], filter: WorkItemFilter = {}): WorkItem[] {
  return items.filter((item) => matchesWorkItemFilter(item, filter));
}

function priorityRank(priority: number | undefined): number {
  // Linear: 1 urgent, 2 high, 3 medium, 4 low, 0 none. None sorts last ascending.
  if (priority === undefined || priority === 0) return 5;
  return priority;
}

function statusRank(status: WorkItemStatus): number {
  const index = WORK_STATUS_ORDER.indexOf(status);
  return index < 0 ? WORK_STATUS_ORDER.length : index;
}

function compareText(a: string | undefined, b: string | undefined): number {
  return (a ?? '').localeCompare(b ?? '', undefined, { numeric: true, sensitivity: 'base' });
}

export function compareWorkItems(a: WorkItem, b: WorkItem, sort: WorkItemSort): number {
  const direction = sort.order === 'desc' ? -1 : 1;
  let result = 0;
  switch (sort.field) {
    case 'revenue': {
      // Unknown revenue is always last, in either direction. Zero is known.
      const aRevenue = a.customerRevenue;
      const bRevenue = b.customerRevenue;
      if ((aRevenue == null) !== (bRevenue == null)) return aRevenue == null ? 1 : -1;
      result = (aRevenue ?? 0) - (bRevenue ?? 0);
      break;
    }
    case 'priority':
      result = priorityRank(a.priority) - priorityRank(b.priority);
      break;
    case 'updated':
      result = compareText(a.updatedAt, b.updatedAt);
      break;
    case 'created':
      result = compareText(a.createdAt, b.createdAt);
      break;
    case 'title':
      result = compareText(a.title, b.title);
      break;
    case 'status':
      result = statusRank(a.status) - statusRank(b.status);
      break;
    case 'id':
    default:
      result = compareText(a.externalId, b.externalId);
      break;
  }
  if (result === 0) result = compareText(a.externalId, b.externalId);
  return result * direction;
}

export function sortWorkItems(items: readonly WorkItem[], sort: WorkItemSort): WorkItem[] {
  return [...items].sort((a, b) => compareWorkItems(a, b, sort));
}

export function defaultOrderForSort(field: WorkItemSortField): 'asc' | 'desc' {
  return field === 'updated' || field === 'created' || field === 'revenue' ? 'desc' : 'asc';
}

export function resolveSort(options: Pick<WorkItemListOptions, 'sort' | 'order'> = {}): WorkItemSort {
  const field = options.sort ?? 'id';
  return { field, order: options.order ?? defaultOrderForSort(field) };
}

/** Apply filters, sort and limit in one pure pass. */
export function queryWorkItems(items: readonly WorkItem[], options: WorkItemListOptions = {}): WorkItem[] {
  const filtered = filterWorkItems(items, options);
  const sorted = sortWorkItems(filtered, resolveSort(options));
  if (options.limit !== undefined) return sorted.slice(0, Math.max(0, options.limit));
  return sorted;
}

/** Parse a comma-separated list flag into trimmed non-empty entries. */
export function parseListFlag(value: string | boolean | undefined): string[] | undefined {
  if (typeof value !== 'string') return undefined;
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

/** Parse a numeric flag, rejecting NaN and non-integers. */
export function parseIntegerFlag(name: string, value: string | boolean | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) {
    throw new Error(`--${name} must be an integer.`);
  }
  return Number(value.trim());
}
