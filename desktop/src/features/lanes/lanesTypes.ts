/**
 * Shared vocabulary for the worktree lanes view: widths, the records a lanes
 * client reports, and the lanes the model renders.
 *
 * The view groups sessions by worktree and shows what the sources actually
 * reported. Nothing is guessed: a session whose worktree is absent from the
 * worktree list still gets a lane, but that lane says its worktree was not
 * found; a branch checked out in two worktrees is flagged instead of being
 * merged into one lane; a pull request whose head branch is shared by two
 * worktrees is left unattached rather than being shown on both.
 */

/** Below this width a lane collapses to one column. */
export const LANE_COMPACT_MAX_WIDTH = 600;
/** Below this width the lane header stacks above its facts. */
export const LANE_MEDIUM_MAX_WIDTH = 900;

export const LANE_COMPACT_QUERY = `(max-width: ${LANE_COMPACT_MAX_WIDTH}px)`;
export const LANE_MEDIUM_QUERY = `(max-width: ${LANE_MEDIUM_MAX_WIDTH}px)`;

export type LaneLayout = "compact" | "medium" | "wide";

export function laneLayoutAt(width: number): LaneLayout {
  if (!Number.isFinite(width) || width <= LANE_COMPACT_MAX_WIDTH) {
    return "compact";
  }
  if (width <= LANE_MEDIUM_MAX_WIDTH) return "medium";
  return "wide";
}

export type LanePullRequestState =
  | "open"
  | "draft"
  | "merged"
  | "closed"
  | "unknown";

export type LaneReviewState =
  | "approved"
  | "changes-requested"
  | "review-required"
  | "draft"
  | "unknown";

export interface LaneSessionRecord {
  id: string;
  title: string;
  status: string;
  worktreePath: string | null;
  workspacePath: string | null;
  updatedAt: string | null;
}

export interface LaneWorktreeRecord {
  path: string;
  branch: string | null;
  base: string | null;
  ahead: number | null;
  behind: number | null;
  detached: boolean;
  /** False when the branch/upstream status could not be read. */
  statusKnown: boolean;
}

export interface LanePullRequestRecord {
  number: number;
  title: string;
  url: string | null;
  state: LanePullRequestState;
  review: LaneReviewState;
  headRef: string | null;
  baseRef: string | null;
}

/** Where the worktree list came from. `sessions` is the honest fallback
 *  used only when `git/worktree/list` is unavailable; it cannot see
 *  worktrees that have no sessions. */
export type LaneWorktreeSource = "rpc" | "sessions";

/** What a lanes client reports. `pullRequests: null` means the source could
 *  not report pull requests at all — not that there are none. */
export interface LaneSnapshot {
  sessions: LaneSessionRecord[];
  worktrees: LaneWorktreeRecord[];
  pullRequests: LanePullRequestRecord[] | null;
  /** Absent on legacy/fake snapshots; treated as the primary RPC source. */
  worktreeSource?: LaneWorktreeSource;
}

export type LaneLoadResult =
  | { kind: "ok"; snapshot: LaneSnapshot }
  | { kind: "offline"; message: string }
  | { kind: "error"; message: string };

export interface Lane {
  /** Stable grouping key: normalised worktree path, or `workspace:<path>`. */
  key: string;
  worktreePath: string | null;
  workspacePath: string | null;
  branch: string | null;
  base: string | null;
  ahead: number | null;
  behind: number | null;
  detached: boolean;
  statusUnavailable: boolean;
  /** The session names a worktree the worktree list did not report. */
  missingWorktree: boolean;
  /** The session runs in the project checkout, not a worktree. */
  unattached: boolean;
  conflicts: string[];
  sessions: LaneSessionRecord[];
  pullRequests: LanePullRequestRecord[];
  stackIncomplete: boolean;
  stackSource: "reported" | "unavailable";
}

export interface LaneBuild {
  lanes: Lane[];
  conflicts: string[];
  /** Where worktree records came from, surfaced honestly by the view. */
  worktreeSource: LaneWorktreeSource;
  /** Records dropped because they were malformed, never rendered as fact. */
  discarded: number;
}

const OFFLINE_CODES = new Set([
  "NOT_CONNECTED",
  "DISCONNECTED",
  "CONNECTION_LOST",
  "RESPONSE_TIMEOUT",
]);

/** Classify a client failure as offline or an ordinary error. */
export function laneFailure(
  error: unknown,
): { kind: "offline" | "error"; message: string } {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const objectMessage =
    typeof error === "object" && error !== null && "message" in error
      ? String((error as { message?: unknown }).message ?? "").trim()
      : "";
  const message =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : typeof error === "string" && error.trim()
        ? error.trim()
        : objectMessage || "The lane data could not be read.";
  return { kind: OFFLINE_CODES.has(code) ? "offline" : "error", message };
}
