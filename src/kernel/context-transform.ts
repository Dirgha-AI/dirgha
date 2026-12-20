/**
 * Context-transform contract for the agent loop.
 *
 * A context transform runs once per turn, before the provider call, and
 * returns the view to send (compaction, per-turn skill injection, ...).
 *
 * Compaction returns a *replacement* view, not an extension of the input.
 * When that happens the loop must adopt the view as its working history:
 * otherwise it keeps sending the pre-compaction prefix and summarises it
 * again on a later turn of the same run (a long tool run can compact more
 * than once). Transforms report a replacement explicitly through
 * `ContextTransformOutcome`; the historical plain `Message[]` return keeps
 * meaning "this is the call view, the working history is unchanged".
 */

import type { Message } from "./types.js";

/** Second argument accepted by every context transform. */
export interface ContextTransformOptions {
  /** Compact regardless of the token estimate (post-400 overflow recovery). */
  force?: boolean;
}

/** Rich transform result: reports a compacted view the loop must adopt. */
export interface ContextTransformOutcome {
  /** Messages to send to the provider this turn. */
  messages: Message[];
  /** True when older turns were replaced by a compacted view. */
  compacted?: boolean;
  /**
   * Working history to adopt when it differs from the call view. A composed
   * transform uses it to keep per-turn injections (skills) out of the
   * durable history. Defaults to `messages`.
   */
  history?: Message[];
}

/** Plain arrays remain valid for transforms that never compact. */
export type ContextTransformResult = Message[] | ContextTransformOutcome;

export interface NormalisedContextTransform {
  messages: Message[];
  compacted: boolean;
  history: Message[];
}

export function normaliseContextTransformResult(
  result: ContextTransformResult,
): NormalisedContextTransform {
  if (Array.isArray(result)) {
    return { messages: result, compacted: false, history: result };
  }
  return {
    messages: result.messages,
    compacted: result.compacted === true,
    history: result.history ?? result.messages,
  };
}

/**
 * Replace `history` with `next` in place. Callers share this array
 * reference, so it must never be reassigned.
 */
export function replaceHistory(history: Message[], next: Message[]): void {
  history.length = 0;
  history.push(...next);
}
