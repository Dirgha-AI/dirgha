import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import {
  addPlanComment,
  approvePlanReview,
  canExecutePlan,
  deletePlanComment,
  editPlanComment,
  planStepId,
  rejectPlanReview,
  seedPlanReview,
  type PlanReview as PlanReviewArtifact,
} from "./planReview.logic";
import { PlanReview } from "./PlanReview";

const at = "2026-12-19T10:00:00Z";

const steps = [
  { step: "Inspect the repository", status: "completed" as const },
  { step: "Repair the projection", status: "in_progress" as const },
  { step: "Run the regression suite", status: "pending" as const },
];

function artifact(): PlanReviewArtifact {
  return addPlanComment(
    seedPlanReview("turn-1", steps, at),
    planStepId("turn-1", 1),
    "Check the null case.",
    at,
    "comment-1",
  );
}

/** The review surface with its own state, as the app wires it. */
function Harness({
  initial,
  onContinue,
}: {
  initial: PlanReviewArtifact;
  onContinue?: () => void;
}) {
  const [review, setReview] = useState(initial);
  return (
    <PlanReview
      review={review}
      canExecute={canExecutePlan(review)}
      onAddComment={(stepId, text) =>
        setReview((current) =>
          addPlanComment(
            current,
            stepId,
            text,
            at,
            `comment-${current.comments.length + 1}`,
          ),
        )
      }
      onEditComment={(commentId, text) =>
        setReview((current) => editPlanComment(current, commentId, text, at))
      }
      onDeleteComment={(commentId) =>
        setReview((current) => deletePlanComment(current, commentId, at))
      }
      onApprove={() => setReview((current) => approvePlanReview(current, at))}
      onReject={() => setReview((current) => rejectPlanReview(current, at))}
      onContinue={onContinue}
    />
  );
}

/** jsdom has no layout: the width is expressed as the media queries the
 *  component subscribes to, the same breakpoints the CSS uses. */
function setWidth(width: number) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const limit = /\(max-width:\s*(\d+)px\)/.exec(query);
      const matches = limit ? width <= Number(limit[1]) : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
    },
  });
}

describe("PlanReview", () => {
  beforeAll(() => {
    initI18n();
    __setLocaleForTests("en");
  });
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, "matchMedia");
    __setLocaleForTests("en");
  });

  it.each([
    [320, "compact"],
    [768, "medium"],
    [1440, "wide"],
  ] as const)("renders the review and its comments at %ipx", (width, layout) => {
    setWidth(width);
    const { container } = render(<Harness initial={artifact()} />);

    const root = container.querySelector("[data-plan-review]") as HTMLElement;
    expect(root.dataset.layout).toBe(layout);
    expect(root.dataset.decision).toBe("pending");
    expect(root.dataset.canExecute).toBe("false");
    expect(screen.getByText("Check the null case.")).toBeTruthy();
    expect(screen.getByText("Repair the projection")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve plan" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reject plan" })).toBeTruthy();
  });

  it("enables execution only after the plan is approved", () => {
    setWidth(1440);
    const onContinue = vi.fn();
    render(<Harness initial={artifact()} onContinue={onContinue} />);

    const continueButton = screen.getByRole("button", {
      name: "Continue with approved plan",
    }) as HTMLButtonElement;
    expect(continueButton.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Approve plan" }));

    expect(screen.getByRole("status").textContent).toContain("Approved at revision 1");
    expect(continueButton.disabled).toBe(false);
    fireEvent.click(continueButton);
    expect(onContinue).toHaveBeenCalledTimes(1);
    // A decided plan does not decide again.
    expect(
      (screen.getByRole("button", { name: "Approve plan" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("blocks execution after the plan is rejected", () => {
    setWidth(1440);
    const onContinue = vi.fn();
    const { container } = render(
      <Harness initial={artifact()} onContinue={onContinue} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reject plan" }));

    const root = container.querySelector("[data-plan-review]") as HTMLElement;
    expect(root.dataset.decision).toBe("rejected");
    expect(root.dataset.canExecute).toBe("false");
    expect(screen.getByRole("status").textContent).toContain("Rejected");
    const continueButton = screen.getByRole("button", {
      name: "Continue with approved plan",
    }) as HTMLButtonElement;
    expect(continueButton.disabled).toBe(true);
    fireEvent.click(continueButton);
    expect(onContinue).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Approve plan" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("adds, edits and deletes a step comment", () => {
    setWidth(768);
    render(<Harness initial={seedPlanReview("turn-1", steps, at)} />);

    const input = screen.getByLabelText("Comment on step 2") as HTMLInputElement;
    expect(
      (screen.getByRole("button", { name: "Add comment to step 2" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.change(input, { target: { value: "First note" } });
    fireEvent.click(screen.getByRole("button", { name: "Add comment to step 2" }));
    expect(screen.getByText("First note")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit comment 1 on step 2" }));
    const editor = screen.getByLabelText("Edit comment 1 on step 2") as HTMLInputElement;
    fireEvent.change(editor, { target: { value: "Edited note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("Edited note")).toBeTruthy();
    expect(screen.queryByText("First note")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete comment 1 on step 2" }));
    expect(screen.queryByText("Edited note")).toBeNull();
  });
});
