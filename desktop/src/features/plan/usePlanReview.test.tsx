import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { TurnPlanState } from "../../app/workspaceState";
import { memoryPlanReviewStorage } from "./planReviewStore";
import { usePlanReview } from "./usePlanReview";

const at = "2026-12-19T10:00:00Z";

function plan(steps = ["Inspect", "Repair", "Verify"]): TurnPlanState {
  return {
    turnId: "turn-1",
    explanation: null,
    updatedAt: at,
    steps: steps.map((step) => ({ step, status: "pending" as const })),
  };
}

function setup(
  options: {
    storage?: ReturnType<typeof memoryPlanReviewStorage>;
    enabled?: boolean;
  } = {},
) {
  const storage = options.storage ?? memoryPlanReviewStorage();
  return renderHook(
    (props: { plan: TurnPlanState | null; enabled?: boolean }) =>
      usePlanReview({
        plan: props.plan,
        enabled: props.enabled ?? true,
        storage,
        now: () => at,
        newCommentId: (() => {
          let next = 0;
          return () => `comment-${++next}`;
        })(),
      }),
    { initialProps: { plan: plan(), enabled: options.enabled ?? true } },
  );
}

describe("usePlanReview", () => {
  it("gives no controller when disabled or without a plan", () => {
    const disabled = setup({ enabled: false });
    expect(disabled.result.current).toBeNull();
    disabled.unmount();

    const none = renderHook(() =>
      usePlanReview({ plan: null, storage: memoryPlanReviewStorage(), now: () => at }),
    );
    expect(none.result.current).toBeNull();
  });

  it("seeds from the plan and gates writes while pending", () => {
    const { result } = setup();
    expect(result.current?.review.steps.map((step) => step.text)).toEqual([
      "Inspect",
      "Repair",
      "Verify",
    ]);
    expect(result.current?.review.decision).toBe("pending");
    expect(result.current?.gate({ name: "read_file" })).toMatchObject({
      action: "allow",
      code: "read_only_tool",
    });
    expect(result.current?.gate({ name: "shell" })).toMatchObject({
      action: "pause",
      code: "plan_pending",
    });
  });

  it("adds, edits and deletes comments", () => {
    const { result } = setup();
    const stepId = result.current!.review.steps[1].id;

    act(() => result.current?.addComment(stepId, "  Check the null case.  "));
    expect(result.current?.review.comments[0]).toMatchObject({
      id: "comment-1",
      stepId,
      text: "Check the null case.",
    });

    act(() => result.current?.editComment("comment-1", "Check the empty case."));
    expect(result.current?.review.comments[0].text).toBe("Check the empty case.");

    act(() => result.current?.deleteComment("comment-1"));
    expect(result.current?.review.comments).toEqual([]);
  });

  it("keeps comments across a remount, like a reload", () => {
    const storage = memoryPlanReviewStorage();
    const first = setup({ storage });
    act(() => first.result.current?.addComment(first.result.current!.review.steps[0].id, "Keep me"));
    first.unmount();

    const second = setup({ storage });
    expect(second.result.current?.review.comments.map((comment) => comment.text)).toEqual([
      "Keep me",
    ]);
  });

  it("approves to enable execution, and rejects to block it", () => {
    const approved = setup();
    expect(approved.result.current?.canExecute).toBe(false);
    act(() => approved.result.current?.approve());
    expect(approved.result.current?.canExecute).toBe(true);
    expect(approved.result.current?.gate({ name: "fs_write" })).toMatchObject({
      action: "allow",
      code: "plan_approved",
    });

    const rejected = setup();
    act(() => rejected.result.current?.reject());
    expect(rejected.result.current?.canExecute).toBe(false);
    expect(rejected.result.current?.gate({ name: "fs_write" })).toMatchObject({
      action: "block",
      code: "plan_rejected",
    });
  });

  it("moves to a new revision and drops the approval when the plan changes", () => {
    const { result, rerender } = setup();
    act(() => result.current?.approve());
    expect(result.current?.canExecute).toBe(true);

    rerender({ plan: plan(["Inspect", "Repair more", "Verify", "Ship"]), enabled: true });
    expect(result.current?.review.revision).toBe(2);
    expect(result.current?.review.decision).toBe("pending");
    expect(result.current?.canExecute).toBe(false);
    expect(result.current?.gate({ name: "shell" }).action).toBe("pause");
  });
});
