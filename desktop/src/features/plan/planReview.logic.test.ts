import { describe, expect, it, vi } from "vitest";

import {
  addPlanComment,
  approvePlanReview,
  canExecutePlan,
  classifyToolCall,
  deletePlanComment,
  editPlanComment,
  evaluatePlanGate,
  executeGatedToolCall,
  parsePlanReview,
  planStepId,
  rejectPlanReview,
  seedPlanReview,
  serializePlanReview,
  syncPlanReview,
  type PlanReview,
  type PlanStepSource,
} from "./planReview.logic";

const at = "2026-12-19T10:00:00Z";
const later = "2026-12-19T10:05:00Z";

const steps: PlanStepSource[] = [
  { step: "Inspect the repository", status: "completed" },
  { step: "Repair the projection", status: "in_progress" },
  { step: "Run the regression suite", status: "pending" },
];

function seeded(): PlanReview {
  return seedPlanReview("turn-1", steps, at);
}

function withComment(review = seeded()): PlanReview {
  return addPlanComment(
    review,
    planStepId("turn-1", 1),
    "Check the null case first.",
    at,
    "comment-1",
  );
}

function gate(review: PlanReview | null, call: { name: string; input?: unknown }) {
  return evaluatePlanGate({
    planMode: true,
    turnId: "turn-1",
    review,
    call,
  });
}

describe("plan review artifact", () => {
  it("seeds revision 1, pending, with stable step ids", () => {
    const review = seeded();
    expect(review.revision).toBe(1);
    expect(review.decision).toBe("pending");
    expect(review.approvedRevision).toBeNull();
    expect(review.steps.map((step) => step.id)).toEqual([
      "turn-1:0",
      "turn-1:1",
      "turn-1:2",
    ]);
    expect(review.comments).toEqual([]);
  });

  it("adds, edits and deletes comments on a step", () => {
    const added = withComment();
    expect(added.comments).toHaveLength(1);
    expect(added.comments[0]).toMatchObject({
      id: "comment-1",
      stepId: "turn-1:1",
      text: "Check the null case first.",
      editedAt: null,
    });

    const edited = editPlanComment(added, "comment-1", "  Check the empty case.  ", later);
    expect(edited.comments[0].text).toBe("Check the empty case.");
    expect(edited.comments[0].editedAt).toBe(later);

    const deleted = deletePlanComment(edited, "comment-1", later);
    expect(deleted.comments).toEqual([]);
  });

  it("refuses empty comments, unknown steps, reused ids and empty edits", () => {
    const review = seeded();
    expect(addPlanComment(review, "turn-1:1", "   ", at, "comment-1")).toBe(review);
    expect(addPlanComment(review, "turn-9:1", "note", at, "comment-1")).toBe(review);

    const added = withComment(review);
    expect(addPlanComment(added, "turn-1:1", "again", at, "comment-1")).toBe(added);
    expect(editPlanComment(added, "comment-1", "  ", later)).toBe(added);
    expect(editPlanComment(added, "comment-9", "text", later)).toBe(added);
    expect(deletePlanComment(added, "comment-9", later)).toBe(added);
  });

  it("approves at the current revision and only then can execute", () => {
    const review = seeded();
    expect(canExecutePlan(review)).toBe(false);

    const approved = approvePlanReview(review, later);
    expect(approved.decision).toBe("approved");
    expect(approved.approvedRevision).toBe(1);
    expect(approved.decidedAt).toBe(later);
    expect(canExecutePlan(approved)).toBe(true);

    // A decided plan does not decide again.
    expect(approvePlanReview(approved, later)).toBe(approved);
    expect(rejectPlanReview(approved, later)).toBe(approved);
  });

  it("rejects a plan and never lets it execute", () => {
    const rejected = rejectPlanReview(seeded(), later);
    expect(rejected.decision).toBe("rejected");
    expect(rejected.approvedRevision).toBeNull();
    expect(canExecutePlan(rejected)).toBe(false);
    expect(approvePlanReview(rejected, later)).toBe(rejected);
  });

  it("never approves an empty plan", () => {
    const empty = seedPlanReview("turn-1", [], at);
    expect(approvePlanReview(empty, later)).toBe(empty);
    expect(canExecutePlan(empty)).toBe(false);
  });

  it("follows a live plan update into a new revision and drops the old approval", () => {
    const approved = approvePlanReview(seeded(), later);
    expect(canExecutePlan(approved)).toBe(true);

    // Same steps: the same artifact, untouched.
    expect(syncPlanReview(approved, steps, later)).toBe(approved);

    const changed = syncPlanReview(
      withComment(approved),
      [
        { step: "Inspect the repository", status: "completed" },
        { step: "Repair the projection", status: "completed" },
        { step: "Run the regression suite", status: "in_progress" },
        { step: "Ship the fix", status: "pending" },
      ],
      later,
    );
    expect(changed.revision).toBe(2);
    expect(changed.decision).toBe("pending");
    expect(changed.approvedRevision).toBeNull();
    expect(canExecutePlan(changed)).toBe(false);
    // The comment was on a step that still exists, so it survives.
    expect(changed.comments).toHaveLength(1);

    const shortened = syncPlanReview(changed, steps.slice(0, 1), later);
    expect(shortened.comments).toEqual([]);
  });
});

