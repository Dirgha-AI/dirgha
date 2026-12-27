/**
 * work/types.ts — the tracker-neutral work item Dirgha's issue → PR loop runs on.
 *
 * A work item is the smallest unit of intent a team tracks: a Linear issue, a
 * GitHub issue, or a local item in `.dirgha/work/items.json`. The runtime
 * never owns the tracker; it reads a work item, plans against it, and writes
 * status/comments back through a provider.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type WorkItemSource = 'local' | 'linear' | 'github';

export type WorkItemStatus =
  | 'triage'
  | 'backlog'
  | 'planned'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'canceled';

export interface WorkComment {
  at: string;
  author?: string;
  body: string;
}

export interface WorkItem {
  source: WorkItemSource;
  /** Canonical id: `local:<id>`, `linear:<identifier>`, `github:<owner/repo>#<n>`. */
  id: string;
  /** Provider-native id: local id, Linear identifier (ENG-123), or GitHub issue number. */
  externalId: string;
  title: string;
  description: string;
  url?: string;
  status: WorkItemStatus;
  /** Linear priority convention: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
  priority?: number;
  team?: string;
  project?: string;
  assignee?: string;
  labels: string[];
  repo?: string;
  /** Acceptance criteria extracted from the description or supplied explicitly. */
  acceptance: string[];
  comments?: WorkComment[];
  updatedAt?: string;
}

export interface WorkItemCreateInput {
  title: string;
  description?: string;
  team?: string;
  project?: string;
  labels?: string[];
  priority?: number;
  repo?: string;
  acceptance?: string[];
}

export interface WorkItemUpdateInput {
  status?: WorkItemStatus;
  labels?: string[];
  assignee?: string;
  comment?: string;
}

export interface WorkItemListOptions {
  limit?: number;
  status?: WorkItemStatus;
}

export interface WorkItemProvider {
  readonly source: WorkItemSource;
  list(options?: WorkItemListOptions): Promise<WorkItem[]>;
  get(id: string): Promise<WorkItem>;
  create(input: WorkItemCreateInput): Promise<WorkItem>;
  update(id: string, input: WorkItemUpdateInput): Promise<WorkItem>;
  comment(id: string, body: string): Promise<void>;
}

export class WorkItemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkItemError';
  }
}

/** Parse `linear:ENG-123`, `github:owner/repo#42`, `local:local-1`, or a bare id. */
export function parseWorkItemRef(ref: string): { source?: WorkItemSource; id: string } {
  const trimmed = ref.trim();
  const prefixed = /^(local|linear|github):(.+)$/i.exec(trimmed);
  if (prefixed) {
    return { source: prefixed[1]!.toLowerCase() as WorkItemSource, id: prefixed[2]!.trim() };
  }
  if (/^[A-Z][A-Z0-9_]*-\d+$/.test(trimmed)) return { source: 'linear', id: trimmed };
  if (/^[^/\s]+\/[^#\s]+#\d+$/.test(trimmed)) return { source: 'github', id: trimmed };
  return { id: trimmed };
}

/** Extract acceptance criteria from a description: a heading plus bullets/checkboxes. */
export function extractAcceptance(description: string): string[] {
  const lines = description.split(/\r?\n/);
  const out: string[] = [];
  let inSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{1,6}\s*acceptance(\s+criteria)?\s*:?\s*$/i.test(line) || /^acceptance(\s+criteria)?\s*:\s*$/i.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (/^#{1,6}\s+/.test(line)) break;
      const bullet = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)$/.exec(line);
      if (bullet) out.push(bullet[1]!.trim());
      else if (line === '') continue;
      else if (out.length > 0) break;
    }
  }
  return out;
}

/** Deterministic branch name from a work item: `<team>-<id>-<slug>`. */
export function branchNameForWorkItem(item: Pick<WorkItem, 'externalId' | 'title' | 'team'>): string {
  const idPart = item.externalId.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  const slug = item.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 6)
    .join('-');
  const prefix = item.team ? `${item.team.toLowerCase()}-` : '';
  return `${prefix}${idPart}${slug ? `-${slug}` : ''}`;
}

/** Render a work item as the markdown context an agent or reviewer reads. */
export function workItemToMarkdown(item: WorkItem): string {
  const lines = [
    `# ${item.title}`,
    '',
    `- **Source:** ${item.source} (${item.externalId})`,
    `- **Status:** ${item.status}`,
  ];
  if (item.url) lines.push(`- **URL:** ${item.url}`);
  if (item.team) lines.push(`- **Team:** ${item.team}`);
  if (item.project) lines.push(`- **Project:** ${item.project}`);
  if (item.repo) lines.push(`- **Repo:** ${item.repo}`);
  if (item.assignee) lines.push(`- **Assignee:** ${item.assignee}`);
  if (item.labels.length > 0) lines.push(`- **Labels:** ${item.labels.join(', ')}`);
  lines.push('', '## Description', '', item.description.trim() || '(none)');
  if (item.acceptance.length > 0) {
    lines.push('', '## Acceptance criteria', '', ...item.acceptance.map((entry) => `- ${entry}`));
  }
  return `${lines.join('\n')}\n`;
}
