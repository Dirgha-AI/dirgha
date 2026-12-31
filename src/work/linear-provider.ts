/**
 * work/linear-provider.ts — Linear issues as work items over the GraphQL API.
 *
 * The provider is read/write: list, get, create, update status and comment.
 * It never stores the API key; the caller passes it in (CLI reads
 * `LINEAR_API_KEY` or `DIRGHA_LINEAR_API_KEY`). `fetchImpl` is injectable so
 * offline tests exercise the exact queries and variables without a network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { cycleProgress } from './board.js';
import {
  WorkItemError,
  extractAcceptance,
  type WorkCycle,
  type WorkCycleHistory,
  type WorkCycleProgress,
  type WorkCycleReport,
  type WorkItem,
  type WorkItemCreateInput,
  type WorkItemListOptions,
  type WorkItemProvider,
  type WorkItemStatus,
  type WorkItemUpdateInput,
} from './types.js';

export const LINEAR_GRAPHQL_ENDPOINT = 'https://api.linear.app/graphql';

export interface LinearProviderOptions {
  /** Personal API key (sent as `Authorization: <key>`). */
  apiKey?: string;
  /** OAuth access token (sent as `Authorization: Bearer <token>`). */
  accessToken?: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  /** Default team key for `create` when the input omits one. */
  defaultTeam?: string;
}

interface LinearIssueNode {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url?: string | null;
  priority?: number | null;
  estimate?: number | null;
  updatedAt?: string | null;
  state?: { name?: string | null; type?: string | null } | null;
  team?: { key?: string | null; name?: string | null } | null;
  project?: { name?: string | null } | null;
  assignee?: { name?: string | null } | null;
  labels?: { nodes?: Array<{ name?: string | null }> } | null;
}

interface LinearCycleNode {
  id: string;
  number: number;
  name?: string | null;
  createdAt?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
  completedAt?: string | null;
  isActive?: boolean | null;
  progress?: number | null;
  scopeHistory?: number[] | null;
  completedScopeHistory?: number[] | null;
  issueCountHistory?: number[] | null;
  completedIssueCountHistory?: number[] | null;
  issues?: LinearPage<LinearIssueNode> | null;
}

interface LinearPage<T> {
  nodes?: T[] | null;
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
}

const CYCLE_FIELDS = `
  id
  number
  name
  createdAt
  startsAt
  endsAt
  completedAt
  isActive
  progress
  scopeHistory
  completedScopeHistory
  issueCountHistory
  completedIssueCountHistory
`;

const CYCLES_QUERY = `query WorkCycles($first: Int!, $after: String) {
  cycles(first: $first, after: $after) {
    nodes { ${CYCLE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const ISSUE_FIELDS = `
  id
  identifier
  title
  description
  url
  priority
  estimate
  updatedAt
  state { name type }
  team { key name }
  project { name }
  assignee { name }
  labels { nodes { name } }
