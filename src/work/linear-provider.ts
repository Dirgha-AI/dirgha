/**
 * work/linear-provider.ts — Linear issues as work items over the GraphQL API.
 *
 * The provider is read/write for work items; custom views are read-only references
 * evaluated by Linear, whose saved filters and layout remain authoritative.
 * It never stores the API key; the caller passes it in (CLI reads
 * `LINEAR_API_KEY` or `DIRGHA_LINEAR_API_KEY`). `fetchImpl` is injectable so
 * offline tests exercise the exact queries and variables without a network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  WorkItemError,
  extractAcceptance,
  type WorkItem,
  type WorkItemCreateInput,
  type WorkItemListOptions,
  type WorkItemProvider,
  type WorkItemStatus,
  type WorkItemUpdateInput,
  type WorkViewReference,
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
  updatedAt?: string | null;
  state?: { name?: string | null; type?: string | null } | null;
  team?: { key?: string | null; name?: string | null } | null;
  project?: { name?: string | null } | null;
  assignee?: { name?: string | null } | null;
  labels?: { nodes?: Array<{ name?: string | null }> } | null;
}

interface LinearCustomViewNode {
  id: string;
  slugId: string;
  name: string;
  description?: string | null;
  modelName: string;
  shared: boolean;
  updatedAt?: string | null;
  filterData: Record<string, unknown>;
  viewPreferencesValues?: { layout?: string | null; issueGrouping?: string | null } | null;
}

interface LinearConnection<T> {
  nodes: T[];
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
}

const ISSUE_FIELDS = `
  id
  identifier
  title
  description
  url
  priority
  updatedAt
  state { name type }
  team { key name }
  project { name }
  assignee { name }
  labels { nodes { name } }
`;

const LIST_QUERY = `query WorkItems($first: Int!) {
  issues(first: $first, orderBy: updatedAt) {
    nodes { ${ISSUE_FIELDS} }
  }
}`;

const CUSTOM_VIEW_FIELDS = `id slugId name description modelName shared updatedAt filterData
  viewPreferencesValues { layout issueGrouping }`;
const CUSTOM_VIEWS_QUERY = `query WorkCustomViews($first: Int!, $after: String) {
  customViews(first: $first, after: $after) {
    nodes { ${CUSTOM_VIEW_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;
const CUSTOM_VIEW_QUERY = `query WorkCustomView($id: String!) {
  customView(id: $id) { ${CUSTOM_VIEW_FIELDS} }
}`;
const CUSTOM_VIEW_ISSUES_QUERY = `query WorkCustomViewIssues($id: String!, $first: Int!, $after: String) {
  customView(id: $id) {
    modelName
    issues(first: $first, after: $after) {
      nodes { ${ISSUE_FIELDS} }
      pageInfo { hasNextPage endCursor }
    }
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
    team: node.team?.key ?? undefined,
    project: node.project?.name ?? undefined,
    assignee: node.assignee?.name ?? undefined,
    labels: (node.labels?.nodes ?? []).map((label) => label.name ?? '').filter(Boolean),
    acceptance: extractAcceptance(description),
    updatedAt: node.updatedAt ?? undefined,
  };
}

function toViewReference(node: LinearCustomViewNode): WorkViewReference {
  return {
    source: 'linear',
    id: node.id,
    slugId: node.slugId,
    name: node.name,
    ...(node.description ? { description: node.description } : {}),
    modelName: node.modelName,
    shared: node.shared,
    ...(node.modelName === 'Issue' && node.filterData ? { filterData: node.filterData } : {}),
    ...(node.viewPreferencesValues
      ? {
          preferences: {
            ...(node.viewPreferencesValues.layout ? { layout: node.viewPreferencesValues.layout } : {}),
            ...(node.viewPreferencesValues.issueGrouping
              ? { grouping: node.viewPreferencesValues.issueGrouping }
              : {}),
          },
        }
      : {}),
    ...(node.updatedAt ? { updatedAt: node.updatedAt } : {}),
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

  async function* paginate<T, Connection extends LinearConnection<T>>(
    query: string,
    variables: Record<string, unknown>,
    connection: (data: T) => Connection | null | undefined,
  ): AsyncGenerator<Connection> {
    let after: string | undefined;
    const seen = new Set<string>();
    do {
      const data = await graphql<T>(query, { first: 100, ...variables, ...(after ? { after } : {}) });
      const page = connection(data);
      if (!page) throw new WorkItemError('Linear custom-view query returned no data.');
      yield page;
      if (!page.pageInfo?.hasNextPage) return;
      const cursor = page.pageInfo.endCursor;
      if (!cursor || seen.has(cursor)) {
        throw new WorkItemError('Linear custom-view pagination returned an invalid cursor.');
      }
      seen.add(cursor);
      after = cursor;
    } while (true);
  }

  async function getViewReference(idOrSlug: string): Promise<WorkViewReference> {
    const reference = idOrSlug.trim();
    if (!reference) throw new WorkItemError('Linear custom view requires a non-empty id or slug.');
    const data = await graphql<{ customView: LinearCustomViewNode | null }>(CUSTOM_VIEW_QUERY, { id: reference });
    if (!data.customView) throw new WorkItemError(`Linear custom view '${reference}' not found.`);
    return toViewReference(data.customView);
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

  return {
    source: 'linear',

    async listViewReferences(): Promise<WorkViewReference[]> {
      const views: WorkViewReference[] = [];
      const pages = paginate(CUSTOM_VIEWS_QUERY, {}, (data: { customViews?: { nodes: LinearCustomViewNode[] } }) =>
        data.customViews,
      );
      for await (const page of pages) views.push(...page.nodes.map(toViewReference));
      return views;
    },

    getViewReference,

    async runView(idOrSlug: string, options: { limit?: number } = {}): Promise<WorkItem[]> {
      const reference = idOrSlug.trim();
      const view = await getViewReference(reference);
      if (view.modelName !== 'Issue') {
        throw new WorkItemError(
          `Linear custom view '${view.name}' selects ${view.modelName}, not issues. ` +
            'Dirgha consumes only issue custom views; other models stay in Linear.',
        );
      }
      const limit = options.limit === undefined ? undefined : Math.max(0, options.limit);
      const items: WorkItem[] = [];
      if (limit === 0) return items;
      const pages = paginate(
        CUSTOM_VIEW_ISSUES_QUERY,
        { id: reference },
        (data: { customView?: { issues?: { nodes: LinearIssueNode[] } } }) => data.customView?.issues,
      );
      for await (const page of pages) {
        items.push(...page.nodes.map(toWorkItem));
        if (limit !== undefined && items.length >= limit) break;
      }
      return limit === undefined ? items : items.slice(0, limit);
    },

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
  };
}
