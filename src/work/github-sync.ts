/**
 * work/github-sync.ts — event-driven GitHub sync for work items (D2, D3).
 *
 * Pure, injectable planners plus one runner-driven sync entry point:
 *
 *   planPrStatusSync     PR state/draft/review + base-branch rules -> status
 *   planPrReviewState    review decision, checks summary and preview URL
 *   planCancelLinkedPrs  open PRs linked to a canceled item (Fixes / branch / linkedPrs)
 *   loadSyncRules        defaults + .dirgha/work/sync-rules.json + --rule flags
 *   syncGithubIssues     pull `gh issue list` into .dirgha/work/items.json and,
 *                        in two-way mode, push local status/label/comment changes
 *                        back through the injectable `gh` runner
 *
 * Every function is dry-run by default: plans are computed with no writes, and
 * `syncGithubIssues` only mutates local state or calls `gh` write commands when
 * `apply: true`. Tests drive a fake `CommandRunner` and never touch the network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execCommandRunner, type CommandRunner } from '../git/runner.js';
import { assigneeName, labelNames, statusFromIssue, type GhIssue } from './github-provider.js';
import { WORK_ITEM_STATUSES } from './local-provider.js';
import {
  WorkItemError,
  branchNameForWorkItem,
  extractAcceptance,
  type WorkItem,
  type WorkItemStatus,
} from './types.js';

export const WORK_PR_SYNC_SCHEMA = 'dirgha.work-pr-sync.v1' as const;
export const WORK_PR_REVIEW_SCHEMA = 'dirgha.work-pr-review.v1' as const;
export const WORK_CANCEL_PRS_SCHEMA = 'dirgha.work-cancel-linked-prs.v1' as const;
export const WORK_GITHUB_SYNC_SCHEMA = 'dirgha.work-github-sync.v1' as const;
export const WORK_SYNC_ACTIVITY_SCHEMA = 'dirgha.work-sync-activity.v1' as const;

export const SYNC_RULES_RELATIVE_PATH = '.dirgha/work/sync-rules.json';
export const GITHUB_ISSUE_SYNC_FIELDS = 'number,title,body,state,labels,assignees,updatedAt,url';

/** Base-branch rules applied when a PR merges into that branch. */
export const DEFAULT_PR_STATUS_RULES: Readonly<Record<string, WorkItemStatus>> = {
  main: 'done',
  staging: 'in_review',
};

export type PrState = 'open' | 'closed' | 'merged';
export type NormalizedReviewDecision = 'approved' | 'changes_requested' | 'review_required' | 'pending';

export interface GitHubPrComment {
  body?: string | null;
  author?: { login?: string | null } | string | null;
  createdAt?: string | null;
}

export interface GitHubCheckRun {
  name?: string | null;
  context?: string | null;
  status?: string | null;
  conclusion?: string | null;
  state?: string | null;
}

export interface GitHubPrSnapshot {
  number: number;
  url: string;
  state: PrState;
  isDraft: boolean;
  reviewDecision?: string | null;
  baseRefName: string;
  headSha: string;
  mergedAt?: string | null;
  headRefName?: string;
  title?: string;
  body?: string | null;
  comments?: GitHubPrComment[];
  statusCheckRollup?: GitHubCheckRun[];
}

export interface WorkSyncActivity {
  schema: typeof WORK_SYNC_ACTIVITY_SCHEMA;
  type: 'pr-status' | 'pr-review' | 'pr-closed' | 'cancel-linked-prs';
  itemId: string;
  prNumber?: number;
  prUrl?: string;
  body: string;
  at: string;
}

const TERMINAL_STATUSES: ReadonlySet<WorkItemStatus> = new Set(['done', 'canceled']);

function assertWorkStatus(value: string, context: string): WorkItemStatus {
  if (!WORK_ITEM_STATUSES.includes(value as WorkItemStatus)) {
    throw new WorkItemError(`Unknown status '${value}' in ${context}. Use ${WORK_ITEM_STATUSES.join(', ')}.`);
  }
  return value as WorkItemStatus;
}

