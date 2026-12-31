/**
 * work/github-provider.ts — GitHub issues as work items through the `gh` CLI.
 *
 * Uses the injectable `CommandRunner` so tests drive a fake runner and dry
 * runs never touch the network. Reads use `gh issue list/view --json`; writes
 * use `gh issue create/comment/edit`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execCommandRunner, type CommandRunner } from '../git/runner.js';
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
} from './types.js';

export interface GitHubProviderOptions {
  /** Repository in `owner/name` form. */
  repo: string;
  runner?: CommandRunner;
  cwd?: string;
}

export interface GhIssue {
  number: number;
  title: string;
  body?: string | null;
  state?: string | null;
  stateReason?: string | null;
  url?: string | null;
  author?: { login?: string | null; name?: string | null } | string | null;
  projectItems?: Array<{ id?: string | null; name?: string | null; title?: string | null; project?: { name?: string | null; title?: string | null } | null }> | null;
  labels?: Array<{ name?: string | null } | string> | null;
  assignees?: Array<{ login?: string | null } | string> | null;
  comments?: GhComment[] | null;
  createdAt?: string | null;
  closedAt?: string | null;
  updatedAt?: string | null;
}

export interface GhComment {
  id?: string | number;
  body?: string | null;
  user?: { login?: string | null } | null;
  author?: { login?: string | null } | string | null;
  created_at?: string | null;
  createdAt?: string | null;
}

export interface GhSubIssue {
  id?: number;
  number: number;
  title: string;
  body?: string | null;
  state?: string | null;
  html_url?: string;
  labels?: Array<{ name?: string | null } | string> | null;
  assignees?: Array<{ login?: string | null } | string> | null;
  comments?: number;
  created_at?: string;
  updated_at?: string;
}

const GH_FIELDS = 'number,title,body,state,stateReason,url,labels,assignees,comments,author,projectItems,createdAt,closedAt,updatedAt';

export function labelNames(labels: GhIssue['labels']): string[] {
  return (labels ?? [])
    .map((label) => (typeof label === 'string' ? label : label.name ?? ''))
    .filter(Boolean);
}

export function assigneeName(assignees: GhIssue['assignees']): string | undefined {
  return assigneeNames(assignees)[0];
}

export function assigneeNames(assignees: GhIssue['assignees']): string[] {
  return (assignees ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.login ?? '')).filter(Boolean);
}

export function commentMap(comment: GhComment): WorkComment {
  const author = typeof comment.author === 'string' ? comment.author : (comment.author?.login ?? comment.user?.login ?? undefined);
  return {
    ...(comment.id !== undefined ? { id: String(comment.id) } : {}),
    body: comment.body ?? '',
    at: comment.createdAt ?? comment.created_at ?? '',
    ...(author ? { author } : {}),
  };
}

function projectName(issue: GhIssue): string | undefined {
  const project = issue.projectItems?.[0];
  return project?.project?.name ?? project?.project?.title ?? project?.title ?? project?.name ?? project?.id ?? undefined;
}

export function statusFromIssue(issue: GhIssue): WorkItemStatus {
  const labels = labelNames(issue.labels).map((label) => label.toLowerCase());
  const has = (...names: string[]) => names.some((name) => labels.includes(name));
  if (has('status:canceled', 'status:cancelled', 'canceled', 'cancelled')) return 'canceled';
  if ((issue.state ?? '').toLowerCase() === 'closed' && (issue.stateReason ?? '').toUpperCase() === 'NOT_PLANNED') return 'canceled';
  if ((issue.state ?? '').toLowerCase() === 'closed') return 'done';
  if (has('status:in-review', 'in review')) return 'in_review';
  if (has('status:in-progress', 'in progress')) return 'in_progress';
  if (has('status:triage', 'triage')) return 'triage';
  if (has('status:backlog', 'backlog')) return 'backlog';
  if (has('status:planned', 'planned')) return 'planned';
  if (has('status:done', 'done')) return 'done';
  return 'planned';
}

