import { describe, it, expect, vi } from "vitest";
import {
  maybeCompact,
  createCompactionTransform,
  planCompaction,
  formatCompactionPlan,
  pinFirstUserTurn,
  resolveCompactionTrigger,
} from "../compaction.js";
import type { Message, Provider } from "../../kernel/types.js";
import type { Session } from "../session.js";
import type { HookRegistry } from "../../hooks/registry.js";

const SNAPSHOT = "<state_snapshot><overall_goal>ship it</overall_goal></state_snapshot>";

function fakeProvider(...replies: Array<string | Error>): Provider & {
  calls: number;
} {
  const provider = {
    calls: 0,
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream() {
      const reply = replies[Math.min(provider.calls, replies.length - 1)];
      provider.calls++;
      if (reply instanceof Error) throw reply;
      yield { type: "text_delta", delta: reply } as never;
    },
  };
  return provider as unknown as Provider & { calls: number };
}

const session = () =>
  ({ append: vi.fn().mockResolvedValue(undefined) }) as unknown as Session & {
    append: ReturnType<typeof vi.fn>;
  };

const hooks = () =>
  ({ emit: vi.fn().mockResolvedValue(undefined) }) as unknown as HookRegistry & {
    emit: ReturnType<typeof vi.fn>;
  };

function history(turns = 6): Message[] {
  const messages: Message[] = [{ role: "system", content: "you are dirgha" }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: `question ${i} `.repeat(12) });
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

describe("maybeCompact threshold and vetoes", () => {
  it("returns the history untouched below the trigger", async () => {
    const messages: Message[] = [{ role: "user", content: "hi" }];
    const provider = fakeProvider(SNAPSHOT);
    const result = await maybeCompact(messages, config(provider));
    expect(result).toMatchObject({ messages, compacted: false });
    expect(result.tokensBefore).toBe(result.tokensAfter);
    expect(provider.calls).toBe(0);
  });

  it("does not compact when everything would be preserved", async () => {
    const messages = history(1);
    const provider = fakeProvider(SNAPSHOT);
    const result = await maybeCompact(messages, {
      ...config(provider),
      preserveLastTurns: 10,
    });
    expect(result.compacted).toBe(false);
    expect(provider.calls).toBe(0);
  });

  it("honours a compaction_before veto", async () => {
    const h = hooks();
    h.emit.mockImplementation(async (name: string) =>
      name === "compaction_before" ? { block: true } : undefined
    );
    const provider = fakeProvider(SNAPSHOT);
    const result = await maybeCompact(history(), { ...config(provider), hooks: h }, session());
    expect(result.compacted).toBe(false);
    expect(provider.calls).toBe(0);
    expect(h.emit).toHaveBeenCalledWith("compaction_before", expect.any(Object));
  });

  it("continues when the veto hook throws", async () => {
    const h = hooks();
    h.emit.mockRejectedValue(new Error("hook down"));
    const provider = fakeProvider(SNAPSHOT);
    const result = await maybeCompact(history(), { ...config(provider), hooks: h });
    expect(result.compacted).toBe(true);
  });
});

describe("maybeCompact success path", () => {
  it("replaces older turns with a synthetic summary and keeps the tail", async () => {
    const messages = history(6);
    const provider = fakeProvider(SNAPSHOT);
    const s = session();
    const h = hooks();

    const result = await maybeCompact(messages, { ...config(provider), hooks: h }, s);

    expect(result.compacted).toBe(true);
    expect(result.summary).toBe(SNAPSHOT);
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
    expect(result.messages[0]).toEqual(messages[0]);
    expect(result.messages[1].role).toBe("user");
    expect(String(result.messages[1].content)).toContain(SNAPSHOT);
    expect(String(result.messages[1].content)).toContain("[Compacted summary of earlier turns]");
    expect(result.messages[2]).toEqual(
      expect.objectContaining({ role: "assistant" })
    );
    // The newest user turn survives verbatim.
    const lastUser = [...messages].reverse().find((m) => m.role === "user")!;
    expect(result.messages.map((m) => m.content)).toContain(lastUser.content);
    expect(s.append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compaction", summary: SNAPSHOT })
    );
    expect(h.emit).toHaveBeenCalledWith(
      "compaction_after",
      expect.objectContaining({ summary: SNAPSHOT })
    );
  });

  it("uses the verification pass output as the final summary", async () => {
    const provider = fakeProvider("first draft", "verified snapshot");
    const result = await maybeCompact(history(), config(provider));
    expect(provider.calls).toBe(2);
    expect(result.summary).toBe("verified snapshot");
  });

  it("falls back to the first summary when verification fails", async () => {
    const provider = fakeProvider("first draft", new Error("verify down"));
    const result = await maybeCompact(history(), config(provider));
    expect(result.summary).toBe("first draft");
  });
});