export function normalizeReviewDecision(value: string | null | undefined): NormalizedReviewDecision {
  const normalized = (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (normalized === 'approved' || normalized === 'ready') return 'approved';
  if (normalized === 'changes_requested') return 'changes_requested';
  if (normalized === 'review_required' || normalized === 'review_requested' || normalized === 'pending') {
    return 'review_required';
  }
  return 'pending';
}

/** Normalize `gh pr view` / `gh pr list` JSON into a PR snapshot. */
export function normalizeGitHubPr(raw: Record<string, unknown>): GitHubPrSnapshot {
  const rawState = String(raw.state ?? 'open')
    .trim()
    .toLowerCase();
  const mergedAt = typeof raw.mergedAt === 'string' && raw.mergedAt ? raw.mergedAt : undefined;
  const state: PrState =
    rawState === 'merged' ? 'merged' : rawState === 'closed' ? (mergedAt ? 'merged' : 'closed') : 'open';
  const numberRaw = typeof raw.number === 'number' ? raw.number : Number.parseInt(String(raw.number ?? ''), 10);
  if (!Number.isInteger(numberRaw) || numberRaw <= 0) {
    throw new WorkItemError('GitHub PR payload is missing a valid number.');
  }
  const commentsRaw = Array.isArray(raw.comments) ? raw.comments : [];
  const comments: GitHubPrComment[] = commentsRaw.map((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const author = record.author;
    return {
      body: typeof record.body === 'string' ? record.body : null,
      ...(author !== undefined ? { author: author as GitHubPrComment['author'] } : {}),
      ...(typeof record.createdAt === 'string' ? { createdAt: record.createdAt } : {}),
    };
  });
  const checksRaw = Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : [];
  const statusCheckRollup: GitHubCheckRun[] = checksRaw.map((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const pick = (key: string) => (typeof record[key] === 'string' ? (record[key] as string) : undefined);
    return {
      name: pick('name'),
      context: pick('context'),
      status: pick('status'),
      conclusion: pick('conclusion'),
      state: pick('state'),
    };
  });
  return {
    number: numberRaw,
    url: typeof raw.url === 'string' ? raw.url : '',
    state,
    isDraft: raw.isDraft === true,
    ...(typeof raw.reviewDecision === 'string' || raw.reviewDecision === null
      ? { reviewDecision: raw.reviewDecision }
      : {}),
    baseRefName: typeof raw.baseRefName === 'string' ? raw.baseRefName : '',
    headSha: typeof raw.headSha === 'string' ? raw.headSha : '',
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(typeof raw.headRefName === 'string' ? { headRefName: raw.headRefName } : {}),
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    ...(typeof raw.body === 'string' || raw.body === null ? { body: raw.body } : {}),
    comments,
    statusCheckRollup,
  };
}

// ---------------------------------------------------------------------------
// D2: PR status automation
// ---------------------------------------------------------------------------

export interface PrStatusSyncInput {
  item: Pick<WorkItem, 'id' | 'externalId' | 'status'> & Partial<WorkItem>;
  pr: GitHubPrSnapshot;
  rules?: Record<string, WorkItemStatus>;
  now?: string;
}

export interface PrStatusSyncPlan {
  schema: typeof WORK_PR_SYNC_SCHEMA;
  itemId: string;
  prNumber: number;
  prUrl: string;
  nextStatus: WorkItemStatus;
  reason: string;
  changed: boolean;
  /** True when the activity body should be recorded on the item (status change or a new closed-unmerged notice). */
  comment: boolean;
  completedAt?: string;
  activity: WorkSyncActivity;
}

/**
 * Map PR state, draft flag, review decision and base-branch rules onto the
 * work-item status vocabulary. Draft -> in_progress; open (awaiting review or
 * approved) -> in_review; changes requested -> in_progress; merged -> the
 * base-branch rule (default main -> done, staging -> in_review) or done;
 * closed unmerged -> keep the current status with a comment unless the
 * reserved `closed` rule maps it to another status. Terminal states are
 * preserved, and an item already at the target status is a no-op.
 */
export function planPrStatusSync(input: PrStatusSyncInput): PrStatusSyncPlan {
  if (!input || !input.item || !input.pr) throw new WorkItemError('planPrStatusSync requires item and pr.');
  const { item, pr } = input;
  const at = input.now ?? new Date().toISOString();
  const rules: Record<string, WorkItemStatus> = { ...DEFAULT_PR_STATUS_RULES, ...(input.rules ?? {}) };
  const current = item.status;
  const review = normalizeReviewDecision(pr.reviewDecision);
  let nextStatus: WorkItemStatus;
  let reason: string;
  let activityType: WorkSyncActivity['type'] = 'pr-status';
  let completedAt: string | undefined;

  if (pr.state === 'merged') {
    const ruleStatus = rules[pr.baseRefName];
    nextStatus = ruleStatus ?? 'done';
    const ruleNote =
      ruleStatus !== undefined && ruleStatus !== 'done' ? ` (base rule ${pr.baseRefName} -> ${ruleStatus})` : '';
    reason = `PR #${pr.number} merged into ${pr.baseRefName}${ruleNote}`;
    if (nextStatus === 'done') completedAt = pr.mergedAt ?? at;
  } else if (pr.state === 'closed') {
    const closedRule = rules.closed;
    if (closedRule) {
      nextStatus = closedRule;
      reason = `PR #${pr.number} closed unmerged (closed rule -> ${closedRule})`;
    } else {
      nextStatus = current;
      reason = `PR #${pr.number} closed unmerged; status kept at ${current}`;
      activityType = 'pr-closed';
    }
  } else if (pr.isDraft) {
    nextStatus = 'in_progress';
    reason = `PR #${pr.number} is a draft`;
  } else if (review === 'changes_requested') {
    nextStatus = 'in_progress';
    reason = `PR #${pr.number} has changes requested`;
  } else if (review === 'approved') {
    nextStatus = 'in_review';
    reason = `PR #${pr.number} is approved`;
  } else {
    nextStatus = 'in_review';
    reason =
      review === 'review_required'
        ? `PR #${pr.number} is open and awaiting review`
        : `PR #${pr.number} is open`;
  }

  if (TERMINAL_STATUSES.has(current) && nextStatus !== current) {
    reason = `terminal state preserved: ${current} (PR #${pr.number} would map to ${nextStatus})`;
    nextStatus = current;
  }

  const changed = nextStatus !== current;
  const transition = changed ? `${current} -> ${nextStatus}` : `status already ${current}`;
  const body = activityType === 'pr-closed' ? reason : `${reason}; ${transition}`;
  const comment =
    activityType === 'pr-closed' ? !(item.comments ?? []).some((entry) => entry.body === body) : changed;
  const activity: WorkSyncActivity = {
    schema: WORK_SYNC_ACTIVITY_SCHEMA,
    type: activityType,
    itemId: item.id,
    prNumber: pr.number,
    prUrl: pr.url,
    body,
    at,
  };
  const plan: PrStatusSyncPlan = {
    schema: WORK_PR_SYNC_SCHEMA,
    itemId: item.id,
    prNumber: pr.number,
    prUrl: pr.url,
    nextStatus,
    reason,
    changed,
    comment,
    activity,
  };
  if (completedAt !== undefined && nextStatus === 'done') plan.completedAt = completedAt;
  return plan;
}

// ---------------------------------------------------------------------------
// Sync rules: defaults + .dirgha/work/sync-rules.json + --rule flags
// ---------------------------------------------------------------------------

export interface SyncRulesOptions {
  cwd: string;
  /** `--rule <base>:<status>` values; each value may be comma-separated. */
  rules?: string | string[];
  /** Rules file override (default `<cwd>/.dirgha/work/sync-rules.json`). */
  file?: string;
}

/** Parse `--rule <base>:<status>[,<base>:<status>...]`. `closed` is reserved for closed-unmerged PRs. */
export function parseRuleFlag(value: string): Array<[string, WorkItemStatus]> {
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) throw new WorkItemError('--rule requires <base>:<status>, e.g. main:done.');
  const out: Array<[string, WorkItemStatus]> = [];
  for (const entry of entries) {
    const colon = entry.indexOf(':');
    if (colon <= 0 || colon === entry.length - 1) {
      throw new WorkItemError(`Invalid --rule '${entry}'. Use <base>:<status>, e.g. main:done.`);
    }
    const base = entry.slice(0, colon).trim();
    const statusRaw = entry.slice(colon + 1).trim();
    if (!/^(?!-)[A-Za-z0-9._/-]{1,120}$/.test(base)) {
      throw new WorkItemError(`Invalid --rule base branch '${base}'.`);
    }
    out.push([base, assertWorkStatus(statusRaw, `--rule '${entry}'`)]);
  }
  return out;
}

