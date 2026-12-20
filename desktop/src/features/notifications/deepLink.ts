/**
 * Deep-link resolution for notification clicks.
 *
 * A notification carries a target (thread, and for approvals the exact
 * turn/item/approval). Resolving is pure: it decides what should happen from
 * the current workspace, so the same target lands correctly whether the user
 * is on another thread, in a management destination, or looking at a thread
 * that has since been archived. Applying performs the plan in order and
 * reports honestly when the destination no longer exists.
 */

import type { NotificationTarget } from "./types";

export interface DeepLinkThread {
  id: string;
  projectId?: string;
  archivedAt?: string | null;
}

export interface DeepLinkContext {
  threads: readonly DeepLinkThread[];
  selectedThreadId?: string | null;
  destination?: string;
}

export type DeepLinkPlan =
  | {
      kind: "focus-thread";
      threadId: string;
      approvalId?: string;
      turnId?: string;
      itemId?: string;
      /** The click must leave the current destination first. */
      needsDestinationChange: boolean;
      /** It is already the selected thread; focus without reloading. */
      alreadySelected: boolean;
    }
  | { kind: "thread-missing"; threadId: string }
  | { kind: "invalid"; reason: "no-thread-id" };

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Resolve a target against the loaded workspace. A thread that is not in the
 * list (deleted, archived elsewhere, another project) resolves to
 * `thread-missing` rather than being guessed at.
 */
export function resolveDeepLink(
  target: NotificationTarget | null | undefined,
  context: DeepLinkContext,
): DeepLinkPlan {
  const threadId = nonEmpty(target?.threadId);
  if (!threadId) return { kind: "invalid", reason: "no-thread-id" };
  const thread = context.threads.find((candidate) => candidate.id === threadId);
  if (!thread) return { kind: "thread-missing", threadId };
  return {
    kind: "focus-thread",
    threadId,
    approvalId: nonEmpty(target?.approvalId),
    turnId: nonEmpty(target?.turnId),
    itemId: nonEmpty(target?.itemId),
    needsDestinationChange:
      context.destination !== undefined && context.destination !== "threads",
    alreadySelected: context.selectedThreadId === threadId,
  };
}

export interface DeepLinkHandlers {
  /** Returns false when the user cancelled (an unsaved draft, say). */
  navigateToThreads(): Promise<boolean> | boolean;
  focusThread(threadId: string): Promise<void> | void;
  focusItem?(itemId: string): void;
  openApproval?(approvalId: string): void;
}

export type DeepLinkOutcome =
  | "focused"
  | "thread-missing"
  | "invalid"
  | "navigation-cancelled";

export async function applyDeepLink(
  plan: DeepLinkPlan,
  handlers: DeepLinkHandlers,
): Promise<DeepLinkOutcome> {
  if (plan.kind !== "focus-thread") return plan.kind;
  if (plan.needsDestinationChange) {
    // A cancelled navigation keeps the user where they are; focus must not
    // be stolen behind a dialog they declined.
    if (!(await handlers.navigateToThreads())) return "navigation-cancelled";
  }
  if (!plan.alreadySelected) await handlers.focusThread(plan.threadId);
  if (plan.itemId && handlers.focusItem) handlers.focusItem(plan.itemId);
  if (plan.approvalId && handlers.openApproval) {
    handlers.openApproval(plan.approvalId);
  }
  return "focused";
}