function toWorkItem(repo: string, issue: GhIssue, comments?: WorkComment[]): WorkItem {
  const description = issue.body ?? '';
  return {
    source: 'github',
    id: `github:${repo}#${issue.number}`,
    externalId: String(issue.number),
    title: issue.title,
    description,
    url: issue.url ?? undefined,
    status: statusFromIssue(issue),
    ...(issue.author ? { creator: { name: typeof issue.author === 'string' ? issue.author : issue.author.login ?? issue.author.name ?? 'unknown' } } : {}),
    assignee: assigneeName(issue.assignees),
    labels: labelNames(issue.labels),
    project: projectName(issue),
    comments: comments ?? issue.comments?.map(commentMap),
    repo,
    acceptance: extractAcceptance(description),
    createdAt: issue.createdAt ?? undefined,
    completedAt: issue.closedAt ?? undefined,
    updatedAt: issue.updatedAt ?? undefined,
  };
}

function lifecycleLabel(label: string): boolean {
  const normalized = label.toLowerCase();
  return normalized.startsWith('status:') || ['canceled', 'cancelled', 'done', 'triage', 'backlog', 'planned', 'in progress', 'in review'].includes(normalized);
}

export function createGitHubProvider(options: GitHubProviderOptions): WorkItemProvider {
  async function unsupportedRelation(): Promise<never> {
    throw new WorkItemError('GitHub has no native relations mapping. Use Linear as the field owner; Dirgha will not fabricate an equivalent.');
  }
  const runner = options.runner ?? execCommandRunner;
  const cwd = options.cwd ?? process.cwd();
  const repo = options.repo;
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new WorkItemError(`GitHub provider requires --repo owner/name (got '${repo}').`);
  }

  async function gh(args: string[]): Promise<string> {
    const result = await runner('gh', args, { cwd });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new WorkItemError(`gh ${args[0]} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    return result.stdout;
  }

  function issueNumber(id: string): string {
    const number = id.replace(/^github:/, '').split('#').pop() ?? '';
    if (!/^\d+$/.test(number)) throw new WorkItemError(`Invalid GitHub issue id '${id}'.`);
    return number;
  }

  function parseJson<T>(stdout: string, operation: string): T {
    try {
      return JSON.parse(stdout) as T;
    } catch {
      throw new WorkItemError(`${operation} returned non-JSON: ${stdout.slice(0, 200)}`);
    }
  }

  async function getItem(id: string): Promise<WorkItem> {
    const number = issueNumber(id);
    const stdout = await gh(['issue', 'view', number, '--repo', repo, '--json', GH_FIELDS]);
    const issue = parseJson<GhIssue>(stdout, 'gh issue view');
    // gh embeds at most 100 comments. Only complete issues at that boundary
    // need the REST history; ordinary reads keep the existing one-call path.
    const comments = (issue.comments?.length ?? 0) >= 100 ? await readCommentHistory(number) : issue.comments?.map(commentMap);
    return toWorkItem(repo, issue, comments);
  }

  async function readCommentHistory(number: string): Promise<WorkComment[]> {
    const raw = await gh(['api', '--method', 'GET', `repos/${repo}/issues/${number}/comments`, '-f', 'per_page=100', '--paginate', '--slurp']);
    const pages = parseJson<Array<GhComment[] | GhComment>>(raw, 'GitHub comments');
    return pages.flatMap((page) => (Array.isArray(page) ? page : [page])).map(commentMap);
  }

  async function getCreatedItem(stdout: string): Promise<WorkItem> {
    const url = stdout.trim().split(/\s+/).find((token) => /^https?:\/\//.test(token));
    const numberMatch = url ? /\/issues\/(\d+)/.exec(url) : null;
    if (!numberMatch) throw new WorkItemError(`gh issue create did not return an issue URL: ${stdout.slice(0, 200)}`);
    return getItem(`github:${repo}#${numberMatch[1]}`);
  }

  function assertSupportedFields(input: WorkItemCreateInput | WorkItemUpdateInput): void {
    const unsupported: string[] = [];
    if (input.delegate !== undefined) unsupported.push('delegate');
    if (input.estimate !== undefined) unsupported.push('estimate');
    if (input.priority !== undefined) unsupported.push('priority');
    if (input.cycle !== undefined) unsupported.push('cycle');
    if (input.parent !== undefined) unsupported.push('parent');
    if (input.team !== undefined) unsupported.push('team');
    if ('relations' in input && input.relations !== undefined) unsupported.push('relations');
    if ('addRelations' in input && input.addRelations !== undefined) unsupported.push('addRelations');
    if ('removeRelations' in input && input.removeRelations !== undefined) unsupported.push('removeRelations');
    if (unsupported.length > 0) {
      throw new WorkItemError(`GitHub has no native ${unsupported.join(', ')} mapping. Use the remote field owner (Linear), not a fabricated local equivalent.`);
    }
  }

  const provider: WorkItemProvider = {
    source: 'github',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      if (listOptions.limit === 0) return [];
      const limit = Math.min(Math.max(listOptions.limit ?? 25, 1), 100);
      const stdout = await gh([
        'issue',
        'list',
        '--repo',
        repo,
        '--state',
        'all',
        '--limit',
        String(limit),
        '--json',
        GH_FIELDS,
      ]);
      let parsed: GhIssue[];
      try {
        parsed = JSON.parse(stdout) as GhIssue[];
      } catch {
        throw new WorkItemError(`gh issue list returned non-JSON: ${stdout.slice(0, 200)}`);
      }
      let items = parsed.map((issue) => toWorkItem(repo, issue));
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
      assertSupportedFields(input);
      const args = ['issue', 'create', '--repo', repo, '--title', input.title.trim(), '--body', input.description ?? ''];
      for (const label of input.labels ?? []) args.push('--label', label);
      for (const project of input.project ? [input.project] : []) args.push('--project', project);
      if (input.assignee?.trim()) args.push('--assignee', input.assignee.trim());
      if (!input.status) {
        const stdout = await gh(args);
        return getCreatedItem(stdout);
      }
      const stdout = await gh(args);
      const created = await getCreatedItem(stdout);
      if (input.status !== created.status) return provider.update(created.id, { status: input.status });
      return created;
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      const number = issueNumber(id);
      assertSupportedFields(input);
      if (input.comment) await gh(['issue', 'comment', number, '--repo', repo, '--body', input.comment]);
      let fields: string[] | undefined;
      if (input.title !== undefined) {
        if (!input.title.trim()) throw new WorkItemError('Work item title is required.');
        fields = [...(fields ?? []), '--title', input.title.trim()];
      }
      if (input.description !== undefined) fields = [...(fields ?? []), '--body', input.description];
      const needsCurrentIssue = input.status !== undefined || input.labels !== undefined || input.assignee !== undefined || input.project !== undefined;
      const current = needsCurrentIssue
        ? parseJson<GhIssue>(await gh(['issue', 'view', number, '--repo', repo, '--json', GH_FIELDS]), 'gh issue view')
        : undefined;
      if (current) {
        if (input.labels !== undefined) {
          const oldLabels = labelNames(current.labels);
          for (const label of input.labels.filter((entry) => !oldLabels.some((old) => old.toLowerCase() === entry.toLowerCase()))) {
            fields = [...(fields ?? []), '--add-label', label];
          }
          for (const label of oldLabels.filter((entry) => !input.labels?.some((next) => next.toLowerCase() === entry.toLowerCase()))) {
            fields = [...(fields ?? []), '--remove-label', label];
          }
        }
        if (input.assignee !== undefined) {
          const oldAssignees = assigneeNames(current.assignees);
          const nextAssignee = input.assignee.trim();
          for (const login of oldAssignees.filter((login) => login.toLowerCase() !== nextAssignee.toLowerCase())) {
            fields = [...(fields ?? []), '--remove-assignee', login];
          }
          if (nextAssignee && nextAssignee.toLowerCase() !== oldAssignees[0]?.toLowerCase()) {
            fields = [...(fields ?? []), '--add-assignee', nextAssignee];
          }
        }
        if (input.project !== undefined) {
          const nextProject = input.project.trim();
          const sameProject = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
          const oldProjects = (current.projectItems ?? [])
            .map((project) => project.project?.name ?? project.project?.title ?? project.title ?? project.name ?? project.id ?? '')
            .filter(Boolean);
          // A WorkItem has one project label, but a GitHub issue may belong to
          // several Projects. Add the requested membership; do not guess which
          // other memberships to remove. Empty means an explicit clear.
          if (!nextProject) {
            for (const old of oldProjects) fields = [...(fields ?? []), '--remove-project', old];
          }
          if (nextProject && !oldProjects.some((old) => sameProject(old, nextProject))) {
            fields = [...(fields ?? []), '--add-project', nextProject];
          }
        }
      }
      if (fields && fields.length > 0) await gh(['issue', 'edit', number, '--repo', repo, ...fields]);
      if (input.status === 'done' || input.status === 'canceled') {
        const closed = (current?.state ?? '').toLowerCase() === 'closed';
        const oldReason = (current?.stateReason ?? '').toUpperCase();
        // Closing an already-closed issue cannot change its native reason.
        if (closed && ((input.status === 'done' && oldReason === 'NOT_PLANNED')
          || (input.status === 'canceled' && oldReason !== 'NOT_PLANNED'))) {
          await gh(['issue', 'reopen', number, '--repo', repo]);
        }
        const labels = input.labels ?? labelNames(current?.labels);
        const stale = labels.filter(lifecycleLabel);
        if (stale.length > 0) {
          await gh(['issue', 'edit', number, '--repo', repo, ...stale.flatMap((label) => ['--remove-label', label])]);
        }
        await gh(['issue', 'close', number, '--repo', repo, '--reason', input.status === 'done' ? 'completed' : 'not planned']);
      } else if (input.status) {
        if ((current?.state ?? '').toLowerCase() === 'closed') {
          await gh(['issue', 'reopen', number, '--repo', repo]);
        }
        const nextLabel = `status:${input.status.replace('_', '-')}`;
        const edit = ['issue', 'edit', number, '--repo', repo, '--add-label', nextLabel];
        for (const oldLabel of labelNames(current?.labels)) {
          if (lifecycleLabel(oldLabel) && oldLabel.toLowerCase() !== nextLabel.toLowerCase()) {
            edit.push('--remove-label', oldLabel);
          }
        }
        await gh(edit);
      }
      return getItem(id);
    },

    async comment(id: string, body: string): Promise<void> {
      if (!body.trim()) throw new WorkItemError('Comment body is required.');
      await gh(['issue', 'comment', issueNumber(id), '--repo', repo, '--body', body.trim()]);
    },

    relate: unsupportedRelation,
    unrelate: unsupportedRelation,

    async listComments(id: string, listOptions: { cursor?: string; limit?: number } = {}): Promise<WorkCommentPage> {
      const number = issueNumber(id);
      const limit = listOptions.limit ?? 100;
      const offset = listOptions.cursor === undefined ? 0 : Number.parseInt(listOptions.cursor, 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || String(offset) !== (listOptions.cursor ?? '0')) {
        throw new WorkItemError('GitHub comment limit must be 1–100 and cursor must be a non-negative integer.');
      }
      const comments = await readCommentHistory(number);
      return { comments: comments.slice(offset, offset + limit), nextCursor: offset + limit < comments.length ? String(offset + limit) : undefined, hasMore: offset + limit < comments.length };
    },
  };
  return provider;
}