/**
 * Resolve PR sync rules: defaults, then the rules file (if present), then
 * `--rule` flags. The file may be `{ "rules": { ... } }` or a flat map.
 */
export async function loadSyncRules(options: SyncRulesOptions): Promise<Record<string, WorkItemStatus>> {
  const rules: Record<string, WorkItemStatus> = { ...DEFAULT_PR_STATUS_RULES };
  const filePath = options.file
    ? resolve(options.cwd, options.file)
    : join(resolve(options.cwd), SYNC_RULES_RELATIVE_PATH);
  let raw: string | undefined;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new WorkItemError(
        `Could not read sync rules '${filePath}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (raw !== undefined && raw.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new WorkItemError(
        `Sync rules '${filePath}' is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new WorkItemError(`Sync rules '${filePath}' must be a JSON object mapping base branch to status.`);
    }
    const container = parsed as Record<string, unknown>;
    const map =
      container.rules && typeof container.rules === 'object' && !Array.isArray(container.rules)
        ? (container.rules as Record<string, unknown>)
        : container;
    for (const [base, value] of Object.entries(map)) {
      if (typeof value !== 'string') {
        throw new WorkItemError(`Sync rules '${filePath}': rule '${base}' must be a status string.`);
      }
      rules[base] = assertWorkStatus(value, `${filePath} rule '${base}'`);
    }
  }
  const flagValues = typeof options.rules === 'string' ? [options.rules] : options.rules ?? [];
  for (const entry of flagValues) {
    for (const [base, status] of parseRuleFlag(entry)) rules[base] = status;
  }
  return rules;
}

// ---------------------------------------------------------------------------
// PR review state, checks summary and preview links
// ---------------------------------------------------------------------------

export interface PrChecksSummary {
  total: number;
  passing: number;
  failing: number;
  pending: number;
  state: 'success' | 'failure' | 'pending' | 'none';
  summary: string;
}

