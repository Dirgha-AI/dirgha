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
  url?: string | null;
  labels?: Array<{ name?: string | null } | string> | null;
  assignees?: Array<{ login?: string | null } | string> | null;
  updatedAt?: string | null;
}

const GH_FIELDS = 'number,title,body,state,url,labels,assignees,updatedAt';

export function labelNames(labels: GhIssue['labels']): string[] {
  return (labels ?? [])
    .map((label) => (typeof label === 'string' ? label : label.name ?? ''))
    .filter(Boolean);
}

export function assigneeName(assignees: GhIssue['assignees']): string | undefined {
  const first = (assignees ?? [])[0];
  if (!first) return undefined;
  return typeof first === 'string' ? first : first.login ?? undefined;
}

export function statusFromIssue(issue: GhIssue): WorkItemStatus {
  const labels = labelNames(issue.labels).map((label) => label.toLowerCase());
  const has = (...names: string[]) => names.some((name) => labels.includes(name));
  if (has('status:canceled', 'status:cancelled', 'canceled', 'cancelled')) return 'canceled';
  if ((issue.state ?? '').toLowerCase() === 'closed') return 'done';
  if (has('status:in-review', 'in review')) return 'in_review';
  if (has('status:in-progress', 'in progress')) return 'in_progress';
  if (has('status:triage', 'triage')) return 'triage';
  if (has('status:backlog', 'backlog')) return 'backlog';
  if (has('status:planned', 'planned')) return 'planned';
  if (has('status:done', 'done')) return 'done';
  return 'planned';
}

function toWorkItem(repo: string, issue: GhIssue): WorkItem {
  const description = issue.body ?? '';
  return {
    source: 'github',
    id: `github:${repo}#${issue.number}`,
    externalId: String(issue.number),
    title: issue.title,
    description,
    url: issue.url ?? undefined,
    status: statusFromIssue(issue),
    assignee: assigneeName(issue.assignees),
    labels: labelNames(issue.labels),
    repo,
    acceptance: extractAcceptance(description),
    updatedAt: issue.updatedAt ?? undefined,
  };
}

export function createGitHubProvider(options: GitHubProviderOptions): WorkItemProvider {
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

  async function getItem(id: string): Promise<WorkItem> {
    const number = id.replace(/^github:/, '').split('#').pop() ?? '';
    if (!/^\d+$/.test(number)) throw new WorkItemError(`Invalid GitHub issue id '${id}'.`);
    const stdout = await gh(['issue', 'view', number, '--repo', repo, '--json', GH_FIELDS]);
    try {
      return toWorkItem(repo, JSON.parse(stdout) as GhIssue);
    } catch {
      throw new WorkItemError(`gh issue view returned non-JSON: ${stdout.slice(0, 200)}`);
    }
  }

  return {
    source: 'github',

    async list(listOptions: WorkItemListOptions = {}): Promise<WorkItem[]> {
      if (listOptions.release !== undefined || listOptions.releasePipeline !== undefined || listOptions.releaseStage !== undefined) {
        throw new WorkItemError('GitHub issues do not support release-pipeline filters.');
      }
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
      if (input.releases !== undefined) throw new WorkItemError('GitHub issues do not support release-pipeline links.');
      if (!input.title || input.title.trim() === '') {
        throw new WorkItemError('Work item title is required.');
      }
      const args = ['issue', 'create', '--repo', repo, '--title', input.title.trim(), '--body', input.description ?? ''];
      for (const label of input.labels ?? []) args.push('--label', label);
      const stdout = await gh(args);
      const url = stdout.trim().split(/\s+/).find((token) => /^https?:\/\//.test(token));
      const numberMatch = url ? /\/issues\/(\d+)/.exec(url) : null;
      if (!numberMatch) {
        throw new WorkItemError(`gh issue create did not return an issue URL: ${stdout.slice(0, 200)}`);
      }
      return getItem(`github:${repo}#${numberMatch[1]}`);
    },

    async update(id: string, input: WorkItemUpdateInput): Promise<WorkItem> {
      if (input.releases !== undefined) throw new WorkItemError('GitHub issues do not support release-pipeline links.');
      const number = id.replace(/^github:/, '').split('#').pop() ?? '';
      if (!/^\d+$/.test(number)) throw new WorkItemError(`Invalid GitHub issue id '${id}'.`);
      if (input.comment) {
        await gh(['issue', 'comment', number, '--repo', repo, '--body', input.comment]);
      }
      if (input.status === 'done') {
        await gh(['issue', 'close', number, '--repo', repo]);
      } else if (input.status === 'canceled') {
        await gh(['issue', 'close', number, '--repo', repo, '--reason', 'not planned']);
      } else if (input.status) {
        if (input.status === 'in_progress' || input.status === 'in_review') {
          await gh(['issue', 'reopen', number, '--repo', repo]);
        }
        await gh(['issue', 'edit', number, '--repo', repo, '--add-label', `status:${input.status.replace('_', '-')}`]);
      }
      return getItem(id);
    },

    async comment(id: string, body: string): Promise<void> {
      const number = id.replace(/^github:/, '').split('#').pop() ?? '';
      if (!/^\d+$/.test(number)) throw new WorkItemError(`Invalid GitHub issue id '${id}'.`);
      await gh(['issue', 'comment', number, '--repo', repo, '--body', body]);
    },
  };
}
