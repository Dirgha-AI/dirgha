/**
 * Engineering Chief of Staff digest — structured inputs and deterministic
 * output shapes.
 *
 * Every section is either `ok` with exact counts and items, or `unavailable`
 * with a reason and `null` counts/items. Missing data is never rendered as a
 * zero: an empty source is `ok` with zero items, an absent source is
 * `unavailable`.
 */

export const DIGEST_SCHEMA_VERSION = "dirgha.chief-of-staff.digest.v1";
export const DIGEST_KIND = "dirgha.chief-of-staff.digest";

export type SourceName =
  | "pullRequests"
  | "agentRuns"
  | "approvals"
  | "usage"
  | "questions";

export const SOURCE_NAMES: readonly SourceName[] = [
  "pullRequests",
  "agentRuns",
  "approvals",
  "usage",
  "questions",
];

export interface SourceOk<T> {
  status: "ok";
  data: T;
}

export interface SourceUnavailable {
  status: "unavailable";
  reason: string;
}

export type SourceResult<T> = SourceOk<T> | SourceUnavailable;

export interface SourceStatusView {
  status: "ok" | "unavailable";
  reason: string | null;
}

// ── pull requests ──────────────────────────────────────────────────────────

export type PullRequestState = "open" | "merged" | "closed";
export type PullRequestReviewDecision =
  | "approved"
  | "changes_requested"
  | "review_required"
  | "none";
export type PullRequestChecks = "passing" | "failing" | "pending" | "none";

export interface PullRequestInput {
  id: string;
  number?: number | null;
  title: string;
  url: string;
  state: PullRequestState;
  draft?: boolean;
  author?: string;
  updatedAt: string;
  reviewDecision?: PullRequestReviewDecision;
  checks?: PullRequestChecks;
  blocker?: string | null;
  relatedRunIds?: string[];
}

export interface PullRequestDigestItem {
  id: string;
  number: number | null;
  title: string;
  url: string;
  state: PullRequestState;
  draft: boolean;
  author: string;
  updatedAt: string;
  reviewDecision: PullRequestReviewDecision;
  checks: PullRequestChecks;
  blocker: string | null;
  relatedRunIds: string[];
}

// ── agent runs ─────────────────────────────────────────────────────────────

export type AgentRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "blocked"
  | "waiting_approval"
  | "cancelled";

export const AGENT_RUN_STATUSES: readonly AgentRunStatus[] = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "blocked",
  "waiting_approval",
  "cancelled",
];

export interface AgentRunInput {
  id: string;
  avatarId: string;
  avatarName?: string | null;
  status: AgentRunStatus;
  summary?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  updatedAt: string;
  url?: string | null;
  blocker?: string | null;
}

export interface AgentRunDigestItem {
  id: string;
  avatarId: string;
  avatarName: string | null;
  status: AgentRunStatus;
  summary: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  url: string | null;
  blocker: string | null;
}

// ── approvals ──────────────────────────────────────────────────────────────

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  "pending",
  "approved",
  "denied",
  "expired",
];

export interface ApprovalInput {
  id: string;
  tool: string;
  action: string;
  target: string;
  status: ApprovalStatus;
  requestedAt: string;
  expiresAt?: string | null;
  decidedAt?: string | null;
  decidedBy?: string | null;
  url?: string | null;
  note?: string | null;
}

export interface ApprovalDigestItem {
  id: string;
  tool: string;
  action: string;
  target: string;
  status: ApprovalStatus;
  requestedAt: string;
  expiresAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  url: string | null;
  note: string | null;
}

export interface ApprovalsInput {
  pending?: ApprovalInput[];
  decided?: ApprovalInput[];
}

// ── usage / budget ─────────────────────────────────────────────────────────

export interface UsageItemInput {
  avatarId: string;
  avatarName?: string | null;
  budgetCents: number;
  spentCents: number;
  currency?: string;
  url?: string | null;
}

export interface UsageInput {
  periodStart?: string | null;
  periodEnd?: string | null;
  items: UsageItemInput[];
}

export interface UsageDigestItem {
  avatarId: string;
  avatarName: string | null;
  budgetCents: number;
  spentCents: number;
  remainingCents: number | null;
  overBudget: boolean;
  currency: string;
  url: string | null;
}

// ── open questions / tickets ───────────────────────────────────────────────

export type QuestionStatus = "open" | "answered" | "closed";

export const QUESTION_STATUSES: readonly QuestionStatus[] = [
  "open",
  "answered",
  "closed",
];

export interface QuestionInput {
  id: string;
  title: string;
  url: string;
  status: QuestionStatus;
  askedBy?: string | null;
  createdAt?: string | null;
  updatedAt: string;
  blocking?: boolean;
  needsDecision?: boolean;
  owner?: string | null;
}

export interface QuestionDigestItem {
  id: string;
  title: string;
  url: string;
  status: QuestionStatus;
  askedBy: string | null;
  createdAt: string | null;
  updatedAt: string;
  blocking: boolean;
  needsDecision: boolean;
  owner: string | null;
}