const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set([
  'FAILURE',
  'FAILED',
  'ERROR',
  'CANCELLED',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);

export function summarizeChecks(checks: GitHubCheckRun[] | undefined): PrChecksSummary {
  let passing = 0;
  let failing = 0;
  let pending = 0;
  for (const check of checks ?? []) {
    const value = String(check.conclusion ?? check.state ?? '')
      .trim()
      .toUpperCase();
    if (PASSING_CONCLUSIONS.has(value)) passing += 1;
    else if (FAILING_CONCLUSIONS.has(value)) failing += 1;
    else pending += 1;
  }
  const total = passing + failing + pending;
  const state: PrChecksSummary['state'] =
    total === 0 ? 'none' : failing > 0 ? 'failure' : pending > 0 ? 'pending' : 'success';
  const parts = total === 0 ? ['no checks reported'] : [`${passing}/${total} checks passing`];
  if (failing > 0) parts.push(`${failing} failing`);
  if (pending > 0) parts.push(`${pending} pending`);
  return { total, passing, failing, pending, state, summary: parts.join(', ') };
}

const HTTPS_URL_RE = /https:\/\/[^\s<>"'`)\]]+/;

function firstHttpsUrl(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const match = HTTPS_URL_RE.exec(text);
  if (!match) return undefined;
  const url = match[0].replace(/[.,;:!?]+$/, '');
  return url || undefined;
}

/**
 * First https URL with preview/deploy context in the PR body (the line or the
 * URL itself mentions preview/deploy), else in the newest comment mentioning
 * preview/deploy. Arbitrary body links (issue links, docs) are ignored.
 */
export function extractPreviewUrl(
  pr: Pick<GitHubPrSnapshot, 'body' | 'comments'>,
): { url?: string; source?: 'pr-body' | 'comment' } {
  if (pr.body) {
    for (const line of pr.body.split(/\r?\n/)) {
      const url = firstHttpsUrl(line);
      if (!url) continue;
      if (/preview|deploy/i.test(line) || /preview|deploy/i.test(url)) return { url, source: 'pr-body' };
    }
  }
  const raw = pr.comments ?? [];
  const ordered = raw.every((comment) => typeof comment.createdAt === 'string' && comment.createdAt)
    ? [...raw].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
    : [...raw].reverse();
  for (const comment of ordered) {
    const text = comment.body ?? '';
    if (!/preview|deploy/i.test(text)) continue;
    const url = firstHttpsUrl(text);
    if (url) return { url, source: 'comment' };
  }
  return {};
}

export interface PrReviewStateInput {
  item: Pick<WorkItem, 'id'> & Partial<WorkItem>;
  pr: GitHubPrSnapshot;
  now?: string;
}

export interface PrReviewStatePlan {
  schema: typeof WORK_PR_REVIEW_SCHEMA;
  itemId: string;
  prNumber: number;
  prUrl: string;
  reviewDecision: NormalizedReviewDecision;
  checks: PrChecksSummary;
  previewUrl?: string;
  previewSource?: 'pr-body' | 'comment';
  comment: string;
  changed: boolean;
  activity: WorkSyncActivity;
}

/**
 * Build the PR review comment/activity: review decision, checks summary and
 * the preview URL (first https URL with preview/deploy context in the PR
 * body, else in the newest preview/deploy comment). `changed` is false when
 * the identical comment is already on the item.
 */
export function planPrReviewState(input: PrReviewStateInput): PrReviewStatePlan {
  if (!input || !input.item || !input.pr) throw new WorkItemError('planPrReviewState requires item and pr.');
  const { item, pr } = input;
  const at = input.now ?? new Date().toISOString();
  const reviewDecision = normalizeReviewDecision(pr.reviewDecision);
  const checks = summarizeChecks(pr.statusCheckRollup);
  const preview = extractPreviewUrl(pr);
  const head = pr.headSha ? ` (head ${pr.headSha.slice(0, 12)})` : '';
  const comment = [
    `PR #${pr.number}${head} review: ${reviewDecision}`,
    `checks: ${checks.summary}`,
    ...(preview.url ? [`preview: ${preview.url}`] : []),
  ].join('; ');
  const changed = !(item.comments ?? []).some((entry) => entry.body === comment);
  const activity: WorkSyncActivity = {
    schema: WORK_SYNC_ACTIVITY_SCHEMA,
    type: 'pr-review',
    itemId: item.id,
    prNumber: pr.number,
    prUrl: pr.url,
    body: comment,
    at,
  };
  return {
    schema: WORK_PR_REVIEW_SCHEMA,
    itemId: item.id,
    prNumber: pr.number,
    prUrl: pr.url,
    reviewDecision,
    checks,
    ...(preview.url ? { previewUrl: preview.url } : {}),
    ...(preview.source ? { previewSource: preview.source } : {}),
    comment,
    changed,
    activity,
  };
}

// ---------------------------------------------------------------------------
// Auto-cancel linked PRs when a work item is canceled
// ---------------------------------------------------------------------------

export interface CancelLinkedPrsInput {
  item: Pick<WorkItem, 'id' | 'externalId' | 'title' | 'status'> &
    Partial<Pick<WorkItem, 'team' | 'linkedPrs' | 'repo'>>;
  prs: GitHubPrSnapshot[];
  repo?: string;
  now?: string;
}

export interface CancelLinkedPr {
  number: number;
  url?: string;
  reason: 'linked' | 'fixes' | 'branch';
  comment: string;
  args: string[];
}

export interface CancelLinkedPrsPlan {
  schema: typeof WORK_CANCEL_PRS_SCHEMA;
  itemId: string;
  canceled: boolean;
  prs: CancelLinkedPr[];
  commands: string[][];
  activity?: WorkSyncActivity;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Plan `gh pr close <n> --comment "Linked issue <id> was cancelled"` for every
 * open PR linked to a canceled item: recorded `linkedPrs` numbers, a `Fixes
 * <id>` (or closes/resolves) body reference, or a branch matching the item's
 * deterministic branch name / id token. A non-canceled item yields an empty plan.
 */
export function planCancelLinkedPrs(input: CancelLinkedPrsInput): CancelLinkedPrsPlan {
  if (!input || !input.item) throw new WorkItemError('planCancelLinkedPrs requires an item.');
  const { item } = input;
  const at = input.now ?? new Date().toISOString();
  if (item.status !== 'canceled') {
    return { schema: WORK_CANCEL_PRS_SCHEMA, itemId: item.id, canceled: false, prs: [], commands: [] };
  }
  const repo = input.repo ?? item.repo;
  const idToken = item.externalId || item.id;
  const expectedBranch = branchNameForWorkItem({
    externalId: item.externalId,
    title: item.title,
    ...(item.team ? { team: item.team } : {}),
  });
  const fixesRe = new RegExp(
    `\\b(?:fix(?:es|ed|s)?|close[sd]?|resolve[sd]?)\\s+#?${escapeRegExp(idToken)}\\b`,
    'i',
  );
  const branchRe = new RegExp(`(^|[/_-])${escapeRegExp(idToken.toLowerCase())}([/_-]|$)`, 'i');
  const linked = new Set(item.linkedPrs ?? []);
  const prs: CancelLinkedPr[] = [];
  const seen = new Set<number>();
  for (const pr of input.prs ?? []) {
    if (!pr || pr.state !== 'open' || seen.has(pr.number)) continue;
    let reason: CancelLinkedPr['reason'] | undefined;
    if (linked.has(pr.number)) reason = 'linked';
    else if (pr.body && fixesRe.test(pr.body)) reason = 'fixes';
    else if (
      pr.headRefName &&
      (pr.headRefName === expectedBranch ||
        pr.headRefName.endsWith(`/${expectedBranch}`) ||
        branchRe.test(pr.headRefName))
    ) {
      reason = 'branch';
    }
    if (!reason) continue;
    seen.add(pr.number);
    const comment = `Linked issue ${idToken} was cancelled`;
    const args = ['pr', 'close', String(pr.number), ...(repo ? ['--repo', repo] : []), '--comment', comment];
    prs.push({ number: pr.number, ...(pr.url ? { url: pr.url } : {}), reason, comment, args });
  }
  const commands = prs.map((entry) => entry.args);
  const plan: CancelLinkedPrsPlan = {
    schema: WORK_CANCEL_PRS_SCHEMA,
    itemId: item.id,
    canceled: true,
    prs,
    commands,
  };
  if (prs.length > 0) {
    plan.activity = {
      schema: WORK_SYNC_ACTIVITY_SCHEMA,
      type: 'cancel-linked-prs',
      itemId: item.id,
      body: `Closing ${prs.length} linked open PR${prs.length === 1 ? '' : 's'}: ${prs.map((entry) => `#${entry.number}`).join(', ')}`,
      at,
    };
  }
  return plan;
}

// ---------------------------------------------------------------------------
// D3: GitHub issue sync (one-way pull, two-way pull + push)
// ---------------------------------------------------------------------------

export type IssueSyncDirection = 'one-way' | 'two-way';

export type GitHubIssueSnapshot = GhIssue;

export interface SyncIssueCreate {
  item: WorkItem;
  issue: { number: number; title: string; state: string; updatedAt?: string; url?: string };
}

export interface SyncIssueUpdate {
  itemId: string;
  issueNumber: number;
  changes: string[];
  item: WorkItem;
}

export interface SyncIssuePush {
  itemId: string;
  issueNumber: number;
  changes: string[];
  commands: string[][];
}

export interface SyncIssueSkip {
  itemId?: string;
  issueNumber?: number;
  reason: string;
}

export interface GithubIssueSyncPlan {
  create: SyncIssueCreate[];
  update: SyncIssueUpdate[];
  push: SyncIssuePush[];
  skipped: SyncIssueSkip[];
}

export interface SyncGithubIssuesInput {
  cwd: string;
  repo: string;
  direction?: IssueSyncDirection;
  apply?: boolean;
  runner?: CommandRunner;
  now?: string;
  limit?: number;
  /** Override the local items file (default `<cwd>/.dirgha/work/items.json`). */
  itemsFile?: string;
  /** Pre-fetched issues (tests / callers that already listed them). */
  issues?: GitHubIssueSnapshot[];
  /** Pre-fetched open PRs used to plan cancel-linked-PR closes. */
  openPrs?: GitHubPrSnapshot[];
}

export interface SyncGithubIssuesResult {
  schema: typeof WORK_GITHUB_SYNC_SCHEMA;
  dryRun: boolean;
  repo: string;
  direction: IssueSyncDirection;
  plan: GithubIssueSyncPlan;
  applied: { created: number; updated: number; pushed: number };
  commands: string[][];
}

const LOCAL_ITEMS_FILE = '.dirgha/work/items.json';

function sameLabelSet(a: string[], b: string[]): boolean {
  const left = a
    .map((label) => label.trim().toLowerCase())
    .filter(Boolean)
    .sort();
  const right = b
    .map((label) => label.trim().toLowerCase())
    .filter(Boolean)
    .sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function statusLabelFor(status: WorkItemStatus): string {
  return `status:${status.replace(/_/g, '-')}`;
}

async function readLocalItems(path: string): Promise<WorkItem[]> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || !Array.isArray(parsed.items)) {
      throw new WorkItemError(`Local work file '${path}' is not a valid work items file (missing items array).`);
    }
    return parsed.items as WorkItem[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    if (error instanceof WorkItemError) throw error;
    throw new WorkItemError(
      `Could not read local work file '${path}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function writeLocalItems(path: string, items: WorkItem[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

function buildSyncedItem(
  repo: string,
  issue: GitHubIssueSnapshot,
  remoteStatus: WorkItemStatus,
  remoteLabels: string[],
  remoteAssignee: string | undefined,
  remoteUpdatedAt: string | undefined,
  now: string,
): WorkItem {
  const description = issue.body ?? '';
  const number = issue.number;
  const item: WorkItem = {
    source: 'github',
    id: `github:${repo}#${number}`,
    externalId: String(number),
    title: issue.title ?? '',
    description,
    url: issue.url ?? `https://github.com/${repo}/issues/${number}`,
    status: remoteStatus,
    labels: remoteLabels,
    repo,
    acceptance: extractAcceptance(description),
    updatedAt: remoteUpdatedAt ?? now,
    externalUpdatedAt: remoteUpdatedAt ?? now,
    lastSyncedAt: now,
    lastSyncedStatus: remoteStatus,
    lastSyncedLabels: remoteLabels,
  };
  if (remoteAssignee !== undefined) item.assignee = remoteAssignee;
  return item;
}

/**
 * Sync GitHub issues with `.dirgha/work/items.json`.
 *
 * One-way: pulls `gh issue list --state all` and upserts local items keyed by
 * `source: "github"` + `externalId` (issue number), recording `externalUpdatedAt`
 * so an unchanged issue is skipped on the next run.
 *
 * Two-way: additionally pushes local status/label/comment changes made since
 * the last sync (`gh issue edit`, `gh issue comment`, `gh issue close`,
 * `gh issue reopen`, and `gh pr close` for linked PRs of a canceled item).
 * Remote changes win conflicts; a conflicting local edit is reported in
 * `skipped` and not pushed.
 *
 * Dry-run by default: with `apply: false` the plan is returned and no file or
 * GitHub write happens.
 */
export async function syncGithubIssues(input: SyncGithubIssuesInput): Promise<SyncGithubIssuesResult> {
  if (!input || typeof input.cwd !== 'string' || input.cwd.trim() === '') {
    throw new WorkItemError('syncGithubIssues requires cwd.');
  }
  const repo = (input.repo ?? '').trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new WorkItemError(`GitHub sync requires --repo owner/name (got '${repo}').`);
  }
  const direction: IssueSyncDirection = input.direction ?? 'one-way';
  if (direction !== 'one-way' && direction !== 'two-way') {
    throw new WorkItemError(`Unknown sync direction '${String(direction)}'. Use one-way or two-way.`);
  }
  const apply = input.apply === true;
  const runner = input.runner ?? execCommandRunner;
  const now = input.now ?? new Date().toISOString();
  const cwd = input.cwd;
  const itemsPath = resolve(cwd, input.itemsFile ?? LOCAL_ITEMS_FILE);
  const working = (await readLocalItems(itemsPath)).map((item) => ({ ...item }));

  const gh = async (args: string[]): Promise<string> => {
    const result = await runner('gh', args, { cwd });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new WorkItemError(
        `gh ${args.slice(0, 2).join(' ')} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`,
      );
    }
    return result.stdout;
  };

  let issues = input.issues;
  if (!issues) {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 1000);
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
      GITHUB_ISSUE_SYNC_FIELDS,
    ]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new WorkItemError(`gh issue list returned non-JSON: ${stdout.slice(0, 200)}`);
    }
    if (!Array.isArray(parsed)) throw new WorkItemError('gh issue list did not return an array.');
    issues = parsed as GitHubIssueSnapshot[];
  }

  const plan: GithubIssueSyncPlan = { create: [], update: [], push: [], skipped: [] };
  const creates: WorkItem[] = [];
  const updates: Array<{ index: number; item: WorkItem }> = [];
  const pushBookkeeping: Array<{ index: number; status: WorkItemStatus; labels: string[] }> = [];
  const commands: string[][] = [];
  let openPrsCache: GitHubPrSnapshot[] | undefined = input.openPrs;
  const loadOpenPrs = async (): Promise<GitHubPrSnapshot[]> => {
    if (openPrsCache) return openPrsCache;
    const stdout = await gh([
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--limit',
      '100',
      '--json',
      'number,title,body,headRefName,state,url',
    ]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new WorkItemError(`gh pr list returned non-JSON: ${stdout.slice(0, 200)}`);
    }
    if (!Array.isArray(parsed)) throw new WorkItemError('gh pr list did not return an array.');
    openPrsCache = (parsed as Array<Record<string, unknown>>).map((raw) => normalizeGitHubPr(raw));
    return openPrsCache;
  };

  const seenIssues = new Set<number>();
  for (const issue of issues ?? []) {
    if (!issue || !Number.isInteger(issue.number) || seenIssues.has(issue.number)) continue;
    seenIssues.add(issue.number);
    const number = issue.number;
    const remoteLabels = labelNames(issue.labels);
    const remoteAssignee = assigneeName(issue.assignees);
    const remoteDescription = issue.body ?? '';
    const remoteUpdatedAt =
      typeof issue.updatedAt === 'string' && issue.updatedAt ? issue.updatedAt : undefined;
    const remoteUrl = issue.url ?? `https://github.com/${repo}/issues/${number}`;
    const existingIndex = working.findIndex(
      (item) =>
        item.source === 'github' &&
        item.externalId === String(number) &&
        (item.repo === undefined || item.repo === repo),
    );
    const existing = existingIndex >= 0 ? working[existingIndex]! : undefined;
    let remoteStatus = statusFromIssue(issue);
    if (
      existing &&
      existing.status === 'canceled' &&
      (issue.state ?? '').toLowerCase() === 'closed' &&
      remoteStatus === 'done'
    ) {
      remoteStatus = 'canceled';
    }

    if (!existing) {
      const item = buildSyncedItem(repo, issue, remoteStatus, remoteLabels, remoteAssignee, remoteUpdatedAt, now);
      plan.create.push({
        item,
        issue: {
          number,
          title: item.title,
          state: String(issue.state ?? 'open'),
          ...(remoteUpdatedAt ? { updatedAt: remoteUpdatedAt } : {}),
          ...(issue.url ? { url: issue.url } : {}),
        },
      });
      creates.push(item);
      continue;
    }

    const remoteChanged =
      remoteUpdatedAt !== undefined
        ? remoteUpdatedAt !== existing.externalUpdatedAt
        : existing.externalUpdatedAt === undefined;
    const fieldChanges: string[] = [];
    if (issue.title !== undefined && issue.title !== existing.title) fieldChanges.push('title');
    if (remoteDescription !== existing.description) fieldChanges.push('description');
    if (remoteStatus !== existing.status) fieldChanges.push(`status: ${existing.status} -> ${remoteStatus}`);
    if (!sameLabelSet(remoteLabels, existing.labels)) fieldChanges.push('labels');
    if (remoteAssignee !== existing.assignee) fieldChanges.push('assignee');
    if (issue.url && issue.url !== existing.url) fieldChanges.push('url');

    if (remoteChanged) {
      const changes = fieldChanges.length > 0 ? fieldChanges : ['externalUpdatedAt'];
      const updated: WorkItem = {
        ...existing,
        title: issue.title ?? existing.title,
        description: remoteDescription,
        url: remoteUrl,
        status: remoteStatus,
        labels: remoteLabels,
        repo,
        acceptance: extractAcceptance(remoteDescription),
        updatedAt: remoteUpdatedAt ?? now,
        externalUpdatedAt: remoteUpdatedAt ?? now,
        lastSyncedAt: now,
        lastSyncedStatus: remoteStatus,
        lastSyncedLabels: remoteLabels,
      };
      if (remoteAssignee !== undefined) updated.assignee = remoteAssignee;
      else delete updated.assignee;
      plan.update.push({ itemId: existing.id, issueNumber: number, changes, item: updated });
      updates.push({ index: existingIndex, item: updated });
    }

    const localChanges: string[] = [];
    if (direction === 'two-way' && existing.lastSyncedStatus !== undefined) {
      const statusChanged = existing.status !== existing.lastSyncedStatus;
      const baselineLabels = existing.lastSyncedLabels;
      const labelsChanged =
        baselineLabels !== undefined && !sameLabelSet(existing.labels, baselineLabels);
      const newComments =
        existing.lastSyncedAt !== undefined
          ? (existing.comments ?? []).filter((comment) => comment.at > existing.lastSyncedAt!)
          : [];
      if (statusChanged) localChanges.push(`status: ${existing.lastSyncedStatus} -> ${existing.status}`);
      if (labelsChanged && baselineLabels) {
        const added = existing.labels.filter(
          (label) => !baselineLabels.some((entry) => entry.toLowerCase() === label.toLowerCase()),
        );
        const removed = baselineLabels.filter(
          (label) => !existing.labels.some((entry) => entry.toLowerCase() === label.toLowerCase()),
        );
        localChanges.push(
          `labels:${added.length > 0 ? ` +${added.join(', +')}` : ''}${removed.length > 0 ? ` -${removed.join(', -')}` : ''}`,
        );
      }
      for (const comment of newComments) {
        localChanges.push(`comment: ${comment.body.slice(0, 60)}`);
      }
      if (localChanges.length > 0) {
        if (remoteChanged) {
          plan.skipped.push({
            itemId: existing.id,
            issueNumber: number,
            reason: `conflict: remote changed since last sync; local changes not pushed (${localChanges.join('; ')})`,
          });
        } else {
          const pushCommands: string[][] = [];
          const issueState = (issue.state ?? '').toLowerCase();
          for (const comment of newComments) {
            pushCommands.push(['issue', 'comment', String(number), '--repo', repo, '--body', comment.body]);
          }
          const labelAdds: string[] = [];
          const labelRemoves: string[] = [];
          if (statusChanged) {
            if (existing.status === 'done') {
              pushCommands.push(['issue', 'close', String(number), '--repo', repo]);
            } else if (existing.status === 'canceled') {
              pushCommands.push(['issue', 'close', String(number), '--repo', repo, '--reason', 'not planned']);
            } else {
              if (issueState === 'closed') {
                pushCommands.push(['issue', 'reopen', String(number), '--repo', repo]);
              }
              const wantedStatusLabel = statusLabelFor(existing.status);
              labelAdds.push(wantedStatusLabel);
              for (const label of existing.labels) {
                if (/^status:/i.test(label) && label.toLowerCase() !== wantedStatusLabel.toLowerCase()) {
                  labelRemoves.push(label);
                }
              }
            }
          }
          if (labelsChanged && baselineLabels) {
            const added = existing.labels.filter(
              (label) => !baselineLabels.some((entry) => entry.toLowerCase() === label.toLowerCase()),
            );
            const removed = baselineLabels.filter(
              (label) => !existing.labels.some((entry) => entry.toLowerCase() === label.toLowerCase()),
            );
            for (const label of added) {
              if (!labelAdds.some((entry) => entry.toLowerCase() === label.toLowerCase())) labelAdds.push(label);
            }
            for (const label of removed) {
              if (!labelRemoves.some((entry) => entry.toLowerCase() === label.toLowerCase())) {
                labelRemoves.push(label);
              }
            }
          }
          if (labelAdds.length > 0 || labelRemoves.length > 0) {
            const editArgs = ['issue', 'edit', String(number), '--repo', repo];
            for (const label of labelAdds) editArgs.push('--add-label', label);
            for (const label of labelRemoves) editArgs.push('--remove-label', label);
            pushCommands.push(editArgs);
          }
          if (statusChanged && existing.status === 'canceled') {
            const openPrs = await loadOpenPrs();
            const cancelPlan = planCancelLinkedPrs({
              item: { ...existing, status: 'canceled' },
              prs: openPrs,
              repo,
              now,
            });
            if (cancelPlan.commands.length > 0) {
              pushCommands.push(...cancelPlan.commands);
              localChanges.push(
                `cancel linked PRs: ${cancelPlan.prs.map((entry) => `#${entry.number}`).join(', ')}`,
              );
            }
          }
          if (pushCommands.length > 0) {
            plan.push.push({ itemId: existing.id, issueNumber: number, changes: localChanges, commands: pushCommands });
            pushBookkeeping.push({ index: existingIndex, status: existing.status, labels: [...existing.labels] });
          } else {
            plan.skipped.push({
              itemId: existing.id,
              issueNumber: number,
              reason: `local changes need no GitHub write (${localChanges.join('; ')})`,
            });
          }
        }
      }
    }

    if (!remoteChanged && localChanges.length === 0) {
      plan.skipped.push({
        itemId: existing.id,
        issueNumber: number,
        reason: `unchanged since ${existing.externalUpdatedAt ?? 'never'}`,
      });
    }
  }

  if (apply) {
    // Execute GitHub writes first so a failed command leaves the local file untouched.
    for (const push of plan.push) {
      for (const args of push.commands) {
        await gh(args);
        commands.push(args);
      }
    }
    for (const { index, item } of updates) working[index] = item;
    for (const item of creates) working.push(item);
    for (const { index, status, labels } of pushBookkeeping) {
      working[index] = { ...working[index]!, lastSyncedStatus: status, lastSyncedLabels: labels, lastSyncedAt: now };
    }
    if (creates.length > 0 || updates.length > 0 || pushBookkeeping.length > 0) {
      await writeLocalItems(itemsPath, working);
    }
  } else {
    for (const push of plan.push) {
      for (const args of push.commands) commands.push(args);
    }
  }

  return {
    schema: WORK_GITHUB_SYNC_SCHEMA,
    dryRun: !apply,
    repo,
    direction,
    plan,
    applied: {
      created: apply ? plan.create.length : 0,
      updated: apply ? plan.update.length : 0,
      pushed: apply ? plan.push.length : 0,
    },
    commands,
  };
}
