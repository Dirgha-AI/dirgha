/**
 * Read-only Linear initiative integration (parity A5).
 *
 * Initiatives, their hierarchy, and their project links stay in Linear. This
 * module only reads them over GraphQL; it never writes a local initiative,
 * project link, goal, or hierarchy. No SDK dependency is added.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { WorkItemError } from './types.js';

/** Supplied by the existing Linear provider transport (including authentication). */
export type LinearGraphQL = (
  field: string,
  query: string,
  variables: Record<string, unknown>,
) => Promise<unknown>;

export interface LinearInitiativeUser {
  id: string;
  name: string;
  displayName: string;
}

export interface LinearInitiativeProject {
  id: string;
  name: string;
  /** Linear's reported project scope completion ratio (0..1), not a goal progress value. */
  progress: number;
  status: string;
  statusName: string;
  targetDate: string | null;
  url: string | null;
  lead: LinearInitiativeUser | null;
  teams: Array<{ id: string; key: string; name: string }>;
}

export interface LinearInitiativeProgress {
  total: number;
  completed: number;
  inProgress: number;
  planned: number;
  paused: number;
  canceled: number;
  /** Completed projects divided by total projects, times 100. */
  percent: number;
  /** Arithmetic mean of Linear's non-canceled project progress values (0..1). */
  meanProjectProgress: number | null;
  /** Additional/native Linear status types, including backlog. */
  byType: Record<string, number>;
}

export interface LinearInitiativeSummary {
  id: string;
  name: string;
  description: string | null;
  health: string | null;
  status: string;
  targetDate: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
  owner: LinearInitiativeUser | null;
  parent?: { id: string; name: string };
  subInitiativeCount: number;
  /** Directly linked projects only; descendants never silently inflate this array. */
  projects: LinearInitiativeProject[];
  projectProgress: LinearInitiativeProgress;
}

export interface LinearInitiativeTree {
  initiative: LinearInitiativeSummary;
  subInitiatives: LinearInitiativeTree[];
  /** This initiative's projects plus descendants', deduplicated by project id. */
  projects: LinearInitiativeProject[];
  progress: LinearInitiativeProgress;
  directProgress: LinearInitiativeProgress;
}

export interface LinearInitiativeListOptions {
  /** Omit to list all visible initiatives. */
  limit?: number;
  includeArchived?: boolean;
  /** Requires reading the parent reference on each initiative. */
  rootsOnly?: boolean;
}

export interface LinearInitiativeReader {
  list(options?: LinearInitiativeListOptions): Promise<LinearInitiativeSummary[]>;
  get(id: string, options?: { includeArchived?: boolean }): Promise<LinearInitiativeTree>;
}

const PAGE_SIZE = 100;
const MAX_REQUESTS = 10_000;
const MAX_DEPTH = 64;
const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
const PROJECT_FIELDS = `id name progress targetDate url
  status { name type }
  lead { id name displayName }
  teams(first: ${PAGE_SIZE}) { nodes { id key name } ${PAGE_INFO} }`;
const INITIATIVE_FIELDS = `id name description health status targetDate createdAt updatedAt url
  owner { id name displayName } parentInitiative { id name }`;

