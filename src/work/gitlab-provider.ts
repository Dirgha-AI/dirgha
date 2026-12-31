/**
 * work/gitlab-provider.ts — GitLab issues as work items over the GitLab REST
 * API v4 (self-managed GitLab CE or gitlab.com).
 *
 * Uses a personal, project or group access token (`PRIVATE-TOKEN` header)
 * against `GET/POST/PUT /api/v4/projects/:id/issues` and the issue notes
 * endpoint. The project may be a numeric id or a URL-encoded `group/project`
 * path. Status maps to GitLab scoped labels (`status::in_progress`) plus the
 * opened/closed state, so a status round-trips through the tracker. `fetchImpl`
 * is injectable so offline tests assert the exact requests without a network.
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
} from './types.js';

export const GITLAB_DEFAULT_BASE_URL = 'https://gitlab.com';
export const GITLAB_STATUS_LABEL_PREFIX = 'status::';

export interface GitLabProviderOptions {
  /** Project numeric id or `group/project` path. */
  project: string;
  /** Personal, project or group access token (`PRIVATE-TOKEN`). */
  token?: string;
  /** GitLab instance base URL (default `https://gitlab.com`). */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface GitLabIssue {
  id?: number;
  iid: number;
  project_id?: number;
  title: string;
  description?: string | null;
  state?: string | null;
  labels?: string[] | null;
  assignees?: Array<{ name?: string | null; username?: string | null }> | null;
  web_url?: string | null;
  updated_at?: string | null;
}

const STATUS_LABELS: Record<WorkItemStatus, string> = {
  triage: 'triage',
  backlog: 'backlog',
  planned: 'planned',
  in_progress: 'in_progress',
  in_review: 'in_review',
  done: 'done',
  canceled: 'canceled',
};

const LABEL_STATUS: Record<string, WorkItemStatus> = {
  triage: 'triage',
  backlog: 'backlog',
  planned: 'planned',
  in_progress: 'in_progress',
  'in-progress': 'in_progress',
  'in progress': 'in_progress',
  in_review: 'in_review',
  'in-review': 'in_review',
  'in review': 'in_review',
  done: 'done',
  canceled: 'canceled',
  cancelled: 'canceled',
};

/** GitLab scoped status label for a work status. */
export function gitlabStatusLabel(status: WorkItemStatus): string {
  return `${GITLAB_STATUS_LABEL_PREFIX}${STATUS_LABELS[status]}`;
}

/** Status values the provider writes or recognizes; other `status::` labels are user-owned. */
const OWNED_STATUS_VALUES: ReadonlySet<string> = new Set([
  ...Object.keys(LABEL_STATUS),
  'triage',
  'backlog',
  'planned',
  'in_progress',
  'in_review',
  'done',
  'canceled',
  'cancelled',
]);

/** Status suffix of a `status::<value>` (or `status:<value>`) label, lowercased. */
function statusLabelSuffix(label: string): string | undefined {
  const match = /^status::?(.+)$/i.exec(label.trim());
  return match ? match[1]!.trim().toLowerCase() : undefined;
}

/**
 * True only for labels the provider owns as status markers: a `status::`
 * prefix whose value is one the provider writes or maps. A project's own
 * `status::blocked` or `status::icebox` labels are left untouched.
 */
export function isGitLabStatusLabel(label: string): boolean {
  const suffix = statusLabelSuffix(label);
  return suffix !== undefined && OWNED_STATUS_VALUES.has(suffix);
}

/** Map a GitLab issue state and labels to a work status. */
export function statusFromGitLabIssue(issue: Pick<GitLabIssue, 'state' | 'labels'>): WorkItemStatus {
  const labels = (issue.labels ?? []).map((label) => label.trim().toLowerCase());
  const statusLabel = labels
    .map((label) => {
      const suffix = statusLabelSuffix(label);
      return suffix ? LABEL_STATUS[suffix] : undefined;
    })
    .find(Boolean);
  if (statusLabel === 'canceled') return 'canceled';
  if (labels.some((label) => ['canceled', 'cancelled', 'status:canceled', 'status:cancelled'].includes(label))) {
    return 'canceled';
  }
  if ((issue.state ?? '').toLowerCase() === 'closed') return 'done';
  if (statusLabel) return statusLabel;
  if (labels.includes('triage')) return 'triage';
  if (labels.includes('backlog')) return 'backlog';
  return 'planned';
}

/**
 * Join labels for GitLab's comma-separated `labels` parameter. GitLab splits
 * the value on every comma with no quoting support, so a label containing a
 * comma or double quote cannot round-trip; reject it before any write.
 */
