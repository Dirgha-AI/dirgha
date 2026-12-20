/**
 * Unit tests for the REPL's compaction bookkeeping helpers.
 */

import { describe, expect, it } from "vitest";
import {
  compactedViewWithoutSystem,
  formatCompactionNotice,
  mergeCompactedTurnHistory,
} from "../repl-context.js";
import type { Message } from "../../kernel/types.js";

describe("repl-context", () => {
  it("drops system prompts from the compacted view", () => {
    const messages: Message[] = [
      { role: "system", content: "stale preamble" },
      { role: "user", content: "summary" },
      { role: "assistant", content: "ack" },
    ];
    expect(compactedViewWithoutSystem(messages)).toEqual([
      { role: "user", content: "summary" },
      { role: "assistant", content: "ack" },
    ]);
  });

  it("formats the compaction notice", () => {
    expect(formatCompactionNotice(5_000, 1_200)).toBe(
      "\n[context compacted] 5,000 → 1,200 tokens\n",
    );
  });

  it("merges the turn's new messages onto the compacted view without duplicates", () => {
    const pending: Message = { role: "user", content: "pending question" };
    const preserved: Message = { role: "assistant", content: "preserved answer" };
    const answer: Message = { role: "assistant", content: "new answer" };
    const compactedView: Message[] = [
      { role: "user", content: "summary" },
      preserved,
      pending,
    ];
    const loopMessages: Message[] = [
      { role: "system", content: "preamble" },
      { role: "user", content: "old question" },
      preserved,
      pending,
      answer,
    ];

    const merged = mergeCompactedTurnHistory({
      compactedView,
      loopMessages,
      pendingUserMessage: pending,
    });

    expect(merged).toEqual([
      { role: "user", content: "summary" },
      preserved,
      pending,
      answer,
    ]);
    // Only the turn's new message was appended, not the preserved ones.
    expect(merged.filter((m) => m === answer)).toHaveLength(1);
  });

  it("falls back to the loop's full view when the pending message was summarised away", () => {
    const pending: Message = { role: "user", content: "gone" };
    const loopMessages: Message[] = [
      { role: "system", content: "preamble" },
      { role: "user", content: "summary of gone" },
      { role: "assistant", content: "answer" },
    ];
    expect(
      mergeCompactedTurnHistory({
        compactedView: [{ role: "user", content: "summary of gone" }],
        loopMessages,
        pendingUserMessage: pending,
      }),
    ).toEqual([
      { role: "user", content: "summary of gone" },
      { role: "assistant", content: "answer" },
    ]);
  });
});
