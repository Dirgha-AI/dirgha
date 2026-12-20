/**
 * REPL context bookkeeping around automatic compaction.
 *
 * The agent loop works on its own copy of the history, so a compaction that
 * happens inside the loop does not shrink the REPL's mutable history by
 * itself. These helpers keep the two views in sync without the REPL having to
 * know the loop's message indices.
 */

import type { Message } from "../kernel/types.js";

/**
 * The compacted view without system prompts. The REPL rebuilds the system
 * prompt every turn, so a stored preamble would only go stale.
 */
export function compactedViewWithoutSystem(messages: Message[]): Message[] {
  return messages.filter((m) => m.role !== "system");
}

/** Transcript notice for one compaction: `[context compacted] 5,000 → 1,200 tokens`. */
export function formatCompactionNotice(
  tokensBefore: number,
  tokensAfter: number,
): string {
  return `\n[context compacted] ${tokensBefore.toLocaleString()} → ${tokensAfter.toLocaleString()} tokens\n`;
}

/**
 * History after a turn that compacted mid-flight: the compacted view plus the
 * messages the loop produced after the pending user message, deduplicated by
 * identity (preserved messages are the same objects in both views).
 *
 * When the pending message was summarised away entirely there is no anchor
 * for the tail, so we keep the loop's full non-system view rather than lose
 * the turn.
 */
export function mergeCompactedTurnHistory(input: {
  compactedView: Message[];
  loopMessages: Message[];
  pendingUserMessage: Message;
}): Message[] {
  const userIndex = input.loopMessages.indexOf(input.pendingUserMessage);
  if (userIndex < 0) {
    return input.loopMessages.filter((m) => m.role !== "system");
  }
  const merged = [...input.compactedView];
  const seen = new Set<Message>(merged);
  for (const msg of input.loopMessages.slice(userIndex + 1)) {
    if (msg.role === "system" || seen.has(msg)) continue;
    merged.push(msg);
    seen.add(msg);
  }
  return merged;
}
