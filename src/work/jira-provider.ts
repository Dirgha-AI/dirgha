/**
 * Jira Cloud REST v3 work-item adapter: list, get, create, update, workflow
 * transition and comment. API tokens are sent in the Basic authorization
 * header and are never persisted or included in errors. `fetchImpl` is
 * injectable for completely offline tests.
 *
 * Copyright 2026 Dirgha Authors. Licensed under Apache-2.0.
 */

import { isRedirectStatus, safeFetch } from '../utils/safe-fetch.js';
import { resolveSafeFetchTarget } from '../utils/url-guard.js';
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
import { resolveSort, sortWorkItems } from './query.js';

export interface JiraWorkProviderOptions {
  /** Jira site root, e.g. https://example.atlassian.net. */
  baseUrl: string;
  email: string;
  apiToken: string;
  /** Optional default Jira project key for list and create operations. */
  projectKey?: string;
  /** Injectable transport. Tests never contact Jira or perform DNS lookups. */
  fetchImpl?: typeof fetch;
}

export type JiraWorkItemFilter = WorkItemListOptions & {
  /** Raw JQL combined with any structured filters. */
  jql?: string;
  /** CLI-friendly aliases mapped to the Jira project key. */
  project?: string;
  team?: string;
  q?: string;
};
type Adf = Record<string, unknown>;

export interface JiraIssue {
  id?: string;
  key: string;
  fields: {
    summary?: string;
    description?: Adf | string | null;
    status?: { name?: string; statusCategory?: { key?: string } };
    priority?: { name?: string } | null;
    project?: { key?: string };
    issuetype?: { name?: string };
    assignee?: { displayName?: string; accountId?: string } | null;
    labels?: string[];
    parent?: { key?: string };
    created?: string;
    updated?: string;
  };
}

const ISSUE_FIELDS = [
  'summary',
  'description',
  'status',
  'priority',
  'project',
  'issuetype',
  'assignee',
  'labels',
  'parent',
  'created',
  'updated',
];

const PRIORITY_NAMES: Record<number, string> = {
  1: 'Highest',
  2: 'High',
  3: 'Medium',
  4: 'Low',
};

function priorityName(value: number): string {
  if (!Number.isInteger(value) || value < 1 || value > 4) {
    throw new WorkItemError(`Jira priority '${value}' is unsupported; choose 1-4.`);
  }
  return PRIORITY_NAMES[value]!;
}

function escapeJql(value: string): string {
  return value.replace(/["\\]/g, (character) => `\\${character}`);
}

function projectReference(value: string): { key: string } | { id: string } {
  return /^\d+$/.test(value) ? { id: value } : { key: value };
}

function jqlString(value: string): string {
  return /^\d+$/.test(value) ? value : `"${escapeJql(value)}"`;
}

export function adfFromText(text: string): Adf {
  const blocks: Adf[] = [];
  let pending: Adf[] = [];
  const flushParagraphs = () => {
    for (const line of pending) {
      blocks.push({ type: 'paragraph', ...(line.text ? { content: [line] } : {}) });
    }
    pending = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const list = /^\s*[-*+]\s+(?:\[([ xX])\]\s+)?(.+)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (list || ordered) {
      flushParagraphs();
      if (list) {
        blocks.push({
          type: list[1] === undefined ? 'bulletList' : 'taskList',
          ...(list[1] !== undefined ? { attrs: { localId: `dirgha-${blocks.length}` } } : {}),
          content: [{
            type: list[1] === undefined ? 'listItem' : 'taskItem',
            ...(list[1] !== undefined ? { attrs: { localId: `dirgha-${blocks.length}`, state: list[1]?.toLowerCase() === 'x' ? 'DONE' : 'TODO' } } : {}),
            content: [{ type: 'paragraph', content: [{ type: 'text', text: list[2]! }] }],
          }],
        });
      } else if (ordered) {
        blocks.push({ type: 'orderedList', attrs: { order: 1 }, content: [
          { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: ordered[1]! }] }] },
        ] });
      }
    } else pending.push({ type: 'text', text: line });
  }
  flushParagraphs();
  return { version: 1, type: 'doc', content: blocks };
}

