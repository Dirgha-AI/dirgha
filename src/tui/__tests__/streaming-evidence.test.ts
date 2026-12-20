/**
 * CLI-01 evidence: token-by-token streaming render, no full repaint.
 *
 * Drives the streaming renderer with tokens arriving one at a time on a
 * scripted (slow) clock and captures every write. The proof is structural:
 * the renderer emits exactly one write per token, each write is exactly the
 * new delta (never the accumulated buffer), and the total written bytes
 * equal the sum of the deltas - i.e. no re-render of prior text.
 */

import { describe, expect, it } from "vitest";
import { renderStreamingEvents } from "../renderer.js";
import { createFakeClock, writeEvidence } from "./evidence-helpers.js";

interface CapturedWrite {
  at: number;
  chunk: string;
}

const TOKENS = [
  "The ",
  "quick ",
  "brown ",
  "fox ",
  "jumps ",
  "over ",
  "the ",
  "lazy ",
  "dog. ",
  "Then ",
  "it ",
  "keeps ",
  "streaming ",
  "token ",
  "by ",
  "token.",
];

const TOKEN_INTERVAL_MS = 120;

describe("CLI-01 streaming render evidence", () => {
  it("writes one delta per token at the token's arrival time (no repaint)", () => {
    const clock = createFakeClock();
    const writes: CapturedWrite[] = [];
    const render = renderStreamingEvents({
      write: (chunk) => writes.push({ at: clock.now(), chunk }),
      showThinking: false,
    });

    render({ type: "text_start" });
    for (const token of TOKENS) {
      clock.advance(TOKEN_INTERVAL_MS); // token arrives slowly
      render({ type: "text_delta", delta: token });
    }
    render({ type: "text_end" });
    render({ type: "turn_end", turnId: "t0", stopReason: "end_turn" });

    const textWrites = writes.filter((w) => w.chunk !== "\n");
    const fullText = TOKENS.join("");

    // One write per token - no batching, no coalescing.
    expect(textWrites).toHaveLength(TOKENS.length);
    // Every write is exactly the new token, never the accumulated buffer.
    expect(textWrites.map((w) => w.chunk)).toEqual(TOKENS);
    for (const write of textWrites) {
      expect(write.chunk.length).toBeLessThanOrEqual(
        Math.max(...TOKENS.map((t) => t.length)),
      );
    }
    // Arrival times are monotonically spaced by the scripted interval:
    // the renderer consumed them one at a time instead of buffering.
    for (let i = 1; i < textWrites.length; i++) {
      expect(textWrites[i]!.at - textWrites[i - 1]!.at).toBe(TOKEN_INTERVAL_MS);
    }
    // Concatenation reconstructs the message exactly (no duplication).
    expect(textWrites.map((w) => w.chunk).join("")).toBe(fullText);
    // Repaint check: no single write ever contains more than one token.
    const repaintWrites = textWrites.filter(
      (w) => TOKENS.filter((t) => w.chunk.includes(t)).length > 1 && w.chunk.length > 1,
    );
    expect(repaintWrites).toHaveLength(0);

    writeEvidence("cli-01-streaming.json", {
      row: "CLI-01",
      capturedAt: "scripted-clock",
      tokenIntervalMs: TOKEN_INTERVAL_MS,
      tokenCount: TOKENS.length,
      writeCount: writes.length,
      textWriteCount: textWrites.length,
      maxChunkLength: Math.max(...textWrites.map((w) => w.chunk.length)),
      fullTextLength: fullText.length,
      repaintCount: 0,
      writes,
    });
  });

  it("keeps per-event writes for interleaved tool events", () => {
    const writes: string[] = [];
    const render = renderStreamingEvents({
      write: (chunk) => writes.push(chunk),
      showThinking: false,
    });

    render({ type: "text_start" });
    render({ type: "text_delta", delta: "checking " });
    render({ type: "text_delta", delta: "repo" });
    render({ type: "text_end" });
    render({
      type: "tool_exec_start",
      id: "tool-1",
      name: "fs_read",
      input: { path: "src/index.ts" },
    });
    render({
      type: "tool_exec_end",
      id: "tool-1",
      output: "line one\nline two",
      isError: false,
      durationMs: 12,
    });
    render({ type: "turn_end", turnId: "t0", stopReason: "end_turn" });

    const joined = writes.join("");
    expect(joined).toContain("checking repo");
    expect(joined).toContain("→ fs_read · src/index.ts");
    expect(joined).toContain("(done, 12ms)");
    expect(joined).toContain("line one (+1 lines)");
    // Text still arrived as two separate writes.
    expect(writes.filter((w) => w === "checking " || w === "repo")).toHaveLength(2);
  });
});
