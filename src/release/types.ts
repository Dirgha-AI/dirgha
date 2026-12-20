/**
 * Shared types for the Release & Migration Captain (AV12).
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const RELEASE_PLAN_SCHEMA = "dirgha.release-plan/1" as const;
export const RELEASE_APPROVAL_SCHEMA = "dirgha.release-approval/1" as const;
export const RELEASE_APPROVAL_STORE_SCHEMA = "dirgha.release-approvals/1" as const;

export type ReleaseAction = "tag" | "push" | "publish" | "deploy";

export const RELEASE_ACTIONS: readonly ReleaseAction[] = [
  "tag",
  "push",
  "publish",
  "deploy",
];

export type ReleaseBump = "major" | "minor" | "patch" | "none";

export type ChangelogCategory =
  | "Breaking Changes"
  | "Added"
  | "Fixed"
  | "Changed"
  | "Tests"
  | "Docs"
  | "Chore"
  | "Other";

export interface ReleaseCommit {
  readonly hash: string;
  readonly shortHash: string;
  readonly type: string;
  readonly scope?: string;
  readonly subject: string;
  readonly description: string;
  readonly category: ChangelogCategory;
  readonly breaking: boolean;
}

export interface ReleaseChangelogEntry {
  readonly category: ChangelogCategory;
  readonly scope?: string;
  readonly description: string;
  readonly hash: string;
  readonly shortHash: string;
  readonly breaking: boolean;
}

export interface ReleaseVersionSuggestion {
  readonly current: string;
  readonly next: string;
  readonly bump: ReleaseBump;
  readonly source: "commits" | "explicit";
  readonly reasons: readonly string[];
}

export interface ReleaseMigrationItem {
  readonly id: string;
  readonly area: "dependency" | "api";
  readonly description: string;
  readonly status: "action_required" | "review" | "ok";
  readonly details?: Record<string, unknown>;
}

export type ReleaseRiskSeverity = "high" | "medium" | "low";

export interface ReleaseRiskFlag {
  readonly id: string;
  readonly severity: ReleaseRiskSeverity;
  readonly title: string;
  readonly detail: string;
}

export interface ReleaseRolloutStep {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly command: string;
  readonly gated: boolean;
  readonly action?: ReleaseAction;
  readonly target?: string;
  readonly version: string;
}

export interface ReleasePlan {
  readonly schema: typeof RELEASE_PLAN_SCHEMA;
  readonly repoPath: string;
  readonly generatedAt: string;
  readonly dryRun: true;
  readonly baseRef: string | null;
  readonly baseVersion: string;
  readonly headRef: string;
  readonly version: ReleaseVersionSuggestion;
  readonly commits: readonly ReleaseCommit[];
  readonly changelog: {
    readonly path: string;
    readonly exists: boolean;
    readonly rendered: string;
    readonly entries: readonly ReleaseChangelogEntry[];
  };
  readonly migration: {
    readonly dependencies: readonly ReleaseMigrationItem[];
    readonly api: readonly ReleaseMigrationItem[];
  };
  readonly risks: readonly ReleaseRiskFlag[];
  readonly steps: readonly ReleaseRolloutStep[];
  readonly planDigest: string;
}

export interface ReleasePlanOptions {
  readonly repoPath: string;
  /** Explicit semver override (with or without a leading `v`). */
  readonly explicitVersion?: string;
  readonly now?: Date;
}

export interface ReleaseApprovalRecord {
  readonly schema: typeof RELEASE_APPROVAL_SCHEMA;
  readonly id: string;
  readonly action: ReleaseAction;
  readonly target: string;
  readonly version: string;
  readonly repoPath: string;
  readonly actionDigest: string;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly expiresAt: string;
  readonly note?: string;
  /** Optional S2 Ed25519 ticket from the existing approval contract. */
  readonly ticket?: unknown;
}

export interface ReleaseApprovalStoreDocument {
  readonly schema: typeof RELEASE_APPROVAL_STORE_SCHEMA;
  readonly approvals: readonly ReleaseApprovalRecord[];
}

export interface ReleaseApprovalExpectation {
  readonly action: ReleaseAction;
  readonly target: string;
  readonly version: string;
  readonly repoPath: string;
}

export interface ReleaseApprovalVerification {
  readonly approved: boolean;
  readonly reason: string;
  readonly approvalId?: string;
  readonly approver?: string;
}

export interface ReleaseStepExecutionResult {
  readonly status: "automatic" | "approved_dry_run" | "blocked";
  readonly allowed: boolean;
  readonly executed: false;
  readonly dryRun: true;
  readonly stepId: string;
  readonly action?: ReleaseAction;
  readonly target?: string;
  readonly command: string;
  readonly approvalId?: string;
  readonly reason?: string;
}

export interface ReleaseAllowlistDecision {
  readonly allowed: boolean;
  readonly gated: boolean;
  readonly action?: ReleaseAction;
  readonly target?: string;
  readonly reason: string;
  readonly approvalId?: string;
}
