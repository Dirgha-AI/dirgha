/**
 * Contracts for desktop next-edit suggestions.
 *
 * The provider is injectable so tests and future model-backed predictors
 * share one budgeted, cancellable pipeline. A suggestion always carries a
 * concrete range edit; nothing is applied until the user accepts it.
 */

export interface EditHunk {
  /** Removed text of the hunk (empty for a pure insertion). */
  oldText: string;
  /** Added text of the hunk (empty for a pure deletion). */
  newText: string;
  /** 1-based first line of the hunk in the post-edit file. */
  startLine: number;
  /** 1-based last line of the hunk in the post-edit file. */
  endLine: number;
}

export interface RecentEdit {
  path: string;
  hunks: EditHunk[];
}

export interface CursorContext {
  path: string;
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
}

export interface SuggestedEdit {
  /** All coordinates are 1-based; end is exclusive like an editor range. */
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  oldText: string;
  newText: string;
}

export interface CandidateLocation {
  path: string;
  line: number;
  column: number;
  lineText: string;
  /** Optional precomputed edit from a richer workspace index. */
  proposedEdit?: SuggestedEdit;
}

export interface NextEditRequest {
  recentEdits: RecentEdit[];
  cursor: CursorContext;
  candidates: CandidateLocation[];
  /** Clock timestamp of the edit that triggered this prediction. */
  lastEditAt?: number;
}

export type NextEditReason =
  | "paired-test-to-implementation"
  | "paired-implementation-to-test"
  | "import-usage"
  | "rename"
  | "symbol-match";

export interface NextEditSuggestion {
  id: string;
  path: string;
  line: number;
  column: number;
  score: number;
  reason: NextEditReason;
  edit: SuggestedEdit;
}

export interface NextEditProvider {
  predict(
    request: NextEditRequest,
    options?: { signal?: AbortSignal },
  ): Promise<NextEditSuggestion[]>;
}

export interface NextEditSettings {
  enabled: boolean;
  latencyBudgetMs: number;
}

export type NextEditRunStatus =
  | "suggestion"
  | "empty"
  | "timeout"
  | "cancelled"
  | "error";
