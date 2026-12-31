/**
 * work/linear-provider.ts — Linear issues as work items over the GraphQL API.
 *
 * The provider is read/write: list, get, create, update fields and comment.
 * Parent/child relationships use Linear's native parentId and children rather
 * than a separate Dirgha planning hierarchy. It never stores the API key; the
 * caller passes it in (CLI reads LINEAR_API_KEY or DIRGHA_LINEAR_API_KEY).
 * fetchImpl is injectable so offline tests exercise the exact queries and
 * variables without a network.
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
} from "./types.js";

export const LINEAR_GRAPHQL_ENDPOINT = "https://api.linear.app/graphql";

export interface LinearProviderOptions {
  /** Personal API key (sent as `Authorization: <key>`). */
  apiKey?: string;
  /** OAuth access token (sent as `Authorization: Bearer <token>`). */
  accessToken?: string;
  /** Override in development fixtures; production only sends explicit HTTP(S) URLs. */
  endpoint?: string;
  fetchImpl?: typeof fetch;
  /** Default team key for `create` when the input omits one. */
  defaultTeam?: string;
}

export interface LinearIssueState {
  id?: string;
  name?: string | null;
  type?: string | null;
}

interface LinearPageInfo {
  hasNextPage: boolean;
  endCursor?: string | null;
}

interface LinearIssueRef {
  id: string;
  identifier?: string | null;
  team?: {
    id?: string | null;
    key?: string | null;
    name?: string | null;
  } | null;
  parent?: LinearIssueRef | null;
}