describe("maybeCompact fallback path", () => {
  it("truncates large tool results when summarisation fails", async () => {
    const big = "x".repeat(5000);
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "t1", content: big }],
      },
      { role: "assistant", content: "done " .repeat(50) },
      { role: "user", content: "again ".repeat(20) },
      { role: "assistant", content: "ok " .repeat(20) },
      { role: "user", content: "final ".repeat(20) },
    ];
    const provider = fakeProvider(new Error("provider down"));
    const s = session();
    const h = hooks();

    const result = await maybeCompact(
      messages,
      { ...config(provider), hooks: h },
      s
    );

    expect(result.compacted).toBe(false);
    expect(result.summary).toBeUndefined();
    const toolMsg = result.messages.find(
      (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "tool_result")
    );
    const part = (toolMsg!.content as Array<{ type: string; content?: string }>).find(
      (p) => p.type === "tool_result"
    )!;
    expect(part.content).toContain("[...truncated...]");
    expect(part.content!.length).toBeLessThan(1000);
    expect(h.emit).toHaveBeenCalledWith(
      "compaction_failed",
      expect.objectContaining({ reason: "summarizer_empty" })
    );
    expect(s.append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "system", event: "compaction_failed" })
    );
  });

  it("drops orphaned tool_result messages from the preserved tail", async () => {
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "assistant", content: "old ".repeat(40) },
      { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "out" }] },
      { role: "user", content: "next question ".repeat(10) },
    ];
    const provider = fakeProvider(SNAPSHOT);
    const result = await maybeCompact(messages, {
      ...config(provider),
      preserveLastTurns: 2,
      triggerTokens: 10,
    });
    expect(result.messages).toHaveLength(4);
    expect(
      result.messages.some((m) => Array.isArray(m.content) && m.content[0]?.type === "tool_result")
    ).toBe(false);
  });
});

describe("createCompactionTransform", () => {
  it("triggers at 75% of the context window and rewrites the history ref", async () => {
    const provider = fakeProvider(SNAPSHOT);
    const ref = history(6);
    const onCompact = vi.fn();
    const transform = createCompactionTransform({
      contextWindow: 100,
      preserveLastTurns: 2,
      summarizer: provider,
      summaryModel: "gpt-5.4",
      history: ref,
      onCompact,
    });

    const out = await transform([...ref]);

    expect(provider.calls).toBeGreaterThan(0);
    expect(onCompact).toHaveBeenCalledOnce();
    expect(ref.length).toBe(out.length);
    expect(String(ref[1].content)).toContain(SNAPSHOT);
  });

  it("leaves the ref alone when the window is large", async () => {
    const provider = fakeProvider(SNAPSHOT);
    const ref = history(2);
    const transform = createCompactionTransform({
      contextWindow: 1_000_000,
      summarizer: provider,
      summaryModel: "gpt-5.4",
      history: ref,
    });
    const before = [...ref];
    expect(await transform([...ref])).toEqual(before);
    expect(provider.calls).toBe(0);
  });
});