/** Lossy only for Jira rich-text formatting; all textual content is retained. */
export function jiraAdfToText(value: Adf | string | null | undefined): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const walk = (node: Adf): string => {
    if (typeof node.text === 'string') return node.text;
    if (node.type === 'hardBreak') return '\n';
    const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs as Adf : {};
    if (node.type === 'mention') return typeof attrs.text === 'string' ? attrs.text : `@${String(attrs.id ?? '')}`;
    if (node.type === 'inlineCard') return typeof attrs.url === 'string' ? attrs.url : '';
    if (node.type === 'emoji') return typeof attrs.text === 'string' ? attrs.text : String(attrs.shortName ?? '');
    if (node.type === 'media') {
      return typeof attrs.alt === 'string' ? attrs.alt : typeof attrs.text === 'string' ? attrs.text : '';
    }
    const content = Array.isArray(node.content) ? node.content : [];
    const children = content.map((child) =>
      child && typeof child === 'object' && !Array.isArray(child) ? walk(child as Adf) : '',
    ).join('');
    if (node.type === 'taskItem' || node.type === 'listItem') {
      const marker = node.type === 'taskItem' ? `- [${attrs.state === 'DONE' ? 'x' : ' '}] ` : '- ';
      return `${marker}${children.trim()}\n`;
    }
    if (['paragraph', 'heading', 'codeBlock', 'blockquote'].includes(String(node.type))) {
      return `${children.trimEnd()}\n`;
    }
    return children;
  };
  return walk(value).trimEnd();
}

