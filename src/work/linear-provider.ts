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

import {
  WorkItemError,
  extractAcceptance,
  type WorkCustomer,
  type WorkCustomerRequest,
  type WorkItem,
  type WorkItemCreateInput,
  type WorkItemListOptions,
  type WorkItemProvider,
  type WorkItemStatus,
  type WorkItemUpdateInput,
} from './types.js';
import { filterWorkItems, sortWorkItems } from './query.js';
import { normalizeCustomerQuery, projectCustomers, workCustomer, workCustomerRequest, type LinearCustomerNeed } from './customers.js';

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

export type { LinearCustomerNeed };

interface CustomerNeedConnection {
  nodes?: LinearCustomerNeed[];
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
}

interface IssueConnection {
  nodes?: LinearIssueNode[];
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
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

const LIST_QUERY = `query WorkItems($first: Int!, $after: String, $filter: IssueFilter) {
  issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
    nodes { ${ISSUE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const CUSTOMERS_QUERY = `query WorkCustomers($filter: CustomerFilter, $first: Int!) {
  customers(filter: $filter, first: $first) { nodes { id slugId name externalIds revenue } }
}`;

/** Public, read-only CustomerNeed connection. Linear remains the source of truth. */
const NEEDS_QUERY = `query WorkCustomerRequests($filter: CustomerNeedFilter, $first: Int!, $after: String) {
  customerNeeds(filter: $filter, first: $first, after: $after) {
    nodes {
      id url body priority createdAt updatedAt
      customer { id name slugId externalIds revenue urls domains logoUrl approximateNeedCount }
      issue { id identifier }
    }
    pageInfo { hasNextPage endCursor }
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

  async function readNeeds(filter: Record<string, unknown>, budget = 250): Promise<{ requests: LinearCustomerNeed[]; truncated: boolean }> {
    const requests: LinearCustomerNeed[] = [];
    let after: string | undefined;
    let truncated = false;
    const seenCursors = new Set<string>();
    const requestIds = new Set<string>();
    do {
      const data = await graphql<{ customerNeeds?: CustomerNeedConnection }>(NEEDS_QUERY, {
        filter,
        first: Math.min(100, budget - requests.length),
        after,
      });
      const connection = data.customerNeeds;
      if (!connection || !Array.isArray(connection.nodes) || !connection.pageInfo
          || typeof connection.pageInfo.hasNextPage !== 'boolean') {
        throw new WorkItemError('Linear returned an invalid customer request connection.');
      }
      for (const request of connection.nodes) {
        if (requestIds.has(request.id)) throw new WorkItemError('Linear returned a duplicate customer request page.');
        requestIds.add(request.id);
        requests.push(request);
      }
      const next = connection.pageInfo.endCursor ?? undefined;
      truncated ||= requests.length >= budget;
      if (requests.length < budget) {
        if (connection.pageInfo.hasNextPage && (!next || seenCursors.has(next))) {
          throw new WorkItemError('Linear returned a customer request page without a usable next cursor.');
        }
        if (next) seenCursors.add(next);
      }
      after = connection.pageInfo.hasNextPage && requests.length < budget ? next : undefined;
    } while (after && requests.length < budget);
    return { requests, truncated };
  }

  /** Join needs only in memory: Linear remains the customer/request system of record. */
  async function joinCustomers(issues: LinearIssueNode[], scopeTruncated = false): Promise<WorkItem[]> {
    if (issues.length === 0) return [];
    const items = issues.map((issue) => toWorkItem(issue));
    const issueIds = issues.map((issue) => issue.id);
    const ids = new Set(issueIds);
    const needs = await readNeeds({ issue: { id: { in: issueIds } } });
    const byIssue = new Map<string, WorkCustomerRequest[]>();
    for (const need of needs.requests) {
      const issueId = need.issue?.id;
      if (!issueId) continue; // Requests for deleted issues are not projected onto another item.
      if (!ids.has(issueId)) throw new WorkItemError('Linear returned a customer request outside the requested issues.');
      const requests = byIssue.get(issueId) ?? [];
      requests.push(workCustomerRequest(need));
      byIssue.set(issueId, requests);
    }
    return items.map((item, index) => {
      const requests = byIssue.get(issueIds[index]!) ?? [];
      const projection = projectCustomers({ customerRequests: requests }, needs.truncated || scopeTruncated);
      return { ...item,
        customerRequests: requests,
        customers: projection.customers,
        customerRevenue: projection.revenue,
        customerRequestCount: projection.requestCount,
        customerImportantRequestCount: projection.importantRequestCount,
        customerRevenueKnown: projection.revenueKnown,
        ...(projection.requestTruncated ? { customerRequestsTruncated: true } : {}),
      };
    });
  }

  async function resolveCustomerAccount(reference: string): Promise<WorkCustomer> {
    const query = normalizeCustomerQuery(reference);
    if (!query) throw new WorkItemError('--customer requires an id, name, or external id.');
    const readCandidates = async (filter: Record<string, unknown>, first: number) => {
      // Two results prove ambiguity; exact selection must not share a page with
      // arbitrary partial-name candidates or depend on their default ordering.
      const data = await graphql<{ customers?: { nodes?: NonNullable<LinearCustomerNeed['customer']>[] } }>(
        CUSTOMERS_QUERY,
        { filter, first },
      );
      if (!data.customers?.nodes) throw new WorkItemError('Linear returned an invalid customer connection.');
      return data.customers.nodes;
    };
    const exactCandidates = await readCandidates({ or: [
      { id: { eq: query } },
      { name: { eqIgnoreCase: query } },
      { externalIds: { some: { eqIgnoreCase: query } } },
    ] }, 2);
    const exact = exactCandidates.filter((account) => [account.id, account.name, ...(account.externalIds ?? [])]
      .some((value) => value?.toLowerCase() === query.toLowerCase()));
    if (exact.length > 1) throw new WorkItemError(`Customer '${query}' is ambiguous; use its exact id or external id.`);
    if (exact.length === 1) return workCustomer(exact[0]!);

    const partialCandidates = await readCandidates({ name: { containsIgnoreCase: query } }, 2);
    const partial = partialCandidates.filter((account) => account.name?.toLowerCase().includes(query.toLowerCase()));
    if (partial.length === 0) throw new WorkItemError(`Customer '${query}' not found; use its id, external id or name.`);
    if (partial.length > 1) throw new WorkItemError(`Customer '${query}' is ambiguous; use its exact id or external id.`);
    return workCustomer(partial[0]!);
  }

  function customerFilter(options: WorkItemListOptions, customerId?: string): Record<string, unknown> {
    const filter: Record<string, unknown> = {};
    if (customerId) filter.needs = { some: { customer: { id: { eq: customerId } } } };
    if (options.hasCustomer !== undefined) filter.customerCount = options.hasCustomer ? { gt: 0 } : { eq: 0 };
    if (options.importantRequests !== undefined) {
      filter.customerImportantCount = options.importantRequests ? { gt: 0 } : { eq: 0 };
    }
    return filter;
  }


  async function getItem(id: string, customerContext = false): Promise<WorkItem> {
    const data = await graphql<{ issue: LinearIssueNode | null }>(GET_QUERY, {
      id: id.replace(/^linear:/, ''),
    });
    if (!data.issue) throw new WorkItemError(`Linear issue '${id}' not found.`);
    if (!customerContext) return toWorkItem(data.issue);
    const [item] = await joinCustomers([data.issue]);
    return item!;
  }

  return {
    source: 'linear',

    async resolveCustomer(reference: string): Promise<WorkCustomer> {
      return resolveCustomerAccount(reference);
    },

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      const customer = normalizeCustomerQuery(listOptions.customer);
      const customerId = customer === undefined ? undefined : (await resolveCustomerAccount(customer)).id;
      const filter = customerFilter(listOptions, customerId);
      // Filtering the request JOIN alone would drop the item's other customers,
      // so the hosted issue predicate narrows scope before the complete join.
      // Both this route and revenue ordering use a documented bounded issue scan.
      const boundedScan = customer !== undefined || listOptions.sort === 'revenue';
      const pageSize = boundedScan ? 100 : Math.min(Math.max(listOptions.limit ?? 25, 1), 100);
      const issues: LinearIssueNode[] = [];
      const seenCursors = new Set<string>();
      let after: string | undefined;
      do {
        const data = await graphql<{ issues: IssueConnection }>(LIST_QUERY, {
          first: Math.min(pageSize, 250 - issues.length),
          after,
          ...(Object.keys(filter).length ? { filter } : {}),
        });
        if (!data.issues || !Array.isArray(data.issues.nodes) || !data.issues.pageInfo
            || typeof data.issues.pageInfo.hasNextPage !== 'boolean') {
          throw new WorkItemError('Linear returned an invalid issue connection.');
        }
        issues.push(...data.issues.nodes);
        const next = data.issues.pageInfo.endCursor ?? undefined;
        if (data.issues.pageInfo.hasNextPage) {
          if (!next || seenCursors.has(next)) throw new WorkItemError('Linear returned an issue page without a usable next cursor.');
          seenCursors.add(next);
        }
        after = data.issues.pageInfo.hasNextPage ? next : undefined;
      } while (after && boundedScan && issues.length < 250);
      const scopeTruncated = boundedScan && issues.length >= 250;
      let items = customer !== undefined || listOptions.sort === 'revenue' || Object.keys(filter).length > 0
        ? await joinCustomers(issues, scopeTruncated)
        : issues.map((issue) => toWorkItem(issue));
      // Re-apply all filters once against fetched totals, including explicit
      // false flags and loose provider mocks. A partial read never widens a match.
      items = filterWorkItems(items, listOptions);
      if (listOptions.sort === 'revenue') {
        items = sortWorkItems(items, { field: 'revenue', order: listOptions.order ?? 'desc' });
      }
      if (listOptions.limit !== undefined) items = items.slice(0, Math.max(0, listOptions.limit));
      return items;
    },

    async get(id: string, getOptions?: { customerContext?: boolean }): Promise<WorkItem> {
      return getItem(id, getOptions?.customerContext === true);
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
