import { describe, it, expect } from "vitest";
import {
  createTokenEstimator,
  defaultTokenizer,
  extractFileReferences,
  formatTokenCount,
  measureContext,
  renderContextStatus,
} from "../token-budget.js";
import type { Message } from "../../kernel/types.js";

const charTokenizer = (text: string): number => text.length;

const toolTurn = (): Message[] => [
  { role: "system", content: "abc" },
  { role: "user", content: "hello" },
  {
    role: "assistant",
    content: [
      { type: "tool_use", id: "t1", name: "fs_read", input: { file_path: "/a.ts" } },
    ],
  },
  {
    role: "user",
    content: [{ type: "tool_result", toolUseId: "t1", content: "tool output" }],
  },
];

describe("token estimator", () => {
  it("default tokenizer is the deterministic ~4-chars heuristic", () => {
    expect(defaultTokenizer("")).toBe(0);
    expect(defaultTokenizer("abcd")).toBe(1);
    expect(defaultTokenizer("abcde")).toBe(2);
    expect(defaultTokenizer("abcd")).toBe(defaultTokenizer("abcd"));
  });

  it("accepts an injectable tokenizer", () => {
    const words = (text: string): number =>
      text.trim().split(/\s+/).filter(Boolean).length;
    const estimator = createTokenEstimator({ tokenizer: words });
    expect(estimator.count("one two three")).toBe(3);
    expect(estimator.count("")).toBe(0);
  });

  it("counts messages, tool inputs, tool outputs and file references", () => {
    const measurement = measureContext(toolTurn(), {
      tokenizer: charTokenizer,
    });
    // system "abc" (3) + user "hello" (5) + tool_use JSON (21) + tool_result (11)
    expect(measurement.messages).toBe(8);
    expect(measurement.toolInputs).toBe(JSON.stringify({ file_path: "/a.ts" }).length);
    expect(measurement.toolOutputs).toBe("tool output".length);
    expect(measurement.system).toBe(3);
    expect(measurement.total).toBe(3 + 5 + 21 + 11);
    expect(measurement.messageCount).toBe(4);
    expect(measurement.toolOutputCount).toBe(1);
    expect(measurement.filePaths).toEqual(["/a.ts"]);
    expect(measurement.byRole.system).toBe(3);
    expect(measurement.byRole.assistant).toBe(21);
  });

  it("adds per-message overhead when configured", () => {
    const noOverhead = measureContext(toolTurn(), { tokenizer: charTokenizer });
    const withOverhead = measureContext(toolTurn(), {
      tokenizer: charTokenizer,
      messageOverhead: 2,
    });
    expect(withOverhead.total).toBe(noOverhead.total + 4 * 2);
  });

  it("is deterministic across repeated measurements", () => {
    const estimator = createTokenEstimator({ tokenizer: charTokenizer });
    expect(estimator.measure(toolTurn())).toEqual(estimator.measure(toolTurn()));
  });
});

describe("file references", () => {
  it("dedupes paths and ignores URLs", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "fs_read",
            input: { file_path: "/repo/a.ts", url: "https://example.com/a.ts" },
          },
          {
            type: "tool_use",
            id: "t2",
            name: "fs_read",
            input: { path: "/repo/a.ts" },
          },
          {
            type: "tool_use",
            id: "t3",
            name: "fs_read",
            input: { path: "https://example.com/b.ts" },
          },
        ],
      },
    ];
    expect(extractFileReferences(messages)).toEqual(["/repo/a.ts"]);
  });
});

describe("status rendering", () => {
  it("renders counts and a percentage against the window", () => {
    const measurement = measureContext(toolTurn(), { tokenizer: charTokenizer });
    const line = renderContextStatus(measurement, 100);
    expect(line).toBe("ctx ~40/100 (40%) · 4 msgs · 1 tool out · 1 file");
  });

  it("formats large counts compactly", () => {
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(12_345)).toBe("12.3k");
    expect(formatTokenCount(1_250_000)).toBe("1.25M");
  });
});
