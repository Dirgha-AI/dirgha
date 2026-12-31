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
  type WorkRelease,
  type WorkReleasePipeline,
  type WorkReleaseListOptions,
  type WorkItem,
  type WorkItemCreateInput,
  type WorkItemListOptions,
  type WorkItemProvider,
  type WorkItemStatus,
  type WorkItemUpdateInput,
} from './types.js';
import { matchesRelease, nextPageCursor, parseReleaseRefs, releasePipeline, releaseStage } from './release-types.js';
import { queryWorkItems } from './query.js';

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
  releases?: ReleaseConnection | null;
}

interface LinearReleaseNode extends Omit<WorkRelease, 'pipeline'> {
  pipeline: WorkReleasePipeline & { slugId?: string };
}

function toWorkRelease(node: LinearReleaseNode): WorkRelease {
  const { slugId, ...pipeline } = node.pipeline;
  return { ...node, pipeline: { ...pipeline, slug: slugId ?? pipeline.slug } };
}

interface ReleaseConnection {
  nodes: LinearReleaseNode[];
  pageInfo?: { hasNextPage: boolean; endCursor?: string | null };
}

interface IssueConnection {
  nodes: LinearIssueNode[];
  pageInfo?: { hasNextPage: boolean; endCursor?: string | null };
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
  releases(first: 250) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      version
      url
      targetDate
      startAt
      completedAt
      canceledAt
      pipeline { id name slugId type isProduction rolloverIssuesOnCompletion url }
      stage { id name type position frozen }
    }
  }