const INITIATIVES_QUERY = `query DirghaLinearInitiatives($first: Int!, $after: String, $includeArchived: Boolean) {
  initiatives(first: $first, after: $after, includeArchived: $includeArchived) {
    nodes {
      ${INITIATIVE_FIELDS}
      projects(first: ${PAGE_SIZE}, includeArchived: $includeArchived, includeSubInitiatives: false) { nodes { ${PROJECT_FIELDS} } ${PAGE_INFO} }
      subInitiatives(first: ${PAGE_SIZE}, includeArchived: $includeArchived) { nodes { id } ${PAGE_INFO} }
    }
    ${PAGE_INFO}
  }
}`;
const INITIATIVE_QUERY = `query DirghaLinearInitiative($id: String!, $includeArchived: Boolean) {
  initiative(id: $id) {
    ${INITIATIVE_FIELDS}
    projects(first: ${PAGE_SIZE}, includeArchived: $includeArchived, includeSubInitiatives: false) { nodes { ${PROJECT_FIELDS} } ${PAGE_INFO} }
    subInitiatives(first: ${PAGE_SIZE}, includeArchived: $includeArchived) { nodes { id } ${PAGE_INFO} }
  }
}`;
const CHILDREN_QUERY = `query DirghaLinearInitiativeChildren($id: String!, $after: String, $includeArchived: Boolean) {
  initiative(id: $id) { subInitiatives(first: ${PAGE_SIZE}, after: $after, includeArchived: $includeArchived) { nodes { id } ${PAGE_INFO} } }
}`;
const PROJECTS_QUERY = `query DirghaLinearInitiativeProjects($id: String!, $after: String, $includeArchived: Boolean) {
  initiative(id: $id) { projects(first: ${PAGE_SIZE}, after: $after, includeArchived: $includeArchived, includeSubInitiatives: false) { nodes { ${PROJECT_FIELDS} } ${PAGE_INFO} } }
}`;
const TEAMS_QUERY = `query DirghaLinearProjectTeams($id: String!, $after: String) {
  project(id: $id) { teams(first: ${PAGE_SIZE}, after: $after) { nodes { id key name } ${PAGE_INFO} } }
}`;

function invalid(detail: string): never {
  throw new WorkItemError(`Invalid Linear initiative response: ${detail}.`);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') return invalid(`${label} must be a non-empty string`);
  return value;
}

function nullableString(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return invalid(`${label} must be a string or null`);
  return value;
}

function user(value: unknown, label: string): LinearInitiativeUser | null {
  if (value === null || value === undefined) return null;
  const raw = object(value, label);
  return { id: string(raw.id, `${label}.id`), name: string(raw.name, `${label}.name`), displayName: string(raw.displayName, `${label}.displayName`) };
}

function connection(value: unknown, label: string): { nodes: unknown[]; hasNextPage: boolean; endCursor: string | null } {
  const raw = object(value, label);
  if (!Array.isArray(raw.nodes)) return invalid(`${label}.nodes must be an array`);
  const page = object(raw.pageInfo, `${label}.pageInfo`);
  if (typeof page.hasNextPage !== 'boolean') return invalid(`${label}.pageInfo.hasNextPage must be boolean`);
  if (page.endCursor !== null && typeof page.endCursor !== 'string') return invalid(`${label}.pageInfo.endCursor must be a string or null`);
  return { nodes: raw.nodes, hasNextPage: page.hasNextPage, endCursor: page.endCursor };
}

function byId(project: LinearInitiativeProject, accumulator: Map<string, LinearInitiativeProject>): void {
  // A project can support more than one initiative. Count it once per tree.
  if (!accumulator.has(project.id)) accumulator.set(project.id, project);
}

export function summarizeInitiativeProjects(projects: readonly LinearInitiativeProject[]): LinearInitiativeProgress {
  const byType = new Map<string, number>();
  for (const project of projects) byType.set(project.status, (byType.get(project.status) ?? 0) + 1);
  const eligible = projects.filter((project) => project.status !== 'canceled');
  const meanProjectProgress = eligible.length > 0
    ? eligible.reduce((sum, project) => sum + project.progress, 0) / eligible.length
    : null;
  return {
    total: projects.length,
    completed: byType.get('completed') ?? 0,
    inProgress: byType.get('started') ?? 0,
    planned: byType.get('planned') ?? 0,
    paused: byType.get('paused') ?? 0,
    canceled: byType.get('canceled') ?? 0,
    percent: projects.length > 0 ? Math.round(((byType.get('completed') ?? 0) / projects.length) * 1000) / 10 : 0,
    meanProjectProgress,
    byType: Object.fromEntries([...byType.entries()].sort(([left], [right]) => left.localeCompare(right))),
  };
}

