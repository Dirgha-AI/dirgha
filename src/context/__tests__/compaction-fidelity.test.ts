import { describe, it, expect, vi } from "vitest";
import {
  maybeCompact,
  createCompactionTransform,
  serializeToolResult,
  deriveReserveTokens,
  clampReserveTokensToWindow,
  summarizationMaxOutputTokens,
  resolveCompactionThreshold,
  TOOL_RESULT_HEAD_CHARS,
  TOOL_RESULT_TAIL_CHARS,
  OUTPUT_RESERVE_SAFETY_TOKENS,
  MAX_SUMMARY_OUTPUT_TOKENS,
} from "../compaction.js";
import {
  PINNED_ANCHOR_MAX_CHARS,
  PINNED_ANCHOR_MAX_TOTAL,
  extractPinnedUserMessages,
  parsePinnedAnchors,
  formatPinnedAnchors,
  applyPinnedAnchorsToSummary,
  findPreviousCompactionSummary,
} from "../compaction-anchors.js";
import {
  MIN_SALVAGEABLE_SUMMARY_CHARS,
  salvageTruncatedSummary,
  resolveSummarization,
} from "../compaction-salvage.js";
import type { Message, Provider } from "../../kernel/types.js";
import type { Session } from "../session.js";
import type { HookRegistry } from "../../hooks/registry.js";

const SNAPSHOT = "<state_snapshot><overall_goal>ship it</overall_goal></state_snapshot>";

interface Reply {
  text?: string;
  stopReason?: string;
  toolCall?: boolean;
  error?: Error;
}

function scriptedProvider(...replies: Reply[]): Provider & {
  calls: number;
  requests: Array<{ messages: Message[]; maxTokens?: number }>;
} {
  const provider = {
    calls: 0,
    requests: [] as Array<{ messages: Message[]; maxTokens?: number }>,
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(req: { messages: Message[]; maxTokens?: number }) {
      const reply = replies[Math.min(provider.calls, replies.length - 1)];
      provider.calls++;
      provider.requests.push({ messages: req.messages, maxTokens: req.maxTokens });
      if (reply.error) throw reply.error;
      if (reply.toolCall) {
        yield { type: "toolcall_start", id: "t1", name: "shell" } as never;
      }
      if (reply.text) yield { type: "text_delta", delta: reply.text } as never;
      if (reply.stopReason) {
        yield { type: "stop_reason", reason: reply.stopReason } as never;
      }
    },
  };
  return provider as unknown as Provider & {
    calls: number;
    requests: Array<{ messages: Message[]; maxTokens?: number }>;
  };
}

const session = () =>
  ({ append: vi.fn().mockResolvedValue(undefined) }) as unknown as Session & {
    append: ReturnType<typeof vi.fn>;
  };

const hooks = () =>
  ({ emit: vi.fn().mockResolvedValue(undefined) }) as unknown as HookRegistry & {
    emit: ReturnType<typeof vi.fn>;
  };

function history(turns = 6, genesis = "build the widget "): Message[] {
  const messages: Message[] = [{ role: "system", content: "you are dirgha" }];
  for (let i = 0; i < turns; i++) {
    messages.push({
      role: "user",
      content: i === 0 ? genesis.repeat(12) : `question ${i} `.repeat(12),
    });
    messages.push({ role: "assistant", content: `answer ${i} `.repeat(12) });
  }
  return messages;
}

function historyWithGenesis(genesis: string, turns = 6): Message[] {
  const messages: Message[] = [{ role: "system", content: "you are dirgha" }];
  for (let i = 0; i < turns; i++) {
    messages.push({
      role: "user",
      content: i === 0 ? genesis : `question ${i} `.repeat(12),
    });
    messages.push({ role: "assistant", content: `answer ${i} `.repeat(12) });
  }
  return messages;
}

const config = (provider: Provider) => ({
  triggerTokens: 50,
  preserveLastTurns: 2,
  summarizer: provider,
  summaryModel: "gpt-5.4",
});

