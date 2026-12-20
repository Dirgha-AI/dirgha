/**
 * Formal verifier task/result contracts (AV11).
 *
 * Licensed under the Apache License, Version 2.0.
 *
 * A task spec describes one property to prove or refute: a state-machine,
 * permission or concurrency rule. The Lean adapter renders a theorem stub and
 * a proof attempt from the spec; when no Lean toolchain is available the
 * result is `unavailable`, never `verified`.
 */

export const FORMAL_TASK_KIND = "dirgha.formal-task.v1";
export const FORMAL_RESULT_KIND = "dirgha.formal-result.v1";
export const FORMAL_COUNTEREXAMPLE_KIND = "dirgha.formal-counterexample.v1";
export const FORMAL_FIX_APPROVAL_TOOL = "formal.apply_fix";

export type FormalPropertyKind = "state_machine" | "permission" | "concurrency";

export type FormalStatus = "verified" | "unverified" | "unavailable";

export interface FormalTransition {
  from: string;
  to: string;
  label?: string;
}

export interface FormalModel {
  initial: string;
  states?: string[];
  transitions: FormalTransition[];
  forbiddenStates?: string[];
}

export interface FormalCounterexampleFixture {
  summary: string;
  violatedProperty?: string;
  trace: string[];
  expected?: string;
  actual?: string;
}

export interface FormalFixFixture {
  summary: string;
  /** Relative path -> complete file content. */
  files?: Record<string, string>;
  /** Unified diff applied with `git apply` inside the isolated worktree. */
  patch?: string;
}

export interface FormalLeanSpec {
  imports?: string[];
  /** Proposition for the generated theorem, e.g. `∀ n : Nat, n + 0 = n`. */
  proposition?: string;
  /** Full theorem header or declaration; takes precedence over proposition. */
  theorem?: string;
  /** Proof tactic body; defaults to `sorry` so an empty attempt never verifies. */
  proof?: string;
}

export interface FormalTaskSpec {
  kind: typeof FORMAL_TASK_KIND;
  id: string;
  title?: string;
  property: {
    kind: FormalPropertyKind;
    name: string;
    description: string;
  };
  lean?: FormalLeanSpec;
  model?: FormalModel;
  counterexample?: FormalCounterexampleFixture;
  fix?: FormalFixFixture;
}

export interface LeanToolchain {
  available: boolean;
  binaryPath?: string;
  reason?: string;
}

export interface LeanExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  spawnError?: string;
}

export interface LeanRunnerInput {
  binaryPath: string;
  filePath: string;
  cwd: string;
  timeoutMs: number;
}

export type LeanRunner = (input: LeanRunnerInput) => Promise<LeanExecResult>;

export interface FormalCheckResult {
  kind: typeof FORMAL_RESULT_KIND;
  taskId: string;
  property: FormalTaskSpec["property"];
  status: FormalStatus;
  verified: boolean;
  reason: string;
  toolchain: LeanToolchain;
  theoremFile: string;
  attemptFile: string;
  lean?: {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    durationMs: number;
  };
  diagnostics: string[];
  generatedAt: string;
}

export interface FormalFixApproval {
  status: "pending" | "approved" | "rejected";
  tool: string;
  target: string;
  approvalId?: string;
  decidedBy?: string;
}

export interface FormalDraftFix {
  status: "draft" | "unavailable";
  reason?: string;
  summary?: string;
  patch?: string;
  patchSha256?: string;
  baseCommit?: string;
  worktree?: {
    isolated: true;
    path?: string;
    removed: boolean;
  };
  approval: {
    required: true;
    status: "pending";
    tool: typeof FORMAL_FIX_APPROVAL_TOOL;
    target: string;
  };
  autoPushed: false;
}

export interface FormalCounterexampleArtifact {
  kind: typeof FORMAL_COUNTEREXAMPLE_KIND;
  taskId: string;
  property: FormalTaskSpec["property"];
  status: FormalStatus;
  verified: boolean;
  method: "fixture_counterexample" | "model_check" | "none";
  reason: string;
  counterexample?: {
    summary: string;
    violatedProperty: string;
    trace: string[];
    expected?: string;
    actual?: string;
  };
  draftFix?: FormalDraftFix;
  generatedAt: string;
}

export interface FormalApplyResult {
  applied: boolean;
  target?: string;
  approvalId?: string;
  autoPushed: false;
  error?: string;
  detail?: string;
}
