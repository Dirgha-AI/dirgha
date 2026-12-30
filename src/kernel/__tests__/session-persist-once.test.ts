/**
 * Regression for SANC-640 D1: a turn's assistant and tool messages must be
 * written to the session log exactly once. The kernel loop is the single
 * writer; callers (interactive, resume, Ink TUI) must not append the result
 * messages a second time.
 */

import { describe, expect, it, vi } from "vitest";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";
import type { Session, SessionEntry } from "../../context/session.js";
import type { Message } from "../types.js";

function fakeSession() {
  const entries: SessionEntry[] = [];
  const session = {
    id: "sess-single-write",
    path: "/tmp/sess-single-write.jsonl",
    append: vi.fn(async (entry: SessionEntry) => {
      entries.push(entry);
    }),
    messages: vi.fn(async () => []),
    close: vi.fn(),
  } as unknown as Session;
  return { session, entries };
}

function persistedMessages(entries: SessionEntry[]): Message[] {
  return entries
    .filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message")
    .map((e) => e.message);
}

describe("session single-write persistence", () => {
  it("writes a tool-using turn's assistant and tool messages exactly once", async () => {
    const provider = new MockProvider([
      { type: "tool_use", name: "fs_read", input: { path: "a.txt" } },
      { type: "text", content: "done" },
    ]);
    const { session, entries } = fakeSession();
    const events = createEventStream();
    await runAgentLoop({
      sessionId: "sess-single-write",
      model: "mock-model",
      messages: [{ role: "user", content: "read a.txt" }],
      tools: [],
      maxTurns: 4,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
      session,
    });
    const messages = persistedMessages(entries);
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(2);
    const toolResults = messages.filter(
      (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "tool_result"),
    );
    expect(toolResults).toHaveLength(1);
    const signatures = messages.map((m) => JSON.stringify(m));
    expect(new Set(signatures).size).toBe(signatures.length);
  });

  it("appends only the new messages when resuming an existing history", async () => {
    const provider = new MockProvider([{ type: "text", content: "continued" }]);
    const { session, entries } = fakeSession();
    const events = createEventStream();
    const prior: Message[] = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "follow-up" },
    ];
    await runAgentLoop({
      sessionId: "sess-single-write",
      model: "mock-model",
      messages: prior,
      tools: [],
      maxTurns: 2,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
      session,
    });
    const messages = persistedMessages(entries);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    expect(JSON.stringify(messages[0])).toContain("continued");
  });
});