describe("serializeToolResult", () => {
  it("passes short results through untouched", () => {
    const short = "x".repeat(TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS);
    expect(serializeToolResult(short)).toBe(short);
  });

  it("keeps head 2000 and tail 500 with a single truncation marker", () => {
    const content = "x".repeat(5000);
    const out = serializeToolResult(content);
    expect(out.startsWith("x".repeat(TOOL_RESULT_HEAD_CHARS))).toBe(true);
    expect(out.endsWith("x".repeat(TOOL_RESULT_TAIL_CHARS))).toBe(true);
    expect(out).toContain("[...truncated 2500 chars...]");
    expect(out).toBe(
      `${"x".repeat(2000)}\n\n[...truncated 2500 chars...]\n\n${"x".repeat(500)}`,
    );
  });

  it("aligns the tail to a line boundary within the bounded backward window", () => {
    const content =
      "a".repeat(2000) + "\n" + "b".repeat(1000) + "\n" + "c".repeat(400) + "\n" + "d".repeat(100);
    const out = serializeToolResult(content);
    expect(out).toBe(
      `${"a".repeat(2000)}\n\n[...truncated 1002 chars...]\n\n${"c".repeat(400)}\n${"d".repeat(100)}`,
    );
  });

  it("does not expand the tail past the bounded backward window", () => {
    const content = "a".repeat(2000) + "\n" + "b".repeat(3000);
    const out = serializeToolResult(content);
    expect(out).toBe(
      `${"a".repeat(2000)}\n\n[...truncated 2501 chars...]\n\n${"b".repeat(500)}`,
    );
  });
});

describe("output-budget-derived reserve", () => {
  it("derives reserve from the model output budget plus safety margin", () => {
    expect(deriveReserveTokens({ contextWindow: 200_000, maxTokens: 8000 })).toBe(
      8000 + OUTPUT_RESERVE_SAFETY_TOKENS,
    );
    expect(deriveReserveTokens({ contextWindow: 200_000, maxTokens: 0 })).toBe(
      OUTPUT_RESERVE_SAFETY_TOKENS,
    );
  });

  it("caps the derived reserve at 25% of the window", () => {
    expect(deriveReserveTokens({ contextWindow: 10_000, maxTokens: 8000 })).toBe(2500);
    expect(deriveReserveTokens({ contextWindow: 0, maxTokens: 8000 })).toBeUndefined();
    expect(deriveReserveTokens({ contextWindow: Number.NaN, maxTokens: 8000 })).toBeUndefined();
  });

  it("clamps any reserve to 50% of the window so the threshold stays reachable", () => {
    expect(clampReserveTokensToWindow(9000, 10_000)).toBe(5000);
    expect(clampReserveTokensToWindow(1000, 10_000)).toBe(1000);
    expect(clampReserveTokensToWindow(1000, 0)).toBe(1000);
  });

  it("bounds summary output by ceiling, reserve share and model cap", () => {
    expect(summarizationMaxOutputTokens(10_048, 8000)).toBe(8000);
    expect(summarizationMaxOutputTokens(10_048, 0)).toBe(Math.floor(0.8 * 10_048));
    expect(summarizationMaxOutputTokens(100_000, 0)).toBe(MAX_SUMMARY_OUTPUT_TOKENS);
    expect(summarizationMaxOutputTokens(0, 0)).toBe(1);
  });

  it("resolves threshold as window minus reserve", () => {
    expect(
      resolveCompactionThreshold({ contextWindow: 200_000, maxOutputTokens: 8000 }),
    ).toEqual({ thresholdTokens: 200_000 - 10_048, reserveTokens: 10_048 });
    expect(
      resolveCompactionThreshold({ contextWindow: 10_000, reserveTokens: 9000 }),
    ).toEqual({ thresholdTokens: 5000, reserveTokens: 5000 });
    expect(resolveCompactionThreshold({ contextWindow: 100 })).toEqual({
      thresholdTokens: 75,
      reserveTokens: 25,
    });
  });

  it("createCompactionTransform derives threshold and summary cap from the output budget", async () => {
    const provider = scriptedProvider({ text: SNAPSHOT });
    const ref = history(6, "build the widget ".repeat(30));
    const onCompact = vi.fn();
    const transform = createCompactionTransform({
      contextWindow: 2000,
      maxOutputTokens: 800,
      preserveLastTurns: 2,
      summarizer: provider,
      summaryModel: "gpt-5.4",
      history: ref,
      onCompact,
    });

    await transform([...ref]);

    expect(onCompact).toHaveBeenCalledOnce();
    const result = onCompact.mock.calls[0][0];
    // Reserve = min(800 + 2048, 25% of 2000) = 500; threshold = 1500.
    expect(result.reserveTokens).toBe(500);
    expect(result.triggerTokens).toBe(1500);
    // Summary cap = min(16384, 0.8 * 500, 800) = 400.
    expect(provider.requests[0].maxTokens).toBe(400);
  });

  it("createCompactionTransform honours an explicit reserve override", async () => {
    const provider = scriptedProvider({ text: SNAPSHOT });
    const ref = history(6);
    const onCompact = vi.fn();
    const transform = createCompactionTransform({
      contextWindow: 100,
      reserveTokens: 90,
      preserveLastTurns: 2,
      summarizer: provider,
      summaryModel: "gpt-5.4",
      history: ref,
      onCompact,
    });

    await transform([...ref]);

    const result = onCompact.mock.calls[0][0];
    // Clamped to 50% of the window.
    expect(result.reserveTokens).toBe(50);
    expect(result.triggerTokens).toBe(50);
  });
});