export function jiraIssueStatus(issue: JiraIssue): WorkItemStatus {
  const name = issue.fields.status?.name?.toLowerCase().trim() ?? '';
  if (/triage/.test(name)) return 'triage';
  if (/backlog/.test(name)) return 'backlog';
  if (/cancel|reject|won't|wont|duplicate/.test(name)) return 'canceled';
  if (/review|verification|qa|testing/.test(name)) return 'in_review';
  switch (issue.fields.status?.statusCategory?.key) {
    case 'done':
      return 'done';
    case 'indeterminate':
      return 'in_progress';
    case 'new':
      return 'planned';
    default:
      return 'backlog';
  }
}

export function mapJiraIssue(issue: JiraIssue, baseUrl: string): WorkItem {
  const description = jiraAdfToText(issue.fields.description);
  const priorityName = issue.fields.priority?.name?.toLowerCase();
  const priority =
    priorityName === 'highest' ? 1 : priorityName === 'high' ? 2 : priorityName === 'low' || priorityName === 'lowest' ? 4 : priorityName === 'medium' ? 3 : 0;
  const projectKey = issue.fields.project?.key;
  const item: WorkItem = {
    id: `jira:${issue.key}`,
    externalId: issue.key,
    source: 'jira',
    title: issue.fields.summary ?? issue.key,
    description,
    status: jiraIssueStatus(issue),
    priority,
    labels: issue.fields.labels ? [...issue.fields.labels] : [],
    acceptance: extractAcceptance(description),
    createdAt: issue.fields.created,
    updatedAt: issue.fields.updated ?? issue.fields.created,
    url: `${baseUrl}/browse/${encodeURIComponent(issue.key)}`,
  };
  if (issue.fields.assignee?.accountId) item.assignee = issue.fields.assignee.accountId;
  if (projectKey) {
    item.team = projectKey;
    item.project = projectKey;
  }
  if (issue.fields.parent?.key) item.parent = `jira:${issue.fields.parent.key}`;
  return item;
}

export class JiraWorkItemProvider implements WorkItemProvider {
  readonly source = 'jira' as const;
  private readonly baseUrl: string;
  private readonly email: string;
  private readonly apiToken: string;
  private readonly projectKey?: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(options: JiraWorkProviderOptions) {
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
    const url = new URL(this.baseUrl);
    if (url.protocol !== 'https:') {
      throw new WorkItemError('Jira base URL must use HTTPS so API credentials are never sent in plaintext.');
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new WorkItemError('Jira base URL must not contain credentials, a query, or a fragment.');
    }
    this.email = options.email.trim();
    this.apiToken = options.apiToken.trim();
    if (!this.email) throw new WorkItemError('Jira email is required.');
    if (!this.apiToken) throw new WorkItemError('Jira API token is required.');
    this.projectKey = options.projectKey?.trim() || undefined;
    this.fetchImpl = options.fetchImpl;
  }

  async list(filter: JiraWorkItemFilter = {}): Promise<WorkItem[]> {
    const clauses: string[] = [];
    if (filter.jql?.trim()) clauses.push(`(${filter.jql.trim()})`);
    if (filter.cycle !== undefined || filter.repo !== undefined) {
      throw new WorkItemError('Jira list does not support cycle or repo filters.');
    }
    const project = filter.project ?? filter.team ?? this.projectKey;
    if (filter.project !== undefined && filter.team !== undefined && filter.project !== filter.team) {
      throw new WorkItemError('Jira project and team filters must name the same project key.');
    }
    if (project) clauses.push(`project = ${jqlString(project)}`);
    for (const label of new Set([...(filter.labels ?? []), ...(filter.label ? [filter.label] : [])])) {
      clauses.push(`labels = "${escapeJql(label)}"`);
    }
    const query = filter.query?.trim() || filter.q?.trim();
    if (query) clauses.push(`text ~ "${escapeJql(query)}"`);
    if (filter.assignee) clauses.push(`assignee = "${escapeJql(filter.assignee)}"`);
    // A singular priority is an additional constraint, not an OR branch.
    // Local post-filtering narrows broad Jira status categories similarly.
    const priorities = [...new Set(filter.priorities ?? [])];
    let conflictingPriorities = false;
    if (filter.priority !== undefined) {
      conflictingPriorities = priorities.length > 0 && !priorities.includes(filter.priority);
      priorities.length = 0;
      if (!conflictingPriorities) priorities.push(filter.priority);
    }
    if (priorities.length === 1) clauses.push(`priority = "${priorityName(priorities[0]!)}"`);
    else if (priorities.length > 1) clauses.push(`priority IN (${priorities.map((value) => `"${priorityName(value)}"`).join(', ')})`);
    const statuses = filter.status ? [filter.status] : filter.statuses ?? [];
    const categories = [...new Set(statuses.map((status) =>
      ['triage', 'backlog', 'planned'].includes(status) ? 'new' :
        ['in_progress', 'in_review'].includes(status) ? 'indeterminate' : 'done',
    ))];
    if (categories.length === 1) clauses.push(`statusCategory = "${categories[0]}"`);
    else if (categories.length > 1) clauses.push(`statusCategory IN (${categories.map((category) => `"${category}"`).join(', ')})`);
    if (filter.parent) clauses.push(`parent = ${jqlString(this.issueId(filter.parent))}`);
    const jql = clauses.length ? `${clauses.join(' AND ')} ORDER BY updated DESC` : 'ORDER BY updated DESC';
    const limit = filter.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new WorkItemError('Jira list limit must be an integer between 1 and 500.');
    }
    const items: WorkItem[] = [];
    // Conflicting priority constraints match nothing, without any network I/O.
    if (conflictingPriorities) return [];
    // Sorting that Jira cannot reproduce (status/title/normalized priority) is
    // applied after retrieving the full bounded candidate set, not just its
    // first page. This keeps the requested top N correct across all fields.
    const retrievalLimit = filter.sort !== undefined || filter.order !== undefined ? 500 : limit;
    const matchesFilter = (item: WorkItem) =>
      (!filter.status || item.status === filter.status) && (!filter.statuses?.length || filter.statuses.includes(item.status));
    const filteredItems = () => items.filter(matchesFilter);
    const pageTokens = new Set<string>();
    let nextPageToken: string | undefined;
    let pages = 0;
    do {
      const body: Record<string, unknown> = {
        jql,
        maxResults: 100,
        fields: ISSUE_FIELDS,
      };
      if (nextPageToken) body.nextPageToken = nextPageToken;
      const response = await this.request<{ issues?: JiraIssue[]; nextPageToken?: string }>(
        '/rest/api/3/search/jql',
        { method: 'POST', body },
      );
      if (!Array.isArray(response.issues)) throw new Error('Jira search response did not contain an issues array.');
      items.push(...response.issues.map((issue) => mapJiraIssue(issue, this.baseUrl)));
      const matching = filteredItems();
      if (matching.length >= retrievalLimit) {
        const candidates = matching.slice(0, retrievalLimit);
        return filter.sort !== undefined || filter.order !== undefined
          ? sortWorkItems(candidates, resolveSort(filter)).slice(0, limit)
          : candidates.slice(0, limit);
      }
      nextPageToken = response.nextPageToken || undefined;
      if (response.issues.length === 0 && nextPageToken) {
        throw new Error('Jira search returned a next-page token with no issues.');
      }
      if (nextPageToken && pageTokens.has(nextPageToken)) {
        throw new Error('Jira search returned a repeated next-page token.');
      }
      if (nextPageToken) pageTokens.add(nextPageToken);
    } while (nextPageToken && ++pages < 1000);
    if (nextPageToken) throw new Error('Jira search exceeded the 1000-page safety limit.');
    const candidates = filteredItems().slice(0, retrievalLimit);
    return filter.sort !== undefined || filter.order !== undefined
      ? sortWorkItems(candidates, resolveSort(filter)).slice(0, limit)
      : candidates.slice(0, limit);
  }

  async get(id: string): Promise<WorkItem> {
    const issue = await this.request<JiraIssue>(`/rest/api/3/issue/${encodeURIComponent(this.issueId(id))}`, {
      query: { fields: ISSUE_FIELDS.join(',') },
    });
    if (!issue.key || !issue.fields) throw new Error(`Jira issue '${id}' response was missing its key or fields.`);
    return mapJiraIssue(issue, this.baseUrl);
  }

  async create(input: WorkItemCreateInput): Promise<WorkItem> {
    if (!input.title.trim()) throw new WorkItemError('Work item title is required.');
    const project = input.project ?? input.team ?? this.projectKey;
    if (!project?.trim()) throw new WorkItemError('Jira create requires --project <key> or DIRGHA_JIRA_PROJECT.');
    const fields: Record<string, unknown> = {
      project: projectReference(project),
      summary: input.title,
      issuetype: { name: 'Task' },
    };
    const descriptionParts = input.description === undefined ? [] : [input.description];
    const existingAcceptance = new Set(extractAcceptance(input.description ?? ''));
    const missingAcceptance = (input.acceptance ?? []).filter((criterion) => !existingAcceptance.has(criterion));
    if (missingAcceptance.length > 0) {
      descriptionParts.push(['Acceptance criteria:', ...missingAcceptance.map((criterion) => `- [ ] ${criterion}`)].join('\n'));
    }
    const description = descriptionParts.length > 0 ? descriptionParts.join('\n\n') : undefined;
    if (description !== undefined) fields.description = adfFromText(description);
    if (input.labels) fields.labels = input.labels;
    if (input.assignee) fields.assignee = { accountId: input.assignee };
    if (input.priority !== undefined) fields.priority = { name: priorityName(input.priority) };
    if (input.project !== undefined && input.team !== undefined && input.project !== input.team) {
      throw new WorkItemError('Jira project and team must name the same project key.');
    }
    this.rejectUnsupported(input, ['cycle', 'estimate', 'repo', 'parent'], 'creating');
    const created = await this.request<{ key?: string }>('/rest/api/3/issue', { method: 'POST', body: { fields } });
    if (!created.key) throw new Error('Jira create response did not contain an issue key.');
    let item = await this.get(created.key);
    if (input.status && item.status !== input.status) item = await this.update(item.id, { status: input.status });
    return item;
  }

  async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
    this.rejectUnsupported(input, ['team', 'project', 'cycle', 'parent', 'estimate', 'repo', 'relations', 'addRelations', 'removeRelations'], 'updating');
    if (input.title !== undefined && !input.title.trim()) throw new WorkItemError('Work item title is required.');
    const fields: Record<string, unknown> = {};
    if (input.title !== undefined) fields.summary = input.title;
    if (input.description !== undefined) fields.description = adfFromText(input.description);
    if (input.labels) fields.labels = input.labels;
    if (input.assignee !== undefined) fields.assignee = input.assignee ? { accountId: input.assignee } : null;
    if (input.priority !== undefined) {
      fields.priority = { name: priorityName(input.priority) };
    }
    if (Object.keys(fields).length > 0) {
      await this.request(`/rest/api/3/issue/${encodeURIComponent(this.issueId(id))}`, { method: 'PUT', body: { fields } });
    }
    if (input.status) await this.transition(this.issueId(id), input.status);
    if (input.comment?.trim()) await this.comment(id, input.comment);
    return this.get(id);
  }

  async comment(id: string, body: string): Promise<void> {
    if (!body.trim()) throw new WorkItemError('Jira comment body must not be empty.');
    await this.request(`/rest/api/3/issue/${encodeURIComponent(this.issueId(id))}/comment`, {
      method: 'POST',
      body: { body: adfFromText(body) },
    });
  }

  private rejectUnsupported(
    input: WorkItemCreateInput | WorkItemUpdateInput,
    fields: readonly string[],
    operation: 'creating' | 'updating',
  ): void {
    for (const field of fields) {
      if ((input as unknown as Record<string, unknown>)[field] !== undefined) {
        throw new WorkItemError(`Jira provider does not support ${operation} '${field}' updates.`);
      }
    }
  }

  private issueId(id: string): string {
    const key = id.replace(/^jira:/i, '').trim();
    if (!key) throw new WorkItemError('Jira issue key is required.');
    return key;
  }

  private async transition(id: string, target: WorkItemStatus): Promise<void> {
    const response = await this.request<{ transitions?: Array<{ id: string; name: string; to?: { statusCategory?: { key?: string } } }> }>(
      `/rest/api/3/issue/${encodeURIComponent(id)}/transitions`,
      { query: { expand: 'transitions.fields' } },
    );
    const transitions = response.transitions;
    if (!Array.isArray(transitions)) throw new Error(`Jira issue '${id}' did not return workflow transitions.`);
    const matches = transitions.filter((entry) => {
      const name = entry.name.toLowerCase();
      if (target === 'in_review') return /review|verification|qa|testing/.test(name);
      if (target === 'canceled') return /cancel|reject|won't|wont|duplicate/.test(name);
      if (target === 'backlog') return /backlog/.test(name);
      if (target === 'triage') return /triage/.test(name);
      if (target === 'planned') return entry.to?.statusCategory?.key === 'new' && !/backlog|triage/.test(name);
      if (target === 'in_progress') return entry.to?.statusCategory?.key === 'indeterminate' && !/review|verification|qa|testing/.test(name);
      return entry.to?.statusCategory?.key === 'done' && !/cancel|reject|won't|wont|duplicate/.test(name);
    });
    const transition = matches[0];
    if (!transition) {
      throw new Error(
        `No Jira workflow transition to '${target}' for ${id}. Available: ${transitions.map((entry) => entry.name).join(', ') || 'none'}.`,
      );
    }
    await this.request(`/rest/api/3/issue/${encodeURIComponent(id)}/transitions`, {
      method: 'POST',
      body: { transition: { id: transition.id } },
    });
  }

  private async request<T = Record<string, never>>(
    path: string,
    options: { method?: string; body?: unknown; query?: Record<string, string> } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
    const method = options.method ?? 'GET';
    const headers = {
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(`${this.email}:${this.apiToken}`).toString('base64')}`,
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    let status: number;
    let text: string;
    if (this.fetchImpl) {
      const response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'error',
      });
      status = response.status;
      if (isRedirectStatus(status)) throw new WorkItemError('Jira redirected an authenticated request; refusing to forward credentials.');
      text = await response.text();
    } else {
      const response = await safeFetch(url.toString(), await resolveSafeFetchTarget(url.toString()), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        timeoutMs: 30_000,
      });
      status = response.status;
      if (isRedirectStatus(status)) throw new WorkItemError('Jira redirected an authenticated request; refusing to forward credentials.');
      // safeFetch.text() intentionally truncates error bodies. Parse the full
      // fetched body instead so ordinary issue and search responses survive.
      text = response.body.toString('utf8');
    }
    if (status < 200 || status >= 300) {
      let detail = text.trim();
      try {
        const payload = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> };
        detail = [...(payload.errorMessages ?? []), ...Object.values(payload.errors ?? {})].join('; ') || detail;
      } catch {
        // Jira proxies can return a plain-text or HTML error page.
      }
      const redacted = [...new Set([this.apiToken, this.email, Buffer.from(`${this.email}:${this.apiToken}`).toString('base64')])]
        .filter((secret) => secret.length > 0)
        .reduce((message, secret) => message.split(secret).join('[redacted]'), detail);
      throw new WorkItemError(`Jira ${method} ${path} failed (${status}): ${redacted.slice(0, 1000) || 'HTTP error'}`);
    }
    if (status === 204 || !text.trim()) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`Jira ${method} ${path} returned invalid JSON.`);
    }
  }
}
