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

import { queryWorkItems } from './query.js';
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
  relations?: LinearRelationConnection | null;
  inverseRelations?: LinearRelationConnection | null;
}

interface LinearRelationConnection {
  nodes?: Array<LinearRelation | null> | null;
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
}

type RelationField = 'relations' | 'inverseRelations';

interface LinearRelation {
  type?: string | null;
  issue?: { id?: string | null; identifier?: string | null } | null;
  relatedIssue?: { id?: string | null; identifier?: string | null } | null;
}

const RELATION_PAGE_INFO = 'pageInfo { hasNextPage endCursor }';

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
  relations(first: 100) { nodes { type relatedIssue { id identifier } } ${RELATION_PAGE_INFO} }
  inverseRelations(first: 100) { nodes { type issue { id identifier } } ${RELATION_PAGE_INFO} }
`;

const LIST_QUERY = `query WorkItems($first: Int!, $after: String, $filter: IssueFilter) {
  issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
    nodes { ${ISSUE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const GET_QUERY = `query WorkItem($id: String!) {
  issue(id: $id) { ${ISSUE_FIELDS} }
}`;

const RELATION_PAGE_QUERIES: Record<RelationField, string> = {
  relations: `query OutgoingDuplicatePage($id: String!, $after: String!) {
    issue(id: $id) { relations(first: 100, after: $after) { nodes { type relatedIssue { id identifier } } ${RELATION_PAGE_INFO} } }
  }`,
  inverseRelations: `query IncomingDuplicatePage($id: String!, $after: String!) {
    issue(id: $id) { inverseRelations(first: 100, after: $after) { nodes { type issue { id identifier } } ${RELATION_PAGE_INFO} } }
  }`,
};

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

function recordedDuplicateRelations(
  node: Pick<LinearIssueNode, 'id' | 'identifier' | 'relations' | 'inverseRelations'>,
  relations: NonNullable<WorkItem['relations']> = [],
  seen = new Set<string>(),
): WorkItem['relations'] {
  const groups = [
    { incoming: false, nodes: node.relations?.nodes ?? [] },
    { incoming: true, nodes: node.inverseRelations?.nodes ?? [] },
  ];
  for (const { incoming, nodes } of groups) {
    for (const relation of nodes) {
      if (relation?.type?.toLowerCase() !== 'duplicate') continue;
      const other = incoming ? relation.issue : relation.relatedIssue;
      const reference = other?.identifier?.trim() || other?.id?.trim();
      if (!reference) continue;
      const item = `linear:${/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(reference) ? reference.toUpperCase() : reference}`;
      if (other?.id === node.id || reference.toLowerCase() === node.identifier.toLowerCase() || seen.has(item.toLowerCase())) continue;
      seen.add(item.toLowerCase());
      relations.push({ type: 'duplicate', item });
    }
  }
  return relations.length > 0 ? relations : undefined;
}

function toWorkItem(node: LinearIssueNode, relations = recordedDuplicateRelations(node)): WorkItem {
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
    relations,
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

  async function withAllDuplicateRelations(node: LinearIssueNode): Promise<WorkItem> {
    const seen = new Set<string>();
    const relations = recordedDuplicateRelations(node, [], seen) ?? [];
    for (const field of ['relations', 'inverseRelations'] as const) {
      let connection = node[field];
      const visitedCursors = new Set<string>();
      while (connection?.pageInfo?.hasNextPage) {
        const after = connection.pageInfo.endCursor;
        if (!after) throw new WorkItemError(`Linear ${field} pagination has no continuation cursor.`);
        if (visitedCursors.has(after)) throw new WorkItemError(`Linear ${field} pagination returned a repeated cursor.`);
        visitedCursors.add(after);
        const data = await graphql<{
          issue: { relations?: LinearRelationConnection | null; inverseRelations?: LinearRelationConnection | null } | null;
        }>(RELATION_PAGE_QUERIES[field], { id: node.id, after });
        connection = data.issue?.[field];
        if (!connection) throw new WorkItemError(`Linear ${field} pagination returned no continuation.`);
        recordedDuplicateRelations({ id: node.id, identifier: node.identifier, relations: null, inverseRelations: null, [field]: connection }, relations, seen);
      }
    }
    return toWorkItem(node, relations.length > 0 ? relations : undefined);
  }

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
    return withAllDuplicateRelations(data.issue);
  }

  return {
    source: 'linear',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      const first = Math.min(Math.max(listOptions.limit ?? 25, 1), 100);
      const items: WorkItem[] = [];
      let after: string | undefined;
      const visitedCursors = new Set<string>();
      do {
        const data = await graphql<{
          issues: {
            nodes: LinearIssueNode[];
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          };
        }>(LIST_QUERY, {
          // Linear's own filter cannot express this relation projection.
          first: listOptions.duplicates === undefined ? first : 100,
          ...(after ? { after } : {}),
          ...(listOptions.status ? { filter: { state: { type: { eq: linearTypeForStatus(listOptions.status) } } } } : {}),
        });
        for (const node of data.issues.nodes) items.push(await withAllDuplicateRelations(node));
        const pageInfo = data.issues.pageInfo;
        if (listOptions.duplicates === undefined || !pageInfo?.hasNextPage) break;
        if (!pageInfo.endCursor) throw new WorkItemError('Linear issue pagination has no continuation cursor.');
        if (visitedCursors.has(pageInfo.endCursor)) throw new WorkItemError('Linear issue pagination returned a repeated cursor.');
        visitedCursors.add(pageInfo.endCursor);
        after = pageInfo.endCursor;
      } while (true);
      // Consume Linear's explicit duplicate links; never guess from titles.
      // Apply the caller's limit and other view filters after the complete read.
      return queryWorkItems(items, listOptions);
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
      return withAllDuplicateRelations(data.issueCreate.issue);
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
        updated = await withAllDuplicateRelations(data.issueUpdate.issue);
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
