/**
 * Hunk-level diff review: parse, address, decide, apply safely.
 *
 * Public surface:
 * - `parseUnifiedPatch` / `listHunks` — strict unified-diff parsing with
 *   stable `${index}:${hash}` hunk ids;
 * - `HunkReviewSession` — deterministic accept/reject state machine;
 * - `applyHunkDecisions` — all-or-nothing, state-detecting hunk apply;
 * - `runHunkReview` + `KeyInput` — keyboard review with injectable input.
 */

export * from "./types.js";
export * from "./parse.js";
export * from "./apply.js";
export * from "./session.js";
export * from "./keys.js";
export * from "./render.js";
export * from "./review.js";
export * from "./command.js";
