/**
 * Types for the Browser QA journey loop: a local fixture web app, a real
 * headless Chromium journey runner driven over CDP, hashed failure evidence,
 * generated failing regression tests, and approval-gated draft fix patches
 * staged in isolated git worktrees.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type JourneyStep =
  | { id: string; action: "navigate"; path: string }
  | { id: string; action: "type"; selector: string; text: string }
  | { id: string; action: "click"; selector: string }
  | { id: string; action: "assertText"; selector: string; equals?: string; contains?: string };

export interface JourneyDefinition {
  id: string;
  title: string;
  steps: JourneyStep[];
}

export interface ConsoleEntry {
  kind: "console" | "pageerror" | "log";
  level: "error" | "warning" | "info" | "log";
  text: string;
  at: string;
}

export interface StepResult {
  id: string;
  action: JourneyStep["action"];
  ok: boolean;
  detail: string;
  durationMs: number;
}

export interface EvidenceFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface EvidenceBundle {
  schema: "dirgha.browser-qa.evidence/1";
  dir: string;
  journeyId: string;
  failingStepId: string;
  failingStepAction: JourneyStep["action"];
  detail: string;
  url: string;
  capturedAt: string;
  screenshot: EvidenceFile;
  consoleLog: EvidenceFile & { entries: number };
  domSnapshot: EvidenceFile;
  evidencePath: string;
  evidenceSha256: string;
}

export interface RegressionTestArtifact {
  path: string;
  sha256: string;
  command: string;
}

export interface FixVerification {
  status: "passed" | "failed" | "skipped";
  command: string;
  exitCode: number | null;
  output: string;
}

export interface FixProposal {
  schemaVersion: 1;
  kind: "dirgha.browser-qa.fix-proposal.v1";
  id: string;
  ruleId: string;
  journeyId: string;
  failingStepId: string;
  title: string;
  body: string;
  repoRoot: string;
  branch: string;
  baseCommit: string;
  worktreePath: string;
  changedFiles: string[];
  patch: string;
  patchSha256: string;
  verification: FixVerification;
  state:
    | "draft_awaiting_approval"
    | "draft_unverified"
    | "draft_rejected_verification_failed";
  push: {
    allowed: false;
    reason: string;
  };
}

export interface FixApproval {
  schemaVersion: 1;
  kind: "dirgha.browser-qa.fix-approval.v1";
  proposalId: string;
  patchSha256: string;
  approver: string;
  decision: "approved" | "denied";
  approvedAt: string;
  note?: string;
}

export interface ApplyResult {
  applied: boolean;
  pushed: false;
  reason?: string;
  proposalId?: string;
  patchSha256?: string;
  approver?: string;
  files?: string[];
  auditEntry?: {
    kind: string;
    summary: string;
    proposalId: string;
    patchSha256: string;
    approver?: string;
  };
}

export interface PushResult {
  pushed: false;
  reason: string;
}

export type BrowserQaStatus = "passed" | "failed" | "unavailable";

export interface BrowserQaRun {
  schema: "dirgha.browser-qa.run/1";
  kind: "dirgha.browser-qa.run";
  runId: string;
  journeyId: string;
  title: string;
  status: BrowserQaStatus;
  startedAt: string;
  finishedAt: string;
  targetUrl: string | null;
  browser: {
    available: boolean;
    executable?: string;
    reason?: string;
  };
  steps: StepResult[];
  failedStepId?: string;
  console: ConsoleEntry[];
  evidence?: EvidenceBundle;
  regressionTest?: RegressionTestArtifact;
  fixProposal?: FixProposal;
  fixStatus?: "proposed" | "not_applicable" | "not_attempted" | "error";
  fixDetail?: string;
  outDir: string;
}

export interface RunArtifact {
  run: BrowserQaRun;
  runPath: string;
}
