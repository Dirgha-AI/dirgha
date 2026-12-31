/**
 * work/local-provider.ts — the native, offline work tracker in `.dirgha/work/`.
 *
 * The local provider is the zero-dependency default: air-gapped teams, tests
 * and dry runs work with no tracker account. Everything is plain JSON so it
 * can be reviewed, diffed and committed with the repository:
 *
 *   items.json     work items (version 1, backward compatible)
 *   cycles.json    cycles / sprints
 *   projects.json  projects with lead, status and target date
 *   views.json     saved filters and sorts
 *   activity.jsonl append-only activity log
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, join, resolve } from 'node:path';
import {
  WorkItemError,
  extractAcceptance,
  type WorkActivityEntry,
  type WorkCycle,
  type WorkCycleCreateInput,
  type WorkCycleReport,
  type WorkCycleRollover,
  type WorkCycleRolloverInput,
  type WorkCycleScopeChange,
  type WorkItem,
  type WorkItemCreateInput,
  type WorkItemFilter,
  type WorkItemListOptions,
  type WorkItemProvider,
  type WorkItemSort,
  type WorkItemStatus,
  type WorkItemUpdateInput,
  type WorkProject,
  type WorkProjectCreateInput,
  type WorkProjectUpdateInput,
  type WorkRelation,
  type WorkRelationType,
  type WorkView,
} from './types.js';
import { queryWorkItems } from './query.js';
import { cycleProgress } from './board.js';

export const LOCAL_WORK_FILE = '.dirgha/work/items.json';
export const LOCAL_CYCLES_FILE = '.dirgha/work/cycles.json';
export const LOCAL_PROJECTS_FILE = '.dirgha/work/projects.json';
export const LOCAL_VIEWS_FILE = '.dirgha/work/views.json';
export const LOCAL_ACTIVITY_FILE = '.dirgha/work/activity.jsonl';

interface LocalWorkFile {
  version: 1;
  items: WorkItem[];
}

interface LocalCyclesFile {
  version: 1;
  cycles: WorkCycle[];
}

interface LocalProjectsFile {
  version: 1;
  projects: WorkProject[];
}

interface LocalViewsFile {
  version: 1;
  views: WorkView[];
}

export interface LocalProviderOptions {
  cwd: string;
  /** Override the items file path (default `<cwd>/.dirgha/work/items.json`). */
  file?: string;
  cyclesFile?: string;
  projectsFile?: string;
  viewsFile?: string;
  activityFile?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Actor recorded on comments and activity (default `DIRGHA_WORK_ACTOR`, `USER`, `dirgha`). */
  actor?: string;
}

export function localWorkFilePath(cwd: string, file?: string): string {
  return file ? resolve(cwd, file) : join(resolve(cwd), LOCAL_WORK_FILE);
}

function localFilePath(cwd: string, file: string | undefined, fallback: string): string {
  return file ? resolve(cwd, file) : join(resolve(cwd), fallback);
}

