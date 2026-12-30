/**
 * loop/types.ts — shared types for the autonomous Build -> Test -> Auto-Merge
 * pipeline (Tier 0 dispatcher, Tier 1 review/merge rail, Tier 2 post-merge).
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type LoopRiskTier = 'low' | 'medium' | 'high';

export interface LoopScope {
  /** Declared path globs the ticket may touch. */
  paths: string[];
  risk: LoopRiskTier;
  autoMerge: boolean;
  founderGate: boolean;
}

export interface ScopeLock {
  ticket: string;
  branch: string;
  paths: string[];
  worktree?: string;
  pid?: number;
  acquiredAt: string;
  ttlSeconds: number;
}

export type LoopRunStatus =
  | 'claimed'
  | 'building'
  | 'preflight'
  | 'pr_open'
  | 'merged'
  | 'needs_human'
  | 'failed'
  | 'skipped';

export interface LoopRunRecord {
  ticket: string;
  title: string;
  branch: string;
  worktree: string;
  pr?: number;
  prUrl?: string;
  status: LoopRunStatus;
  attempts: number;
  startedAt: string;
  finishedAt?: string;
  detail?: string;
}

export interface LoopState {
  version: 1;
  pid?: number;
  running: boolean;
  startedAt?: string;
  updatedAt?: string;
  intervalSeconds: number;
  maxParallel: number;
  ticks: number;
  lastTickAt?: string;
  lastError?: string;
}

export interface LoopConfig {
  cwd: string;
  base: string;
  worktreeBase: string;
  stateDir: string;
  boardPath?: string;
  maxParallel: number;
  intervalSeconds: number;
  workerCommand?: string;
  preflightCommands: string[];
  maxAttempts: number;
  blastRadius: { maxFiles: number; maxLoc: number };
}

export interface LoopTicket {
  id: string;
  externalId: string;
  title: string;
  description: string;
  labels: string[];
  priority?: number;
  status: string;
  updatedAt?: string;
  url?: string;
}

export interface TicketPlan {
  ticket: LoopTicket;
  branch: string;
  scope: LoopScope;
  blockedBy: string[];
  eligible: boolean;
  reason?: string;
}

export interface ChangedFile {
  path: string;
  additions?: number;
  deletions?: number;
}

export interface ChangeClassification {
  founderGate: boolean;
  founderGateReasons: string[];
  blastRadius: { files: number; loc: number; exceeds: boolean };
  risk: LoopRiskTier;
  testsChanged: boolean;
  logicChanged: boolean;
  testsRequired: boolean;
  changedPaths: string[];
}

export interface ReviewFinding {
  severity: 'info' | 'low' | 'medium' | 'high' | 'critical';
  rule: string;
  message: string;
  file?: string;
}

export interface ReviewVerdict {
  ok: boolean;
  autoMergeEligible: boolean;
  findings: ReviewFinding[];
  classification: ChangeClassification;
  scopeDeclared: boolean;
  outOfScope: string[];
  missingTests: boolean;
  modelReview?: { ran: boolean; findings: number; high: number; error?: string };
  summary: string;
}

export interface PrCheckState {
  name: string;
  status: string;
  conclusion: string | null;
  required?: boolean;
}

export interface PrState {
  number: number;
  url?: string;
  title?: string;
  headSha: string;
  labels: string[];
  isDraft: boolean;
  mergeable: string;
  state?: string;
  mergedAt?: string | null;
  checks: PrCheckState[];
  /** Login of the pull request author; the reviewer must be someone else. */
  author?: string;
  reviewStatus?: { context: string; state: string; creator?: string | null } | null;
}

export interface MergeDecision {
  eligible: boolean;
  reasons: string[];
  actions: string[];
}

export const DEFAULT_LABELS = {
  autoMerge: 'auto-merge',
  founderGate: 'founder-gate',
  needsHuman: 'needs-human',
  reviewApproved: 'review:approved',
  riskPrefix: 'risk:',
  scopePrefix: 'scope:',
  postMergeRegression: 'post-merge-regression',
  postMergeVerificationIncomplete: 'post-merge-verification-incomplete',
  exactShaRerun: 'exact-sha-rerun',
  p0: 'p0',
} as const;

export const DEFAULT_REVIEW_CONTEXT = 'river-review';

export const DEFAULT_REQUIRED_CHECKS: readonly string[] = [
  'lint',
  'typecheck',
  'unit',
  'drift',
  'secret-scan',
  'review-guard',
];

export const DEFAULT_BLAST_RADIUS = { maxFiles: 15, maxLoc: 800 } as const;

export const DEFAULT_PREFLIGHT_COMMANDS: readonly string[] = ['npm run lint', 'npm run typecheck'];
