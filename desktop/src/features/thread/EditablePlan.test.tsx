import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import type { TurnPlanState } from "../../app/workspaceState";
import { seedPlanReview } from "../plan/planReview.logic";
import type { PlanReviewController } from "../plan/usePlanReview";
import type { StepGovernance } from "../governance/verdict";
import { EditablePlan } from "./EditablePlan";

initI18n();

const plan: TurnPlanState = {
  turnId: "turn-1",
  explanation: "Verify each layer before moving on.",
  updatedAt: "2026-07-23T01:00:00Z",
  steps: [
    { step: "Inspect the repository", status: "completed" },
    { step: "Repair the projection", status: "in_progress" },
    { step: "Run the regression suite", status: "pending" },
  ],
};

const allowed: StepGovernance = {
  verdict: {
    label: "ALLOW",
    tone: "allow",
    source: "ALLOW",
    reason: null,
    bound: null,
    approval: null,
  },
  receipt: {
    state: "signed",
    ref: "ab".repeat(32),
    signer: "SHA256:signer",
    method: "Ed25519",
  },
};

function stepInputs(): HTMLInputElement[] {
  return screen
    .getAllByRole("textbox")
    .filter((input) => input.hasAttribute("data-plan-step-input")) as HTMLInputElement[];
}

describe("EditablePlan", () => {
  afterEach(cleanup);

  it("renders the plan's steps as editable inputs in order", () => {
    render(<EditablePlan plan={plan} governance={allowed} />);

    expect(
      screen.getByRole("region", { name: "Execution plan" }),
    ).toBeTruthy();
    expect(stepInputs().map((input) => input.value)).toEqual([
      "Inspect the repository",
      "Repair the projection",
      "Run the regression suite",
    ]);
    expect(screen.getByLabelText("Step 2 text")).toBeTruthy();
    expect(screen.getByText("Verify each layer before moving on.")).toBeTruthy();
  });

  it("labels the surface an honest local draft, before and after an edit", () => {
    const { container } = render(
      <EditablePlan plan={plan} governance={allowed} />,
    );
    const root = container.querySelector("[data-plan-editor]") as HTMLElement;

    // The label is there from the start, and nothing claims the edit was sent.
    expect(screen.getByText("Draft — not sent")).toBeTruthy();
    expect(root.dataset.draftDirty).toBeUndefined();

    fireEvent.change(screen.getByLabelText("Step 2 text"), {
      target: { value: "Repair the projection twice" },
    });

    expect((screen.getByLabelText("Step 2 text") as HTMLInputElement).value).toBe(
      "Repair the projection twice",
    );
    expect(root.dataset.draftDirty).toBe("true");
    expect(screen.getByText("Draft — not sent")).toBeTruthy();
  });

  it("adds a new editable step at the end", () => {
    render(<EditablePlan plan={plan} governance={allowed} />);
    expect(stepInputs()).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "Add step" }));

    expect(stepInputs()).toHaveLength(4);
    expect(stepInputs()[3].value).toBe("");
    fireEvent.change(stepInputs()[3], { target: { value: "Ship it" } });
    expect(stepInputs()[3].value).toBe("Ship it");
    expect(
      (
        document.querySelector(
          "[data-plan-editor]",
        ) as HTMLElement
      ).dataset.draftDirty,
    ).toBe("true");
  });

  it("removes a step from the draft", () => {
    render(<EditablePlan plan={plan} governance={allowed} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove step 2" }));

    expect(stepInputs().map((input) => input.value)).toEqual([
      "Inspect the repository",
      "Run the regression suite",
    ]);
  });

  it("reorders steps with the move controls, stopping at the ends", () => {
    render(<EditablePlan plan={plan} governance={allowed} />);

    const moveFirstUp = screen.getByRole("button", { name: "Move step 1 up" }) as HTMLButtonElement;
    const moveLastDown = screen.getByRole("button", {
      name: "Move step 3 down",
    }) as HTMLButtonElement;
    expect(moveFirstUp.disabled).toBe(true);
    expect(moveLastDown.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Move step 3 up" }));
    expect(stepInputs().map((input) => input.value)).toEqual([
      "Inspect the repository",
      "Run the regression suite",
      "Repair the projection",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Move step 1 down" }));
    expect(stepInputs().map((input) => input.value)).toEqual([
      "Run the regression suite",
      "Inspect the repository",
      "Repair the projection",
    ]);
  });

  it("shows the gate verdict and receipt state for the plan as a whole", () => {
    const { container } = render(
      <EditablePlan plan={plan} governance={allowed} />,
    );

    const gate = container.querySelector("[data-plan-gate]") as HTMLElement;
    expect(gate).not.toBeNull();
    expect(screen.getByText("ALLOW")).toBeTruthy();
    expect(
      screen.getByText("signed").closest("[data-state]")?.getAttribute("data-state"),
    ).toBe("signed");
  });

  it("says not recorded and no receipt when the gate left no verdict", () => {
    render(<EditablePlan plan={plan} governance={null} />);

    expect(screen.getByText("not recorded")).toBeTruthy();
    expect(screen.getByText("no receipt")).toBeTruthy();
    expect(screen.queryByText("ALLOW")).toBeNull();
  });

  it("follows a live plan update while the draft is untouched", () => {
    const { rerender } = render(<EditablePlan plan={plan} governance={null} />);

    rerender(
      <EditablePlan
        plan={{ ...plan, steps: [{ step: "Only step", status: "pending" }] }}
        governance={null}
      />,
    );

    expect(stepInputs().map((input) => input.value)).toEqual(["Only step"]);
  });

  it("keeps local edits when a live update arrives after editing", () => {
    const { rerender } = render(<EditablePlan plan={plan} governance={null} />);
    fireEvent.change(screen.getByLabelText("Step 1 text"), {
      target: { value: "My wording" },
    });

    rerender(
      <EditablePlan
        plan={{ ...plan, steps: [{ step: "Service wording", status: "pending" }] }}
        governance={null}
      />,
    );

    expect(stepInputs().map((input) => input.value)).toContain("My wording");
  });

  it("renders the plan-mode review when one is provided", () => {
    const artifact = seedPlanReview(
      "turn-1",
      plan.steps.map((step) => ({ step: step.step, status: step.status })),
      "2026-12-19T10:00:00Z",
    );
    const review: PlanReviewController = {
      review: artifact,
      canExecute: false,
      gate: () => ({ action: "pause", code: "plan_pending", reason: null }),
      addComment: vi.fn(),
      editComment: vi.fn(),
      deleteComment: vi.fn(),
      approve: vi.fn(),
      reject: vi.fn(),
    };
    render(<EditablePlan plan={plan} governance={allowed} review={review} />);

    expect(screen.getByRole("region", { name: "Plan review" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve plan" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reject plan" })).toBeTruthy();
    expect(screen.getByText("Waiting for review")).toBeTruthy();
  });
});
