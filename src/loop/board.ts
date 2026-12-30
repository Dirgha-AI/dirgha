/**
 * loop/board.ts — ticket sources for the dispatcher: the native local work
 * tracker (`.dirgha/work/items.json`) and a `board.jsonl` file (the factory
 * board schema: one JSON object per line, updated in place).
 *
 * Both sources expose the same small `TicketSource` interface so the
 * dispatcher never cares where a ticket came from.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createLocalProvider } from '../work/local-provider.js';
import type { WorkItem, WorkItemProvider } from '../work/types.js';
import { DEFAULT_LABELS, type LoopTicket } from './types.js';

export interface BoardItem {
  id: string;
  title: string;
  status?: string;
  priority?: string;
  owner?: string;
  pr?: string;
  next_step?: string;
  labels?: string[];
  scope?: string[];
  risk?: string;
  [key: string]: unknown;
}

export async function readBoardJsonl(path: string): Promise<BoardItem[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const items: BoardItem[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as BoardItem;
      if (parsed && typeof parsed.id === 'string' && typeof parsed.title === 'string') items.push(parsed);
    } catch {
      // Skip malformed lines; the board is append/update-in-place JSONL.
    }
  }
  return items;
}

export async function writeBoardJsonl(path: string, items: readonly BoardItem[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${items.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
  await rename(temporary, path);
}

export async function updateBoardItem(
  path: string,
  id: string,
  patch: Partial<BoardItem>,
  now: () => Date = () => new Date(),
): Promise<BoardItem | undefined> {
  const items = await readBoardJsonl(path);
  const index = items.findIndex((item) => item.id === id);
  if (index < 0) return undefined;
  const updated = { ...items[index]!, ...patch, updated: now().toISOString() };
  items[index] = updated;
  await writeBoardJsonl(path, items);
  return updated;
}

export function boardPriorityToNumber(priority: string | undefined): number | undefined {
  switch ((priority ?? '').toUpperCase()) {
    case 'P0':
      return 1;
    case 'P1':
      return 2;
    case 'P2':
      return 3;
    case 'P3':
      return 4;
    default:
      return undefined;
  }
}

const BOARD_READY_STATUSES = new Set(['intake', 'triaged', 'briefed', 'backlog', 'planned']);
const BOARD_DONE_STATUSES = new Set(['done', 'dropped', 'canceled']);

export function boardItemToTicket(item: BoardItem): LoopTicket {
  const labels = Array.isArray(item.labels) ? item.labels.map(String) : [];
  const description = [
    typeof item.next_step === 'string' && item.next_step ? item.next_step : '',
    Array.isArray(item.scope) && item.scope.length > 0 ? `## Scope\n${item.scope.map((entry) => `- ${entry}`).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return {
    id: item.id,
    externalId: item.id,
    title: item.title,
    description,
    labels,
    priority: boardPriorityToNumber(item.priority),
    status: item.status ?? 'intake',
    updatedAt: typeof item.updated === 'string' ? item.updated : undefined,
  };
}

export function workItemToTicket(item: WorkItem): LoopTicket {
  return {
    id: item.id,
    externalId: item.externalId,
    title: item.title,
    description: item.description,
    labels: [...item.labels],
    priority: item.priority,
    status: item.status,
    updatedAt: item.updatedAt,
    url: item.url,
  };
}

export interface TicketCreateInput {
  title: string;
  description: string;
  labels: string[];
  priority?: number;
}

export interface TicketSource {
  readonly kind: 'local' | 'board';
  listReady(): Promise<LoopTicket[]>;
  /** Every open ticket (ready + in progress + in review), for dedupe checks. */
  listOpen(): Promise<LoopTicket[]>;
  create(input: TicketCreateInput): Promise<LoopTicket>;
  claim(id: string, detail: string): Promise<void>;
  comment(id: string, body: string): Promise<void>;
  markInReview(id: string, prUrl: string): Promise<void>;
  markDone(id: string, detail: string): Promise<void>;
  markNeedsHuman(id: string, detail: string): Promise<void>;
  release(id: string, detail: string): Promise<void>;
}

function priorityRank(priority: number | undefined): number {
  if (priority === undefined || priority === 0) return 5;
  return priority;
}

export function sortTickets(tickets: readonly LoopTicket[]): LoopTicket[] {
  return [...tickets].sort(
    (a, b) =>
      priorityRank(a.priority) - priorityRank(b.priority) ||
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') ||
      a.id.localeCompare(b.id),
  );
}

export interface LocalTicketSourceOptions {
  cwd: string;
  provider?: WorkItemProvider;
  now?: () => Date;
}