describe("plan gate", () => {
  it("lets every call through outside plan mode", () => {
    const decision = evaluatePlanGate({
      planMode: false,
      turnId: "turn-1",
      review: null,
      call: { name: "shell" },
    });
    expect(decision).toMatchObject({ action: "allow", code: "not_plan_mode" });
  });

  it("lets read-only tools through in plan mode without a plan", () => {
    for (const name of ["read_file", "search_grep", "search_glob", "fs_ls", "git_status"]) {
      expect(gate(null, { name })).toMatchObject({
        action: "allow",
        code: "read_only_tool",
      });
    }
    expect(gate(null, { name: "browser", input: { action: "content" } })).toMatchObject({
      action: "allow",
    });
  });

  it("pauses a write before it runs when no plan exists", () => {
    const decision = gate(null, { name: "fs_write" });
    expect(decision.action).toBe("pause");
    expect(decision.code).toBe("plan_required");
    expect(decision.reason).toBeTruthy();
  });

  it("pauses a write while the plan is pending", () => {
    expect(gate(withComment(), { name: "shell" })).toMatchObject({
      action: "pause",
      code: "plan_pending",
    });
  });

  it("blocks a write after the plan is rejected", () => {
    const rejected = rejectPlanReview(seeded(), later);
    expect(gate(rejected, { name: "fs_edit" })).toMatchObject({
      action: "block",
      code: "plan_rejected",
    });
  });

  it("blocks a plan approved for another Turn", () => {
    const approved = approvePlanReview(seeded(), later);
    const decision = evaluatePlanGate({
      planMode: true,
      turnId: "turn-2",
      review: approved,
      call: { name: "shell" },
    });
    expect(decision).toMatchObject({ action: "block", code: "plan_turn_mismatch" });
  });

  it("pauses again after the plan changed, and blocks an approval carried over", () => {
    const approved = approvePlanReview(seeded(), later);
    const changed = syncPlanReview(approved, [...steps.slice(0, 2)], later);
    expect(changed.revision).toBe(2);
    // The live path resets to pending: the reader reviews the new plan.
    expect(gate(changed, { name: "shell" })).toMatchObject({
      action: "pause",
      code: "plan_pending",
    });
    // If an old approval were carried over to the new revision anyway, the
    // gate refuses it instead of executing on the strength of the flag.
    const carriedOver = { ...changed, decision: "approved" as const, approvedRevision: 1 };
    expect(gate(carriedOver, { name: "shell" })).toMatchObject({
      action: "block",
      code: "plan_stale_approval",
    });
  });

  it("allows a write only after approval of the current revision", () => {
    const approved = approvePlanReview(seeded(), later);
    expect(gate(approved, { name: "shell" })).toMatchObject({
      action: "allow",
      code: "plan_approved",
    });
  });

  it("fails closed on unknown tools, odd casing and non-read browser actions", () => {
    const approved = approvePlanReview(seeded(), later);
    expect(classifyToolCall({ name: "mcp_unknown_tool" })).toBe("write");
    expect(classifyToolCall({ name: "Shell" })).toBe("write");
    expect(classifyToolCall({ name: " shell " })).toBe("write");
    expect(classifyToolCall({ name: "browser", input: { action: "goto" } })).toBe("write");
    expect(classifyToolCall({ name: "", input: {} })).toBe("write");

    for (const call of [
      { name: "mcp_unknown_tool" },
      { name: "Shell" },
      { name: "browser", input: { action: "goto" } },
      { name: "" },
    ]) {
      expect(gate(approved, call).action).toBe("allow");
      // Unknown tools are writes: without an approval they pause, never run.
      expect(gate(null, call).action).toBe("pause");
    }
  });

  it("does not trust an approval flag without the revision binding", () => {
    const approved = approvePlanReview(seeded(), later);
    const forged = { ...approved, approvedRevision: null };
    expect(gate(forged, { name: "shell" })).toMatchObject({
      action: "block",
      code: "plan_stale_approval",
    });
    const future = { ...approved, approvedRevision: approved.revision + 1 };
    expect(gate(future, { name: "shell" }).action).toBe("block");
  });
});

