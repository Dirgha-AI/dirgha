/**
 * work/linear-provider.ts — Linear issues as work items over the GraphQL API.
 *
 * Full read/write issue integration: fields, labels, estimates, parents,
 * bidirectional relations and comments. Linear owns these records; this
 * adapter never invents unsupported values or stores an API key. `fetchImpl`
 * is injectable so offline tests exercise the real queries and variables.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { queryWorkItems } from './query.js';
import {
  WorkItemError,
  extractAcceptance,
  type WorkComment,
  type WorkCommentPage,
  type WorkItem,
  type WorkItemCreateInput,
  type WorkItemListOptions,
  type WorkItemProvider,
  type WorkItemStatus,
  type WorkItemUpdateInput,
  type WorkRelation,
  type WorkRelationType,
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

interface LinearActor {
  id?: string | null;
  name?: string | null;
  email?: string | null;
}

interface LinearPageInfo {
  hasNextPage?: boolean;
  endCursor?: string | null;
}

export interface LinearIssueNode {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url?: string | null;
  priority?: number | null;
  estimate?: number | null;
  createdAt?: string | null;
  completedAt?: string | null;
  updatedAt?: string | null;
  slaBreachesAt?: string | null;
  slaStartedAt?: string | null;
  slaMediumRiskAt?: string | null;
  slaType?: string | null;
  state?: { name?: string | null; type?: string | null } | null;
  team?: { id?: string | null; key?: string | null; name?: string | null } | null;
  project?: { id?: string | null; name?: string | null } | null;
  assignee?: LinearActor | null;
  delegate?: LinearActor | null;
  creator?: LinearActor | null;
  parent?: { id?: string | null; identifier?: string | null } | null;
  cycle?: {
    id?: string | null;
    name?: string | null;
    number?: number | null;
    startsAt?: string | null;
    endsAt?: string | null;
    isActive?: boolean | null;
    completedAt?: string | null;
  } | null;
  labels?: { nodes?: Array<{ id?: string | null; name?: string | null }> } | null;
  relations?: { nodes?: LinearRelation[] } | null;
  inverseRelations?: { nodes?: LinearInverseRelation[] } | null;
  comments?: LinearCommentConnection | null;
}

interface LinearRelation {
  id: string;
  type: string;
  relatedIssue?: { id?: string | null; identifier?: string | null } | null;
}

interface LinearInverseRelation {
  id: string;
  type: string;
  issue?: { id?: string | null; identifier?: string | null } | null;
}

interface LinearCommentNode {
  id: string;
  body: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  user?: LinearActor | null;
  children?: { nodes?: LinearCommentNode[] } | null;
}

interface LinearCommentConnection {
  nodes?: LinearCommentNode[];
  pageInfo?: LinearPageInfo;
}

const ISSUE_FIELDS = `
  id
  identifier
  title
  description
  url
  priority
  estimate
  createdAt
  completedAt
  updatedAt
  slaBreachesAt
  slaStartedAt
  slaMediumRiskAt
  slaType
  state { name type }
  team { id key name }
  project { id name }
  creator { id name email }
  assignee { id name email }
  delegate { id name email }
  parent { id identifier }
  cycle { id name number startsAt endsAt isActive completedAt }
  labels(first: 100) { nodes { id name } }
  relations(first: 100) { nodes { id type relatedIssue { id identifier } } }
  inverseRelations(first: 100) { nodes { id type issue { id identifier } } }
`;

const COMMENT_FIELDS = `
  id
  body
  createdAt
  updatedAt
  user { id name email }
`;

const COMMENTS_SELECTION = `(first: $commentsFirst, after: $commentsAfter) {
  nodes { ${COMMENT_FIELDS} children(first: 100) { nodes { id body createdAt updatedAt user { id name email } } } }
  pageInfo { hasNextPage endCursor }
}`;

const LIST_QUERY = `query WorkItems($first: Int!, $after: String, $parentId: ID) {
  issues(first: $first, after: $after, orderBy: updatedAt, filter: { parent: { id: { eq: $parentId } } }) {
    nodes { ${ISSUE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const LIST_ALL_QUERY = `query WorkItems($first: Int!, $after: String) {
  issues(first: $first, after: $after, orderBy: updatedAt) {
    nodes { ${ISSUE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const GET_QUERY = `query WorkItem($id: String!, $commentsFirst: Int!, $commentsAfter: String) {
  issue(id: $id) {
    ${ISSUE_FIELDS}
    comments${COMMENTS_SELECTION}
  }
}`;

const FIELDS_QUERY = `query WorkItemFields($id: String!) {
  issue(id: $id) { ${ISSUE_FIELDS} }
}`;

const COMMENTS_QUERY = `query WorkComments($id: String!, $commentsFirst: Int!, $commentsAfter: String) {
  issue(id: $id) {
    comments${COMMENTS_SELECTION}
  }
}`;

const TEAM_QUERY = `query Team($id: String!) { team(id: $id) { id key name } }`;
const MEMBERS_QUERY = `query TeamMembers($teamId: ID!) { team(id: $teamId) { members { nodes { id name email } } } }`;
const LABELS_QUERY = `query TeamLabels($teamId: ID!) { team(id: $teamId) { labels { nodes { id name } } } }`;
const PROJECTS_QUERY = `query Projects { projects { nodes { id name } } }`;
const CYCLES_QUERY = `query TeamCycles($teamId: ID!) { team(id: $teamId) { cycles { nodes { id name number } } } }`;
const TEAMS_QUERY = `query Teams { teams { nodes { id key name } } }`;
const STATES_QUERY = `query WorkflowStates($teamId: ID!) {
  workflowStates(filter: { team: { id: { eq: $teamId } } }) { nodes { id name type } }
}`;

const CREATE_MUTATION = `mutation IssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } }
}`;

const UPDATE_MUTATION = `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } }
}`;

const RELATION_MUTATION = `mutation IssueRelationCreate($input: IssueRelationCreateInput!) {
  issueRelationCreate(input: $input) { success issueRelation { id type } }
}`;
const UNRELATE_MUTATION = `mutation IssueRelationDelete($id: String!) {
  issueRelationDelete(id: $id) { success }
}`;
const COMMENT_MUTATION = `mutation CommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) { success }
}`;

export function mapLinearState(type: string | null | undefined, name: string | null | undefined): WorkItemStatus {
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

export function linearTypeForStatus(status: WorkItemStatus): string {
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

function actorMap(actor: LinearActor | null | undefined) {
  if (!actor || (!actor.id && !actor.name && !actor.email)) return undefined;
  return {
    ...(actor.name ? { name: actor.name } : {}),
    ...(actor.id ? { id: actor.id } : {}),
    ...(actor.email ? { email: actor.email } : {}),
  };
}

function relation(type: WorkRelationType, node: { id?: string | null; identifier?: string | null } | null | undefined) {
  if (!node?.identifier && !node?.id) return undefined;
  return { type, item: `linear:${node.identifier ?? node.id}` };
}

export function mapLinearRelations(node: Pick<LinearIssueNode, 'relations' | 'inverseRelations'>): WorkRelation[] {
  const outgoing = (node.relations?.nodes ?? []).map((entry) => {
    const type = entry.type === 'blocks' ? 'blocks' : entry.type === 'related' ? 'related' : entry.type === 'duplicate' ? 'duplicate' : undefined;
    return type ? relation(type, entry.relatedIssue) : undefined;
  });
  const incoming = (node.inverseRelations?.nodes ?? []).map((entry) => {
    const type = entry.type === 'blocks' ? 'blocked_by' : entry.type === 'related' ? 'related' : entry.type === 'duplicate' ? 'duplicate' : undefined;
    return type ? relation(type, entry.issue) : undefined;
  });
  return [...outgoing, ...incoming].filter((entry): entry is WorkRelation => entry !== undefined);
}

function mapComment(node: LinearCommentNode, parentId?: string): WorkComment {
  const actor = actorMap(node.user);
  return {
    id: node.id,
    body: node.body,
    at: node.createdAt ?? node.updatedAt ?? '',
    ...(actor?.name || actor?.email || actor?.id ? { author: actor.name ?? actor.email ?? actor.id } : {}),
    ...(actor ? { actor } : {}),
    ...(parentId ? { parentId } : {}),
    ...(node.children?.nodes?.length ? { replies: node.children.nodes.map((reply) => mapComment(reply, node.id)) } : {}),
  };
}

export function toLinearWorkItem(node: LinearIssueNode): WorkItem {
  const description = node.description ?? '';
  const creator = actorMap(node.creator);
  const delegate = actorMap(node.delegate);
  const assignee = actorMap(node.assignee);
  return {
    source: 'linear',
    id: `linear:${node.identifier}`,
    externalId: node.identifier,
    nativeId: node.id,
    title: node.title,
    description,
    ...(creator ? { creator } : {}),
    ...(delegate ? { delegate } : {}),
    url: node.url ?? undefined,
    status: mapLinearState(node.state?.type, node.state?.name),
    priority: node.priority ?? undefined,
    estimate: node.estimate ?? undefined,
    team: node.team?.key ?? undefined,
    project: node.project?.name ?? undefined,
    assignee: assignee?.name ?? assignee?.email ?? assignee?.id,
    ...(assignee ? { assigneeActor: assignee } : {}),
    labels: (node.labels?.nodes ?? []).map((label) => label.name ?? '').filter(Boolean),
    acceptance: extractAcceptance(description),
    parent: node.parent?.identifier ? `linear:${node.parent.identifier}` : undefined,
    parentNativeId: node.parent?.id ?? undefined,
    cycle: node.cycle?.name ?? undefined,
    relations: mapLinearRelations(node),
    comments: node.comments ? (node.comments.nodes ?? []).map((entry) => mapComment(entry)) : undefined,
    ...(node.slaBreachesAt || node.slaStartedAt || node.slaMediumRiskAt || node.slaType
      ? { sla: { startedAt: node.slaStartedAt ?? undefined, mediumRiskAt: node.slaMediumRiskAt ?? undefined, breachesAt: node.slaBreachesAt ?? undefined, type: node.slaType ?? undefined } }
      : {}),
    createdAt: node.createdAt ?? undefined,
    completedAt: node.completedAt ?? undefined,
    updatedAt: node.updatedAt ?? undefined,
  };
}

export function createLinearProvider(options: LinearProviderOptions): WorkItemProvider {
  const endpoint = options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const authorization = options.accessToken ? `Bearer ${options.accessToken}` : options.apiKey;
  if (!authorization) {
    throw new WorkItemError('Linear provider requires an API key or access token (set LINEAR_API_KEY or DIRGHA_LINEAR_API_KEY).');
  }
  if (typeof fetchImpl !== 'function') throw new WorkItemError('Linear provider requires a fetch implementation.');
  const authHeader: string = authorization;

  async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ query, variables }),
    });
    const text = await response.text();
    let parsed: { data?: T; errors?: Array<{ message?: string }> };
    try {
      parsed = JSON.parse(text) as { data?: T; errors?: Array<{ message?: string }> };
    } catch {
      throw new WorkItemError(`Linear API returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }
    if (!response.ok || (parsed.errors && parsed.errors.length > 0)) {
      const detail = (parsed.errors ?? []).map((entry) => entry.message ?? 'unknown error').join('; ');
      throw new WorkItemError(`Linear API error (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
    }
    if (!parsed.data) throw new WorkItemError('Linear API returned no data.');
    return parsed.data;
  }

  function nativeId(id: string) {
    return id.trim().replace(/^linear:/i, '');
  }

  async function rawIssue(
    id: string,
    withComments = false,
    commentsFirst = 25,
    commentsAfter?: string,
  ): Promise<LinearIssueNode> {
    const response = await graphql<{ issue: LinearIssueNode | null }>(
      withComments && (commentsFirst !== 25 || commentsAfter !== undefined) ? COMMENTS_QUERY : withComments ? GET_QUERY : FIELDS_QUERY,
      { id: nativeId(id), commentsFirst, ...(commentsAfter !== undefined ? { commentsAfter } : {}) },
    );
    if (!response.issue) throw new WorkItemError(`Linear issue '${id}' not found.`);
    return response.issue;
  }

  async function getItem(id: string): Promise<WorkItem> {
    const node = await rawIssue(id, true);
    const firstPage = node.comments;
    if (!firstPage?.pageInfo?.hasNextPage) return toLinearWorkItem(node);
    const comments = [...(firstPage.nodes ?? [])];
    let after = firstPage.pageInfo.endCursor ?? undefined;
    let hasMore: boolean = firstPage.pageInfo.hasNextPage;
    while (hasMore) {
      if (!after) throw new WorkItemError('Linear comment pagination returned no cursor even though more pages exist.');
      const page = await rawIssue(id, true, 100, after);
      if (!page.comments) throw new WorkItemError('Linear comment pagination returned no comment data.');
      comments.push(...(page.comments.nodes ?? []));
      hasMore = page.comments.pageInfo?.hasNextPage ?? false;
      after = page.comments.pageInfo?.endCursor ?? undefined;
    }
    return toLinearWorkItem({ ...node, comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: after ?? null } } });
  }

  async function resolveTeamId(teamKeyOrId: string): Promise<string> {
    const direct = await graphql<{ team?: { id: string; key: string; name: string } | null }>(TEAM_QUERY, { id: teamKeyOrId }).catch(() => undefined);
    if (direct?.team) return direct.team.id;
    const data = await graphql<{ teams: { nodes: Array<{ id: string; key: string; name: string }> } }>(TEAMS_QUERY, {});
    const wanted = teamKeyOrId.toLowerCase();
    const team = data.teams.nodes.find((entry) => [entry.id, entry.key, entry.name].some((value) => value.toLowerCase() === wanted));
    if (!team) throw new WorkItemError(`Linear team '${teamKeyOrId}' not found.`);
    return team.id;
  }

  async function resolveStateId(teamId: string, status: WorkItemStatus): Promise<string> {
    const states = await graphql<{ workflowStates: { nodes: Array<{ id: string; name: string; type: string }> } }>(STATES_QUERY, { teamId });
    const wantedType = linearTypeForStatus(status);
    const candidates = states.workflowStates.nodes.filter((state) => state.type.toLowerCase() === wantedType);
    const preferred = status === 'in_review'
      ? candidates.find((state) => /review/i.test(state.name))
      : candidates.find((state) => !/review/i.test(state.name));
    if (!preferred) {
      throw new WorkItemError(status === 'in_review'
        ? `Linear team has no In Review workflow state; refusing to lose 'in_review' in a generic started state.`
        : `Linear team has no workflow state of type '${wantedType}' for status '${status}'.`);
    }
    return preferred.id;
  }

  async function resolveMemberId(teamId: string, who: string | undefined): Promise<string | null | undefined> {
    if (who === undefined) return undefined;
    if (who.trim() === '') return null;
    const data = await graphql<{ team?: { members: { nodes: Array<{ id: string; name: string; email?: string }> } } | null }>(MEMBERS_QUERY, { teamId });
    const wanted = who.trim().toLowerCase();
    const person = data.team?.members.nodes.find((entry) => [entry.id, entry.name, entry.email ?? ''].some((value) => value.toLowerCase() === wanted));
    if (!person) throw new WorkItemError(`Linear team member '${who}' not found.`);
    return person.id;
  }

  async function resolveLabelIds(teamId: string, labels: string[]): Promise<string[]> {
    const data = await graphql<{ team?: { labels: { nodes: Array<{ id: string; name: string }> } } | null }>(LABELS_QUERY, { teamId });
    const available = data.team?.labels.nodes ?? [];
    return labels.map((label) => {
      const match = available.find((entry) => entry.id === label || entry.name.toLowerCase() === label.toLowerCase());
      if (!match) throw new WorkItemError(`Linear label '${label}' does not exist in team '${teamId}'.`);
      return match.id;
    });
  }

  async function resolveProjectId(project: string | undefined): Promise<string | null | undefined> {
    if (project === undefined) return undefined;
    if (project.trim() === '') return null;
    const data = await graphql<{ projects: { nodes: Array<{ id: string; name: string }> } }>(PROJECTS_QUERY, {});
    const wanted = project.toLowerCase();
    const match = data.projects.nodes.find((entry) => entry.id === project || entry.name.toLowerCase() === wanted);
    if (!match) throw new WorkItemError(`Linear project '${project}' not found.`);
    return match.id;
  }

  async function resolveCycleId(teamId: string, cycle: string | null | undefined): Promise<string | null | undefined> {
    if (cycle === undefined) return undefined;
    if (cycle === null || cycle.trim() === '') return null;
    const data = await graphql<{ team?: { cycles: { nodes: Array<{ id: string; name: string; number: number }> } } | null }>(CYCLES_QUERY, { teamId });
    const wanted = cycle.toLowerCase();
    const match = data.team?.cycles.nodes.find((entry) => entry.id === cycle || entry.name.toLowerCase() === wanted || String(entry.number) === cycle);
    if (!match) throw new WorkItemError(`Linear cycle '${cycle}' not found in team '${teamId}'.`);
    return match.id;
  }

  function validateEstimate(estimate: number | null | undefined) {
    if (estimate === undefined) return undefined;
    if (estimate === null) return null;
    if (!Number.isInteger(estimate) || estimate < 0 || estimate > 64) throw new WorkItemError('Linear estimate must be an integer from 0 to 64.');
    return estimate;
  }

  async function mutateFields(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
    const issueId = nativeId(id);
    const current = await rawIssue(issueId, false);
    const teamId = input.team
      ? await resolveTeamId(input.team)
      : current.team?.id ?? (current.team?.key ? await resolveTeamId(current.team.key) : undefined);
    if (!teamId) throw new WorkItemError(`Linear issue '${id}' has no team.`);
    const update: Record<string, unknown> = {};
    if (input.team) update.teamId = teamId;
    if (input.title !== undefined) {
      if (!input.title.trim()) throw new WorkItemError('Work item title is required.');
      update.title = input.title.trim();
    }
    if (input.description !== undefined) update.description = input.description;
    if (input.priority !== undefined) {
      if (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 4) throw new WorkItemError('Linear priority must be an integer from 0 to 4.');
      update.priority = input.priority;
    }
    if (input.status) update.stateId = await resolveStateId(teamId, input.status);
    if (input.project !== undefined) update.projectId = await resolveProjectId(input.project);
    if (input.cycle !== undefined) update.cycleId = await resolveCycleId(teamId, input.cycle);
    if (input.parent !== undefined) {
      const parent = input.parent === null || input.parent.trim() === '' ? null : nativeId(input.parent);
      if (parent !== null) {
        if (parent === current.id || parent === current.identifier) throw new WorkItemError('A Linear issue cannot be its own parent.');
        let ancestor = await rawIssue(parent, false);
        for (let depth = 0; depth < 100; depth += 1) {
          if (ancestor.id === current.id || ancestor.identifier === current.identifier) throw new WorkItemError('Linear sub-issue parent would create a cycle.');
          if (!ancestor.parent) break;
          ancestor = await rawIssue(ancestor.parent.id ?? ancestor.parent.identifier ?? '', false);
        }
      }
      update.parentId = parent;
    }
    if (input.estimate !== undefined) update.estimate = validateEstimate(input.estimate);
    if (input.assignee !== undefined) update.assigneeId = await resolveMemberId(teamId, input.assignee);
    if (input.delegate !== undefined) update.delegateId = await resolveMemberId(teamId, input.delegate);
    const labelNames = input.labels ?? (input.team ? current.labels?.nodes?.map((entry) => entry.name ?? '').filter(Boolean) : undefined);
    if (labelNames !== undefined) update.labelIds = await resolveLabelIds(teamId, labelNames);
    for (const entry of input.addRelations ?? []) await relate(issueId, entry.type, entry.item);
    for (const entry of input.removeRelations ?? []) await unrelate(issueId, entry.type, entry.item);
    if (Object.keys(update).length === 0) return getItem(id);
    const data = await graphql<{ issueUpdate?: { success: boolean; issue: LinearIssueNode | null } | null }>(UPDATE_MUTATION, { id: issueId, input: update });
    if (!data.issueUpdate?.success || !data.issueUpdate.issue) throw new WorkItemError('Linear issueUpdate did not succeed.');
    // The detail query also supplies comments and the authoritative relation direction.
    return getItem(id);
  }

  function nativeRelation(type: WorkRelationType): 'blocks' | 'related' | 'duplicate' {
    return type === 'blocked_by' ? 'blocks' : type;
  }

  async function relate(id: string, type: WorkRelationType, other: string): Promise<WorkItem> {
    const input = type === 'blocked_by'
      ? { issueId: nativeId(other), relatedIssueId: nativeId(id), type: 'blocks' }
      : { issueId: nativeId(id), relatedIssueId: nativeId(other), type: nativeRelation(type) };
    const data = await graphql<{ issueRelationCreate?: { success: boolean } | null }>(RELATION_MUTATION, { input });
    if (!data.issueRelationCreate?.success) throw new WorkItemError('Linear issueRelationCreate did not succeed.');
    return getItem(id);
  }

  async function unrelate(id: string, type: WorkRelationType, other: string): Promise<WorkItem> {
    const node = await rawIssue(id, false);
    const otherNative = nativeId(other);
    const normalizedOther = otherNative.toLowerCase();
    const matches = (entry: { id?: string | null; identifier?: string | null } | null | undefined) =>
      [entry?.id, entry?.identifier].some((candidate) => candidate?.toLowerCase() === normalizedOther);
    const target = type === 'blocked_by'
      ? node.inverseRelations?.nodes?.find((entry) => entry.type === 'blocks' && matches(entry.issue))
      : type === 'blocks'
        ? node.relations?.nodes?.find((entry) => entry.type === 'blocks' && matches(entry.relatedIssue))
        : [
            ...(node.relations?.nodes ?? []).map((entry) => ({ id: entry.id, type: entry.type, relatedIssue: entry.relatedIssue })),
            ...(node.inverseRelations?.nodes ?? []).map((entry) => ({ id: entry.id, type: entry.type, relatedIssue: entry.issue })),
          ].find((entry) => entry.type === nativeRelation(type) && matches(entry.relatedIssue));
    if (!target) throw new WorkItemError(`Linear ${type} relation with '${other}' not found.`);
    const data = await graphql<{ issueRelationDelete?: { success: boolean } | null }>(UNRELATE_MUTATION, { id: target.id });
    if (!data.issueRelationDelete?.success) throw new WorkItemError('Linear issueRelationDelete did not succeed.');
    return getItem(id);
  }

  async function listComments(id: string, listOptions: { cursor?: string; limit?: number } = {}): Promise<WorkCommentPage> {
    const limit = listOptions.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new WorkItemError('Comment limit must be an integer from 1 to 100.');
    const data = await graphql<{ issue?: { comments: LinearCommentConnection } | null }>(COMMENTS_QUERY, { id: nativeId(id), commentsFirst: limit, ...(listOptions.cursor !== undefined ? { commentsAfter: listOptions.cursor } : {}) });
    if (!data.issue) throw new WorkItemError(`Linear issue '${id}' not found.`);
    return {
      comments: (data.issue.comments.nodes ?? []).map((entry) => mapComment(entry)),
      nextCursor: data.issue.comments.pageInfo?.endCursor ?? undefined,
      hasMore: data.issue.comments.pageInfo?.hasNextPage ?? false,
    };
  }

  async function addComment(id: string, body: string): Promise<void> {
    if (!body.trim()) throw new WorkItemError('Comment body is required.');
    const data = await graphql<{ commentCreate?: { success: boolean } | null }>(COMMENT_MUTATION, { input: { issueId: nativeId(id), body } });
    if (!data.commentCreate?.success) throw new WorkItemError('Linear commentCreate did not succeed.');
  }

  const provider: WorkItemProvider = {
    source: 'linear',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      if (listOptions.limit === 0) return [];
      const requestedLimit = listOptions.limit ?? Number.MAX_SAFE_INTEGER;
      const pageSize = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 100, 1), 100);
      const parentId = listOptions.parent !== undefined ? (await rawIssue(listOptions.parent)).id : undefined;
      const items: WorkItem[] = [];
      let after: string | undefined;
      while (true) {
        const variables: Record<string, unknown> = { first: pageSize, after };
        if (parentId) variables.parentId = parentId;
        const data = await graphql<{ issues: { nodes: LinearIssueNode[]; pageInfo: LinearPageInfo } }>(parentId ? LIST_QUERY : LIST_ALL_QUERY, variables);
        const page = data.issues.nodes.map(toLinearWorkItem);
        items.push(...page);
        const matches = queryWorkItems(items, listOptions);
        if (matches.length >= requestedLimit || !data.issues.pageInfo?.hasNextPage) break;
        after = data.issues.pageInfo?.endCursor ?? undefined;
        if (!after) throw new WorkItemError('Linear issue pagination returned no cursor even though more pages exist.');
      }
      return queryWorkItems(items, listOptions);
    },

    get: getItem,

    async create(input: WorkItemCreateInput): Promise<WorkItem> {
      if (!input.title || input.title.trim() === '') throw new WorkItemError('Work item title is required.');
      const teamKey = input.team ?? options.defaultTeam;
      if (!teamKey) throw new WorkItemError('Linear issue creation requires --team <key>.');
      const teamId = await resolveTeamId(teamKey);
      if (input.priority !== undefined && (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 4)) throw new WorkItemError('Linear priority must be an integer from 0 to 4.');
      const create: Record<string, unknown> = {
        teamId,
        title: input.title.trim(),
        description: input.description ?? '',
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.estimate !== undefined ? { estimate: validateEstimate(input.estimate) } : {}),
        ...(input.parent !== undefined ? { parentId: input.parent === null || input.parent.trim() === '' ? null : nativeId(input.parent) } : {}),
        ...(input.status ? { stateId: await resolveStateId(teamId, input.status) } : {}),
        ...(input.assignee !== undefined ? { assigneeId: await resolveMemberId(teamId, input.assignee) } : {}),
        ...(input.delegate !== undefined ? { delegateId: await resolveMemberId(teamId, input.delegate) } : {}),
        ...(input.project !== undefined ? { projectId: await resolveProjectId(input.project) } : {}),
        ...(input.cycle !== undefined ? { cycleId: await resolveCycleId(teamId, input.cycle) } : {}),
        ...(input.labels !== undefined ? { labelIds: await resolveLabelIds(teamId, input.labels) } : {}),
      };
      const data = await graphql<{ issueCreate?: { success: boolean; issue: LinearIssueNode | null } | null }>(CREATE_MUTATION, { input: create });
      if (!data.issueCreate?.success || !data.issueCreate.issue) throw new WorkItemError('Linear issueCreate did not succeed.');
      return toLinearWorkItem(data.issueCreate.issue);
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      const updated = Object.keys(input).some((key) => key !== 'comment' && key !== 'repo')
        ? await mutateFields(id, input)
        : await getItem(id);
      if (input.comment) await addComment(id, input.comment);
      return input.comment ? getItem(id) : updated;
    },

    comment: addComment,

    relate,
    unrelate,
    listComments,

    async close(id: string, closeOptions?: { comment?: string }): Promise<WorkItem> {
      return provider.update(id, { status: 'done', ...(closeOptions?.comment ? { comment: closeOptions.comment } : {}) });
    },
  };
  return provider;
}
