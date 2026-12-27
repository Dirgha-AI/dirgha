/**
 * work/local-provider.ts — offline work items in `.dirgha/work/items.json`.
 *
 * The local provider is the zero-dependency fallback: air-gapped teams, tests
 * and dry runs work with no tracker account. The file is plain JSON so it can
 * be reviewed, diffed and committed with the repository.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  WorkItemError,
  extractAcceptance,
  type WorkItem,
  type WorkItemCreateInput,
  type WorkItemListOptions,
  type WorkItemProvider,
  type WorkItemStatus,
  type WorkItemUpdateInput,
} from './types.js';

export const LOCAL_WORK_FILE = '.dirgha/work/items.json';

interface LocalWorkFile {
  version: 1;
  items: WorkItem[];
}

export interface LocalProviderOptions {
  cwd: string;
  /** Override the items file path (default `<cwd>/.dirgha/work/items.json`). */
  file?: string;
}

export function localWorkFilePath(cwd: string, file?: string): string {
  return file ? resolve(cwd, file) : join(resolve(cwd), LOCAL_WORK_FILE);
}

async function readFileOrEmpty(path: string): Promise<LocalWorkFile> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalWorkFile>;
    if (!parsed || !Array.isArray(parsed.items)) {
      throw new WorkItemError(`Local work file '${path}' is not a valid work file (missing items array).`);
    }
    return { version: 1, items: parsed.items as WorkItem[] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, items: [] };
    if (error instanceof WorkItemError) throw error;
    throw new WorkItemError(
      `Could not read local work file '${path}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function writeFileAtomic(path: string, data: LocalWorkFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

function nextLocalId(items: WorkItem[]): string {
  let max = 0;
  for (const item of items) {
    const match = /^local-(\d+)$/.exec(item.externalId);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `local-${max + 1}`;
}

export function createLocalProvider(options: LocalProviderOptions): WorkItemProvider {
  const path = localWorkFilePath(options.cwd, options.file);

  const load = () => readFileOrEmpty(path);

  async function updateItem(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
    const data = await load();
    const wanted = id.replace(/^local:/, '');
    const index = data.items.findIndex((entry) => entry.externalId === wanted || entry.id === id);
    if (index < 0) throw new WorkItemError(`Local work item '${id}' not found in ${path}.`);
    const current = data.items[index]!;
    const updated: WorkItem = {
      ...current,
      status: input.status ?? current.status,
      labels: input.labels ?? current.labels,
      assignee: input.assignee ?? current.assignee,
      updatedAt: new Date().toISOString(),
    };
    if (input.comment) {
      updated.comments = [
        ...(current.comments ?? []),
        { at: new Date().toISOString(), body: input.comment },
      ];
    }
    data.items[index] = updated;
    await writeFileAtomic(path, data);
    return updated;
  }

  return {
    source: 'local',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      const data = await load();
      let items = [...data.items];
      if (listOptions.status) items = items.filter((item) => item.status === listOptions.status);
      items.sort((a, b) => a.externalId.localeCompare(b.externalId, undefined, { numeric: true }));
      if (listOptions.limit !== undefined) items = items.slice(0, Math.max(0, listOptions.limit));
      return items;
    },

    async get(id: string): Promise<WorkItem> {
      const data = await load();
      const wanted = id.replace(/^local:/, '');
      const item = data.items.find((entry) => entry.externalId === wanted || entry.id === id);
      if (!item) throw new WorkItemError(`Local work item '${id}' not found in ${path}.`);
      return item;
    },

    async create(input: WorkItemCreateInput): Promise<WorkItem> {
      if (!input.title || input.title.trim() === '') {
        throw new WorkItemError('Work item title is required.');
      }
      const data = await load();
      const externalId = nextLocalId(data.items);
      const description = input.description ?? '';
      const item: WorkItem = {
        source: 'local',
        id: `local:${externalId}`,
        externalId,
        title: input.title.trim(),
        description,
        status: 'planned',
        priority: input.priority,
        team: input.team,
        project: input.project,
        labels: input.labels ?? [],
        repo: input.repo,
        acceptance: input.acceptance ?? extractAcceptance(description),
        updatedAt: new Date().toISOString(),
      };
      data.items.push(item);
      await writeFileAtomic(path, data);
      return item;
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      return updateItem(id, input);
    },

    async comment(id: string, body: string): Promise<void> {
      await updateItem(id, { comment: body });
    },
  };
}

/** Statuses accepted by the local provider (kept here so CLI help stays in sync). */
export const WORK_ITEM_STATUSES: readonly WorkItemStatus[] = [
  'triage',
  'backlog',
  'planned',
  'in_progress',
  'in_review',
  'done',
  'canceled',
];