export interface LinearIssueNode extends LinearIssueRef {
  identifier: string;
  title: string;
  description?: string | null;
  url?: string | null;
  priority?: number | null;
  estimate?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  completedAt?: string | null;
  canceledAt?: string | null;
  state?: LinearIssueState | null;
  project?: { id?: string; name?: string | null } | null;
  parent?: LinearIssueRef | null;
  children?: {
    nodes?: Array<LinearIssueNode | null> | null;
    pageInfo?: LinearPageInfo;
  } | null;
  cycle?: {
    id?: string | null;
    name?: string | null;
    number?: number | null;
  } | null;
  assignee?: { id?: string; name?: string | null } | null;
  labels?: {
    nodes?: Array<{ id?: string; name?: string | null } | null>;
  } | null;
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
  updatedAt
  completedAt
  canceledAt
  state { id name type }
  team { id key name }
  project { id name }
  parent { id identifier team { id key name } }
  cycle { id name number }
  assignee { id name }
  labels { nodes { id name } }
`;

const CHILD_ISSUE_FIELDS = `
  id identifier title description url priority estimate createdAt updatedAt completedAt canceledAt
  state { id name type }
  team { id key name }
  project { id name }
  parent { id identifier team { id key name } }
  cycle { id name number }
  assignee { id name }
  labels { nodes { id name } }
`;

const LIST_QUERY = `query WorkItems($first: Int!, $filter: IssueFilter) {
  issues(first: $first, orderBy: updatedAt, filter: $filter) {
    nodes { ${ISSUE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const GET_QUERY = `query WorkItem($id: String!) {
  issue(id: $id) {
    ${ISSUE_FIELDS}
    children(first: 100) {
      nodes { ${CHILD_ISSUE_FIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const LINEAR_PARENT_LOOKUP_LIMIT = 100;

const ISSUE_REF_QUERY = `query WorkItemRef($id: String!) {
  issue(id: $id) {
    id identifier team { id key name }
    parent { id identifier team { id key name } }
  }
}`;

const CHILDREN_QUERY = `query WorkItemChildren($id: String!, $after: String) {
  issue(id: $id) {
    children(first: 100, after: $after) {
      nodes { ${CHILD_ISSUE_FIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const LIST_PARENT_QUERY = `query WorkItemChildren($first: Int!, $filter: IssueFilter, $after: String) {
  issues(first: $first, orderBy: updatedAt, filter: $filter, after: $after) {
    nodes { ${ISSUE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const TEAMS_QUERY = `query Teams {
  teams { nodes { id key name } }
}`;

const STATES_QUERY = `query WorkflowStates($teamId: ID!) {
  workflowStates(filter: { team: { id: { eq: $teamId } } }) {
    nodes { id name type }
  }
}`;

const USERS_QUERY = `query Users {
  users { nodes { id name } }
}`;

const PROJECTS_QUERY = `query Projects {
  projects { nodes { id name } }
}`;

const TEAM_LABELS_QUERY = `query TeamLabels($teamId: ID!) {
  team(id: $teamId) { labels { nodes { id name } } }
}`;

const TEAM_CYCLES_QUERY = `query TeamCycles($teamId: ID!) {
  team(id: $teamId) { cycles { nodes { id name number } } }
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

export function mapLinearState(
  type: string | null | undefined,
  name: string | null | undefined,
): WorkItemStatus {
  switch ((type ?? "").toLowerCase()) {
    case "triage":
      return "triage";
    case "backlog":
      return "backlog";
    case "unstarted":
      return "planned";
    case "started":
      return /review/i.test(name ?? "") ? "in_review" : "in_progress";
    case "completed":
      return "done";
    case "canceled":
    case "cancelled":
      return "canceled";
    default:
      return "planned";
  }
}

function linearTypeForStatus(status: WorkItemStatus): string {
  switch (status) {
    case "triage":
      return "triage";
    case "backlog":
      return "backlog";
    case "planned":
      return "unstarted";
    case "in_progress":
    case "in_review":
      return "started";
    case "done":
      return "completed";
    case "canceled":
      return "canceled";
  }
}

/** Accept the canonical `linear:` form, a Linear identifier or a private UUID. */
export function linearIssueId(id: string): string {
  const value = id.trim();
  const unwrapped = /^linear:/i.test(value)
    ? value.slice("linear:".length)
    : value;
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(
      unwrapped,
    );
  if (!uuid && !/^[A-Za-z]+-\d+$/.test(unwrapped)) {
    throw new WorkItemError(
      `Invalid Linear issue id '${id}'. Use ENG-123 or linear:ENG-123.`,
    );
  }
  return uuid ? unwrapped : unwrapped.toUpperCase();
}

export function toWorkItem(node: LinearIssueNode): WorkItem {
  const description = node.description ?? "";
  const item: WorkItem = {
    source: "linear",
    id: `linear:${node.identifier}`,
    // Other providers use their public identifier here. Keep the private UUID
    // in GraphQL variables, not in the user-facing WorkItem contract.
    externalId: node.identifier,
    title: node.title,
    description,
    url: node.url ?? undefined,
    status: mapLinearState(node.state?.type, node.state?.name),
    priority: node.priority ?? undefined,
    team: node.team?.key ?? undefined,
    project: node.project?.name ?? undefined,
    assignee: node.assignee?.name ?? undefined,
    labels: (node.labels?.nodes ?? [])
      .map((label) => label?.name ?? "")
      .filter(Boolean),
    cycle: node.cycle?.name ?? (node.cycle?.number !== null && node.cycle?.number !== undefined ? String(node.cycle.number) : node.cycle?.id ?? undefined),
    estimate: node.estimate ?? undefined,
    createdAt: node.createdAt ?? undefined,
    completedAt: node.completedAt ?? undefined,
    acceptance: extractAcceptance(description),
    updatedAt: node.updatedAt ?? undefined,
  };
  if (node.parent)
    item.parent = `linear:${node.parent.identifier ?? node.parent.id}`;
  if (node.children) {
    item.children = (node.children.nodes ?? [])
      .filter((child): child is LinearIssueNode => child !== null)
      .map(toWorkItem);
  }
  return item;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function createLinearProvider(
  options: LinearProviderOptions,
): WorkItemProvider {
  const endpoint = options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (options.fetchImpl === undefined && !/^https?:\//i.test(endpoint)) {
    throw new WorkItemError("Linear GraphQL endpoint must use HTTP(S), or provide a test fetch implementation.");
  }
  const authorization = options.accessToken
    ? `Bearer ${options.accessToken}`
    : options.apiKey;
  if (!authorization) {
    throw new WorkItemError(
      "Linear provider requires an API key or access token (set LINEAR_API_KEY or DIRGHA_LINEAR_API_KEY).",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw new WorkItemError("Linear provider requires a fetch implementation.");
  }
  const authHeader: string = authorization;

  async function graphql<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: authHeader,
      },
      body: JSON.stringify({ query, variables }),
    });
    const text = await response.text();
    let parsed: { data?: T; errors?: Array<{ message?: string }> };
    try {
      parsed = JSON.parse(text) as {
        data?: T;
        errors?: Array<{ message?: string }>;
      };
    } catch {
      throw new WorkItemError(
        `Linear API returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`,
      );
    }
    if (!response.ok || (parsed.errors && parsed.errors.length > 0)) {
      const detail = (parsed.errors ?? [])
        .map((entry) => entry.message ?? "unknown error")
        .join("; ");
      throw new WorkItemError(
        `Linear API error (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
      );
    }
    if (!parsed.data) throw new WorkItemError("Linear API returned no data.");
    return parsed.data;
  }

  async function resolveIssueRef(id: string): Promise<LinearIssueRef> {
    const data = await graphql<{ issue: LinearIssueRef | null }>(
      ISSUE_REF_QUERY,
      { id: linearIssueId(id) },
    );
    if (!data.issue)
      throw new WorkItemError(`Linear issue '${id}' not found.`);
    return data.issue;
  }

  async function assertNoParentCycle(
    issue: LinearIssueRef,
    parent: LinearIssueRef,
  ): Promise<void> {
    const issueId = issue.id.toLowerCase();
    const visited = new Set<string>();
    let ancestor: LinearIssueRef | undefined = parent;
    // Every lookup resolves the preceding node's native UUID, so comparing
    // strings cannot miss a cycle through mixed UUID / ENG identifier refs.
    for (let depth = 0; depth < LINEAR_PARENT_LOOKUP_LIMIT; depth += 1) {
      if (!ancestor) return;
      if (!ancestor.id) {
        throw new WorkItemError(
          `Linear returned incomplete ancestry for '${issue.identifier ?? issue.id}'; refusing to reparent.`,
        );
      }
      const id = ancestor.id.toLowerCase();
      if (id === issueId) {
        if (depth === 0) {
          throw new WorkItemError("A Linear issue cannot be its own parent.");
        }
        throw new WorkItemError(
          `Linear parent '${parent.identifier ?? parent.id}' would create a parent/child cycle with '${issue.identifier ?? issue.id}'.`,
        );
      }
      if (visited.has(id)) {
        throw new WorkItemError(
          `Linear ancestry for '${parent.identifier ?? parent.id}' already contains a cycle at '${ancestor.identifier ?? ancestor.id}'; refusing to reparent.`,
        );
      }
      visited.add(id);
      const next = ancestor.parent;
      if (!next) return;
      // Do not spend lookup 101 merely to discover that the chain is too deep.
      if (depth + 1 === LINEAR_PARENT_LOOKUP_LIMIT) {
        throw new WorkItemError(
          `Linear parent ancestry exceeds ${LINEAR_PARENT_LOOKUP_LIMIT} issues; refusing to reparent because a cycle cannot be ruled out.`,
        );
      }
      ancestor = await resolveIssueRef(next.id);
    }
    // The bounded loop either finds a root or throws at its limit.
  }

  async function getNode(id: string): Promise<LinearIssueNode> {
    const issueId = linearIssueId(id);
    const data = await graphql<{ issue: LinearIssueNode | null }>(GET_QUERY, {
      id: issueId,
    });
    if (!data.issue) throw new WorkItemError(`Linear issue '${id}' not found.`);
    const issue = data.issue;
    if (issue.children?.pageInfo) {
      let pageInfo = issue.children.pageInfo;
      const children = [...(issue.children.nodes ?? [])];
      while (pageInfo.hasNextPage) {
        if (!pageInfo.endCursor)
          throw new WorkItemError(
            "Linear child pagination returned no cursor.",
          );
        const page = await graphql<{
          issue: {
            children: {
              nodes: Array<LinearIssueNode | null>;
              pageInfo: LinearPageInfo;
            };
          } | null;
        }>(CHILDREN_QUERY, { id: issueId, after: pageInfo.endCursor });
        if (!page.issue)
          throw new WorkItemError(
            `Linear issue '${id}' disappeared while listing its children.`,
          );
        children.push(...page.issue.children.nodes);
        pageInfo = page.issue.children.pageInfo;
      }
      issue.children = { nodes: children, pageInfo };
    }
    return issue;
  }

  async function resolveTeamId(teamKeyOrId: string): Promise<string> {
    const data = await graphql<{
      teams: { nodes: Array<{ id: string; key: string; name: string }> };
    }>(TEAMS_QUERY, {});
    const wanted = teamKeyOrId.toLowerCase();
    const team = data.teams.nodes.find(
      (entry) =>
        entry.key.toLowerCase() === wanted ||
        entry.id === teamKeyOrId ||
        entry.name.toLowerCase() === wanted,
    );
    if (!team)
      throw new WorkItemError(`Linear team '${teamKeyOrId}' not found.`);
    return team.id;
  }

  async function teamIdForIssue(id: string): Promise<string> {
    const data = await graphql<{
      issue: { team?: { id?: string } | null } | null;
    }>("query IssueTeam($id: String!) { issue(id: $id) { team { id } } }", {
      id: linearIssueId(id),
    });
    const teamId = data.issue?.team?.id;
    if (!teamId) throw new WorkItemError(`Linear issue '${id}' has no team.`);
    return teamId;
  }

  async function resolveStateIdForTeam(
    teamId: string,
    status: WorkItemStatus,
  ): Promise<string> {
    const states = await graphql<{
      workflowStates: {
        nodes: Array<{ id: string; name: string; type: string }>;
      };
    }>(STATES_QUERY, { teamId });
    const wantedType = linearTypeForStatus(status);
    const candidates = states.workflowStates.nodes.filter(
      (state) => state.type.toLowerCase() === wantedType,
    );
    const preferred =
      status === "in_review"
        ? (candidates.find((state) => /review/i.test(state.name)) ??
          candidates[0])
        : candidates[0];
    if (!preferred) {
      throw new WorkItemError(
        `Linear team has no workflow state of type '${wantedType}' for status '${status}'.`,
      );
    }
    return preferred.id;
  }

  async function resolveAssigneeId(assignee: string): Promise<string> {
    const data = await graphql<{
      users: { nodes: Array<{ id: string; name: string }> };
    }>(USERS_QUERY, {});
    const wanted = assignee.toLowerCase();
    const users = data.users.nodes.filter(
      (user) => user.id === assignee || user.name.toLowerCase() === wanted,
    );
    if (users.length !== 1) {
      throw new WorkItemError(
        users.length === 0
          ? `Linear user '${assignee}' not found.`
          : `Linear user '${assignee}' is ambiguous; use an exact unique name.`,
      );
    }
    return users[0]!.id;
  }

  async function resolveProjectId(project: string): Promise<string> {
    const data = await graphql<{
      projects: { nodes: Array<{ id: string; name: string }> };
    }>(PROJECTS_QUERY, {});
    const wanted = project.toLowerCase();
    const projects = data.projects.nodes.filter(
      (entry) => entry.id === project || entry.name.toLowerCase() === wanted,
    );
    if (projects.length !== 1) {
      throw new WorkItemError(
        projects.length === 0
          ? `Linear project '${project}' not found.`
          : `Linear project '${project}' is ambiguous; use its project id.`,
      );
    }
    return projects[0]!.id;
  }

  async function resolveLabelIds(
    teamId: string,
    labels: string[],
  ): Promise<string[]> {
    if (labels.length === 0) return [];
    const name = (label: string): string => label.trim().toLowerCase();
    const names = unique(labels.map(name).filter(Boolean));
    const data = await graphql<{
      team: { labels: { nodes: Array<{ id: string; name: string }> } } | null;
    }>(TEAM_LABELS_QUERY, { teamId });
    const available = data.team?.labels.nodes ?? [];
    const ids = names.map((label) => {
      const matches = available.filter(
        (entry) => entry.name.toLowerCase() === label,
      );
      if (matches.length !== 1) {
        throw new WorkItemError(
          matches.length === 0
            ? `Linear label '${label}' not found in team '${teamId}'. Create it in Linear first.`
            : `Linear label '${label}' is ambiguous in team '${teamId}'.`,
        );
      }
      return matches[0]!.id;
    });
    return unique(ids);
  }

  async function resolveCycleId(
    teamId: string,
    cycle: string,
  ): Promise<string> {
    const data = await graphql<{
      team: {
        cycles: {
          nodes: Array<{ id: string; name?: string | null; number: number }>;
        };
      } | null;
    }>(TEAM_CYCLES_QUERY, { teamId });
    const wanted = cycle.toLowerCase();
    const cycles = (data.team?.cycles.nodes ?? []).filter(
      (entry) =>
        entry.id === cycle ||
        entry.name?.toLowerCase() === wanted ||
        String(entry.number) === cycle,
    );
    if (cycles.length !== 1) {
      throw new WorkItemError(
        cycles.length === 0
          ? `Linear cycle '${cycle}' not found in team '${teamId}'.`
          : `Linear cycle '${cycle}' is ambiguous; use its cycle id.`,
      );
    }
    return cycles[0]!.id;
  }

  async function getItem(id: string): Promise<WorkItem> {
    return toWorkItem(await getNode(id));
  }

  return {
    source: "linear",

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      const first = Math.min(
        Math.max(listOptions.limit ?? (listOptions.parent ? 250 : 25), 1),
        listOptions.parent ? 250 : 100,
      );
      // Parent filtering belongs in the API query: fetching only the first page
      // of the team would silently omit older children in the CLI's local filter.
      const parent = listOptions.parent
        ? await resolveIssueRef(listOptions.parent)
        : undefined;
      const filter = parent
        ? { parent: { id: { eq: parent.id } } }
        : undefined;
      const data = await graphql<{
        issues: { nodes: LinearIssueNode[]; pageInfo?: LinearPageInfo };
      }>(LIST_QUERY, { first, filter });
      let nodes = [...data.issues.nodes];
      // An unbounded parent query is the CLI's complete child listing. Keep
      // paging rather than silently discarding children after the first page.
      if (listOptions.parent && listOptions.limit === undefined) {
        let pageInfo = data.issues.pageInfo;
        while (pageInfo?.hasNextPage) {
          if (!pageInfo.endCursor)
            throw new WorkItemError(
              "Linear issue pagination returned no cursor.",
            );
          const page = await graphql<{
            issues: { nodes: LinearIssueNode[]; pageInfo: LinearPageInfo };
          }>(LIST_PARENT_QUERY, {
            first: 100,
            filter,
            after: pageInfo.endCursor,
          });
          nodes.push(...page.issues.nodes);
          pageInfo = page.issues.pageInfo;
        }
      }
      let items = nodes.map(toWorkItem);
      if (listOptions.status)
        items = items.filter((item) => item.status === listOptions.status);
      if (listOptions.limit !== undefined)
        items = items.slice(0, Math.max(0, listOptions.limit));
      return items;
    },

    async get(id: string): Promise<WorkItem> {
      return getItem(id);
    },

    async create(input: WorkItemCreateInput): Promise<WorkItem> {
      if (!input.title || input.title.trim() === "") {
        throw new WorkItemError("Work item title is required.");
      }
      const parent = input.parent
        ? await resolveIssueRef(input.parent)
        : undefined;
      const teamKey = input.team ?? parent?.team?.key ?? options.defaultTeam;
      if (!teamKey)
        throw new WorkItemError("Linear issue creation requires --team <key>.");
      const teamId = parent?.team?.id && input.team === undefined
        ? parent.team.id
        : await resolveTeamId(teamKey);
      // Linear permits sub-items in a different team from their parent.
      const inputFields: Record<string, unknown> = {
        teamId,
        title: input.title.trim(),
        description: input.description ?? "",
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(parent ? { parentId: parent.id } : {}),
        ...(input.estimate !== undefined ? { estimate: input.estimate } : {}),
        ...(input.status
          ? { stateId: await resolveStateIdForTeam(teamId, input.status) }
          : {}),
        ...(input.assignee
          ? { assigneeId: await resolveAssigneeId(input.assignee) }
          : {}),
        ...(input.project
          ? { projectId: await resolveProjectId(input.project) }
          : {}),
        ...(input.labels
          ? { labelIds: await resolveLabelIds(teamId, input.labels) }
          : {}),
        ...(input.cycle
          ? { cycleId: await resolveCycleId(teamId, input.cycle) }
          : {}),
      };
      const data = await graphql<{
        issueCreate: { success: boolean; issue: LinearIssueNode | null };
      }>(CREATE_MUTATION, { input: inputFields });
      if (!data.issueCreate.success || !data.issueCreate.issue) {
        throw new WorkItemError("Linear issueCreate did not succeed.");
      }
      // Read back the canonical parent and hierarchy instead of guessing what
      // Linear generated for the new issue.
      return getItem(data.issueCreate.issue.identifier);
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      const issueId = linearIssueId(id);
      const update: Record<string, unknown> = {};
      if (input.title !== undefined) update.title = input.title;
      if (input.description !== undefined)
        update.description = input.description;
      if (input.priority !== undefined) update.priority = input.priority;
      if (input.estimate !== undefined) update.estimate = input.estimate;
      let teamId: string | undefined;
      if (input.team !== undefined) {
        if (!input.team.trim())
          throw new WorkItemError("Linear team cannot be empty.");
        teamId = await resolveTeamId(input.team);
        // A sub-item and its parent may belong to different Linear teams.
        update.teamId = teamId;
      }
      if (input.parent !== undefined && input.parent !== null) {
        const current = await resolveIssueRef(issueId);
        const parent = await resolveIssueRef(input.parent);
        // Detect both direct self-parenting (including UUID aliases) and an
        // ancestor chain that leads back to this issue before writing anything.
        await assertNoParentCycle(current, parent);
        update.parentId = parent.id;
        teamId ??= current.team?.id ?? undefined;
      } else if (input.parent === null) {
        update.parentId = null;
      }
      if (input.status) {
        teamId ??= await teamIdForIssue(issueId);
        update.stateId = await resolveStateIdForTeam(teamId, input.status);
      }
      if (input.assignee !== undefined)
        update.assigneeId =
          input.assignee === null || !input.assignee.trim()
            ? null
            : await resolveAssigneeId(input.assignee);
      if (input.project !== undefined)
        update.projectId =
          input.project === null || !input.project.trim()
            ? null
            : await resolveProjectId(input.project);
      if (input.labels !== undefined) {
        teamId ??= await teamIdForIssue(issueId);
        update.labelIds = await resolveLabelIds(teamId, input.labels);
      }
      if (input.cycle) {
        teamId ??= await teamIdForIssue(issueId);
        update.cycleId = await resolveCycleId(teamId, input.cycle);
      } else if (input.cycle === null) {
        update.cycleId = null;
      }
      let updatedIssueId = issueId;
      if (Object.keys(update).length > 0) {
        const data = await graphql<{
          issueUpdate: { success: boolean; issue: LinearIssueNode | null };
        }>(UPDATE_MUTATION, { id: issueId, input: update });
        if (!data.issueUpdate.success || !data.issueUpdate.issue) {
          throw new WorkItemError("Linear issueUpdate did not succeed.");
        }
        updatedIssueId = data.issueUpdate.issue.id;
      }
      if (input.comment) {
        const data = await graphql<{ commentCreate: { success: boolean } }>(COMMENT_MUTATION, {
          input: { issueId: updatedIssueId, body: input.comment },
        });
        if (!data.commentCreate?.success) throw new WorkItemError("Linear commentCreate did not succeed.");
      }
      // A team change may replace the public identifier. Follow comments and
      // the hierarchy readback using the mutation's stable native UUID.
      return getItem(updatedIssueId);
    },

    async comment(id: string, body: string): Promise<void> {
      const issueId = linearIssueId(id);
      const data = await graphql<{ commentCreate: { success: boolean } }>(COMMENT_MUTATION, { input: { issueId, body } });
      if (!data.commentCreate?.success) throw new WorkItemError("Linear commentCreate did not succeed.");
    },
  };
}