/** Create a reader from the authenticated, injected-fetch GraphQL transport. */
export function createLinearInitiativeReader(execute: LinearGraphQL): LinearInitiativeReader {
  let requests = 0;

  async function call<T>(field: string, query: string, variables: Record<string, unknown>): Promise<T> {
    requests += 1;
    if (requests > MAX_REQUESTS) throw new WorkItemError(`Linear initiative read exceeded ${MAX_REQUESTS} GraphQL requests.`);
    return execute(field, query, variables) as Promise<T>;
  }

  async function teams(value: unknown, id: string): Promise<LinearInitiativeProject['teams']> {
    const initial = connection(value, 'project.teams');
    const nodes = [...initial.nodes];
    let { hasNextPage, endCursor } = initial;
    while (hasNextPage) {
      if (!endCursor) return invalid('project.teams has a next page without a cursor');
      const cursor = endCursor;
      const raw = object(await call<unknown>('project', TEAMS_QUERY, { id, after: cursor }), 'project');
      const next = connection(raw.teams, 'project.teams');
      nodes.push(...next.nodes);
      ({ hasNextPage, endCursor } = next);
      if (hasNextPage && cursor === endCursor) return invalid('project.teams pagination cursor did not advance');
    }
    return nodes.map((node) => {
      const raw = object(node, 'project.teams.node');
      return { id: string(raw.id, 'team.id'), key: string(raw.key, 'team.key'), name: string(raw.name, 'team.name') };
    });
  }

  async function project(value: unknown): Promise<LinearInitiativeProject> {
    const raw = object(value, 'project');
    const id = string(raw.id, 'project.id');
    const progress = raw.progress;
    if (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 1) {
      return invalid('project.progress must be a finite number between 0 and 1');
    }
    try {
      const status = object(raw.status, 'project.status');
      return {
        id,
        name: string(raw.name, 'project.name'),
        progress,
        status: string(status.type, 'project.status.type'),
        statusName: string(status.name, 'project.status.name'),
        targetDate: nullableString(raw.targetDate, 'project.targetDate'),
        url: nullableString(raw.url, 'project.url'),
        lead: user(raw.lead, 'project.lead'),
        teams: await teams(raw.teams, id),
      };
    } catch (error) {
      if (error instanceof WorkItemError) throw error;
      throw new WorkItemError(`Invalid Linear project response: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }

  async function children(value: unknown, id: string, includeArchived: boolean): Promise<string[]> {
    const initial = connection(value, 'initiative.subInitiatives');
    const nodes = [...initial.nodes];
    let { hasNextPage, endCursor } = initial;
    while (hasNextPage) {
      if (!endCursor) return invalid('subInitiatives has a next page without a cursor');
      const cursor = endCursor;
      const parent = object(await call<unknown>('initiative', CHILDREN_QUERY, { id, after: cursor, includeArchived }), 'initiative');
      const next = connection(parent.subInitiatives, 'initiative.subInitiatives');
      nodes.push(...next.nodes);
      ({ hasNextPage, endCursor } = next);
      if (hasNextPage && cursor === endCursor) return invalid('subInitiatives pagination cursor did not advance');
    }
    return nodes.map((node) => string(object(node, 'subInitiative').id, 'subInitiative.id'));
  }

  async function read(value: unknown, includeArchived: boolean): Promise<{ summary: LinearInitiativeSummary; childIds: string[] }> {
    const raw = object(value, 'initiative');
    const id = string(raw.id, 'initiative.id');
    const name = string(raw.name, 'initiative.name');
    let page = connection(raw.projects, 'initiative.projects');
    const projectNodes = [...page.nodes];
    while (page.hasNextPage) {
      if (!page.endCursor) return invalid('projects has a next page without a cursor');
      const cursor = page.endCursor;
      const parent = object(await call<unknown>('initiative', PROJECTS_QUERY, { id, after: cursor, includeArchived }), 'initiative');
      const next = connection(parent.projects, 'initiative.projects');
      projectNodes.push(...next.nodes);
      page = next;
      if (page.hasNextPage && cursor === page.endCursor) return invalid('projects pagination cursor did not advance');
    }
    const projects: LinearInitiativeProject[] = [];
    for (const node of projectNodes) projects.push(await project(node));
    const parent = raw.parentInitiative === null || raw.parentInitiative === undefined ? undefined : object(raw.parentInitiative, 'initiative.parentInitiative');
    const summary: LinearInitiativeSummary = {
      id,
      name,
      description: nullableString(raw.description, 'initiative.description'),
      health: nullableString(raw.health, 'initiative.health'),
      status: string(raw.status, 'initiative.status'),
      targetDate: nullableString(raw.targetDate, 'initiative.targetDate'),
      createdAt: nullableString(raw.createdAt, 'initiative.createdAt'),
      updatedAt: nullableString(raw.updatedAt, 'initiative.updatedAt'),
      url: nullableString(raw.url, 'initiative.url'),
      owner: user(raw.owner, 'initiative.owner'),
      ...(parent ? { parent: { id: string(parent.id, 'initiative.parentInitiative.id'), name: string(parent.name, 'initiative.parentInitiative.name') } } : {}),
      subInitiativeCount: 0,
      projects,
      projectProgress: summarizeInitiativeProjects(projects),
    };
    const childIds = await children(raw.subInitiatives, id, includeArchived);
    summary.subInitiativeCount = childIds.length;
    return { summary, childIds };
  }

  return {
    async list(options = {}): Promise<LinearInitiativeSummary[]> {
      if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 0)) {
        throw new WorkItemError('Initiative limit must be a non-negative integer.');
      }
      if (options.limit === 0) return [];
      const includeArchived = options.includeArchived ?? false;
      const summaries: LinearInitiativeSummary[] = [];
      let after: string | null = null;
      do {
        const first = !options.rootsOnly && options.limit !== undefined ? Math.min(PAGE_SIZE, options.limit - summaries.length) : PAGE_SIZE;
        if (first <= 0) break;
        const page = connection(await call<unknown>('initiatives', INITIATIVES_QUERY, { first, after, includeArchived }), 'initiatives');
        for (const node of page.nodes) {
          const { summary } = await read(node, includeArchived);
          if (!options.rootsOnly || !summary.parent) summaries.push(summary);
          if (options.limit !== undefined && summaries.length >= options.limit) break;
        }
        if (options.limit !== undefined && summaries.length >= options.limit) break;
        if (page.hasNextPage && !page.endCursor) return invalid('initiatives has a next page without a cursor');
        if (page.hasNextPage && after === page.endCursor) return invalid('initiatives pagination cursor did not advance');
        after = page.endCursor;
        if (!page.hasNextPage) break;
      } while (true);
      return options.limit === undefined ? summaries : summaries.slice(0, options.limit);
    },

    async get(id: string, options: { includeArchived?: boolean } = {}): Promise<LinearInitiativeTree> {
      if (!id || !id.trim()) throw new WorkItemError('Linear initiative id is required.');
      async function walk(currentId: string, ancestors: ReadonlySet<string>, depth: number, canonicalReference = true): Promise<LinearInitiativeTree> {
        if (ancestors.has(currentId)) throw new WorkItemError(`Linear initiative hierarchy cycle detected at '${currentId}'.`);
        if (depth > MAX_DEPTH) throw new WorkItemError(`Linear initiative hierarchy exceeds ${MAX_DEPTH} levels.`);
        const raw = await call<unknown>('initiative', INITIATIVE_QUERY, { id: currentId, includeArchived: options.includeArchived ?? false });
        if (raw === null || raw === undefined) throw new WorkItemError(`Initiative '${currentId}' not found in Linear.`);
        const { summary, childIds } = await read(raw, options.includeArchived ?? false);
        // The public reference can be a UUID, URL slug, or human-readable ID.
        // Child references come from Linear's canonical IDs, so only those require identity equality.
        if (canonicalReference && summary.id !== currentId) return invalid(`requested initiative '${currentId}' but received '${summary.id}'`);
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(summary.id);
        const subInitiatives: LinearInitiativeTree[] = [];
        for (const childId of childIds) subInitiatives.push(await walk(childId, nextAncestors, depth + 1));
        const projects = new Map<string, LinearInitiativeProject>();
        for (const project of summary.projects) byId(project, projects);
        for (const child of subInitiatives) for (const project of child.projects) byId(project, projects);
        return { initiative: summary, subInitiatives, projects: [...projects.values()], progress: summarizeInitiativeProjects([...projects.values()]), directProgress: summary.projectProgress };
      }
      // A user-supplied alias need not match the canonical UUID in Linear's response.
      return walk(id.trim(), new Set(), 0, false);
    },
  };
}