export function formatGitLabLabels(labels: readonly string[]): string {
  for (const label of labels) {
    if (/[,"]/.test(label)) {
      throw new WorkItemError(
        `GitLab label '${label}' contains a comma or double quote, which the GitLab API cannot carry.`,
      );
    }
  }
  return labels.join(',');
}

function projectPath(project: string): string {
  return encodeURIComponent(project);
}

function toWorkItem(project: string, issue: GitLabIssue): WorkItem {
  const description = issue.description ?? '';
  const firstAssignee = (issue.assignees ?? [])[0];
  return {
    source: 'gitlab',
    id: `gitlab:${project}#${issue.iid}`,
    externalId: String(issue.iid),
    title: issue.title,
    description,
    url: issue.web_url ?? undefined,
    status: statusFromGitLabIssue(issue),
    assignee: firstAssignee?.name ?? firstAssignee?.username ?? undefined,
    labels: (issue.labels ?? []).map((label) => label.trim()).filter(Boolean),
    repo: /^\d+$/.test(project) ? undefined : project,
    acceptance: extractAcceptance(description),
    updatedAt: issue.updated_at ?? undefined,
  };
}

function issueIid(id: string): string {
  const match = /(?:^|#)(\d+)$/.exec(id.replace(/^gitlab:/, ''));
  if (!match) throw new WorkItemError(`Invalid GitLab issue id '${id}'.`);
  return match[1] as string;
}

/** Labels to send for an update: current labels, status marker swapped, explicit labels applied. */
export function nextGitLabLabels(
  current: readonly string[],
  status: WorkItemStatus | undefined,
  explicit: readonly string[] | undefined,
): string[] {
  let labels = explicit !== undefined ? [...explicit] : [...current];
  if (status !== undefined) {
    labels = labels.filter((label) => !isGitLabStatusLabel(label));
    labels.push(gitlabStatusLabel(status));
  }
  return [...new Set(labels.map((label) => label.trim()).filter(Boolean))];
}

export function createGitLabProvider(options: GitLabProviderOptions): WorkItemProvider {
  const project = options.project?.trim();
  if (!project) throw new WorkItemError('GitLab provider requires a project (numeric id or group/project).');
  const baseUrl = (options.baseUrl ?? GITLAB_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const token = options.token?.trim() || undefined;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new WorkItemError('GitLab provider requires a fetch implementation.');
  const issuesPath = `/api/v4/projects/${projectPath(project)}/issues`;

  async function request<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token) headers['PRIVATE-TOKEN'] = token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    if (!response.ok) {
      let detail = text.trim();
      try {
        const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
        const message = parsed.message ?? parsed.error;
        if (typeof message === 'string') detail = message;
        else if (message && typeof message === 'object') detail = JSON.stringify(message);
      } catch {
        // keep the raw text as detail
      }
      throw new WorkItemError(
        `GitLab API error (HTTP ${response.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      );
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new WorkItemError(`GitLab API returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }
  }

  function requireToken(action: string): void {
    if (!token) {
      throw new WorkItemError(`GitLab ${action} requires a token (set GITLAB_TOKEN or DIRGHA_GITLAB_TOKEN).`);
    }
  }

  async function getIssue(id: string): Promise<GitLabIssue> {
    return request<GitLabIssue>('GET', `${issuesPath}/${issueIid(id)}`);
  }

  return {
    source: 'gitlab',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      const limit = Math.min(Math.max(listOptions.limit ?? 25, 1), 100);
      const perPage = listOptions.status ? 100 : limit;
      const issues = await request<GitLabIssue[]>(
        'GET',
        `${issuesPath}?per_page=${perPage}&state=all&order_by=updated_at`,
      );
      let items = (Array.isArray(issues) ? issues : []).map((issue) => toWorkItem(project, issue));
      if (listOptions.status) items = items.filter((item) => item.status === listOptions.status);
      if (listOptions.limit !== undefined) items = items.slice(0, Math.max(0, listOptions.limit));
      return items;
    },

    async get(id: string): Promise<WorkItem> {
      return toWorkItem(project, await getIssue(id));
    },

    async create(input: WorkItemCreateInput): Promise<WorkItem> {
      requireToken('issue creation');
      if (!input.title || input.title.trim() === '') {
        throw new WorkItemError('Work item title is required.');
      }
      const labels = [...new Set([...(input.labels ?? []), gitlabStatusLabel(input.status ?? 'planned')])];
      const created = await request<GitLabIssue>('POST', issuesPath, {
        title: input.title.trim(),
        description: input.description ?? '',
        labels: formatGitLabLabels(labels),
      });
      return toWorkItem(project, created);
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      requireToken('issue update');
      const current = await getIssue(id);
      const labels =
        input.status !== undefined || input.labels !== undefined
          ? formatGitLabLabels(nextGitLabLabels(current.labels ?? [], input.status, input.labels))
          : undefined;
      if (input.comment) {
        await request<unknown>('POST', `${issuesPath}/${current.iid}/notes`, { body: input.comment });
      }
      const body: Record<string, unknown> = {};
      if (input.title !== undefined) body.title = input.title;
      if (input.description !== undefined) body.description = input.description;
      if (labels !== undefined) body.labels = labels;
      if (input.status !== undefined) {
        const state = (current.state ?? 'opened').toLowerCase();
        if (input.status === 'done' || input.status === 'canceled') {
          if (state !== 'closed') body.state_event = 'close';
        } else if (state === 'closed') {
          body.state_event = 'reopen';
        }
      }
      if (Object.keys(body).length > 0) {
        await request<GitLabIssue>('PUT', `${issuesPath}/${current.iid}`, body);
      }
      return toWorkItem(project, await getIssue(id));
    },

    async comment(id: string, body: string): Promise<void> {
      requireToken('comment');
      await request<unknown>('POST', `${issuesPath}/${issueIid(id)}/notes`, { body });
    },

    async close(id: string, closeOptions?: { comment?: string }): Promise<WorkItem> {
      return this.update(id, { status: 'done', ...(closeOptions?.comment ? { comment: closeOptions.comment } : {}) });
    },
  };
}