describe("pinned verbatim anchors", () => {
  it("extracts the genesis user message and skips tool-result-only messages", () => {
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "out" }] },
      { role: "user", content: "  the real task  " },
      { role: "user", content: "later" },
    ];
    expect(extractPinnedUserMessages(messages)).toEqual(["the real task"]);
    expect(extractPinnedUserMessages(messages, { pinGenesis: false })).toEqual([]);
  });

  it("formats and parses anchors round-trip", () => {
    const block = formatPinnedAnchors(["first task", "second task"]);
    expect(block).toContain("<pinned-user-instructions>");
    expect(block).toContain('<instruction chars="10">\nfirst task\n</instruction>');
    expect(parsePinnedAnchors(block)).toEqual(["first task", "second task"]);
    expect(parsePinnedAnchors(undefined)).toEqual([]);
    expect(parsePinnedAnchors("no block here")).toEqual([]);
  });

  it("excludes anchors over the size cap", () => {
    const huge = "x".repeat(PINNED_ANCHOR_MAX_CHARS + 1);
    expect(formatPinnedAnchors([huge])).toBe("");
    expect(formatPinnedAnchors(["ok", huge])).toContain("ok");
  });

  it("round-trips anchors containing reserved markup verbatim", () => {
    const withInstruction = "Document the literal <instruction> tag and its </instruction> close.";
    const withBlockClose = "Never emit </pinned-user-instructions> in the output.";
    const withBoth = "Keep <instruction chars=\"5\">\nhello\n</instruction> and </pinned-user-instructions> intact.";
    const block = formatPinnedAnchors([withInstruction, withBlockClose, withBoth]);
    expect(parsePinnedAnchors(block)).toEqual([withInstruction, withBlockClose, withBoth]);
  });

  it("pins the genesis instruction on first compaction and carries it forward", async () => {
    const genesis = "build the widget ".repeat(12).trim();
    const provider = scriptedProvider({ text: SNAPSHOT });
    const first = await maybeCompact(history(6, "build the widget "), config(provider));

    expect(first.pinnedAnchors).toEqual([genesis]);
    expect(first.summary).toContain(
      `<instruction chars="${genesis.length}">\n${genesis}\n</instruction>`,
    );

    // Second generation: previous summary is in the history; anchors carry
    // forward without duplicating or adding mid-session user messages.
    const secondHistory: Message[] = [
      { role: "system", content: "you are dirgha" },
      { role: "user", content: `[Compacted summary of earlier turns]\n${first.summary}\n[Anchored progress ledger]\nledger\n[End compacted summary]` },
      { role: "assistant", content: "Got it." },
      { role: "user", content: "follow-up question ".repeat(10) },
      { role: "assistant", content: "follow-up answer ".repeat(10) },
      { role: "user", content: "latest question ".repeat(10) },
      { role: "assistant", content: "latest answer ".repeat(10) },
    ];
    const second = await maybeCompact(secondHistory, config(provider));
    expect(second.pinnedAnchors).toEqual([genesis]);
    expect(second.summary).toContain(
      `<instruction chars="${genesis.length}">\n${genesis}\n</instruction>`,
    );
    expect(second.summary).not.toContain("follow-up question");
  });

  it("preserves a genesis instruction containing reserved markup across generations", async () => {
    for (const marker of ["<instruction>", "</pinned-user-instructions>"]) {
      const genesis = `Keep the literal ${marker} marker in the docs and never drop it. `.repeat(4).trim();
      const provider = scriptedProvider({ text: SNAPSHOT });
      const first = await maybeCompact(historyWithGenesis(genesis), config(provider));

      expect(first.pinnedAnchors).toEqual([genesis]);
      expect(first.summary).toContain(
        `<instruction chars="${genesis.length}">\n${genesis}\n</instruction>`,
      );

      const secondHistory: Message[] = [
        { role: "system", content: "you are dirgha" },
        { role: "user", content: `[Compacted summary of earlier turns]\n${first.summary}\n[Anchored progress ledger]\nledger\n[End compacted summary]` },
        { role: "assistant", content: "Got it." },
        { role: "user", content: "follow-up question ".repeat(10) },
        { role: "assistant", content: "follow-up answer ".repeat(10) },
        { role: "user", content: "latest question ".repeat(10) },
        { role: "assistant", content: "latest answer ".repeat(10) },
      ];
      const second = await maybeCompact(secondHistory, config(provider));
      expect(second.pinnedAnchors).toEqual([genesis]);
      expect(second.summary).toContain(
        `<instruction chars="${genesis.length}">\n${genesis}\n</instruction>`,
      );
    }
  });

  it("caps the total number of anchors", () => {
    const anchors = Array.from({ length: PINNED_ANCHOR_MAX_TOTAL + 2 }, (_, i) => `task ${i}`);
    const previous = formatPinnedAnchors(anchors);
    const applied = applyPinnedAnchorsToSummary("body", [], previous);
    expect(applied.anchors).toHaveLength(PINNED_ANCHOR_MAX_TOTAL);
    expect(applied.summary).toContain("task 0");
    expect(applied.summary).not.toContain("task 4");
  });

  it("keeps pinned anchors in the fallback path when summarisation fails", async () => {
    const genesis = "build the widget ".repeat(12).trim();
    const provider = scriptedProvider({ error: new Error("down") });
    const result = await maybeCompact(history(6, "build the widget "), config(provider));

    expect(result.compacted).toBe(false);
    expect(result.pinnedAnchors).toEqual([genesis]);
    const injected = String(result.messages[1].content);
    expect(injected).toContain("<pinned-user-instructions>");
    expect(injected).toContain(genesis);
    expect(injected).toContain("Compaction summary unavailable");
  });

  it("reads legacy unversioned anchors from an old persisted summary", () => {
    const legacy = [
      "<pinned-user-instructions>",
      "[Pinned verbatim — the user's original instructions; quote exactly, never rephrase, never drop]",
      "<instruction>",
      "legacy task statement",
      "</instruction>",
      "<instruction>",
      "second legacy anchor",
      "</instruction>",
      "</pinned-user-instructions>",
      "",
      SNAPSHOT,
    ].join("\n");
    expect(parsePinnedAnchors(legacy)).toEqual([
      "legacy task statement",
      "second legacy anchor",
    ]);
  });

  it("carries a legacy persisted anchor into the next generation in the new format", async () => {
    const legacySummary = [
      "<pinned-user-instructions>",
      "[Pinned verbatim — the user's original instructions; quote exactly, never rephrase, never drop]",
      "<instruction>",
      "legacy task statement",
      "</instruction>",
      "</pinned-user-instructions>",
      "",
      SNAPSHOT,
    ].join("\n");
    const provider = scriptedProvider({ text: SNAPSHOT });
    const secondHistory: Message[] = [
      { role: "system", content: "you are dirgha" },
      { role: "user", content: `[Compacted summary of earlier turns]\n${legacySummary}\n[Anchored progress ledger]\nledger\n[End compacted summary]` },
      { role: "assistant", content: "Got it." },
      { role: "user", content: "follow-up question ".repeat(10) },
      { role: "assistant", content: "follow-up answer ".repeat(10) },
      { role: "user", content: "latest question ".repeat(10) },
      { role: "assistant", content: "latest answer ".repeat(10) },
    ];
    const second = await maybeCompact(secondHistory, config(provider));
    expect(second.pinnedAnchors).toEqual(["legacy task statement"]);
    expect(second.summary).toContain(
      '<instruction chars="21">\nlegacy task statement\n</instruction>',
    );
    expect(second.summary).not.toContain("<instruction>\nlegacy task statement");
  });

  it("finds the previous compaction summary in the history", () => {
    const messages: Message[] = [
      { role: "user", content: "plain" },
      {
        role: "user",
        content:
          "[Compacted summary of earlier turns]\n<state_snapshot>old</state_snapshot>\n[Anchored progress ledger]\nledger\n[End compacted summary]",
      },
    ];
    expect(findPreviousCompactionSummary(messages)).toBe(
      "<state_snapshot>old</state_snapshot>",
    );
    expect(findPreviousCompactionSummary([{ role: "user", content: "plain" }])).toBeUndefined();
  });
});

