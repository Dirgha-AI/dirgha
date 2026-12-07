import type { Approval, Item } from "../../generated/app-server";

export interface SidePaneIssue {
  id: string;
  title: string;
  detail?: string | null;
  tone?: "danger" | "attention" | "neutral";
}

/**
 * What needs the reviewer's eye right now (T-236): failed steps are
 * dangers, approvals still waiting are attention. Everything else is
 * quiet — the Issues tab says so instead of going blank.
 */
export function deriveSidePaneIssues(
  items: readonly Item[],
  approvals: readonly Approval[],
  approvalLabel: string,
): SidePaneIssue[] {
  const failed = items
    .filter((item) => item.status === "failed")
    .map((item) => ({
      id: `item:${item.id}`,
      title: item.summary,
      detail: item.kind,
      tone: "danger" as const,
    }));
  const waiting = approvals
    .filter((approval) => approval.status === "pending")
    .map((approval) => ({
      id: `approval:${approval.id}`,
      title: approvalLabel,
      detail: approval.category,
      tone: "attention" as const,
    }));
  return [...failed, ...waiting];
}
