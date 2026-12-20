import { describe, it, expect, vi } from "vitest";
import { runManualCompaction } from "../manual-compaction.js";
import type { Message, Provider } from "../../kernel/types.js";
import type { Session } from "../session.js";

const SNAPSHOT =
  "<state_snapshot><overall_goal>ship the parser fix</overall_goal></state_snapshot>";

function fakeProvider(...replies: Array<string | Error>): Provider & { calls: number } {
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

const session = (): Session & { append: ReturnType<typeof vi.fn> } =>
  ({ append: vi.fn().mockResolvedValue(undefined) }) as unknown as Session & {
    append: ReturnType<typeof vi.fn>;
  };

function history(turns = 6): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: `question ${i} `.repeat(12) });
    messages.push({ role: "assistant", content: `answer ${i} `.repeat(12) });
  }
  return messages;
}

const base = (provider: Provider) => ({
  preserveLastTurns: 2,
  summarizer: provider,
  summaryModel: "summary-model",
});

describe("/compact preview", () => {
  it("shows kept and dropped messages without mutating history or calling the model", async () => {
    const messages = history(6);
    const before = [...messages];
    const provider = fakeProvider(SNAPSHOT);
    const outcome = await runManualCompaction({
      ...base(provider),
      messages,
      args: [],
      pinned: (msg) => msg.content === "question 0 ".repeat(12),
    });

    expect(outcome.mode).toBe("preview");
    expect(outcome.messages).toBe(messages);
    expect(messages).toEqual(before);
    expect(provider.calls).toBe(0);
    expect(outcome.output).toContain("Kept:");
    expect(outcome.output).toContain("Dropped:");
    expect(outcome.output).toContain("pinned 1");
    expect(outcome.output).toContain("question 0");
    expect(outcome.output).toContain("Run /compact run");
  });

  it("previews with instructions but still does not call the model", async () => {
    const provider = fakeProvider(SNAPSHOT);
    const outcome = await runManualCompaction({
      ...base(provider),
      messages: history(6),
      args: ["keep the auth details"],
    });
    expect(outcome.mode).toBe("preview");
    expect(outcome.output).toContain("Instructions: keep the auth details");
    expect(provider.calls).toBe(0);
  });

  it("reports nothing to compact when everything is inside the preserve window", async () => {
    const provider = fakeProvider(SNAPSHOT);
    const outcome = await runManualCompaction({
      ...base(provider),
      messages: history(1),
      args: [],
    });
    expect(outcome.mode).toBe("noop");
    expect(outcome.output).toContain("Nothing is droppable");
    expect(provider.calls).toBe(0);
  });
});

describe("/compact run", () => {
  it("applies compaction, keeps pinned messages and persists a snapshot entry", async () => {
    const messages = history(6);
    const provider = fakeProvider(SNAPSHOT);
    const store = session();
    const outcome = await runManualCompaction({
      ...base(provider),
      messages,
      args: ["run", "focus on the parser fix"],
      session: store,
      pinned: (msg) => msg.content === "question 0 ".repeat(12),
    });

    expect(outcome.mode).toBe("applied");
    expect(outcome.messages).not.toBe(messages);
    expect(outcome.messages.map((m) => m.content)).toContain(
      "question 0 ".repeat(12)
    );
    expect(outcome.messages.some((m) => String(m.content).includes(SNAPSHOT))).toBe(true);
    expect(outcome.messages.some((m) => String(m.content).includes("[Compacted summary of earlier turns]"))).toBe(true);
    expect(outcome.output).toContain("Marker in transcript");
    expect(provider.calls).toBe(2); // summary + verification pass

    expect(store.append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "compaction",
        messages: outcome.messages,
        summary: SNAPSHOT,
      })
    );
  });

  it("leaves history unchanged when summarisation fails", async () => {
    const messages = history(6);
    const provider = fakeProvider(new Error("provider down"));
    const outcome = await runManualCompaction({
      ...base(provider),
      messages,
      args: ["run"],
    });
    expect(outcome.mode).toBe("noop");
    expect(outcome.messages).toBe(messages);
    expect(outcome.output).toContain("did not produce a summary");
  });
});