export function createLocalTicketSource(options: LocalTicketSourceOptions): TicketSource {
  const provider = options.provider ?? createLocalProvider({ cwd: options.cwd });

  async function addLabel(id: string, label: string): Promise<void> {
    const item = await provider.get(id);
    if (item.labels.some((entry) => entry.toLowerCase() === label.toLowerCase())) return;
    await provider.update(id, { labels: [...item.labels, label] });
  }

  return {
    kind: 'local',
    async listReady() {
      const items = await provider.list({ statuses: ['triage', 'backlog', 'planned'] });
      return sortTickets(items.map(workItemToTicket));
    },
    async listOpen() {
      const items = await provider.list({
        statuses: ['triage', 'backlog', 'planned', 'in_progress', 'in_review'],
      });
      return sortTickets(items.map(workItemToTicket));
    },
    async create(input) {
      const item = await provider.create({
        title: input.title,
        description: input.description,
        labels: input.labels,
        priority: input.priority,
        status: 'backlog',
      });
      return workItemToTicket(item);
    },
    async claim(id, detail) {
      await provider.update(id, { status: 'in_progress', comment: detail });
    },
    async comment(id, body) {
      await provider.comment(id, body);
    },
    async markInReview(id, prUrl) {
      await provider.update(id, { status: 'in_review', comment: `PR opened: ${prUrl}` });
    },
    async markDone(id, detail) {
      if (provider.close) await provider.close(id, { comment: detail });
      else await provider.update(id, { status: 'done', comment: detail });
    },
    async markNeedsHuman(id, detail) {
      await addLabel(id, DEFAULT_LABELS.needsHuman);
      await provider.update(id, { status: 'in_progress', comment: detail });
    },
    async release(id, detail) {
      await provider.update(id, { status: 'backlog', comment: detail });
    },
  };
}

export interface BoardTicketSourceOptions {
  path: string;
  now?: () => Date;
}

export function createBoardTicketSource(options: BoardTicketSourceOptions): TicketSource {
  const now = options.now ?? (() => new Date());
  const touch = async (id: string, patch: Partial<BoardItem>): Promise<void> => {
    await updateBoardItem(options.path, id, patch, now);
  };
  return {
    kind: 'board',
    async listReady() {
      const items = await readBoardJsonl(options.path);
      const ready = items.filter((item) => BOARD_READY_STATUSES.has((item.status ?? 'intake').toLowerCase()));
      return sortTickets(ready.map(boardItemToTicket));
    },
    async listOpen() {
      const items = await readBoardJsonl(options.path);
      const open = items.filter((item) => !BOARD_DONE_STATUSES.has((item.status ?? 'intake').toLowerCase()));
      return sortTickets(open.map(boardItemToTicket));
    },
    async create(input) {
      const items = await readBoardJsonl(options.path);
      let max = 0;
      for (const item of items) {
        const match = /^F-(\d+)$/.exec(item.id);
        if (match) max = Math.max(max, Number(match[1]));
      }
      const id = `F-${String(max + 1).padStart(3, '0')}`;
      const nowIso = now().toISOString();
      const priority = input.priority === 1 ? 'P0' : input.priority === 2 ? 'P1' : input.priority === 3 ? 'P2' : 'P1';
      const item: BoardItem = {
        id,
        title: input.title,
        source: 'ci',
        type: 'bug',
        priority,
        status: 'backlog',
        owner: 'dirgha-loop',
        thread: '',
        pr: '',
        report: '',
        created: nowIso,
        updated: nowIso,
        next_step: input.description.split('\n')[0] ?? input.title,
        blocked_on: '',
        labels: input.labels,
        scope: ['**'],
      };
      items.push(item);
      await writeBoardJsonl(options.path, items);
      return boardItemToTicket(item);
    },
    async claim(id, detail) {
      await touch(id, { status: 'building', owner: 'dirgha-loop', next_step: detail });
    },
    async comment(id, body) {
      const items = await readBoardJsonl(options.path);
      const item = items.find((entry) => entry.id === id);
      if (!item) return;
      const comments = Array.isArray(item.comments) ? [...(item.comments as unknown[])] : [];
      comments.push({ at: now().toISOString(), author: 'dirgha-loop', body });
      await touch(id, { comments });
    },
    async markInReview(id, prUrl) {
      await touch(id, { status: 'review', pr: prUrl, next_step: `PR open: ${prUrl}` });
    },
    async markDone(id, detail) {
      await touch(id, { status: 'done', next_step: detail });
    },
    async markNeedsHuman(id, detail) {
      await touch(id, { status: 'blocked', next_step: `needs-human: ${detail}` });
    },
    async release(id, detail) {
      await touch(id, { status: 'backlog', next_step: detail });
    },
  };
}

export function isBoardDoneStatus(status: string | undefined): boolean {
  return BOARD_DONE_STATUSES.has((status ?? '').toLowerCase());
}
