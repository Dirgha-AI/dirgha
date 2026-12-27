import { describe, it, expect, vi } from "vitest";
import {
  maybeCompact,
  createCompactionTransform,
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
    // The summary carries the pinned genesis instruction verbatim ahead of
    // the model's snapshot.
    expect(result.summary).toContain(SNAPSHOT);
    expect(result.summary).toMatch(/^<pinned-user-instructions>/);
    expect(result.pinnedAnchors).toEqual(["question 0 ".repeat(12).trim()]);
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
      expect.objectContaining({
        type: "compaction",
        summary: result.summary,
        pinnedAnchors: result.pinnedAnchors,
      })
    );
    expect(h.emit).toHaveBeenCalledWith(
      "compaction_after",
      expect.objectContaining({ summary: result.summary })
    );
  });

  it("uses the verification pass output as the final summary", async () => {
    const provider = fakeProvider("first draft", "verified snapshot");
    const result = await maybeCompact(history(), config(provider));
    expect(provider.calls).toBe(2);
    expect(result.summary).toContain("verified snapshot");
  });

  it("falls back to the first summary when verification fails", async () => {
    const provider = fakeProvider("first draft", new Error("verify down"));
    const result = await maybeCompact(history(), config(provider));
    expect(result.summary).toContain("first draft");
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
    // Head 2000 + tail 500 survive with a single truncation marker between.
    expect(part.content).toContain("[...truncated 2500 chars...]");
    expect(part.content!.startsWith("x".repeat(2000))).toBe(true);
    expect(part.content!.endsWith("x".repeat(500))).toBe(true);
    expect(part.content!.length).toBeLessThan(3000);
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
    // A compaction reports the replacement view so the loop can adopt it.
    expect(Array.isArray(out)).toBe(false);
    const view = Array.isArray(out) ? out : out.messages;
    expect(ref.length).toBe(view.length);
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
