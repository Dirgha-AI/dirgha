import { describe, expect, it } from "vitest";

import {
  addPlanComment,
  approvePlanReview,
  planStepId,
  seedPlanReview,
  serializePlanReview,
} from "./planReview.logic";
import {
  clearPlanReview,
  loadPlanReview,
  memoryPlanReviewStorage,
  PLAN_REVIEW_STORAGE_PREFIX,
  planReviewStorageKey,
  savePlanReview,
  type PlanReviewStorage,
} from "./planReviewStore";

const at = "2026-12-19T10:00:00Z";

function review() {
  const seeded = seedPlanReview(
    "turn-1",
    [
      { step: "Inspect", status: "completed" },
      { step: "Repair", status: "in_progress" },
    ],
    at,
  );
  return addPlanComment(
    seeded,
    planStepId("turn-1", 1),
    "Check the null case.",
    at,
    "comment-1",
  );
}

describe("plan review store", () => {
  it("round-trips a review through storage", () => {
    const storage = memoryPlanReviewStorage();
    const artifact = review();
    expect(savePlanReview(storage, artifact)).toBe(true);

    // A fresh read is a fresh window: the same storage, a new consumer.
    expect(loadPlanReview(storage, "turn-1")).toEqual(artifact);
    expect(storage.getItem(planReviewStorageKey("turn-1"))).toBe(
      serializePlanReview(artifact),
    );
    expect(planReviewStorageKey("turn-1")).toBe(
      `${PLAN_REVIEW_STORAGE_PREFIX}turn-1`,
    );
  });

  it("keeps a decision across a reload", () => {
    const storage = memoryPlanReviewStorage();
    savePlanReview(storage, approvePlanReview(review(), at));
    expect(loadPlanReview(storage, "turn-1")?.decision).toBe("approved");
  });

  it("misses when there is no record, no storage, or another Turn", () => {
    expect(loadPlanReview(memoryPlanReviewStorage(), "turn-1")).toBeNull();
    expect(loadPlanReview(null, "turn-1")).toBeNull();

    const storage = memoryPlanReviewStorage();
    savePlanReview(storage, review());
    expect(loadPlanReview(storage, "turn-2")).toBeNull();
  });

  it("loads a tampered record as pending, never as an approval", () => {
    const storage = memoryPlanReviewStorage();
    const approved = approvePlanReview(review(), at);
    const document = JSON.parse(serializePlanReview(approved)) as {
      review: { approvedRevision: number | null };
    };
    document.review.approvedRevision = 42;
    storage.setItem(planReviewStorageKey("turn-1"), JSON.stringify(document));

    const loaded = loadPlanReview(storage, "turn-1");
    expect(loaded?.decision).toBe("pending");
    expect(loaded?.approvedRevision).toBeNull();
  });

  it("treats malformed JSON as no review", () => {
    const storage = memoryPlanReviewStorage();
    storage.setItem(planReviewStorageKey("turn-1"), "{not json");
    expect(loadPlanReview(storage, "turn-1")).toBeNull();
  });

  it("survives a storage that throws", () => {
    const broken: PlanReviewStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadPlanReview(broken, "turn-1")).toBeNull();
    expect(savePlanReview(broken, review())).toBe(false);
    expect(() => clearPlanReview(broken, "turn-1")).not.toThrow();
  });

  it("clears one Turn's record and leaves the others", () => {
    const storage = memoryPlanReviewStorage();
    savePlanReview(storage, review());
    const other = { ...review(), turnId: "turn-2" };
    savePlanReview(storage, other);

    clearPlanReview(storage, "turn-1");
    expect(loadPlanReview(storage, "turn-1")).toBeNull();
    expect(loadPlanReview(storage, "turn-2")).toEqual(other);
  });
});