async function readJsonFile<T>(
  path: string,
  label: string,
  key: string,
  empty: () => T,
): Promise<T> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || !Array.isArray(parsed[key])) {
      throw new WorkItemError(`${label} '${path}' is not a valid work file (missing ${key} array).`);
    }
    return { version: 1, [key]: parsed[key] } as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty();
    if (error instanceof WorkItemError) throw error;
    throw new WorkItemError(
      `Could not read ${label.toLowerCase()} '${path}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function writeFileAtomic<T>(path: string, data: T): Promise<void> {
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

function nextNumberedId(prefix: string, ids: string[]): { id: string; number: number } {
  let max = 0;
  for (const id of ids) {
    const match = new RegExp(`^${prefix}-(\\d+)$`).exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  const number = max + 1;
  return { id: `${prefix}-${number}`, number };
}

function normalizeLocalId(id: string): string {
  return id.replace(/^local:/, '');
}

function canonicalLocalRef(id: string): string {
  const trimmed = id.trim();
  if (/^local:/.test(trimmed)) return trimmed;
  if (/^local-\d+$/.test(trimmed)) return `local:${trimmed}`;
  return trimmed;
}

function findItemIndex(items: WorkItem[], id: string): number {
  const wanted = normalizeLocalId(id);
  return items.findIndex(
    (entry) => entry.externalId === wanted || entry.id === id || entry.id === `local:${wanted}`,
  );
}

function sameRef(a: string, b: string): boolean {
  return normalizeLocalId(a) === normalizeLocalId(b);
}

function inverseRelation(type: WorkRelationType): WorkRelationType {
  return type === 'blocks' ? 'blocked_by' : type === 'blocked_by' ? 'blocks' : type;
}

const RELATION_TYPES: readonly WorkRelationType[] = ['blocks', 'blocked_by', 'related', 'duplicate'];

function assertRelationType(type: string): asserts type is WorkRelationType {
  if (!RELATION_TYPES.includes(type as WorkRelationType)) {
    throw new WorkItemError(`Unknown relation type '${type}'. Use ${RELATION_TYPES.join(', ')}.`);
  }
}

function assertPriority(priority: number | undefined): void {
  if (priority === undefined) return;
  if (!Number.isInteger(priority) || priority < 0 || priority > 4) {
    throw new WorkItemError(`Priority must be an integer from 0 (none) to 4 (low); got '${String(priority)}'.`);
  }
}

function assertEstimate(estimate: number | null | undefined): void {
  if (estimate === undefined || estimate === null) return;
  if (!Number.isInteger(estimate) || estimate < 0) {
    throw new WorkItemError(`Estimate must be a non-negative integer; got '${String(estimate)}'.`);
  }
}

function assertStatus(status: string): asserts status is WorkItemStatus {
  if (!WORK_ITEM_STATUSES.includes(status as WorkItemStatus)) {
    throw new WorkItemError(`Unknown status '${status}'. Use ${WORK_ITEM_STATUSES.join(', ')}.`);
  }
}

function assertDate(name: string, value: string | undefined): asserts value is string {
  if (value === undefined) return;
  if (Number.isNaN(Date.parse(value))) {
    throw new WorkItemError(`--${name} must be an ISO date (got '${value}').`);
  }
}

function computeCycleStatus(cycle: WorkCycle, nowMs: number): WorkCycle['status'] {
  if (cycle.completedAt) return 'completed';
  const start = cycle.startDate ? Date.parse(cycle.startDate) : Number.NaN;
  const end = cycle.endDate ? Date.parse(cycle.endDate) : Number.NaN;
  if (!Number.isNaN(end) && nowMs > end) return 'completed';
  if (!Number.isNaN(start) && nowMs < start) return 'upcoming';
  return 'active';
}

function addRelationPair(items: WorkItem[], fromIndex: number, type: WorkRelationType, toIndex: number): void {
  const from = items[fromIndex]!;
  const to = items[toIndex]!;
  const forward: WorkRelation = { type, item: to.id };
  const backward: WorkRelation = { type: inverseRelation(type), item: from.id };
  const fromRelations = from.relations ?? [];
  if (!fromRelations.some((entry) => entry.type === forward.type && sameRef(entry.item, forward.item))) {
    from.relations = [...fromRelations, forward];
  }
  const toRelations = to.relations ?? [];
  if (!toRelations.some((entry) => entry.type === backward.type && sameRef(entry.item, backward.item))) {
    to.relations = [...toRelations, backward];
  }
}

function removeRelationPair(items: WorkItem[], fromIndex: number, type: WorkRelationType, toIndex: number): void {
  const from = items[fromIndex]!;
  const to = items[toIndex]!;
  const inverse = inverseRelation(type);
  from.relations = (from.relations ?? []).filter(
    (entry) => !(entry.type === type && sameRef(entry.item, to.id)),
  );
  to.relations = (to.relations ?? []).filter(
    (entry) => !(entry.type === inverse && sameRef(entry.item, from.id)),
  );
  if (from.relations.length === 0) delete from.relations;
  if (to.relations.length === 0) delete to.relations;
}

function wouldCreateParentCycle(items: WorkItem[], itemIndex: number, parentIndex: number): boolean {
  let cursor: number | undefined = parentIndex;
  const seen = new Set<number>();
  while (cursor !== undefined) {
    if (cursor === itemIndex) return true;
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    const parentRef = items[cursor]?.parent;
    if (!parentRef) return false;
    const next = findItemIndex(items, parentRef);
    cursor = next >= 0 ? next : undefined;
  }
  return false;
}

const localMutationQueues = new Map<string, Promise<void>>();
const localMutationContext = new AsyncLocalStorage<string>();

/** Serialize mutations for a local work file, including nested provider calls.
 * Other processes sharing this directory must coordinate at the filesystem level.
 */
function serializeLocalMutation<T>(path: string, operation: () => Promise<T>): Promise<T> {
  if (localMutationContext.getStore() === path) return operation();
  const previous = localMutationQueues.get(path) ?? Promise.resolve();
  const result = previous.then(() => localMutationContext.run(path, operation));
  const settled = result.then(() => undefined, () => undefined);
  localMutationQueues.set(path, settled);
  void settled.then(() => {
    if (localMutationQueues.get(path) === settled) localMutationQueues.delete(path);
  });
  return result;
}

export function createLocalProvider(options: LocalProviderOptions): WorkItemProvider {
  const path = localWorkFilePath(options.cwd, options.file);
  const cyclesPath = localFilePath(options.cwd, options.cyclesFile, LOCAL_CYCLES_FILE);
  const projectsPath = localFilePath(options.cwd, options.projectsFile, LOCAL_PROJECTS_FILE);
  const viewsPath = localFilePath(options.cwd, options.viewsFile, LOCAL_VIEWS_FILE);
  const activityPath = localFilePath(options.cwd, options.activityFile, LOCAL_ACTIVITY_FILE);
  const now = () => (options.now ? options.now() : new Date());
  const actor = options.actor ?? process.env.DIRGHA_WORK_ACTOR ?? process.env.USER ?? 'dirgha';

  const loadItems = () => readJsonFile<LocalWorkFile>(path, 'Local work file', 'items', () => ({ version: 1, items: [] }));
  const loadCycles = () =>
    readJsonFile<LocalCyclesFile>(cyclesPath, 'Local cycles file', 'cycles', () => ({ version: 1, cycles: [] }));
  const loadProjects = () =>
    readJsonFile<LocalProjectsFile>(projectsPath, 'Local projects file', 'projects', () => ({ version: 1, projects: [] }));
  const loadViews = () =>
    readJsonFile<LocalViewsFile>(viewsPath, 'Local views file', 'views', () => ({ version: 1, views: [] }));

  async function appendActivity(entry: Omit<WorkActivityEntry, 'at' | 'actor'> & { actor?: string }): Promise<void> {
    await mkdir(dirname(activityPath), { recursive: true });
    const record: WorkActivityEntry = {
      at: now().toISOString(),
      actor: entry.actor ?? actor,
      ...entry,
    };
    await appendFile(activityPath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async function resolveCycleId(value: string): Promise<string> {
    const data = await loadCycles();
    const wanted = value.trim().toLowerCase();
    const found = data.cycles.find(
      (cycle) => cycle.id.toLowerCase() === wanted || cycle.name.toLowerCase() === wanted,
    );
    if (!found) throw new WorkItemError(`Cycle '${value}' not found in ${cyclesPath}.`);
    return found.id;
  }

  async function resolveProjectName(value: string): Promise<string> {
    const trimmed = value.trim();
    if (!trimmed) return '';
    const data = await loadProjects();
    const wanted = trimmed.toLowerCase();
    const found = data.projects.find(
      (project) => project.id.toLowerCase() === wanted || project.name.toLowerCase() === wanted,
    );
    return found ? found.name : trimmed;
  }

  async function updateItem(
    id: string,
    input: WorkItemUpdateInput,
    rolloverFrom?: string,
    compensationFrom?: string,
  ): Promise<WorkItem> {
    const data = await loadItems();
    const index = findItemIndex(data.items, id);
    if (index < 0) throw new WorkItemError(`Local work item '${id}' not found in ${path}.`);
    const current = data.items[index]!;
    if (rolloverFrom !== undefined) {
      if (current.cycle !== rolloverFrom) {
        throw new WorkItemError(`Cycle rollover aborted: '${current.externalId}' no longer belongs to '${rolloverFrom}'.`);
      }
      if (current.status === 'done' || current.status === 'canceled') {
        throw new WorkItemError(`Cycle rollover aborted: '${current.externalId}' is already ${current.status}.`);
      }
    }
    const timestamp = now().toISOString();
    const updated: WorkItem = { ...current, updatedAt: timestamp };
    const activity: Array<{ type: string; detail?: string; data?: Record<string, unknown> }> = [];

    if (input.title !== undefined) {
      if (!input.title.trim()) throw new WorkItemError('Work item title is required.');
      if (input.title.trim() !== current.title) {
        updated.title = input.title.trim();
        activity.push({ type: 'updated', detail: 'title' });
      }
    }
    if (input.description !== undefined && input.description !== current.description) {
      updated.description = input.description;
      updated.acceptance = extractAcceptance(input.description);
      activity.push({ type: 'updated', detail: 'description' });
    }
    if (input.status !== undefined) {
      assertStatus(input.status);
      if (input.status !== current.status) {
        updated.status = input.status;
        activity.push({
          type: 'status_changed',
          detail: `${current.status} -> ${input.status}`,
          data: { previousStatus: current.status, status: input.status, cycle: current.cycle },
        });
        if (input.status === 'done' || input.status === 'canceled') {
          assertDate('completed-at', input.completedAt);
          updated.completedAt = input.completedAt ?? timestamp;
        } else {
          delete updated.completedAt;
        }
      }
    }
    if (input.priority !== undefined) {
      assertPriority(input.priority);
      if (input.priority !== current.priority) {
        updated.priority = input.priority;
        activity.push({ type: 'priority_changed', detail: `${current.priority ?? 0} -> ${input.priority}` });
      }
    }
    if (input.assignee !== undefined) {
      const assignee = input.assignee.trim() || undefined;
      if (assignee !== current.assignee) {
        updated.assignee = assignee;
        activity.push({ type: 'assigned', detail: assignee ?? 'unassigned' });
      }
    }
    if (input.labels !== undefined) {
      const labels = input.labels.map((label) => label.trim()).filter(Boolean);
      if (JSON.stringify(labels) !== JSON.stringify(current.labels)) {
        updated.labels = labels;
        activity.push({ type: 'labels_changed', detail: labels.join(', ') });
      }
    }
    if (input.project !== undefined) {
      const resolved = await resolveProjectName(input.project);
      const project = resolved || undefined;
      if (project !== current.project) {
        updated.project = project;
        activity.push({ type: 'project_changed', detail: project ?? 'none' });
      }
    }
    if (input.team !== undefined) {
      const team = input.team.trim() || undefined;
      if (team !== current.team) {
        updated.team = team;
        activity.push({ type: 'updated', detail: 'team' });
      }
    }
    if (input.repo !== undefined) {
      const repo = input.repo.trim() || undefined;
      if (repo !== current.repo) {
        updated.repo = repo;
        activity.push({ type: 'updated', detail: 'repo' });
      }
    }
    if (input.estimate !== undefined) {
      assertEstimate(input.estimate);
      const estimate = input.estimate === null ? undefined : input.estimate;
      if (estimate !== current.estimate) {
        if (estimate === undefined) delete updated.estimate;
        else updated.estimate = estimate;
        activity.push({ type: 'estimate_changed', detail: estimate === undefined ? 'none' : String(estimate) });
      }
    }
    if (input.previewUrl !== undefined) {
      const previewUrl = input.previewUrl.trim() || undefined;
      if (previewUrl !== current.previewUrl) {
        if (previewUrl === undefined) delete updated.previewUrl;
        else updated.previewUrl = previewUrl;
        activity.push({ type: 'updated', detail: 'preview_url' });
      }
    }
    if (input.linkedPrs !== undefined) {
      const linkedPrs = [...new Set(input.linkedPrs.filter((n) => Number.isInteger(n) && n > 0))].sort(
        (a, b) => a - b,
      );
      if (JSON.stringify(linkedPrs) !== JSON.stringify(current.linkedPrs ?? [])) {
        if (linkedPrs.length === 0) delete updated.linkedPrs;
        else updated.linkedPrs = linkedPrs;
        activity.push({
          type: 'updated',
          detail: `linked_prs: ${linkedPrs.map((n) => `#${n}`).join(', ')}`,
        });
      }
    }
    if (input.cycle !== undefined) {
      if (input.cycle === null || input.cycle.trim() === '') {
        if (current.cycle !== undefined) {
          delete updated.cycle;
          if (current.cycle !== undefined) {
            activity.push({ type: 'cycle_changed', detail: 'none', data: { previousCycle: current.cycle, cycle: null } });
          }
        }
      } else {
        const cycleId = await resolveCycleId(input.cycle);
        if (cycleId !== current.cycle) {
          updated.cycle = cycleId;
          activity.push({
            type: 'cycle_changed',
            detail: cycleId,
            data: {
              previousCycle: current.cycle,
              cycle: cycleId,
              ...(compensationFrom !== undefined ? { rolloverPreviousCycle: compensationFrom } : {}),
            },
          });
        }
      }
    }
    // Scope changes and completion may be committed together; attribute status to the final scope.
    for (const entry of activity) {
      if (entry.type === 'status_changed') entry.data = { ...entry.data, cycle: updated.cycle };
    }
    if (input.parent !== undefined) {
      if (input.parent === null || input.parent.trim() === '') {
        if (current.parent !== undefined) {
          delete updated.parent;
          activity.push({ type: 'parent_changed', detail: 'none' });
        }
      } else {
        const parentIndex = findItemIndex(data.items, input.parent);
        if (parentIndex < 0) throw new WorkItemError(`Parent work item '${input.parent}' not found in ${path}.`);
        if (parentIndex === index) throw new WorkItemError('A work item cannot be its own parent.');
        if (wouldCreateParentCycle(data.items, index, parentIndex)) {
          throw new WorkItemError(`Setting parent '${input.parent}' would create a parent cycle.`);
        }
        const parentId = data.items[parentIndex]!.id;
        if (parentId !== current.parent) {
          updated.parent = parentId;
          activity.push({ type: 'parent_changed', detail: parentId });
        }
      }
    }

    const relationOps: Array<{ add: boolean; relation: WorkRelation }> = [];
    if (input.relations !== undefined) {
      const wanted = input.relations.map((relation) => {
        assertRelationType(relation.type);
        return { type: relation.type, item: canonicalLocalRef(relation.item) };
      });
      for (const existing of current.relations ?? []) {
        if (!wanted.some((entry) => entry.type === existing.type && sameRef(entry.item, existing.item))) {
          relationOps.push({ add: false, relation: existing });
        }
      }
      for (const entry of wanted) {
        if (!(current.relations ?? []).some((existing) => existing.type === entry.type && sameRef(existing.item, entry.item))) {
          relationOps.push({ add: true, relation: entry });
        }
      }
    }
    for (const relation of input.addRelations ?? []) {
      assertRelationType(relation.type);
      relationOps.push({ add: true, relation: { type: relation.type, item: canonicalLocalRef(relation.item) } });
    }
    for (const relation of input.removeRelations ?? []) {
      assertRelationType(relation.type);
      relationOps.push({ add: false, relation: { type: relation.type, item: canonicalLocalRef(relation.item) } });
    }
    data.items[index] = updated;
    for (const op of relationOps) {
      const otherIndex = findItemIndex(data.items, op.relation.item);
      if (otherIndex < 0) {
        throw new WorkItemError(`Related work item '${op.relation.item}' not found in ${path}.`);
      }
      if (otherIndex === index) throw new WorkItemError('A work item cannot relate to itself.');
      if (op.add) {
        addRelationPair(data.items, index, op.relation.type, otherIndex);
        activity.push({
          type: 'relation_added',
          detail: `${op.relation.type} ${data.items[otherIndex]!.id}`,
        });
      } else {
        removeRelationPair(data.items, index, op.relation.type, otherIndex);
        activity.push({
          type: 'relation_removed',
          detail: `${op.relation.type} ${data.items[otherIndex]!.id}`,
        });
      }
    }

    if (input.comment) {
      updated.comments = [
        ...(current.comments ?? []),
        { at: timestamp, author: actor, body: input.comment },
      ];
      activity.push({ type: 'commented', detail: input.comment });
    }

    data.items[index] = updated;
    await writeFileAtomic(path, data);
    for (const entry of activity) {
      if (entry.data && ['cycle_changed', 'status_changed'].includes(entry.type)) {
        entry.data = { ...entry.data, cycle: updated.cycle };
      }
      if (rolloverFrom !== undefined && entry.type === 'cycle_changed') entry.type = 'cycle_rolled_over';
      if (entry.type === 'cycle_rolled_over' || entry.type === 'status_changed') {
        entry.data = {
          ...(entry.data ?? {}),
          identifier: current.externalId,
          title: current.title,
          ...(current.estimate !== undefined ? { estimate: current.estimate } : {}),
        };
      }
      await appendActivity({ item: updated.id, ...entry });
    }
    return updated;
  }

  const provider: WorkItemProvider = {
    source: 'local',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      const data = await loadItems();
      let cycle = listOptions.cycle;
      if (cycle !== undefined && cycle.trim() !== '') {
        const cycles = await loadCycles();
        const wanted = cycle.trim().toLowerCase();
        const found = cycles.cycles.find(
          (entry) => entry.id.toLowerCase() === wanted || entry.name.toLowerCase() === wanted,
        );
        if (found) cycle = found.id;
      }
      let project = listOptions.project;
      if (project !== undefined && project.trim() !== '') {
        const resolved = await resolveProjectName(project);
        if (resolved) project = resolved;
      }
      return queryWorkItems(data.items, { ...listOptions, cycle, project });
    },

    async get(id: string): Promise<WorkItem> {
      const data = await loadItems();
      const index = findItemIndex(data.items, id);
      if (index < 0) throw new WorkItemError(`Local work item '${id}' not found in ${path}.`);
      return data.items[index]!;
    },

    async create(input: WorkItemCreateInput): Promise<WorkItem> {
      if (!input.title || input.title.trim() === '') {
        throw new WorkItemError('Work item title is required.');
      }
      assertPriority(input.priority);
      assertEstimate(input.estimate);
      const status = input.status ?? 'planned';
      assertStatus(status);
      const data = await loadItems();
      const externalId = nextLocalId(data.items);
      const id = `local:${externalId}`;
      const timestamp = now().toISOString();
      let parent: string | undefined;
      if (input.parent !== undefined && input.parent.trim() !== '') {
        const parentIndex = findItemIndex(data.items, input.parent);
        if (parentIndex < 0) throw new WorkItemError(`Parent work item '${input.parent}' not found in ${path}.`);
        parent = data.items[parentIndex]!.id;
      }
      let cycle: string | undefined;
      if (input.cycle !== undefined && input.cycle.trim() !== '') {
        cycle = await resolveCycleId(input.cycle);
      }
      const project =
        input.project !== undefined ? (await resolveProjectName(input.project)) || undefined : undefined;
      const description = input.description ?? '';
      const item: WorkItem = {
        source: 'local',
        id,
        externalId,
        title: input.title.trim(),
        description,
        status,
        priority: input.priority,
        team: input.team,
        project,
        assignee: input.assignee,
        cycle,
        parent,
        estimate: input.estimate,
        labels: input.labels ?? [],
        repo: input.repo,
        acceptance: input.acceptance ?? extractAcceptance(description),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      if (status === 'done' || status === 'canceled') item.completedAt = timestamp;
      data.items.push(item);
      await writeFileAtomic(path, data);
      await appendActivity({ item: item.id, type: 'created', detail: item.title, ...(cycle ? { data: { cycle } } : {}) });
      return item;
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      return updateItem(id, input);
    },

    async comment(id: string, body: string): Promise<void> {
      if (!body.trim()) throw new WorkItemError('Comment body is required.');
      await updateItem(id, { comment: body });
    },

    async relate(id: string, type: WorkRelationType, other: string): Promise<WorkItem> {
      assertRelationType(type);
      const data = await loadItems();
      const index = findItemIndex(data.items, id);
      if (index < 0) throw new WorkItemError(`Local work item '${id}' not found in ${path}.`);
      const otherIndex = findItemIndex(data.items, other);
      if (otherIndex < 0) throw new WorkItemError(`Related work item '${other}' not found in ${path}.`);
      if (index === otherIndex) throw new WorkItemError('A work item cannot relate to itself.');
      addRelationPair(data.items, index, type, otherIndex);
      data.items[index]!.updatedAt = now().toISOString();
      await writeFileAtomic(path, data);
      await appendActivity({
        item: data.items[index]!.id,
        type: 'relation_added',
        detail: `${type} ${data.items[otherIndex]!.id}`,
      });
      await appendActivity({
        item: data.items[otherIndex]!.id,
        type: 'relation_added',
        detail: `${inverseRelation(type)} ${data.items[index]!.id}`,
      });
      return data.items[index]!;
    },

    async unrelate(id: string, type: WorkRelationType, other: string): Promise<WorkItem> {
      assertRelationType(type);
      const data = await loadItems();
      const index = findItemIndex(data.items, id);
      if (index < 0) throw new WorkItemError(`Local work item '${id}' not found in ${path}.`);
      const otherIndex = findItemIndex(data.items, other);
      if (otherIndex < 0) throw new WorkItemError(`Related work item '${other}' not found in ${path}.`);
      removeRelationPair(data.items, index, type, otherIndex);
      data.items[index]!.updatedAt = now().toISOString();
      await writeFileAtomic(path, data);
      await appendActivity({
        item: data.items[index]!.id,
        type: 'relation_removed',
        detail: `${type} ${data.items[otherIndex]!.id}`,
      });
      await appendActivity({
        item: data.items[otherIndex]!.id,
        type: 'relation_removed',
        detail: `${inverseRelation(type)} ${data.items[index]!.id}`,
      });
      return data.items[index]!;
    },

    async close(id: string, closeOptions: { comment?: string } = {}): Promise<WorkItem> {
      const updated = await updateItem(id, { status: 'done', comment: closeOptions.comment });
      await appendActivity({ item: updated.id, type: 'closed', detail: updated.title });
      return updated;
    },

    async listActivity(activityOptions: { item?: string; limit?: number } = {}): Promise<WorkActivityEntry[]> {
      let raw = '';
      try {
        raw = await readFile(activityPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw new WorkItemError(
          `Could not read local activity file '${activityPath}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const entries: WorkActivityEntry[] = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as WorkActivityEntry;
          if (parsed && typeof parsed.item === 'string' && typeof parsed.type === 'string') entries.push(parsed);
        } catch {
          // Skip a torn line from an interrupted append rather than bricking the log.
        }
      }
      let filtered = entries.reverse();
      if (activityOptions.item !== undefined) {
        const wanted = activityOptions.item;
        filtered = filtered.filter((entry) => sameRef(entry.item, wanted));
      }
      if (activityOptions.limit !== undefined) filtered = filtered.slice(0, Math.max(0, activityOptions.limit));
      return filtered;
    },

    async listCycles(): Promise<WorkCycle[]> {
      const data = await loadCycles();
      const nowMs = now().getTime();
      return data.cycles
        .map((cycle) => ({ ...cycle, status: computeCycleStatus(cycle, nowMs) }))
        .sort((a, b) => a.number - b.number);
    },

    async getCycle(idOrName: string): Promise<WorkCycle> {
      const cycles = await provider.listCycles!();
      const wanted = idOrName.trim().toLowerCase();
      if (wanted === 'current') {
        const active = cycles
          .filter((cycle) => cycle.status === 'active')
          .sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? '') || b.number - a.number);
        if (active.length === 0) throw new WorkItemError(`No active cycle in ${cyclesPath}.`);
        return active[0]!;
      }
      const found = cycles.find(
        (cycle) => cycle.id.toLowerCase() === wanted || cycle.name.toLowerCase() === wanted,
      );
      if (!found) throw new WorkItemError(`Cycle '${idOrName}' not found in ${cyclesPath}.`);
      return found;
    },

    async createCycle(input: WorkCycleCreateInput): Promise<WorkCycle> {
      assertDate('start', input.startDate);
      assertDate('end', input.endDate);
      if (input.startDate && input.endDate && Date.parse(input.endDate) < Date.parse(input.startDate)) {
        throw new WorkItemError('Cycle end date must not be before its start date.');
      }
      const data = await loadCycles();
      const { id, number } = nextNumberedId('cycle', data.cycles.map((cycle) => cycle.id));
      const timestamp = now().toISOString();
      const cycle: WorkCycle = {
        id,
        number,
        name: input.name?.trim() || `Cycle ${number}`,
        startDate: input.startDate,
        endDate: input.endDate,
        status: 'active',
        createdAt: timestamp,
      };
      cycle.status = computeCycleStatus(cycle, now().getTime());
      data.cycles.push(cycle);
      await writeFileAtomic(cyclesPath, data);
      return cycle;
    },

    async closeCycle(idOrName: string): Promise<WorkCycle> {
      const data = await loadCycles();
      const wanted = idOrName.trim().toLowerCase();
      const index = data.cycles.findIndex(
        (cycle) => cycle.id.toLowerCase() === wanted || cycle.name.toLowerCase() === wanted,
      );
      if (index < 0) throw new WorkItemError(`Cycle '${idOrName}' not found in ${cyclesPath}.`);
      const closed: WorkCycle = {
        ...data.cycles[index]!,
        status: 'completed',
        completedAt: now().toISOString(),
      };
      data.cycles[index] = closed;
      await writeFileAtomic(cyclesPath, data);
      return closed;
    },

    async getCycleReport(idOrName: string): Promise<WorkCycleReport> {
      const [cycle, data, activities] = await Promise.all([provider.getCycle!(idOrName), loadItems(), provider.listActivity!()]);
      const items = data.items.filter((item) => item.cycle === cycle.id);
      const changes: WorkCycleScopeChange[] = [];
      for (const event of activities.filter((event) => ['created', 'cycle_changed', 'cycle_rolled_over', 'status_changed'].includes(event.type))) {
        const item = data.items.find((entry) => entry.id === event.item);
        if (!item) continue;
        const base = {
          id: `${event.at}:${item.id}:${event.type}:${event.detail ?? ''}`,
          at: event.at,
          item: item.id,
          identifier: typeof event.data?.identifier === 'string' ? event.data.identifier : item.externalId,
          title: typeof event.data?.title === 'string' ? event.data.title : item.title,
          estimate: typeof event.data?.estimate === 'number' ? event.data.estimate : item.estimate,
        };
        if (event.type === 'created' && event.data?.cycle === cycle.id) {
          changes.push({ ...base, kind: 'added', toCycle: cycle.id });
        }
        if (event.type === 'status_changed' && event.data?.cycle === cycle.id) {
          const previousTerminal = event.data.previousStatus === 'done' || event.data.previousStatus === 'canceled';
          const terminal = event.data.status === 'done' || event.data.status === 'canceled';
          if (previousTerminal !== terminal) changes.push({ ...base, kind: terminal ? 'completed' : 'reopened' });
        }
        const fromCycle = typeof event.data?.previousCycle === 'string' ? event.data.previousCycle : undefined;
        const toCycle = typeof event.data?.cycle === 'string' ? event.data.cycle : event.detail === 'none' ? undefined : event.detail;
        const movement = { ...base, fromCycle, toCycle };
        const rolledFrom = event.data?.rolloverPreviousCycle;
        if (typeof rolledFrom === 'string') {
          if (rolledFrom === cycle.id) changes.push({ ...movement, id: `${base.id}:rollover`, kind: 'rolled-over', fromCycle: rolledFrom });
          continue;
        }
        if (event.type === 'cycle_rolled_over' && (fromCycle === cycle.id || toCycle === cycle.id)) {
          changes.push({ ...movement, kind: fromCycle === cycle.id ? 'rolled-over' : 'added' });
        } else if (event.type === 'cycle_changed') {
          if (fromCycle === cycle.id) changes.push({ ...movement, kind: 'removed' });
          if (toCycle === cycle.id) changes.push({ ...movement, kind: 'added' });
        }
      }
      return { cycle, items, progress: cycleProgress(items), scopeChanges: changes.sort((a, b) => a.at.localeCompare(b.at)) };
    },

    async rolloverCycle(idOrName: string, input: WorkCycleRolloverInput = {}): Promise<WorkCycleRollover> {
      const source = await provider.getCycle!(idOrName);
      if (source.completedAt) throw new WorkItemError(`Cycle '${source.id}' is already explicitly closed.`);
      const items = await provider.list({ cycle: source.id });
      const carriedOver = items.filter((item) => item.status !== 'done' && item.status !== 'canceled');
      const retained = items.filter((item) => item.status === 'done' || item.status === 'canceled');
      const dryRun = input.dryRun !== false;
      assertDate('source start', source.startDate);
      assertDate('source end', source.endDate);
      const duration = source.startDate && source.endDate
        ? Math.max(Date.parse(source.endDate) - Date.parse(source.startDate), 0)
        : 14 * 24 * 60 * 60 * 1000;
      const startDate = input.startDate ?? source.endDate ?? now().toISOString();
      assertDate('start', startDate);
      const proposedTarget: NonNullable<WorkCycleRollover['proposedTarget']> = {
        name: input.name?.trim() || `${source.name} (next)`,
        startDate,
        endDate: input.endDate ?? new Date(Date.parse(startDate) + duration).toISOString(),
      };
      assertDate('start', proposedTarget.startDate);
      assertDate('end', proposedTarget.endDate);
      if (Date.parse(proposedTarget.endDate) < Date.parse(proposedTarget.startDate)) {
        throw new WorkItemError('Cycle end date must not be before its start date.');
      }
      const target = input.into ? await provider.getCycle!(input.into) : undefined;
      if (target?.id === source.id) throw new WorkItemError('Rollover target must differ from the source cycle.');
      if (target?.completedAt) throw new WorkItemError(`Rollover target '${target.id}' is already explicitly closed.`);
      if (dryRun) return { source, target, proposedTarget: target ? undefined : proposedTarget, carriedOver, retained, closesSource: true, applied: false };
      const destination = target ?? await provider.createCycle!(proposedTarget);
      const moved: WorkItem[] = [];
      try {
        for (const item of carriedOver) {
          moved.push(await updateItem(item.externalId, { cycle: destination.id }, source.id));
        }
        const closed = await provider.closeCycle!(source.id);
        return { source: closed, target: destination, carriedOver: moved, retained, closesSource: true, applied: true };
      } catch (error) {
        const failures: string[] = [];
        for (const item of moved.reverse()) {
          try {
            const current = await provider.get(item.id);
            if (current.cycle === destination.id && (current.status === 'done' || current.status === 'canceled')) {
              failures.push(`${item.externalId}: item became ${current.status} during recovery`);
            } else if (current.cycle === destination.id) {
              // Keep the original move's identity separate from this compensating reversal.
              await updateItem(item.externalId, { cycle: source.id }, undefined, destination.id);
            }
          } catch (rollbackError) {
            failures.push(`${item.externalId}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
          }
        }
        if (failures.length === 0 && !target) {
          const cycles = await loadCycles();
          cycles.cycles = cycles.cycles.filter((entry) => entry.id !== destination.id);
          await writeFileAtomic(cyclesPath, cycles);
        }
        const cause = error instanceof Error ? error.message : String(error);
        const recovery = failures.length > 0 ? ` Some items still require recovery: ${failures.join('; ')}` : ' Moved items were restored; see activity for the reversal.';
        throw new WorkItemError(`Cycle rollover failed: ${cause}.${recovery}`);
      }
    },

    async listProjects(): Promise<WorkProject[]> {
      const data = await loadProjects();
      return [...data.projects].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    },

    async getProject(idOrName: string): Promise<WorkProject> {
      const data = await loadProjects();
      const wanted = idOrName.trim().toLowerCase();
      const found = data.projects.find(
        (project) => project.id.toLowerCase() === wanted || project.name.toLowerCase() === wanted,
      );
      if (!found) throw new WorkItemError(`Project '${idOrName}' not found in ${projectsPath}.`);
      return found;
    },

    async createProject(input: WorkProjectCreateInput): Promise<WorkProject> {
      if (!input.name || !input.name.trim()) throw new WorkItemError('Project name is required.');
      const status = input.status ?? 'planned';
      if (!PROJECT_STATUSES.includes(status)) {
        throw new WorkItemError(`Unknown project status '${status}'. Use ${PROJECT_STATUSES.join(', ')}.`);
      }
      assertDate('target', input.targetDate);
      const data = await loadProjects();
      const { id } = nextNumberedId('project', data.projects.map((project) => project.id));
      const timestamp = now().toISOString();
      const project: WorkProject = {
        id,
        name: input.name.trim(),
        description: input.description,
        lead: input.lead,
        status,
        targetDate: input.targetDate,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      data.projects.push(project);
      await writeFileAtomic(projectsPath, data);
      return project;
    },

    async updateProject(idOrName: string, input: WorkProjectUpdateInput): Promise<WorkProject> {
      const data = await loadProjects();
      const wanted = idOrName.trim().toLowerCase();
      const index = data.projects.findIndex(
        (project) => project.id.toLowerCase() === wanted || project.name.toLowerCase() === wanted,
      );
      if (index < 0) throw new WorkItemError(`Project '${idOrName}' not found in ${projectsPath}.`);
      const current = data.projects[index]!;
      if (input.status !== undefined && !PROJECT_STATUSES.includes(input.status)) {
        throw new WorkItemError(`Unknown project status '${input.status}'. Use ${PROJECT_STATUSES.join(', ')}.`);
      }
      assertDate('target', input.targetDate);
      const updated: WorkProject = {
        ...current,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.lead !== undefined ? { lead: input.lead } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.targetDate !== undefined ? { targetDate: input.targetDate } : {}),
        updatedAt: now().toISOString(),
      };
      if (!updated.name) throw new WorkItemError('Project name is required.');
      const oldName = current.name;
      data.projects[index] = updated;
      await writeFileAtomic(projectsPath, data);
      if (updated.name !== oldName) {
        const itemsData = await loadItems();
        let changed = false;
        for (const item of itemsData.items) {
          if ((item.project ?? '').trim().toLowerCase() === oldName.trim().toLowerCase()) {
            item.project = updated.name;
            item.updatedAt = now().toISOString();
            changed = true;
            await appendActivity({ item: item.id, type: 'project_changed', detail: updated.name });
          }
        }
        if (changed) await writeFileAtomic(path, itemsData);
      }
      return updated;
    },

    async listViews(): Promise<WorkView[]> {
      const data = await loadViews();
      return [...data.views].sort((a, b) => a.name.localeCompare(b.name));
    },

    async getView(name: string): Promise<WorkView> {
      const data = await loadViews();
      const wanted = name.trim().toLowerCase();
      const found = data.views.find((view) => view.name.toLowerCase() === wanted);
      if (!found) throw new WorkItemError(`View '${name}' not found in ${viewsPath}.`);
      return found;
    },

    async saveView(input: { name: string; filter: WorkItemFilter; sort?: WorkItemSort }): Promise<WorkView> {
      if (!input.name || !input.name.trim()) throw new WorkItemError('View name is required.');
      const data = await loadViews();
      const wanted = input.name.trim().toLowerCase();
      const index = data.views.findIndex((view) => view.name.toLowerCase() === wanted);
      const timestamp = now().toISOString();
      const view: WorkView = {
        name: input.name.trim(),
        filter: input.filter,
        ...(input.sort ? { sort: input.sort } : {}),
        createdAt: index >= 0 ? data.views[index]!.createdAt : timestamp,
        updatedAt: timestamp,
      };
      if (index >= 0) data.views[index] = view;
      else data.views.push(view);
      await writeFileAtomic(viewsPath, data);
      return view;
    },

    async deleteView(name: string): Promise<void> {
      const data = await loadViews();
      const wanted = name.trim().toLowerCase();
      const index = data.views.findIndex((view) => view.name.toLowerCase() === wanted);
      if (index < 0) throw new WorkItemError(`View '${name}' not found in ${viewsPath}.`);
      data.views.splice(index, 1);
      await writeFileAtomic(viewsPath, data);
    },

    async runView(name: string, runOptions: { limit?: number } = {}): Promise<WorkItem[]> {
      const view = await provider.getView!(name);
      return provider.list({
        ...view.filter,
        ...(view.sort ? { sort: view.sort.field, order: view.sort.order } : {}),
        ...(runOptions.limit !== undefined ? { limit: runOptions.limit } : {}),
      });
    },
  };

  const mutex = <T>(operation: () => Promise<T>) => serializeLocalMutation(path, operation);
  return {
    ...provider,
    create: (input) => mutex(() => provider.create(input)),
    update: (id, input) => mutex(() => provider.update(id, input)),
    comment: (id, body) => mutex(() => provider.comment(id, body)),
    relate: (id, type, other) => mutex(() => provider.relate!(id, type, other)),
    unrelate: (id, type, other) => mutex(() => provider.unrelate!(id, type, other)),
    close: (id, closeOptions) => mutex(() => provider.close!(id, closeOptions)),
    createCycle: (input) => mutex(() => provider.createCycle!(input)),
    closeCycle: (idOrName) => mutex(() => provider.closeCycle!(idOrName)),
    rolloverCycle: (idOrName, input) => mutex(() => provider.rolloverCycle!(idOrName, input)),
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

export const PROJECT_STATUSES: readonly WorkProject['status'][] = [
  'planned',
  'started',
  'paused',
  'completed',
  'canceled',
];