`;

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
    team: node.team?.key ?? undefined,
    project: node.project?.name ?? undefined,
    assignee: node.assignee?.name ?? undefined,
    labels: (node.labels?.nodes ?? []).map((label) => label.name ?? '').filter(Boolean),
    acceptance: extractAcceptance(description),
    ...(node.releases?.nodes && node.releases.nodes.length > 0 ? { releases: node.releases.nodes.map(toWorkRelease) } : {}),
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

  const RELEASE_FIELDS = `
    id
    name
    version
    url
    targetDate
    startAt
    completedAt
    canceledAt
    pipeline { id name slugId type isProduction rolloverIssuesOnCompletion url }
    stage { id name type position frozen }
  `;

  async function releasePages(releaseOptions: WorkReleaseListOptions = {}): Promise<WorkRelease[]> {
    const query = `query WorkReleases($first: Int!, $after: String) {
      releases(first: $first, after: $after) {
        nodes { ${RELEASE_FIELDS} }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    const releases: LinearReleaseNode[] = [];
    const cursors = new Set<string>();
    let after: string | null = null;
    do {
      const data: { releases: ReleaseConnection } = await graphql<{ releases: ReleaseConnection }>(query, { first: 250, after });
      releases.push(...data.releases.nodes);
      after = nextPageCursor(data.releases.pageInfo, cursors, 'Linear releases');
    } while (after);
    return releases.map(toWorkRelease).filter(
      (release) => releasePipeline(release, releaseOptions.pipeline) && releaseStage(release, releaseOptions.stage),
    );
  }

  async function resolveReleaseRefs(refs: readonly string[]): Promise<WorkRelease[]> {
    if (refs.some((ref) => !ref.trim())) throw new WorkItemError('Release reference cannot be empty.');
    if (refs.length === 0) return [];
    const available = await releasePages();
    const seen = new Set<string>();
    return refs.map((ref) => {
      const byId = available.find((release) => release.id === ref);
      if (byId) {
        if (seen.has(byId.id)) return undefined;
        seen.add(byId.id);
        return byId;
      }
      const matches = available.filter((release) => matchesRelease(release, ref));
      if (matches.length === 0) throw new WorkItemError(`Linear release '${ref}' not found.`);
      if (matches.length > 1) throw new WorkItemError(`Linear release '${ref}' is ambiguous; use its release ID.`);
      const release = matches[0]!;
      if (seen.has(release.id)) return undefined;
      seen.add(release.id);
      return release;
    }).filter((release): release is WorkRelease => release !== undefined);
  }

  async function issuesForReleases(releases: readonly WorkRelease[]): Promise<WorkItem[]> {
    const issues = new Map<string, { issue: LinearIssueNode; releaseIds: Set<string> }>();
    for (const release of releases) {
      const query = `query WorkReleaseIssues($id: String!, $first: Int!, $after: String) {
        release(id: $id) {
          issues(first: $first, after: $after) {
            nodes { ${ISSUE_FIELDS} }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`;
      const cursors = new Set<string>();
      let after: string | null = null;
      do {
        const data: { release: { issues: IssueConnection } | null } = await graphql<{ release: { issues: IssueConnection } | null }>(query, {
          id: release.id,
          first: 250,
          after,
        });
        if (!data.release) throw new WorkItemError(`Linear release '${release.id}' disappeared while listing issues.`);
        for (const issue of data.release.issues.nodes) {
          const key = issue.id || issue.identifier;
          const entry = issues.get(key) ?? { issue, releaseIds: new Set<string>() };
          entry.releaseIds.add(release.id);
          issues.set(key, entry);
        }
        after = nextPageCursor(data.release.issues.pageInfo, cursors, `Linear release '${release.id}' issues`);
      } while (after);
    }
    return Promise.all([...issues.values()].map(async ({ issue, releaseIds }) => {
      const item = await toCompleteWorkItem(issue);
      const links = [...(item.releases ?? [])];
      const knownIds = new Set(links.map((release) => release.id));
      for (const release of releases) {
        if (releaseIds.has(release.id) && !knownIds.has(release.id)) links.push(release);
      }
      return { ...item, ...(links.length > 0 ? { releases: links } : {}) };
    }));
  }

  async function issueReleasePages(issueId: string, initial?: ReleaseConnection | null): Promise<WorkRelease[]> {
    const nodes = [...(initial?.nodes ?? [])];
    const cursors = new Set<string>();
    let after = nextPageCursor(initial?.pageInfo, cursors, `Linear issue '${issueId}' releases`);
    while (after !== null) {
      const data: { issue: { releases: ReleaseConnection } | null } = await graphql<{ issue: { releases: ReleaseConnection } | null }>(
        `query WorkIssueReleases($id: String!, $first: Int!, $after: String) {
          issue(id: $id) {
            releases(first: $first, after: $after) {
              nodes { ${RELEASE_FIELDS} }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
        { id: issueId, first: 250, ...(after ? { after } : {}) },
      );
      if (!data.issue) throw new WorkItemError(`Linear issue '${issueId}' disappeared while listing releases.`);
      nodes.push(...data.issue.releases.nodes);
      after = nextPageCursor(data.issue.releases.pageInfo, cursors, `Linear issue '${issueId}' releases`);
    }
    return nodes.map(toWorkRelease);
  }

  async function toCompleteWorkItem(node: LinearIssueNode): Promise<WorkItem> {
    const item = toWorkItem(node);
    const releases = await issueReleasePages(node.id || node.identifier, node.releases);
    return { ...item, ...(releases.length > 0 ? { releases } : {}) };
  }

  async function getItem(id: string): Promise<WorkItem> {
    const data = await graphql<{ issue: LinearIssueNode | null }>(GET_QUERY, {
      id: id.replace(/^linear:/, ''),
    });
    if (!data.issue) throw new WorkItemError(`Linear issue '${id}' not found.`);
    return toCompleteWorkItem(data.issue);
  }

  return {
    source: 'linear',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      const hasReleaseFilter =
        listOptions.release !== undefined || listOptions.releasePipeline !== undefined || listOptions.releaseStage !== undefined;
      if (hasReleaseFilter) {
        const requestedReleases =
          listOptions.release === undefined
            ? await releasePages({ pipeline: listOptions.releasePipeline, stage: listOptions.releaseStage })
            : (await resolveReleaseRefs(parseReleaseRefs(listOptions.release))).filter(
                (release) =>
                  releasePipeline(release, listOptions.releasePipeline) && releaseStage(release, listOptions.releaseStage),
              );
        // The connection establishes membership, separately from the issue's
        // denormalized (and potentially paged) `releases` selection.
        return queryWorkItems(await issuesForReleases(requestedReleases), {
          ...listOptions,
          release: undefined,
          releasePipeline: undefined,
          releaseStage: undefined,
        });
      }
      const first = Math.min(Math.max(listOptions.limit ?? 25, 1), 100);
      const data = await graphql<{ issues: { nodes: LinearIssueNode[] } }>(LIST_QUERY, { first });
      let items = data.issues.nodes.map(toWorkItem);
      if (listOptions.status) items = items.filter((item) => item.status === listOptions.status);
      if (listOptions.limit !== undefined) items = items.slice(0, Math.max(0, listOptions.limit));
      return items;
    },

    listReleases: releasePages,

    async getRelease(ref: string): Promise<WorkRelease> {
      return (await resolveReleaseRefs([ref]))[0]!;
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
          ...(input.releases !== undefined
            ? { releaseIds: (await resolveReleaseRefs(input.releases)).map((release) => release.id) }
            : {}),
        },
      });
      if (!data.issueCreate.success || !data.issueCreate.issue) {
        throw new WorkItemError('Linear issueCreate did not succeed.');
      }
      return toCompleteWorkItem(data.issueCreate.issue);
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      const issueId = id.replace(/^linear:/, '');
      const update: Record<string, unknown> = {};
      if (input.status) update.stateId = await resolveStateId(issueId, input.status);
      if (input.releases !== undefined) {
        if (input.releases.length === 0) {
          update.releaseIds = [];
        } else {
          update.releaseIds = (await resolveReleaseRefs(input.releases)).map((release) => release.id);
        }
      }
      let updated: WorkItem | undefined;
      if (Object.keys(update).length > 0) {
        const data = await graphql<{
          issueUpdate: { success: boolean; issue: LinearIssueNode | null };
        }>(UPDATE_MUTATION, { id: issueId, input: update });
        if (!data.issueUpdate.success || !data.issueUpdate.issue) {
          throw new WorkItemError('Linear issueUpdate did not succeed.');
        }
        updated = await toCompleteWorkItem(data.issueUpdate.issue);
        if (input.releases !== undefined) {
          const linkedIds = new Set(updated.releases?.map((release) => release.id));
          const missing = (update.releaseIds as string[]).filter((releaseId) => !linkedIds.has(releaseId));
          if (missing.length > 0) {
            throw new WorkItemError(
              `Linear issue '${issueId}' is not linked to release '${missing.join(', ')}' after update.`,
            );
          }
        }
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
