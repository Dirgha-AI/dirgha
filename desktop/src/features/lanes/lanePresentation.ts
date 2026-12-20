/**
 * Labels for one lane. Presentation only: every value comes from the lane
 * (which in turn only holds what a source reported), and an unknown value is
 * said out loud instead of being shown as zero or as a plausible default.
 */

import type { Lane, LanePullRequestState, LaneReviewState } from "./lanesTypes";

export function laneName(lane: Lane): string {
  if (lane.unattached) return "Project checkout";
  const path = lane.worktreePath ?? lane.workspacePath;
  const last = path?.split("/").filter(Boolean).pop();
  return last ?? "Unknown worktree";
}

export function laneHeading(lane: Lane): string {
  return lane.branch ?? laneName(lane);
}

/** Base reported by git, else the base of the bottom pull request in the
 *  stack. The source of the value is named where it is shown. */
export function laneBase(
  lane: Lane,
): { value: string; source: "worktree" | "stack" } | null {
  if (lane.base) return { value: lane.base, source: "worktree" };
  const bottom = lane.pullRequests[0]?.baseRef;
  return bottom ? { value: bottom, source: "stack" } : null;
}

export function aheadBehindLabel(lane: Lane): string {
  if (lane.ahead === null || lane.behind === null) return "Ahead/behind unknown";
  if (lane.ahead === 0 && lane.behind === 0) return "Up to date with upstream";
  return `${lane.ahead} ahead, ${lane.behind} behind`;
}

export function reviewLabel(review: LaneReviewState): string {
  switch (review) {
    case "approved":
      return "Review approved";
    case "changes-requested":
      return "Changes requested";
    case "review-required":
      return "Review required";
    case "draft":
      return "Draft";
    default:
      return "Review state unknown";
  }
}

export function reviewTone(
  review: LaneReviewState,
): "positive" | "negative" | "attention" | "neutral" {
  switch (review) {
    case "approved":
      return "positive";
    case "changes-requested":
      return "negative";
    case "review-required":
      return "attention";
    default:
      return "neutral";
  }
}

export function stateLabel(state: LanePullRequestState): string {
  switch (state) {
    case "open":
      return "Open";
    case "draft":
      return "Draft";
    case "merged":
      return "Merged";
    case "closed":
      return "Closed";
    default:
      return "State unknown";
  }
}