// ── adapters and fixture bundle ────────────────────────────────────────────

export interface DigestSourceAdapters {
  pullRequests?: () =>
    | Promise<SourceResult<PullRequestInput[]>>
    | SourceResult<PullRequestInput[]>;
  agentRuns?: () =>
    | Promise<SourceResult<AgentRunInput[]>>
    | SourceResult<AgentRunInput[]>;
  approvals?: () =>
    | Promise<SourceResult<ApprovalsInput>>
    | SourceResult<ApprovalsInput>;
  usage?: () =>
    | Promise<SourceResult<UsageInput>>
    | SourceResult<UsageInput>;
  questions?: () =>
    | Promise<SourceResult<QuestionInput[]>>
    | SourceResult<QuestionInput[]>;
}

export interface DigestFixtureSources {
  pullRequests?: SourceResult<PullRequestInput[]>;
  agentRuns?: SourceResult<AgentRunInput[]>;
  approvals?: SourceResult<ApprovalsInput>;
  usage?: SourceResult<UsageInput>;
  questions?: SourceResult<QuestionInput[]>;
}

export interface DigestBaselineCounts {
  openPullRequests: number | null;
  activeRuns: number | null;
  pendingApprovals: number | null;
  budgetSpentCents: number | null;
  openQuestions: number | null;
}

export interface DigestBaseline {
  generatedAt: string;
  counts: DigestBaselineCounts;
}

export interface DigestFixtureBundle {
  generatedAt?: string;
  baseline?: DigestBaseline | null;
  sources?: DigestFixtureSources;
}

// ── digest document ────────────────────────────────────────────────────────

export interface PullRequestSection {
  status: "ok" | "unavailable";
  reason: string | null;
  counts: {
    open: number;
    draft: number;
    failingChecks: number;
    changesRequested: number;
    blocked: number;
  } | null;
  items: PullRequestDigestItem[] | null;
}

export interface AgentRunSection {
  status: "ok" | "unavailable";
  reason: string | null;
  counts: {
    total: number;
    running: number;
    queued: number;
    succeeded: number;
    failed: number;
    blocked: number;
    waitingApproval: number;
    cancelled: number;
    active: number;
  } | null;
  items: AgentRunDigestItem[] | null;
}

export interface ApprovalSection {
  status: "ok" | "unavailable";
  reason: string | null;
  counts: {
    pending: number;
    approved: number;
    denied: number;
    expired: number;
    decided: number;
  } | null;
  pending: ApprovalDigestItem[] | null;
  decided: ApprovalDigestItem[] | null;
}

export interface UsageSection {
  status: "ok" | "unavailable";
  reason: string | null;
  period: { start: string | null; end: string | null } | null;
  totals: {
    budgetedAvatars: number;
    totalBudgetCents: number;
    totalSpentCents: number;
    remainingCents: number;
    overBudgetAvatars: number;
  } | null;
  items: UsageDigestItem[] | null;
}

export interface QuestionSection {
  status: "ok" | "unavailable";
  reason: string | null;
  counts: {
    open: number;
    answered: number;
    closed: number;
    blocking: number;
    needsDecision: number;
  } | null;
  items: QuestionDigestItem[] | null;
}

export type BlockerSource = "pull_requests" | "agent_runs" | "usage" | "questions";

export interface BlockerEntry {
  source: BlockerSource;
  id: string;
  title: string;
  detail: string;
  url: string | null;
}

export type DecisionSource = "approvals" | "agent_runs" | "questions";

export interface DecisionEntry {
  source: DecisionSource;
  id: string;
  title: string;
  detail: string;
  url: string | null;
  dueAt: string | null;
}

export interface DigestDeltaSection {
  status: "ok" | "no_baseline";
  baselineAt: string | null;
  openPullRequests: number | null;
  activeRuns: number | null;
  pendingApprovals: number | null;
  budgetSpentCents: number | null;
  openQuestions: number | null;
}

export interface DigestSummary {
  openPullRequests: number | null;
  activeRuns: number | null;
  pendingApprovals: number | null;
  budgetSpentCents: number | null;
  budgetTotalCents: number | null;
  budgetRemainingCents: number | null;
  openQuestions: number | null;
  blockers: number | null;
  decisionsNeeded: number | null;
  unavailableSources: SourceName[];
}

export interface DigestDocument {
  schemaVersion: typeof DIGEST_SCHEMA_VERSION;
  kind: typeof DIGEST_KIND;
  generatedAt: string;
  window: { since: string | null; until: string };
  sources: Record<SourceName, SourceStatusView>;
  summary: DigestSummary;
  deltas: DigestDeltaSection;
  pullRequests: PullRequestSection;
  agentRuns: AgentRunSection;
  approvals: ApprovalSection;
  usage: UsageSection;
  questions: QuestionSection;
  blockers: BlockerEntry[];
  decisionsNeeded: DecisionEntry[];
}

export interface DigestBuildOptions {
  generatedAt?: string;
  since?: string | null;
  baseline?: DigestBaseline | null;
}
