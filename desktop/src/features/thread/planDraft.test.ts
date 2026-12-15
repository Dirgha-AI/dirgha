import { describe, expect, it } from "vitest";

import type { TurnPlanState } from "../../app/workspaceState";
import {
  addPlanStep,
  editPlanStep,
  isPlanDraftDirty,
  movePlanStep,
  planDraftSignature,
  removePlanStep,
  seedPlanDraft,
} from "./planDraft";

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

describe("planDraft", () => {
  it("seeds a draft from the plan's steps in order", () => {
    const draft = seedPlanDraft(plan);
    expect(draft.map((step) => step.text)).toEqual([
      "Inspect the repository",
      "Repair the projection",
      "Run the regression suite",
    ]);
    expect(draft.map((step) => step.status)).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
    expect(isPlanDraftDirty(draft, draft)).toBe(false);
  });

  it("edits one step's text and marks the draft dirty", () => {
    const seeded = seedPlanDraft(plan);
    const draft = editPlanStep(seeded, seeded[1].id, "Repair the projection twice");
    expect(draft[1].text).toBe("Repair the projection twice");
    expect(draft[0]).toBe(seeded[0]);
    expect(isPlanDraftDirty(seeded, draft)).toBe(true);
    // Editing back to the seeded text makes the draft clean again.
    expect(
      isPlanDraftDirty(
        seeded,
        editPlanStep(draft, seeded[1].id, "Repair the projection"),
      ),
    ).toBe(false);
  });

  it("adds a step at the end and marks the draft dirty", () => {
    const seeded = seedPlanDraft(plan);
    const draft = addPlanStep(seeded, {
      id: "turn-1:draft-0",
      text: "Ship it",
      status: "pending",
    });
    expect(draft.map((step) => step.text)).toEqual([
      "Inspect the repository",
      "Repair the projection",
      "Run the regression suite",
      "Ship it",
    ]);
    expect(isPlanDraftDirty(seeded, draft)).toBe(true);
  });

  it("removes a step and ignores unknown ids", () => {
    const seeded = seedPlanDraft(plan);
    const draft = removePlanStep(seeded, seeded[0].id);
    expect(draft.map((step) => step.text)).toEqual([
      "Repair the projection",
      "Run the regression suite",
    ]);
    expect(isPlanDraftDirty(seeded, draft)).toBe(true);
    expect(planDraftSignature(removePlanStep(seeded, "nope"))).toBe(
      planDraftSignature(seeded),
    );
  });

  it("reorders a step both ways and stops at the ends", () => {
    const seeded = seedPlanDraft(plan);
    const up = movePlanStep(seeded, seeded[2].id, -1);
    expect(up.map((step) => step.text)).toEqual([
      "Inspect the repository",
      "Run the regression suite",
      "Repair the projection",
    ]);
    const down = movePlanStep(seeded, seeded[0].id, 1);
    expect(down.map((step) => step.text)).toEqual([
      "Repair the projection",
      "Inspect the repository",
      "Run the regression suite",
    ]);
    // The ends and unknown ids do not move anything.
    expect(planDraftSignature(movePlanStep(seeded, seeded[0].id, -1))).toBe(
      planDraftSignature(seeded),
    );
    expect(planDraftSignature(movePlanStep(seeded, seeded[2].id, 1))).toBe(
      planDraftSignature(seeded),
    );
    expect(planDraftSignature(movePlanStep(seeded, "nope", 1))).toBe(
      planDraftSignature(seeded),
    );
  });
});