describe("executeGatedToolCall", () => {
  it("does not run a write while the plan is pending", async () => {
    const execute = vi.fn(() => "ran");
    const result = await executeGatedToolCall(
      { planMode: true, turnId: "turn-1", review: withComment(), call: { name: "shell" } },
      execute,
    );
    expect(result.status).toBe("paused");
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not run a write after rejection", async () => {
    const execute = vi.fn(() => "ran");
    const result = await executeGatedToolCall(
      {
        planMode: true,
        turnId: "turn-1",
        review: rejectPlanReview(seeded(), later),
        call: { name: "fs_write" },
      },
      execute,
    );
    expect(result.status).toBe("blocked");
    expect(execute).not.toHaveBeenCalled();
  });

  it("runs the write once the plan is approved", async () => {
    const execute = vi.fn(() => "ran");
    const result = await executeGatedToolCall(
      {
        planMode: true,
        turnId: "turn-1",
        review: approvePlanReview(seeded(), later),
        call: { name: "shell" },
      },
      execute,
    );
    expect(result).toEqual({ status: "executed", value: "ran" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("runs read-only calls in plan mode without a review", async () => {
    const execute = vi.fn(() => "read");
    const result = await executeGatedToolCall(
      { planMode: true, turnId: "turn-1", review: null, call: { name: "read_file" } },
      execute,
    );
    expect(result.status).toBe("executed");
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("plan review persistence format", () => {
  it("round-trips steps, comments and a decision", () => {
    const approved = approvePlanReview(withComment(), later);
    const parsed = parsePlanReview(serializePlanReview(approved));
    expect(parsed).toEqual(approved);
  });

  it("loads nothing from malformed or foreign data", () => {
    expect(parsePlanReview(null)).toBeNull();
    expect(parsePlanReview("")).toBeNull();
    expect(parsePlanReview("{")).toBeNull();
    expect(parsePlanReview(JSON.stringify({ schemaVersion: 2, review: {} }))).toBeNull();
    expect(
      parsePlanReview(JSON.stringify({ schemaVersion: 1, review: { turnId: "turn-1" } })),
    ).toBeNull();
  });

  it("loads a tampered approval as pending", () => {
    const approved = approvePlanReview(seeded(), later);
    const document = JSON.parse(serializePlanReview(approved)) as {
      review: PlanReview;
    };
    document.review.approvedRevision = 99;
    const parsed = parsePlanReview(JSON.stringify(document));
    expect(parsed?.decision).toBe("pending");
    expect(parsed?.approvedRevision).toBeNull();
    expect(parsed && canExecutePlan(parsed)).toBe(false);
  });

  it("rejects a comment that points at a step that is not there", () => {
    const document = JSON.parse(serializePlanReview(withComment())) as {
      review: PlanReview;
    };
    document.review.comments[0].stepId = "turn-1:99";
    expect(parsePlanReview(JSON.stringify(document))).toBeNull();
  });

  it("rejects duplicate ids", () => {
    const document = JSON.parse(serializePlanReview(withComment())) as {
      review: PlanReview;
    };
    document.review.comments.push({ ...document.review.comments[0] });
    expect(parsePlanReview(JSON.stringify(document))).toBeNull();
  });
});
