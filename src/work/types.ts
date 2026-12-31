/**
 * work/types.ts — the tracker-neutral work item Dirgha's issue → PR loop runs on.
 *
 * A work item is the smallest unit of intent a team tracks: a Linear issue, a
 * GitHub issue, or a local item in `.dirgha/work/items.json`. The runtime
 * never owns the tracker; it reads a work item, plans against it, and writes
 * status/comments back through a provider.
 *
 * The local provider is the native, zero-dependency tracker: items, cycles,
 * projects, relations, sub-items, comments, activity, saved views and a board
 * all live under `.dirgha/work/` in plain JSON.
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

export type WorkRelationType = 'blocks' | 'blocked_by' | 'related' | 'duplicate';

export interface WorkRelation {
  type: WorkRelationType;
  /** Canonical or provider-native id of the related item. */
  item: string;
}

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
  /** Cycle id or name (local provider: `cycle-1`). */
  cycle?: string;
  /** Parent work item id for sub-items. */
  parent?: string;
  /** Directed relations (blocks / blocked_by / related / duplicate). */
  relations?: WorkRelation[];
  /** Optional estimate in points. */
  estimate?: number;
  createdAt?: string;
  completedAt?: string;
  /** Linked GitHub PR numbers recorded by `work link` / `work sync`. */
  linkedPrs?: number[];
  /** Preview/deploy URL extracted from the linked PR (D2). */
  previewUrl?: string;
  /** Last external `updatedAt` observed during GitHub issue sync (D3). */
  externalUpdatedAt?: string;
  /** When the item was last synced with its external tracker. */
  lastSyncedAt?: string;
  /** Status at the last sync, used to detect local edits for two-way push. */
  lastSyncedStatus?: WorkItemStatus;
  /** Labels at the last sync, used to detect local label edits for two-way push. */
  lastSyncedLabels?: string[];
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
  assignee?: string;
  cycle?: string;
  parent?: string;
  estimate?: number;
  status?: WorkItemStatus;
}

export interface WorkItemUpdateInput {
  status?: WorkItemStatus;
  labels?: string[];
  assignee?: string;
  comment?: string;
  title?: string;
  description?: string;
  priority?: number;
  project?: string;
  team?: string;
  /** `null` clears the cycle. */
  cycle?: string | null;
  /** `null` clears the parent. */
  parent?: string | null;
  /** `null` clears the estimate. */
  estimate?: number | null;
  repo?: string;
  relations?: WorkRelation[];
  addRelations?: WorkRelation[];
  removeRelations?: WorkRelation[];
  /** Linked GitHub PR numbers (deduplicated, sorted). */
  linkedPrs?: number[];
  /** Preview/deploy URL from the linked PR. */
  previewUrl?: string;
  /** Explicit completion timestamp (e.g. a merged PR's mergedAt) when moving to done/canceled. */
  completedAt?: string;
}

export type WorkItemSortField = 'id' | 'priority' | 'updated' | 'created' | 'title' | 'status';

export interface WorkItemFilter {
  status?: WorkItemStatus;
  statuses?: WorkItemStatus[];
  /** Free-text search over title, description, id, labels, comments, project, team and assignee. */
  query?: string;
  label?: string;
  labels?: string[];
  assignee?: string;
  priority?: number;
  priorities?: number[];
  project?: string;
  cycle?: string;
  team?: string;
  parent?: string;
  repo?: string;
}

export interface WorkItemSort {
  field: WorkItemSortField;
  order: 'asc' | 'desc';
}

export interface WorkItemListOptions extends WorkItemFilter {
  limit?: number;
  sort?: WorkItemSortField;
  order?: 'asc' | 'desc';
}

export interface WorkCycle {
  id: string;
  name: string;
  number: number;
  startDate?: string;
  endDate?: string;
  status: 'upcoming' | 'active' | 'completed';
  createdAt: string;
  completedAt?: string;
}

export interface WorkCycleCreateInput {
  name?: string;
  startDate?: string;
  endDate?: string;
}

export type WorkProjectHealth = 'on_track' | 'at_risk' | 'off_track';
export type WorkProjectMilestoneStatus = 'planned' | 'in_progress' | 'completed' | 'canceled';