`;

const CYCLE_QUERY = `query WorkCycle($id: String!, $first: Int!, $after: String) {
  cycle(id: $id) {
    ${CYCLE_FIELDS}
    issues(first: $first, after: $after) {
      nodes { ${ISSUE_FIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const LIST_QUERY = `query WorkItems($first: Int!) {
  issues(first: $first, orderBy: updatedAt) {
    nodes { ${ISSUE_FIELDS} }
  }
}`;

const GET_QUERY = `query WorkItem($id: String!) {
  issue(id: $id) { ${ISSUE_FIELDS} }
}`;

const TEAMS_QUERY = `query Teams {
  teams { nodes { id key name } }
}`;

const STATES_QUERY = `query WorkflowStates($teamId: ID!) {
  workflowStates(filter: { team: { id: { eq: $teamId } } }) {
    nodes { id name type }
  }
}`;

const CREATE_MUTATION = `mutation IssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue { ${ISSUE_FIELDS} }
  }
}`;

const UPDATE_MUTATION = `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) {
    success
    issue { ${ISSUE_FIELDS} }
  }
}`;

const COMMENT_MUTATION = `mutation CommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) { success }
}`;

function mapLinearState(type: string | null | undefined, name: string | null | undefined): WorkItemStatus {
  switch ((type ?? '').toLowerCase()) {
    case 'triage':
      return 'triage';
    case 'backlog':
      return 'backlog';
    case 'unstarted':
      return 'planned';
    case 'started':
      return /review/i.test(name ?? '') ? 'in_review' : 'in_progress';
    case 'completed':
      return 'done';
    case 'canceled':
    case 'cancelled':
      return 'canceled';
    default:
      return 'planned';
  }
}

function linearTypeForStatus(status: WorkItemStatus): string {
  switch (status) {
    case 'triage':
      return 'triage';
    case 'backlog':
      return 'backlog';
    case 'planned':
      return 'unstarted';
    case 'in_progress':
    case 'in_review':
      return 'started';
    case 'done':
      return 'completed';
    case 'canceled':
      return 'canceled';
  }
}

function toWorkItem(node: LinearIssueNode): WorkItem {
  const description = node.description ?? '';
  return {
    source: 'linear',
    id: `linear:${node.identifier}`,
    externalId: node.identifier,
    title: node.title,
    description,
    url: node.url ?? undefined,
    status: mapLinearState(node.state?.type, node.state?.name),
    priority: node.priority ?? undefined,
    estimate: node.estimate ?? undefined,
    team: node.team?.key ?? undefined,
    project: node.project?.name ?? undefined,
    assignee: node.assignee?.name ?? undefined,
    labels: (node.labels?.nodes ?? []).map((label) => label.name ?? '').filter(Boolean),
    acceptance: extractAcceptance(description),
    updatedAt: node.updatedAt ?? undefined,
  };
}

function toWorkCycle(node: LinearCycleNode, at = new Date()): WorkCycle {
  const startsAt = node.startsAt ? Date.parse(node.startsAt) : Number.NaN;
  const endsAt = node.endsAt ? Date.parse(node.endsAt) : Number.NaN;
  const time = at.getTime();
  const status: WorkCycle['status'] = node.completedAt
    ? 'completed'
    : node.isActive === true
      ? 'active'
      : node.isActive === false
        ? 'upcoming'
        : Number.isFinite(endsAt) && endsAt < time
          ? 'completed'
          : Number.isFinite(startsAt) && startsAt > time
            ? 'upcoming'
            : 'active';
  return {
    id: node.id,
    number: node.number,
    name: node.name?.trim() || `Cycle ${node.number}`,
    startDate: node.startsAt ?? undefined,
    endDate: node.endsAt ?? undefined,
    status,
    // Preserve compatibility with older mocks/proxy responses that omit createdAt.
    createdAt: node.createdAt ?? node.startsAt ?? '',
    ...(node.completedAt !== undefined && node.completedAt !== null ? { completedAt: node.completedAt } : {}),
  };
}

function historyPoint(values: number[] | null | undefined, fallback: number): number {
  const last = values?.at(-1);
  return typeof last === 'number' && Number.isFinite(last) ? last : fallback;
}

function remoteCycleProgress(node: LinearCycleNode, items: WorkItem[]): { progress: WorkCycleProgress; history: WorkCycleHistory } {
  const calculated = cycleProgress(items);
  const history = {
    scope: node.scopeHistory ?? [],
    completedScope: node.completedScopeHistory ?? [],
    issueCount: node.issueCountHistory ?? [],
    completedIssueCount: node.completedIssueCountHistory ?? [],
  };
  const total = historyPoint(history.issueCount, calculated.total);
  const completed = historyPoint(history.completedIssueCount, calculated.completed);
  const scope = historyPoint(history.scope, calculated.scope);
  const completedScope = historyPoint(history.completedScope, calculated.completedScope);
  return {
    history,
    progress: {
      total,
      completed,
      scope,
      completedScope,
      percent: total === 0 ? 0 : Math.round(completed / total * 10000) / 100,
      scopePercent: scope === 0 ? null : Math.round(completedScope / scope * 10000) / 100,
    },
  };
}

export function createLinearProvider(options: LinearProviderOptions): WorkItemProvider {
  const endpoint = options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const authorization = options.accessToken
    ? `Bearer ${options.accessToken}`
    : options.apiKey;
  if (!authorization) {
    throw new WorkItemError(
      'Linear provider requires an API key or access token (set LINEAR_API_KEY or DIRGHA_LINEAR_API_KEY).',
    );
  }
  if (typeof fetchImpl !== 'function') {
    throw new WorkItemError('Linear provider requires a fetch implementation.');
  }
  const authHeader: string = authorization;

  async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: authHeader,
      },
      body: JSON.stringify({ query, variables }),
    });
    const text = await response.text();
    let parsed: { data?: T; errors?: Array<{ message?: string }> };
    try {
      parsed = JSON.parse(text) as { data?: T; errors?: Array<{ message?: string }> };
    } catch {
      throw new WorkItemError(
        `Linear API returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`,
      );
    }
    if (!response.ok || (parsed.errors && parsed.errors.length > 0)) {
      const detail = (parsed.errors ?? []).map((entry) => entry.message ?? 'unknown error').join('; ');
      throw new WorkItemError(
        `Linear API error (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
      );
    }
    if (!parsed.data) throw new WorkItemError('Linear API returned no data.');
    return parsed.data;
  }

  async function resolveTeamId(teamKeyOrId: string): Promise<string> {
    const data = await graphql<{ teams: { nodes: Array<{ id: string; key: string; name: string }> } }>(
      TEAMS_QUERY,
      {},
    );
    const team = data.teams.nodes.find(
      (entry) => entry.key === teamKeyOrId || entry.id === teamKeyOrId || entry.name === teamKeyOrId,
    );
    if (!team) throw new WorkItemError(`Linear team '${teamKeyOrId}' not found.`);
    return team.id;
  }

  async function resolveStateId(issueId: string, status: WorkItemStatus): Promise<string> {
    const issueData = await graphql<{ issue: { team?: { id?: string } | null } | null }>(
      'query IssueTeam($id: String!) { issue(id: $id) { team { id } } }',
      { id: issueId },
    );
    const teamId = issueData.issue?.team?.id;
    if (!teamId) throw new WorkItemError(`Linear issue '${issueId}' has no team.`);
    const states = await graphql<{ workflowStates: { nodes: Array<{ id: string; name: string; type: string }> } }>(
      STATES_QUERY,
      { teamId },
    );
    const wantedType = linearTypeForStatus(status);
    const candidates = states.workflowStates.nodes.filter(
      (state) => state.type.toLowerCase() === wantedType,
    );
    const preferred =
      status === 'in_review'
        ? candidates.find((state) => /review/i.test(state.name)) ?? candidates[0]
        : candidates[0];
    if (!preferred) {
      throw new WorkItemError(
        `Linear team has no workflow state of type '${wantedType}' for status '${status}'.`,
      );
    }
    return preferred.id;
  }

  async function getItem(id: string): Promise<WorkItem> {
    const data = await graphql<{ issue: LinearIssueNode | null }>(GET_QUERY, {
      id: id.replace(/^linear:/, ''),
    });
    if (!data.issue) throw new WorkItemError(`Linear issue '${id}' not found.`);
    return toWorkItem(data.issue);
  }

  async function readAllPages<T>(readPage: (after?: string) => Promise<LinearPage<T>>): Promise<T[]> {
    const nodes: T[] = [];
    const cursors = new Set<string>();
    let after: string | undefined;
    for (;;) {
      const page = await readPage(after);
      nodes.push(...(page.nodes ?? []));
      if (!page.pageInfo?.hasNextPage) return nodes;
      const cursor = page.pageInfo.endCursor ?? undefined;
      if (!cursor || cursors.has(cursor)) throw new WorkItemError('Linear pagination did not advance to a new cursor.');
      cursors.add(cursor);
      after = cursor;
    }
  }

  async function listCycles(): Promise<WorkCycle[]> {
    const nodes = await readAllPages<LinearCycleNode>(async (after) => (await graphql<{ cycles: LinearPage<LinearCycleNode> }>(CYCLES_QUERY, { first: 100, after })).cycles);
    return nodes.map((cycle) => toWorkCycle(cycle)).sort((a, b) => a.number - b.number);
  }

  async function resolveCycle(idOrName: string): Promise<WorkCycle> {
    const wanted = idOrName.trim().toLowerCase();
    const cycles = await listCycles();
    if (wanted === 'current') {
      const active = cycles.filter((entry) => entry.status === 'active').sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? '') || b.number - a.number);
      if (active.length === 0) throw new WorkItemError('No active Linear cycle.');
      return active[0]!;
    }
    const cycle = cycles.find((entry) => entry.id.toLowerCase() === wanted || entry.name.toLowerCase() === wanted || String(entry.number) === wanted);
    if (!cycle) throw new WorkItemError(`Linear cycle '${idOrName}' not found.`);
    return cycle;
  }

  return {
    source: 'linear',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      const first = Math.min(Math.max(listOptions.limit ?? 25, 1), 100);
      const data = await graphql<{ issues: { nodes: LinearIssueNode[] } }>(LIST_QUERY, { first });
      let items = data.issues.nodes.map(toWorkItem);
      if (listOptions.status) items = items.filter((item) => item.status === listOptions.status);
      if (listOptions.limit !== undefined) items = items.slice(0, Math.max(0, listOptions.limit));
      return items;
    },

    async get(id: string): Promise<WorkItem> {
      return getItem(id);
    },

    async create(input: WorkItemCreateInput): Promise<WorkItem> {
      if (!input.title || input.title.trim() === '') {
        throw new WorkItemError('Work item title is required.');
      }
      const teamKey = input.team ?? options.defaultTeam;
      if (!teamKey) throw new WorkItemError('Linear issue creation requires --team <key>.');
      const teamId = await resolveTeamId(teamKey);
      const description = input.description ?? '';
      const data = await graphql<{
        issueCreate: { success: boolean; issue: LinearIssueNode | null };
      }>(CREATE_MUTATION, {
        input: {
          teamId,
          title: input.title.trim(),
          description,
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
        },
      });
      if (!data.issueCreate.success || !data.issueCreate.issue) {
        throw new WorkItemError('Linear issueCreate did not succeed.');
      }
      return toWorkItem(data.issueCreate.issue);
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      const issueId = id.replace(/^linear:/, '');
      const update: Record<string, unknown> = {};
      if (input.status) update.stateId = await resolveStateId(issueId, input.status);
      let updated: WorkItem | undefined;
      if (Object.keys(update).length > 0) {
        const data = await graphql<{
          issueUpdate: { success: boolean; issue: LinearIssueNode | null };
        }>(UPDATE_MUTATION, { id: issueId, input: update });
        if (!data.issueUpdate.success || !data.issueUpdate.issue) {
          throw new WorkItemError('Linear issueUpdate did not succeed.');
        }
        updated = toWorkItem(data.issueUpdate.issue);
      }
      if (input.comment) {
        await graphql(COMMENT_MUTATION, { input: { issueId, body: input.comment } });
      }
      return updated ?? getItem(id);
    },

    async comment(id: string, body: string): Promise<void> {
      const issueId = id.replace(/^linear:/, '');
      await graphql(COMMENT_MUTATION, { input: { issueId, body } });
    },

    listCycles,

    async getCycle(idOrName: string): Promise<WorkCycle> {
      return resolveCycle(idOrName);
    },

    async getCycleReport(idOrName: string): Promise<WorkCycleReport> {
      const resolved = await resolveCycle(idOrName);
      let cycle: LinearCycleNode | undefined;
      const nodes = await readAllPages<LinearIssueNode>(async (after) => {
        const data = await graphql<{ cycle: LinearCycleNode | null }>(CYCLE_QUERY, { id: resolved.id, first: 100, after });
        if (!data.cycle) throw new WorkItemError(`Linear cycle '${idOrName}' not found.`);
        cycle = data.cycle;
        return data.cycle.issues ?? {};
      });
      if (!cycle) throw new WorkItemError(`Linear cycle '${idOrName}' not found.`);
      const items = nodes.map((node) => ({ ...toWorkItem(node), cycle: resolved.id }));
      return { cycle: toWorkCycle(cycle), items, ...remoteCycleProgress(cycle, items) };
    },
  };
}
