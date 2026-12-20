/**
 * Local persistence for plan reviews (desktop D9).
 *
 * A review outlives the window: comments and the approve/reject decision are
 * written per Turn and loaded again on the next mount. Storage is best effort
 * (a full or unavailable store must never break the review surface), and a
 * load is only trusted after `parsePlanReview` has validated it.
 */

import {
  parsePlanReview,
  serializePlanReview,
  type PlanReview,
} from "./planReview.logic";

/** The small slice of the Web Storage API a review needs. */
export interface PlanReviewStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const PLAN_REVIEW_STORAGE_PREFIX = "dirgha.planReview.v1:";

export function planReviewStorageKey(turnId: string): string {
  return `${PLAN_REVIEW_STORAGE_PREFIX}${turnId}`;
}

/**
 * Load the review persisted for one Turn. A missing, unreadable, malformed or
 * differently-keyed record is no review at all.
 */
export function loadPlanReview(
  storage: PlanReviewStorage | null | undefined,
  turnId: string,
): PlanReview | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(planReviewStorageKey(turnId));
  } catch {
    return null;
  }
  const review = parsePlanReview(raw);
  return review && review.turnId === turnId ? review : null;
}

/** Persist a review. Returns false when the store is absent or refuses it. */
export function savePlanReview(
  storage: PlanReviewStorage | null | undefined,
  review: PlanReview,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(
      planReviewStorageKey(review.turnId),
      serializePlanReview(review),
    );
    return true;
  } catch {
    return false;
  }
}

/** Forget one Turn's review. */
export function clearPlanReview(
  storage: PlanReviewStorage | null | undefined,
  turnId: string,
): void {
  if (!storage) return;
  try {
    storage.removeItem(planReviewStorageKey(turnId));
  } catch {
    // Nothing to clean up if the store is unavailable.
  }
}

/** A storage that keeps reviews for the life of the object (tests, previews). */
export function memoryPlanReviewStorage(): PlanReviewStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

/** The window's localStorage, or null where there is none. */
export function browserPlanReviewStorage(): PlanReviewStorage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}