export interface WorkProjectMilestone {
  id: string;
  name: string;
  description?: string;
  status: WorkProjectMilestoneStatus;
  targetDate?: string;
  createdAt: string;
  updatedAt?: string;
  completedAt?: string;
}

export interface WorkProjectUpdate {
  id: string;
  body: string;
  /** Health at the time this update was posted. */
  health?: WorkProjectHealth;
  author: string;
  createdAt: string;
}

/** A project-linked Markdown document, stored locally without a remote service. */
export interface WorkProjectDocument {
  id: string;
  title: string;
  content: string;
  author: string;
  createdAt: string;
  updatedAt?: string;
}

export interface WorkProject {
  id: string;
  name: string;
  description?: string;
  lead?: string;
  status: 'planned' | 'started' | 'paused' | 'completed' | 'canceled';
  targetDate?: string;
  /** Current manually-reported health; lifecycle status is tracked separately. */
  health?: WorkProjectHealth;
  milestones?: WorkProjectMilestone[];
  /** Append-only project updates; health may change over time. */
  updates?: WorkProjectUpdate[];
  documents?: WorkProjectDocument[];
  createdAt: string;
  updatedAt?: string;
}

export interface WorkProjectCreateInput {
  name: string;
  description?: string;
  lead?: string;
  status?: WorkProject['status'];
  targetDate?: string;
  health?: WorkProjectHealth;
}

export interface WorkProjectUpdateInput {
  name?: string;
  description?: string;
  lead?: string;
  status?: WorkProject['status'];
  /** `null` clears the target date. */
  targetDate?: string | null;
  /** `null` clears manually-reported health without changing lifecycle status. */
  health?: WorkProjectHealth | null;
}

export interface WorkProjectMilestoneCreateInput {
  name: string;
  description?: string;
  status?: WorkProjectMilestoneStatus;
  targetDate?: string;
}

export interface WorkProjectMilestoneUpdateInput {
  name?: string;
  description?: string;
  status?: WorkProjectMilestoneStatus;
  /** `null` clears the target date. */
  targetDate?: string | null;
}

export interface WorkProjectUpdateCreateInput {
  body: string;
  health?: WorkProjectHealth;
}

export interface WorkProjectDocumentCreateInput {
  title: string;
  content?: string;
}

export interface WorkProjectDocumentUpdateInput {
  title?: string;
  content?: string;
}

export interface WorkView {
  name: string;
  filter: WorkItemFilter;
  sort?: WorkItemSort;
  createdAt: string;
  updatedAt: string;
}

export interface WorkActivityEntry {
  at: string;
  item: string;
  type: string;
  actor?: string;
  detail?: string;
  data?: Record<string, unknown>;
}