describe("threshold boundary", () => {
  // 5 one-token messages (4 chars each).
  const oneToken = (role: Message["role"], text: string): Message => ({ role, content: text });
  const boundaryHistory = (): Message[] => [
    oneToken("user", "aaaa"),
    oneToken("assistant", "bbbb"),
    oneToken("user", "cccc"),
    oneToken("assistant", "dddd"),
    oneToken("user", "eeee"),
  ];

  it("compacts exactly at the trigger and not one token below", async () => {
    const atBoundary = await maybeCompact(boundaryHistory(), {
      ...config(fakeProvider(SNAPSHOT)),
      triggerTokens: 5,
      preserveLastTurns: 1,
    });
    expect(atBoundary.tokensBefore).toBe(5);
    expect(atBoundary.compacted).toBe(true);

    const below = await maybeCompact(boundaryHistory(), {
      ...config(fakeProvider(SNAPSHOT)),
      triggerTokens: 6,
      preserveLastTurns: 1,
    });
    expect(below.compacted).toBe(false);
    expect(below.tokensAfter).toBe(5);
  });

  it("plans the same boundary deterministically", () => {
    const planAt = planCompaction(boundaryHistory(), {
      preserveLastTurns: 1,
      triggerTokens: 5,
    });
    const planBelow = planCompaction(boundaryHistory(), {
      preserveLastTurns: 1,
      triggerTokens: 6,
    });
    expect(planAt.willCompact).toBe(true);
    expect(planBelow.willCompact).toBe(false);
    expect(planAt.drop).toHaveLength(4);
    expect(planAt.keep).toHaveLength(1);
    expect(planAt.drop.map((item) => item.index)).toEqual([0, 1, 2, 3]);
  });
});

describe("pinned items", () => {
  it("keeps pinned messages verbatim across compaction", async () => {
    const messages = history(6);
    const result = await maybeCompact(messages, {
      ...config(fakeProvider(SNAPSHOT)),
      pinned: (msg) => msg.content === "question 0 ".repeat(12),
    });
    expect(result.compacted).toBe(true);
    expect(result.messages.map((m) => m.content)).toContain("question 0 ".repeat(12));
    expect(result.messages.some((m) => String(m.content).includes(SNAPSHOT))).toBe(true);
  });

  it("preview lists pinned items under Kept", () => {
    const messages = history(6);
    const plan = planCompaction(messages, {
      preserveLastTurns: 2,
      pinned: (msg) => msg.content === "question 0 ".repeat(12),
    });
    const pinned = plan.keep.filter((item) => item.reason === "pinned");
    expect(pinned).toHaveLength(1);
    expect(pinned[0].message.content).toBe("question 0 ".repeat(12));
    const text = formatCompactionPlan(plan);
    expect(text).toContain("pinned 1");
    expect(text).toContain("question 0");
    expect(text).toContain("Dropped:");
  });

  it("pinFirstUserTurn pins the first user message", () => {
    const messages = history(3);
    const pinned = pinFirstUserTurn(messages);
    expect(pinned(messages[1], 1)).toBe(true);
    expect(pinned(messages[3], 3)).toBe(false);
  });
});

describe("resolveCompactionTrigger", () => {
  it("caps at 75% of the window by default", () => {
    expect(resolveCompactionTrigger(128_000)).toBe(96_000);
    expect(resolveCompactionTrigger(32_000)).toBe(24_000);
  });

  it("honours a lower configured cap but never exceeds 75% of the window", () => {
    expect(resolveCompactionTrigger(128_000, 50_000)).toBe(50_000);
    expect(resolveCompactionTrigger(1_000_000, 120_000)).toBe(120_000);
    expect(resolveCompactionTrigger(32_000, 120_000)).toBe(24_000);
    expect(resolveCompactionTrigger(128_000, 0)).toBe(96_000);
  });
});

describe("manual instructions", () => {
  it("folds instructions into the summariser request", async () => {
    const seen: Message[][] = [];
    const provider = {
      id: "capture",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream(req: { messages: Message[] }) {
        seen.push(req.messages);
        yield { type: "text_delta", delta: SNAPSHOT } as never;
      },
    } as unknown as Provider;

    await maybeCompact(history(4), {
      ...config(provider),
      instructions: "focus on the parser bug",
    });

    expect(seen[0]!.map((m) => String(m.content)).join("\n")).toContain(
      "focus on the parser bug"
    );
  });
});
