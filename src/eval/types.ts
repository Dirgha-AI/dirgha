/**
 * Eval harness shared types.
 */

/**
 * Token and cost usage reported by a task result, a trajectory or the budget.
 * `TrajectoryUsage` aliases this shape and the budget reuses its token fields
 * under the historical `usd` name (see `toBudgetUsage` in `budget.ts`).
 */
export interface EvalUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/**
 * Constraints applied to a file the agent was asked to produce. This is the
 * canonical shape: `EvalTask.expectedArtifact`, the suite parser and the
 * verifier all use it (the verifier re-exports it for compatibility).
 */
export interface ArtifactCheck {
  path: string;
  containsAnyOf?: string[];
  excludes?: string[];
  /** Read cap in bytes for this check. Defaults to the verifier's cap. */
  maxBytes?: number;
}

export interface EvalTask {
  id: string;
  prompt: string;
  system?: string;
  expectedArtifact?: ArtifactCheck;
  /** Optional acceptance command run after the agent finishes. */
  acceptCommand?: string;
  /** Free-form labels for filtering or grouping tasks. */
  tags?: string[];
  maxTurns?: number;
  timeoutMs?: number;
}

export interface EvalResult {
  taskId: string;
  ok: boolean;
  reason: string;
  durationMs: number;
  usage?: EvalUsage;
}

export interface EvalReport {
  suite: string;
  model: string;
  runAt: string;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  results: EvalResult[];
}

/**
 * Duplicate task ids are malformed, never "last one wins": every consumer in
 * the eval spine rejects a report or suite that repeats an id.
 *
 * - `parseEvalSuite` throws `EvalSuiteError` at the second occurrence
 *   (`tasks[i].id: duplicate task id "<id>"`).
 * - `diffReports` and `evaluateGate` throw
 *   `duplicate task id in <baseline|candidate> report: <id>`.
 *
 * New consumers should index results by id with the same throw-on-duplicate
 * policy instead of silently overwriting.
 */
