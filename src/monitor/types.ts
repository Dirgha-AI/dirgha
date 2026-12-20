/**
 * Shared types for the production/on-call monitor loop (`dirgha monitor`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type Severity = "critical" | "error" | "warning" | "info" | "debug";

export interface RedactionCounts {
  authorization?: number;
  bearer?: number;
  jwt?: number;
  secret?: number;
  email?: number;
  ip?: number;
  uuid?: number;
  ssn?: number;
  id?: number;
}

export interface ParsedEvent {
  /** Zero-based input order across all parsed events. */
  index: number;
  timestamp?: string;
  level?: Severity;
  severity: Severity;
  /** Redacted, normalized-on-read message text. */
  message: string;
  /** Redacted stack trace when present. */
  stack?: string;
  errorType?: string;
  source?: string;
  fields?: Record<string, string | number | boolean>;
  redactions: RedactionCounts;
}

export interface UnparseableLine {
  /** One-based line number in the input file. */
  line: number;
  reason: string;
  /** Redacted and truncated sample; never raw PII. */
  sample: string;
}

export interface IngestStats {
  lines: number;
  parsedEvents: number;
  jsonLines: number;
  plainLines: number;
  stackEvents: number;
  unparseable: number;
}

export interface ParseResult {
  events: ParsedEvent[];
  unparseable: UnparseableLine[];
  stats: IngestStats;
}

export interface Burst {
  count: number;
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface RootCauseGroup {
  fingerprint: string;
  rootCause: string;
  errorType: string | null;
  severity: Severity;
  occurrenceCount: number;
  burstCount: number;
  suppressedDuplicates: number;
  firstSeen: string | null;
  lastSeen: string | null;
  bursts: Burst[];
  sampleMessage: string;
  stackExcerpt?: string;
  sources: string[];
}

export interface TriageReport {
  schemaVersion: 1;
  kind: "dirgha.monitor.triage.v1";
  input: {
    source: string | null;
    lines: number;
    parsedEvents: number;
    unparseable: number;
    jsonLines: number;
    plainLines: number;
    stackEvents: number;
  };
  burstWindowMs: number;
  status: "ok" | "empty" | "no_parseable_events";
  summary: {
    groups: number;
    occurrences: number;
    bursts: number;
    suppressedDuplicates: number;
    bySeverity: Record<Severity, number>;
  };
  groups: RootCauseGroup[];
  unparseable: UnparseableLine[];
  warnings: string[];
}

export interface VerificationResult {
  status: "passed" | "failed" | "skipped";
  command: string;
  exitCode: number | null;
  output: string;
}

export interface FixProposal {
  schemaVersion: 1;
  kind: "dirgha.monitor.fix-proposal.v1";
  id: string;
  ruleId: string;
  fingerprint: string;
  rootCause: string;
  severity: Severity;
  title: string;
  body: string;
  repoRoot: string;
  branch: string;
  baseCommit: string;
  worktreePath: string;
  changedFiles: string[];
  patch: string;
  patchSha256: string;
  verification: VerificationResult;
  state:
    | "draft_awaiting_approval"
    | "draft_unverified"
    | "draft_rejected_verification_failed"
    | "draft_rule_not_applicable";
  push: {
    allowed: false;
    reason: string;
  };
}

export interface UnmatchedDiagnosis {
  fingerprint: string;
  rootCause: string;
  severity: Severity;
  occurrenceCount: number;
  status: "no_automated_fix";
  message: "no automated fix; diagnosis only";
  detail?: string;
}

export interface ProposalArtifact {
  schemaVersion: 1;
  kind: "dirgha.monitor.proposals.v1";
  baseCommit: string;
  triage: {
    groups: number;
    occurrences: number;
    bursts: number;
    suppressedDuplicates: number;
  };
  proposals: FixProposal[];
  unmatched: UnmatchedDiagnosis[];
}

export interface FixApproval {
  schemaVersion: 1;
  kind: "dirgha.monitor.fix-approval.v1";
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
    proposalId?: string;
    patchSha256?: string;
    approver?: string;
  };
}

export interface PushResult {
  pushed: false;
  reason: string;
}
