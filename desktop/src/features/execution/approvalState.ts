import type { ApprovalDecision, ApprovalStatus } from "../../generated/app-server";

export type ApprovalPresentationStatus = ApprovalStatus | "unknown";
export type ApprovalTone = "pending" | "approved" | "denied" | "cancelled" | "expired" | "unknown";

export interface ApprovalState {
  status: ApprovalPresentationStatus;
  tone: ApprovalTone;
  allowedActions: readonly ApprovalDecision[];
}

const PENDING_ACTIONS: readonly ApprovalDecision[] = ["approved_once", "approved_session", "denied"];

/**
 * The desktop protocol reports expiry as a status; it carries no expiry timestamp.
 * Only an explicitly pending approval accepts a decision. Unknown or missing
 * statuses are presented as unknown and never expose an action.
 */
export function approvalState(status: ApprovalStatus | string | null | undefined): ApprovalState {
  switch (status) {
    case "pending":
      return { status, tone: "pending", allowedActions: PENDING_ACTIONS };
    case "approved_once":
    case "approved_session":
      return { status, tone: "approved", allowedActions: [] };
    case "denied":
      return { status, tone: "denied", allowedActions: [] };
    case "cancelled":
      return { status, tone: "cancelled", allowedActions: [] };
    case "expired":
      return { status, tone: "expired", allowedActions: [] };
    default:
      return { status: "unknown", tone: "unknown", allowedActions: [] };
  }
}

/** Every transition other than a decision on an explicitly pending row is invalid. */
export function canRespond(
  status: ApprovalStatus | string | null | undefined,
  decision: ApprovalDecision,
): boolean {
  return approvalState(status).allowedActions.includes(decision);
}