export interface WorkItemProvider {
  readonly source: WorkItemSource;
  list(options?: WorkItemListOptions): Promise<WorkItem[]>;
  get(id: string): Promise<WorkItem>;
  create(input: WorkItemCreateInput): Promise<WorkItem>;
  update(id: string, input: WorkItemUpdateInput): Promise<WorkItem>;
  comment(id: string, body: string): Promise<void>;
  relate?(id: string, type: WorkRelationType, other: string): Promise<WorkItem>;
  unrelate?(id: string, type: WorkRelationType, other: string): Promise<WorkItem>;
  close?(id: string, options?: { comment?: string }): Promise<WorkItem>;
  listActivity?(options?: { item?: string; limit?: number }): Promise<WorkActivityEntry[]>;
  listCycles?(): Promise<WorkCycle[]>;
  getCycle?(idOrName: string): Promise<WorkCycle>;
  createCycle?(input: WorkCycleCreateInput): Promise<WorkCycle>;
  closeCycle?(idOrName: string): Promise<WorkCycle>;
  listProjects?(): Promise<WorkProject[]>;
  getProject?(idOrName: string): Promise<WorkProject>;
  createProject?(input: WorkProjectCreateInput): Promise<WorkProject>;
  updateProject?(idOrName: string, input: WorkProjectUpdateInput): Promise<WorkProject>;
  listProjectMilestones?(project: string): Promise<WorkProjectMilestone[]>;
  createProjectMilestone?(project: string, input: WorkProjectMilestoneCreateInput): Promise<WorkProjectMilestone>;
  updateProjectMilestone?(
    project: string,
    milestone: string,
    input: WorkProjectMilestoneUpdateInput,
  ): Promise<WorkProjectMilestone>;
  listProjectUpdates?(project: string): Promise<WorkProjectUpdate[]>;
  createProjectUpdate?(project: string, input: WorkProjectUpdateCreateInput): Promise<WorkProjectUpdate>;
  listProjectDocuments?(project: string): Promise<WorkProjectDocument[]>;
  getProjectDocument?(project: string, document: string): Promise<WorkProjectDocument>;
  createProjectDocument?(project: string, input: WorkProjectDocumentCreateInput): Promise<WorkProjectDocument>;
  updateProjectDocument?(
    project: string,
    document: string,
    input: WorkProjectDocumentUpdateInput,
  ): Promise<WorkProjectDocument>;
  listViews?(): Promise<WorkView[]>;
  getView?(name: string): Promise<WorkView>;
  saveView?(input: { name: string; filter: WorkItemFilter; sort?: WorkItemSort }): Promise<WorkView>;
  deleteView?(name: string): Promise<void>;
  runView?(name: string, options?: { limit?: number }): Promise<WorkItem[]>;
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
export function workItemToMarkdown(
  item: WorkItem,
  extras: { activity?: WorkActivityEntry[]; children?: WorkItem[] } = {},
): string {
  const lines = [
    `# ${item.title}`,
    '',
    `- **Source:** ${item.source} (${item.externalId})`,
    `- **Status:** ${item.status}`,
  ];
  if (item.url) lines.push(`- **URL:** ${item.url}`);
  if (item.team) lines.push(`- **Team:** ${item.team}`);
  if (item.project) lines.push(`- **Project:** ${item.project}`);
  if (item.cycle) lines.push(`- **Cycle:** ${item.cycle}`);
  if (item.parent) lines.push(`- **Parent:** ${item.parent}`);
  if (item.repo) lines.push(`- **Repo:** ${item.repo}`);
  if (item.assignee) lines.push(`- **Assignee:** ${item.assignee}`);
  if (item.priority !== undefined) lines.push(`- **Priority:** ${priorityLabel(item.priority)}`);
  if (item.estimate !== undefined) lines.push(`- **Estimate:** ${item.estimate}`);
  if (item.labels.length > 0) lines.push(`- **Labels:** ${item.labels.join(', ')}`);
  if (item.relations && item.relations.length > 0) {
    lines.push(`- **Relations:** ${item.relations.map((relation) => `${relation.type} ${relation.item}`).join(', ')}`);
  }
  lines.push('', '## Description', '', item.description.trim() || '(none)');
  if (item.acceptance.length > 0) {
    lines.push('', '## Acceptance criteria', '', ...item.acceptance.map((entry) => `- ${entry}`));
  }
  if (extras.children && extras.children.length > 0) {
    lines.push('', '## Sub-items', '');
    for (const child of extras.children) {
      lines.push(`- ${child.id} [${child.status}] ${child.title}`);
    }
  }
  if (item.comments && item.comments.length > 0) {
    lines.push('', '## Comments', '');
    for (const comment of item.comments) {
      const who = comment.author ? `${comment.author} ` : '';
      lines.push(`- ${comment.at} ${who}${comment.body}`.trimEnd());
    }
  }
  if (extras.activity && extras.activity.length > 0) {
    lines.push('', '## Activity', '');
    for (const entry of extras.activity) {
      const detail = entry.detail ? ` — ${entry.detail}` : '';
      lines.push(`- ${entry.at} ${entry.type}${detail}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Safe file stem for a work item id (used for plan artifacts). */
export function workItemFileStem(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'work-item';
}

export function priorityLabel(priority: number | undefined): string {
  switch (priority) {
    case 1:
      return 'urgent (1)';
    case 2:
      return 'high (2)';
    case 3:
      return 'medium (3)';
    case 4:
      return 'low (4)';
    case 0:
      return 'none (0)';
    default:
      return priority === undefined ? 'none' : String(priority);
  }
}
