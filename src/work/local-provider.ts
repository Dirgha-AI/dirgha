/**
 * work/local-provider.ts — the native, offline work tracker in `.dirgha/work/`.
 *
 * The local provider is the zero-dependency default: air-gapped teams, tests
 * and dry runs work with no tracker account. Everything is plain JSON so it
 * can be reviewed, diffed and committed with the repository:
 *
 *   items.json     work items (version 1, backward compatible)
 *   cycles.json    cycles / sprints
 *   projects.json  projects, milestones, updates, health and documents
 *   views.json     saved filters and sorts
 *   activity.jsonl append-only activity log
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  WorkItemError,
  extractAcceptance,
  type WorkActivityEntry,
  type WorkCycle,
  type WorkCycleCreateInput,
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
  type WorkProjectDocument,
  type WorkProjectDocumentCreateInput,
  type WorkProjectDocumentUpdateInput,
  type WorkProjectHealth,
  type WorkProjectMilestone,
  type WorkProjectMilestoneCreateInput,
  type WorkProjectMilestoneStatus,
  type WorkProjectMilestoneUpdateInput,
  type WorkProjectUpdate,
  type WorkProjectUpdateCreateInput,
  type WorkProjectUpdateInput,
  type WorkRelation,
  type WorkRelationType,
  type WorkView,
} from './types.js';
import { queryWorkItems } from './query.js';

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

function assertDate(name: string, value: string | null | undefined): void {
  if (value === undefined || value === null) return;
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

function assertProjectHealth(health: string): asserts health is WorkProjectHealth {
  if (!PROJECT_HEALTH_VALUES.includes(health as WorkProjectHealth)) {
    throw new WorkItemError(`Unknown project health '${health}'. Use ${PROJECT_HEALTH_VALUES.join(', ')}.`);
  }
}

function assertMilestoneStatus(status: string): asserts status is WorkProjectMilestoneStatus {
  if (!PROJECT_MILESTONE_STATUSES.includes(status as WorkProjectMilestoneStatus)) {
    throw new WorkItemError(`Unknown milestone status '${status}'. Use ${PROJECT_MILESTONE_STATUSES.join(', ')}.`);
  }
}

function assertProjectDate(value: string | null | undefined): void {
  if (value === undefined || value === null || value.trim() === '') return;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00.000Z`) : undefined;
  if (
    date === undefined ||
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new WorkItemError(`Project target date must be an ISO calendar date (YYYY-MM-DD; got '${value}').`);
  }
}

function assertProjectTargetDate(value: string | null | undefined): void {
  // Keep the legacy target-date parser, but let the project layer clear dates
  // with null, "none", or whitespace instead of rejecting the blank value.
  if (value?.trim()) assertDate('target', value);
  assertProjectDate(value);
}

function findProjectMilestone(project: WorkProject, ref: string): WorkProjectMilestone | undefined {
  const wanted = ref.trim().toLowerCase();
  return (project.milestones ?? []).find(
    (milestone) => milestone.id.toLowerCase() === wanted || milestone.name.toLowerCase() === wanted,
  );
}

function findProjectDocument(project: WorkProject, ref: string): WorkProjectDocument | undefined {
  const wanted = ref.trim().toLowerCase();
  return (project.documents ?? []).find(
    (document) => document.id.toLowerCase() === wanted || document.title.toLowerCase() === wanted,
  );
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

  async function updateItem(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
    const data = await loadItems();
    const index = findItemIndex(data.items, id);
    if (index < 0) throw new WorkItemError(`Local work item '${id}' not found in ${path}.`);
    const current = data.items[index]!;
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
        activity.push({ type: 'status_changed', detail: `${current.status} -> ${input.status}` });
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
          activity.push({ type: 'cycle_changed', detail: 'none' });
        }
      } else {
        const cycleId = await resolveCycleId(input.cycle);
        if (cycleId !== current.cycle) {
          updated.cycle = cycleId;
          activity.push({ type: 'cycle_changed', detail: cycleId });
        }
      }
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
      await appendActivity({ item: item.id, type: 'created', detail: item.title });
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
      assertProjectTargetDate(input.targetDate);
      if (input.health !== undefined) assertProjectHealth(input.health);
      const data = await loadProjects();
      const { id } = nextNumberedId('project', data.projects.map((project) => project.id));
      const timestamp = now().toISOString();
      const project: WorkProject = {
        id,
        name: input.name.trim(),
        description: input.description,
        lead: input.lead,
        status,
        ...(input.targetDate?.trim() ? { targetDate: input.targetDate } : {}),
        health: input.health,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      data.projects.push(project);
      await writeFileAtomic(projectsPath, data);
      await appendActivity({ item: project.id, type: 'project_created', detail: project.name });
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
      assertProjectTargetDate(input.targetDate);
      if (input.health !== undefined && input.health !== null) assertProjectHealth(input.health);
      const updated: WorkProject = {
        ...current,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.lead !== undefined ? { lead: input.lead } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        updatedAt: now().toISOString(),
      };
      if (input.targetDate !== undefined) {
        if (input.targetDate === null || input.targetDate.trim() === '') delete updated.targetDate;
        else updated.targetDate = input.targetDate;
      }
      if (input.health !== undefined) {
        if (input.health === null) delete updated.health;
        else updated.health = input.health;
      }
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
      await appendActivity({ item: updated.id, type: 'project_updated', detail: updated.name });
      return updated;
    },

    async listProjectMilestones(idOrName: string): Promise<WorkProjectMilestone[]> {
      const project = await provider.getProject!(idOrName);
      return [...(project.milestones ?? [])];
    },

    async createProjectMilestone(
      idOrName: string,
      input: WorkProjectMilestoneCreateInput,
    ): Promise<WorkProjectMilestone> {
      if (!input.name || !input.name.trim()) throw new WorkItemError('Milestone name is required.');
      const status = input.status ?? 'planned';
      assertProjectTargetDate(input.targetDate);
      assertMilestoneStatus(status);
      const data = await loadProjects();
      const wanted = idOrName.trim().toLowerCase();
      const index = data.projects.findIndex(
        (project) => project.id.toLowerCase() === wanted || project.name.toLowerCase() === wanted,
      );
      if (index < 0) throw new WorkItemError(`Project '${idOrName}' not found in ${projectsPath}.`);
      const project = data.projects[index]!;
      const { id } = nextNumberedId(
        'milestone',
        data.projects.flatMap((entry) => (entry.milestones ?? []).map((milestone) => milestone.id)),
      );
      const timestamp = now().toISOString();
      const milestone: WorkProjectMilestone = {
        id,
        name: input.name.trim(),
        description: input.description,
        status,
        ...(input.targetDate?.trim() ? { targetDate: input.targetDate } : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(status === 'completed' ? { completedAt: timestamp } : {}),
      };
      data.projects[index] = {
        ...project,
        milestones: [...(project.milestones ?? []), milestone],
        updatedAt: timestamp,
      };
      await writeFileAtomic(projectsPath, data);
      await appendActivity({
        item: project.id,
        type: 'milestone_created',
        detail: milestone.name,
        data: { milestone: milestone.id },
      });
      return milestone;
    },

    async updateProjectMilestone(
      idOrName: string,
      milestoneRef: string,
      input: WorkProjectMilestoneUpdateInput,
    ): Promise<WorkProjectMilestone> {
      assertProjectTargetDate(input.targetDate);
      if (input.status !== undefined) assertMilestoneStatus(input.status);
      const data = await loadProjects();
      const wanted = idOrName.trim().toLowerCase();
      const projectIndex = data.projects.findIndex(
        (project) => project.id.toLowerCase() === wanted || project.name.toLowerCase() === wanted,
      );
      if (projectIndex < 0) throw new WorkItemError(`Project '${idOrName}' not found in ${projectsPath}.`);
      const project = data.projects[projectIndex]!;
      const current = findProjectMilestone(project, milestoneRef);
      if (!current) {
        throw new WorkItemError(`Milestone '${milestoneRef}' not found in project '${project.name}'.`);
      }
      if (input.name !== undefined && !input.name.trim()) throw new WorkItemError('Milestone name is required.');
      const timestamp = now().toISOString();
      const updated: WorkProjectMilestone = {
        ...current,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        updatedAt: timestamp,
      };
      if (input.targetDate !== undefined) {
        if (input.targetDate === null || input.targetDate.trim() === '') delete updated.targetDate;
        else updated.targetDate = input.targetDate;
      }
      if (input.status === 'completed') updated.completedAt = current.completedAt ?? timestamp;
      else if (input.status !== undefined) delete updated.completedAt;
      const milestones = (project.milestones ?? []).map((milestone) =>
        milestone.id === current.id ? updated : milestone,
      );
      data.projects[projectIndex] = { ...project, milestones, updatedAt: timestamp };
      await writeFileAtomic(projectsPath, data);
      await appendActivity({
        item: project.id,
        type: 'milestone_updated',
        detail: updated.name,
        data: { milestone: updated.id, status: updated.status },
      });
      return updated;
    },

    async listProjectUpdates(idOrName: string): Promise<WorkProjectUpdate[]> {
      const project = await provider.getProject!(idOrName);
      return [...(project.updates ?? [])];
    },

    async createProjectUpdate(idOrName: string, input: WorkProjectUpdateCreateInput): Promise<WorkProjectUpdate> {
      if (!input.body || !input.body.trim()) throw new WorkItemError('Project update body is required.');
      if (input.health !== undefined) assertProjectHealth(input.health);
      const data = await loadProjects();
      const wanted = idOrName.trim().toLowerCase();
      const projectIndex = data.projects.findIndex(
        (project) => project.id.toLowerCase() === wanted || project.name.toLowerCase() === wanted,
      );
      if (projectIndex < 0) throw new WorkItemError(`Project '${idOrName}' not found in ${projectsPath}.`);
      const project = data.projects[projectIndex]!;
      const { id } = nextNumberedId(
        'project-update',
        data.projects.flatMap((entry) => (entry.updates ?? []).map((update) => update.id)),
      );
      const timestamp = now().toISOString();
      const update: WorkProjectUpdate = {
        id,
        body: input.body.trim(),
        ...(input.health !== undefined ? { health: input.health } : {}),
        author: actor,
        createdAt: timestamp,
      };
      data.projects[projectIndex] = {
        ...project,
        ...(input.health !== undefined ? { health: input.health } : {}),
        updates: [...(project.updates ?? []), update],
        updatedAt: timestamp,
      };
      await writeFileAtomic(projectsPath, data);
      await appendActivity({
        item: project.id,
        type: 'project_update_posted',
        detail: update.body,
        data: { update: update.id, ...(update.health !== undefined ? { health: update.health } : {}) },
      });
      return update;
    },

    async listProjectDocuments(idOrName: string): Promise<WorkProjectDocument[]> {
      const project = await provider.getProject!(idOrName);
      return [...(project.documents ?? [])];
    },

    async getProjectDocument(idOrName: string, documentRef: string): Promise<WorkProjectDocument> {
      const project = await provider.getProject!(idOrName);
      const document = findProjectDocument(project, documentRef);
      if (!document) {
        throw new WorkItemError(`Document '${documentRef}' not found in project '${project.name}'.`);
      }
      return document;
    },

    async createProjectDocument(
      idOrName: string,
      input: WorkProjectDocumentCreateInput,
    ): Promise<WorkProjectDocument> {
      if (!input.title || !input.title.trim()) throw new WorkItemError('Document title is required.');
      const data = await loadProjects();
      const wanted = idOrName.trim().toLowerCase();
      const projectIndex = data.projects.findIndex(
        (project) => project.id.toLowerCase() === wanted || project.name.toLowerCase() === wanted,
      );
      if (projectIndex < 0) throw new WorkItemError(`Project '${idOrName}' not found in ${projectsPath}.`);
      const project = data.projects[projectIndex]!;
      const { id } = nextNumberedId(
        'document',
        data.projects.flatMap((entry) => (entry.documents ?? []).map((document) => document.id)),
      );
      const timestamp = now().toISOString();
      const document: WorkProjectDocument = {
        id,
        title: input.title.trim(),
        content: input.content ?? '',
        author: actor,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      data.projects[projectIndex] = {
        ...project,
        documents: [...(project.documents ?? []), document],
        updatedAt: timestamp,
      };
      await writeFileAtomic(projectsPath, data);
      await appendActivity({
        item: project.id,
        type: 'document_created',
        detail: document.title,
        data: { document: document.id },
      });
      return document;
    },

    async updateProjectDocument(
      idOrName: string,
      documentRef: string,
      input: WorkProjectDocumentUpdateInput,
    ): Promise<WorkProjectDocument> {
      if (input.title === undefined && input.content === undefined) {
        throw new WorkItemError('Document update requires a title or content.');
      }
      if (input.title !== undefined && !input.title.trim()) throw new WorkItemError('Document title is required.');
      const data = await loadProjects();
      const wanted = idOrName.trim().toLowerCase();
      const projectIndex = data.projects.findIndex(
        (project) => project.id.toLowerCase() === wanted || project.name.toLowerCase() === wanted,
      );
      if (projectIndex < 0) throw new WorkItemError(`Project '${idOrName}' not found in ${projectsPath}.`);
      const project = data.projects[projectIndex]!;
      const current = findProjectDocument(project, documentRef);
      if (!current) {
        throw new WorkItemError(`Document '${documentRef}' not found in project '${project.name}'.`);
      }
      const timestamp = now().toISOString();
      const updated: WorkProjectDocument = {
        ...current,
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.content !== undefined ? { content: input.content } : {}),
        updatedAt: timestamp,
      };
      const documents = (project.documents ?? []).map((document) =>
        document.id === current.id ? updated : document,
      );
      data.projects[projectIndex] = { ...project, documents, updatedAt: timestamp };
      await writeFileAtomic(projectsPath, data);
      await appendActivity({
        item: project.id,
        type: 'document_updated',
        detail: updated.title,
        data: { document: updated.id },
      });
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

  return provider;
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

export const PROJECT_HEALTH_VALUES: readonly WorkProjectHealth[] = ['on_track', 'at_risk', 'off_track'];

export const PROJECT_MILESTONE_STATUSES: readonly WorkProjectMilestoneStatus[] = [
  'planned',
  'in_progress',
  'completed',
  'canceled',
];