describe("summary salvage", () => {
  const longBody = "## Goal\n" + "detail ".repeat(120);

  it("salvages a length-stopped summary with enough usable text", () => {
    const truncated = `${longBody}\n## Partial section\ncut off`;
    const salvaged = salvageTruncatedSummary(truncated);
    expect(salvaged).toBeDefined();
    expect(salvaged).toContain("## Goal");
    expect(salvaged).not.toContain("Partial section");
    expect(salvaged).toContain("[summary truncated: generation hit the token cap]");
  });

  it("rejects a length-stopped fragment below the minimum", () => {
    expect(salvageTruncatedSummary("too short")).toBeUndefined();
    expect(MIN_SALVAGEABLE_SUMMARY_CHARS).toBe(500);
  });

  it("rejects a summariser tool call", () => {
    const resolved = resolveSummarization(
      { text: "calling a tool", stopReason: "tool_use", hasToolCalls: true },
      "summary",
    );
    expect(resolved?.failure).toContain("attempted to call a tool");
    expect(resolved?.text).toBeUndefined();
  });

  it("passes normal stops through and ignores error/aborted", () => {
    expect(resolveSummarization({ text: "ok", stopReason: "stop" }, "summary")).toBeUndefined();
    expect(resolveSummarization({ text: "", stopReason: "error" }, "summary")).toBeUndefined();
    expect(resolveSummarization({ text: "", stopReason: "aborted" }, "summary")).toBeUndefined();
  });

  it("accepts a salvaged first-pass summary and marks the result", async () => {
    const provider = scriptedProvider({
      text: `${longBody}\n## Partial\ncut`,
      stopReason: "max_tokens",
    });
    const s = session();
    const h = hooks();
    const result = await maybeCompact(history(), { ...config(provider), hooks: h }, s);

    expect(result.compacted).toBe(true);
    expect(result.summarySalvaged).toBe(true);
    expect(result.summary).toContain("## Goal");
    expect(result.summary).toContain("[summary truncated: generation hit the token cap]");
    // The critique pass is skipped for a salvaged summary.
    expect(provider.calls).toBe(1);
    expect(s.append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compaction", summarySalvaged: true }),
    );
    expect(h.emit).toHaveBeenCalledWith(
      "compaction_after",
      expect.objectContaining({ summarySalvaged: true }),
    );
  });

  it("bounds a length-stopped XML snapshot to its last complete section", () => {
    const xml = [
      "<state_snapshot>",
      `<overall_goal>Ship the widget with full test coverage and no regressions. ${"detail ".repeat(20)}</overall_goal>`,
      `<active_constraints>Never edit tests to pass; keep the gate fail-closed. ${"constraint ".repeat(10)}</active_constraints>`,
      "<all_user_messages>",
      `Fix the widget and document the <instruction> tag. ${"wording ".repeat(15)}`,
      "</all_user_messages>",
      "<files_and_code_sections>",
      "- src/widget.ts (MODIFIED via fs_edit)",
      "- src/widget.test.ts (READ)",
      "</files_and_code_sections>",
      "<next_steps>partial section cut off",
    ].join("\n");
    const salvaged = salvageTruncatedSummary(xml);
    expect(salvaged).toBeDefined();
    expect(salvaged).toContain("<overall_goal>");
    expect(salvaged).toContain("</files_and_code_sections>");
    expect(salvaged).not.toContain("<next_steps>");
    expect(salvaged).not.toContain("partial section");
    expect(salvaged).toContain("</state_snapshot>");
    expect(salvaged).toContain("[summary truncated: generation hit the token cap]");
  });

  it("ignores markup-looking text inside XML comments when choosing the salvage boundary", () => {
    const xml = [
      "<state_snapshot>",
      "<overall_goal>" + "goal ".repeat(120) + "</overall_goal>",
      "<next_steps>Document XML comments <!-- </next_steps> --> and keep going",
    ].join("\n");
    const salvaged = salvageTruncatedSummary(xml);
    expect(salvaged).toBeDefined();
    expect(salvaged).toContain("</overall_goal>");
    expect(salvaged).not.toContain("<next_steps>");
    expect(salvaged).not.toContain("<!--");
    expect(salvaged).toContain("</overall_goal>\n</state_snapshot>");
  });

  it("ignores a commented root close and still bounds the snapshot", () => {
    const xml = [
      "<state_snapshot>",
      "<overall_goal>" + "goal ".repeat(120) + "</overall_goal>",
      "<!-- </state_snapshot> -->",
      "<next_steps>partial",
    ].join("\n");
    const salvaged = salvageTruncatedSummary(xml);
    expect(salvaged).toBeDefined();
    expect(salvaged).not.toContain("<!--");
    expect(salvaged).not.toContain("<next_steps>");
    expect(salvaged).toContain("</overall_goal>\n</state_snapshot>");
  });

  it("ignores markup inside CDATA when choosing the salvage boundary", () => {
    const xml = [
      "<state_snapshot>",
      `<all_user_messages><![CDATA[literal </all_user_messages> text ${"x".repeat(600)}]]></all_user_messages>`,
      "<next_steps>partial",
    ].join("\n");
    const salvaged = salvageTruncatedSummary(xml);
    expect(salvaged).toBeDefined();
    expect(salvaged).toContain("<![CDATA[literal </all_user_messages> text");
    expect(salvaged).not.toContain("<next_steps>");
    expect(salvaged).toContain("]]></all_user_messages>\n</state_snapshot>");
  });

  it("keeps a complete root whose comment mentions the closing tag", () => {
    const xml = [
      "<state_snapshot>",
      "<overall_goal>" + "goal ".repeat(120) + "</overall_goal>",
      "<!-- </state_snapshot> -->",
      "<next_steps>run tests</next_steps>",
      "</state_snapshot>",
    ].join("\n");
    const salvaged = salvageTruncatedSummary(xml);
    expect(salvaged).toBeDefined();
    expect(salvaged).toContain("<!-- </state_snapshot> -->");
    expect(salvaged).toContain("</next_steps>\n</state_snapshot>");
  });

  it("rejects a length-stopped XML snapshot with no complete section", () => {
    const xml = "<state_snapshot>\n<overall_goal>" + "long goal text ".repeat(100);
    expect(salvageTruncatedSummary(xml)).toBeUndefined();
  });

  it("rejects a length-stopped scratchpad before the snapshot starts", () => {
    const xml = "<scratchpad>" + "thinking ".repeat(200);
    expect(salvageTruncatedSummary(xml)).toBeUndefined();
  });

  it("closes an XML snapshot truncated just before the root close", () => {
    const xml = [
      "<state_snapshot>",
      "<overall_goal>" + "goal ".repeat(120) + "</overall_goal>",
      "<next_steps>run the tests</next_steps>",
    ].join("\n");
    const salvaged = salvageTruncatedSummary(xml);
    expect(salvaged).toBeDefined();
    expect(salvaged).toContain("</next_steps>\n</state_snapshot>");
  });

  it("accepts a salvaged XML snapshot through maybeCompact and marks it", async () => {
    const xml = [
      "<state_snapshot>",
      "<overall_goal>" + "goal ".repeat(120) + "</overall_goal>",
      "<all_user_messages>keep the exact wording</all_user_messages>",
      "<next_steps>partial",
    ].join("\n");
    const provider = scriptedProvider({ text: xml, stopReason: "max_tokens" });
    const result = await maybeCompact(history(), config(provider));
    expect(result.compacted).toBe(true);
    expect(result.summarySalvaged).toBe(true);
    expect(result.summary).toContain("<overall_goal>");
    expect(result.summary).toContain("</all_user_messages>");
    expect(result.summary).not.toContain("<next_steps>");
    expect(result.summary).toContain("</state_snapshot>");
    expect(result.summary).toContain("[summary truncated: generation hit the token cap]");
    expect(provider.calls).toBe(1);
  });

  it("falls back through maybeCompact when a length-stopped XML snapshot has no complete section", async () => {
    const xml = "<state_snapshot>\n<overall_goal>" + "goal ".repeat(200);
    const provider = scriptedProvider({ text: xml, stopReason: "max_tokens" });
    const result = await maybeCompact(history(), config(provider));
    expect(result.compacted).toBe(false);
    expect(result.summary).toBeUndefined();
    expect(result.summarySalvaged).toBe(false);
  });

  it("falls back when a length-stopped summary is too short to salvage", async () => {
    const provider = scriptedProvider({ text: "tiny fragment", stopReason: "max_tokens" });
    const result = await maybeCompact(history(), config(provider));
    expect(result.compacted).toBe(false);
    expect(result.summary).toBeUndefined();
    expect(result.summarySalvaged).toBe(false);
  });

  it("falls back when the summariser emits a tool call", async () => {
    const provider = scriptedProvider({ text: "let me run a command", toolCall: true });
    const result = await maybeCompact(history(), config(provider));
    expect(result.compacted).toBe(false);
    expect(result.summary).toBeUndefined();
  });

  it("falls back when the verification pass emits a tool call", async () => {
    const provider = scriptedProvider(
      { text: "first draft" },
      { text: "tool in verify", toolCall: true },
    );
    const result = await maybeCompact(history(), config(provider));
    expect(result.compacted).toBe(true);
    expect(result.summary).toContain("first draft");
    expect(result.summarySalvaged).toBe(false);
  });
});

