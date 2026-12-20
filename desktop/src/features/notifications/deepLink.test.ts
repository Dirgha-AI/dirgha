import { describe, expect, it, vi } from "vitest";

import {
  applyDeepLink,
  resolveDeepLink,
  type DeepLinkPlan,
} from "./deepLink";

const THREADS = [{ id: "thread-a" }, { id: "thread-b" }, { id: "thread-c" }];

describe("deep-link resolution", () => {
  it("resolves an approval click to its exact thread and request", () => {
    const plan = resolveDeepLink(
      {
        threadId: "thread-b",
        approvalId: "apr-2",
        turnId: "turn-2",
        itemId: "item-2",
      },
      { threads: THREADS, selectedThreadId: "thread-a", destination: "threads" },
    );
    expect(plan).toEqual({
      kind: "focus-thread",
      threadId: "thread-b",
      approvalId: "apr-2",
      turnId: "turn-2",
      itemId: "item-2",
      needsDestinationChange: false,
      alreadySelected: false,
    });
  });

  it("asks for a destination change when the click starts elsewhere", () => {
    const plan = resolveDeepLink(
      { threadId: "thread-b" },
      { threads: THREADS, destination: "control-plane" },
    );
    expect(plan.kind).toBe("focus-thread");
    expect(plan.kind === "focus-thread" && plan.needsDestinationChange).toBe(true);
  });

  it("is honest about a thread that is gone instead of guessing one", () => {
    expect(
      resolveDeepLink(
        { threadId: "thread-deleted" },
        { threads: THREADS, destination: "threads" },
      ),
    ).toEqual({ kind: "thread-missing", threadId: "thread-deleted" });
  });

  it("rejects a target without a thread id and ignores blank ids", () => {
    expect(resolveDeepLink({ threadId: "  " }, { threads: THREADS })).toEqual({
      kind: "invalid",
      reason: "no-thread-id",
    });
    expect(resolveDeepLink(undefined, { threads: THREADS }).kind).toBe("invalid");
    const plan = resolveDeepLink(
      { threadId: "thread-a", approvalId: "", itemId: "   " },
      { threads: THREADS },
    );
    expect(plan).toMatchObject({ kind: "focus-thread" });
    expect(plan.kind === "focus-thread" && plan.approvalId).toBeUndefined();
    expect(plan.kind === "focus-thread" && plan.itemId).toBeUndefined();
  });
});

describe("applying a deep link", () => {
  function handlers() {
    return {
      navigateToThreads: vi.fn(() => true),
      focusThread: vi.fn(async () => undefined),
      focusItem: vi.fn(),
      openApproval: vi.fn(),
    };
  }

  const plan: DeepLinkPlan = {
    kind: "focus-thread",
    threadId: "thread-b",
    approvalId: "apr-2",
    itemId: "item-2",
    needsDestinationChange: true,
    alreadySelected: false,
  };

  it("navigates first, then focuses the thread, item and approval", async () => {
    const h = handlers();
    expect(await applyDeepLink(plan, h)).toBe("focused");
    expect(h.navigateToThreads).toHaveBeenCalledTimes(1);
    expect(h.focusThread).toHaveBeenCalledWith("thread-b");
    expect(h.focusItem).toHaveBeenCalledWith("item-2");
    expect(h.openApproval).toHaveBeenCalledWith("apr-2");
    expect(h.navigateToThreads.mock.invocationCallOrder[0]).toBeLessThan(
      h.focusThread.mock.invocationCallOrder[0],
    );
  });

  it("does not steal focus when navigation is cancelled", async () => {
    const h = handlers();
    h.navigateToThreads.mockReturnValue(false);
    expect(await applyDeepLink(plan, h)).toBe("navigation-cancelled");
    expect(h.focusThread).not.toHaveBeenCalled();
    expect(h.openApproval).not.toHaveBeenCalled();
  });

  it("skips reloading an already selected thread but still opens the request", async () => {
    const h = handlers();
    await applyDeepLink({ ...plan, needsDestinationChange: false, alreadySelected: true }, h);
    expect(h.navigateToThreads).not.toHaveBeenCalled();
    expect(h.focusThread).not.toHaveBeenCalled();
    expect(h.openApproval).toHaveBeenCalledWith("apr-2");
  });

  it("returns the plan's own outcome for unusable links", async () => {
    const h = handlers();
    expect(await applyDeepLink({ kind: "thread-missing", threadId: "x" }, h)).toBe(
      "thread-missing",
    );
    expect(await applyDeepLink({ kind: "invalid", reason: "no-thread-id" }, h)).toBe(
      "invalid",
    );
    expect(h.focusThread).not.toHaveBeenCalled();
  });
});
