/**
 * pr/types.ts — shared types and explicit errors for stack PRs and review.
 */

export class StackModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StackModelError';
  }
}

export class DirtyWorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirtyWorktreeError';
  }
}

export class ReviewAnnotationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewAnnotationError';
  }
}

export class AutofixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutofixError';
  }
}

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed' | 'unknown';

export interface StackPullRequest {
  /** Head branch of the PR. */
  branch: string;
  /** Base branch the PR targets; this is the parent in the stack. */
  base: string;
  number?: number;
  title?: string;
  state?: PullRequestState;
  url?: string;
}

export interface StackNode extends StackPullRequest {
  state: PullRequestState;
  /** Position in the chain, 0 = oldest (closest to trunk). */
  position: number;
}

export interface StackChain {
  id: string;
  /** Trunk branch the oldest PR targets. */
  base: string;
  /** Oldest -> newest. */
  nodes: StackNode[];
}

export type RestackStepStatus =
  | 'up-to-date'
  | 'needs-restack'
  | 'rebased'
  | 'conflict'
  | 'skipped';

export interface RestackStep {
  chainId: string;
  branch: string;
  base: string;
  /** Effective branch this child is rebased onto (resolves merged parents). */
  target: string;
  status: RestackStepStatus;
  command: string[];
  detail?: string;
}

export interface RestackResult {
  dryRun: boolean;
  steps: RestackStep[];
  stoppedAt?: { branch: string; target: string; detail: string };
  message: string;
}

export type FindingCategory =
  | 'correctness'
  | 'security'
  | 'performance'
  | 'style'
  | 'docs'
  | 'tests'
  | 'other';

export type FindingSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical';

/** Where a finding came from: an annotation, the model pass, the security pass, or an import. */
export type FindingSource = 'annotation' | 'model' | 'security' | 'sarif' | 'json';

/** Finding triage states: only `open` high/critical findings block a merge. */
export type FindingTriageState = 'open' | 'resolved' | 'dismissed' | 'acknowledged';

export interface FindingInput {
  file: string;
  line: number;
  category: FindingCategory;
  severity: FindingSeverity;
  /** 0..1 inclusive. */
  confidence: number;
  message?: string;
  side?: 'new' | 'old';
  source?: FindingSource;
  /** Tool name for imported findings (SARIF driver name or JSON `tool`). */
  tool?: string;
  /** Triage state; omitted means `open`. */
  triage?: FindingTriageState;
}

export interface ReviewFinding extends Required<Omit<FindingInput, 'side' | 'source' | 'tool' | 'triage'>> {
  id: string;
  side: 'new' | 'old';
  hunk?: number;
  source?: FindingSource;
  tool?: string;
  triage?: FindingTriageState;
}

export interface ReviewStep {
  index: number;
  file: string;
  /** Old path when this hunk belongs to a renamed file; needed for LEFT comments. */
  oldFile?: string;
  hunk: number;
  header: string;
  newStart: number;
  newLines: number;
  additions: number;
  deletions: number;
  patch: string;
}

export interface ReviewArtifact {
  version: 1;
  base: string;
  head: string;
  /** Immutable Git endpoints when the artifact came from collectReviewDiff. */
  baseSha?: string;
  headSha?: string;
  diffSha256: string;
  files: Array<{ path: string; hunks: number; additions: number; deletions: number }>;
  steps: ReviewStep[];
  findings: ReviewFinding[];
  summary: {
    files: number;
    hunks: number;
    findings: number;
    bySeverity: Record<FindingSeverity, number>;
    byCategory: Record<FindingCategory, number>;
    byTriage?: Record<FindingTriageState, number>;
  };
}