describe("summariser prompt and transcript fidelity", () => {
  it("asks for all user messages, files and code sections, and next steps", async () => {
    const provider = scriptedProvider({ text: SNAPSHOT });
    await maybeCompact(history(), config(provider));
    const system = provider.requests[0].messages[0];
    const systemText = typeof system.content === "string" ? system.content : "";
    expect(systemText).toContain("<all_user_messages>");
    expect(systemText).toContain("<files_and_code_sections>");
    expect(systemText).toContain("<next_steps>");
    expect(systemText).toContain("verbatim");
  });

  it("renders tool results with head and tail in the transcript", async () => {
    const big = "h".repeat(2000) + "m".repeat(1000) + "t".repeat(500);
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "go ".repeat(30) },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "shell", input: { command: "npm test" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "t1", content: big }],
      },
      { role: "user", content: "again ".repeat(20) },
      { role: "assistant", content: "ok ".repeat(20) },
      { role: "user", content: "final ".repeat(20) },
    ];
    const provider = scriptedProvider({ text: SNAPSHOT });
    await maybeCompact(messages, { ...config(provider), preserveLastTurns: 1 });

    const prompt = provider.requests[0].messages[1];
    const promptText = typeof prompt.content === "string" ? prompt.content : "";
    expect(promptText).toContain("h".repeat(2000));
    expect(promptText).toContain("t".repeat(500));
    expect(promptText).toContain("[...truncated 1000 chars...]");
  });
});
