/**
 * Shared types for the deterministic CI-failure triage loop.
 *
 * Everything in this slice is offline and deterministic: log analysis makes no
 * network calls, fixup staging runs only local git commands on a temporary
 * worktree, and applying a fixup requires an explicit approval record.
 */

export type TriageErrorClass =
  | "compile"
  | "type"
  | "test"
  | "lint"
  | "build"
  | "dependency"
  | "runtime";

export interface TriageDiagnosis {
  /** Stable grouping key derived from class, file, code and normalized message. */
  fingerprint: string;
  errorClass: TriageErrorClass;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  code?: string;
  symbol?: string;
  step?: string;
  /** 0..1; higher for structured compiler/test markers, lower for generic lines. */
  confidence: number;
  occurrences: number;
  /** Bounded, secret-redacted log excerpts for this group. */
  excerpts: string[];
}

export interface TriageAnalysisStats {
  totalLines: number;
  parsedSignals: number;
  groupedSignals: number;
  truncatedGroups: number;
  redacted: boolean;
}

export interface TriageAnalysis {
  status: "diagnosed" | "unknown";
  summary: string;
  failingStep?: string;
  diagnoses: TriageDiagnosis[];
  stats: TriageAnalysisStats;
  /** Present only when status is "unknown". */
  reason?: string;
}

export interface AnalyzeOptions {
  /** Maximum distinct diagnosis groups returned (default 20). */
  maxDiagnoses?: number;
  /** Maximum characters per excerpt (default 400). */
  maxExcerptChars?: number;
  /** Maximum lines around a matched line included in an excerpt (default 3). */
  excerptRadius?: number;
}

export interface TriageFixResult {
  applied: boolean;
  description: string;
  files?: string[];
  notes?: string[];
}

export interface TriageFixContext {
  /** Isolated worktree directory where the fixer may edit files. */
  workdir: string;
  repoRoot: string;
  diagnosis: TriageAnalysis;
  primary: TriageDiagnosis;
  /** Read a worktree-relative file, or null when missing / outside workdir. */
  readFile(relPath: string): Promise<string | null>;
  /** Write a worktree-relative file; throws for paths outside workdir. */
  writeFile(relPath: string, content: string): Promise<void>;
  /** Bounded list of git-tracked files in the worktree. */
  listFiles(): Promise<string[]>;
}

export type TriageFixer = (
  ctx: TriageFixContext,
) => Promise<TriageFixResult> | TriageFixResult;

export const TRIAGE_APPROVAL_ACTION = "triage.apply_fixup" as const;

export interface TriageApprovalRecord {
  approvalId: string;
  action: typeof TRIAGE_APPROVAL_ACTION;
  fixupId: string;
  branch: string;
  commitSha: string;
  diffSha256: string;
  status: "pending" | "approved" | "rejected";
  requestedAt: string;
  requestedBy?: string;
  decidedAt?: string | null;
  decidedBy?: string | null;
  note?: string | null;
}

export interface TriageAuditEntry {
  ts: string;
  kind: string;
  actor?: string;
  summary?: string;
  [key: string]: unknown;
}

export interface StagedFixup {
  status: "staged";
  fixupId: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  baseBranch: string;
  baseCommit: string;
  commitSha: string;
  diff: string;
  diffSha256: string;
  filesChanged: string[];
  diagnosis: TriageAnalysis;
  fixer: { description: string; notes?: string[] };
  approval: TriageApprovalRecord;
  auditPath: string;
  pushed: false;
}

export interface TriageUnknownResult {
  status: "unknown";
  reason: string;
  diagnosis: TriageAnalysis;
  auditPath: string;
  pushed: false;
}

export interface TriageNoFixResult {
  status: "no_fix";
  reason: string;
  fixerDescription: string;
  diagnosis: TriageAnalysis;
  auditPath: string;
  pushed: false;
}

export interface TriageFixerErrorResult {
  status: "fixer_error";
  reason: string;
  diagnosis: TriageAnalysis;
  auditPath: string;
  pushed: false;
}

export type StageFixupResult =
  | StagedFixup
  | TriageUnknownResult
  | TriageNoFixResult
  | TriageFixerErrorResult;

export interface StageFixupInput {
  repoRoot: string;
  log: string;
  /** Base ref/commit for the worktree branch (default "HEAD"). */
  baseRef?: string;
  /** Defaults to the deterministic rule-based fixer. */
  fixer?: TriageFixer;
  /** Directory under which the temporary worktree root is created. */
  worktreeRoot?: string;
  /** Explicit branch name; defaults to `triage/fixup-<fixupId>`. */
  branchName?: string;
  /** JSONL audit file; defaults to ~/.dirgha/audit/triage.jsonl. */
  auditPath?: string;
  actor?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
}

export interface ApplyFixupInput {
  repoRoot: string;
  stage: StagedFixup;
  approval: TriageApprovalRecord;
  auditPath?: string;
  actor?: string;
  now?: () => Date;
}

export interface ApplyFixupResult {
  applied: boolean;
  reason?: string;
  mergedCommit?: string;
  baseBranch?: string;
  pushed: false;
  auditPath: string;
}
