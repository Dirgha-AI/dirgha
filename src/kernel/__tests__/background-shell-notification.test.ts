/**
 * Background shell completion notices are injected at the next turn boundary.
 */

import { describe, expect, it } from "vitest";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import type { AgentEvent, Provider } from "../types.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";

function textProvider(text: string): Provider {
  return {
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(): AsyncIterable<AgentEvent> {
      yield { type: "text_start" };
      yield { type: "text_delta", delta: text };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 1, outputTokens: 1 };
    },
  };
}

describe("background shell completion notice", () => {
  it("is injected once at the next turn boundary and persisted", async () => {
    const appended: Array<{ type: string; message?: unknown }> = [];
    const session = {
      id: "bg-notice-test",
      path: "/tmp/bg-notice-test.jsonl",
      append: async (entry: { type: string; message?: unknown }) => {
        appended.push(entry);
      },
      writeSnapshot: async () => {},
    };
    let drained = 0;
    const result = await runAgentLoop({
      sessionId: "bg-notice-test",
      model: "fake/model",
      messages: [{ role: "user", content: "start the build" }],
      tools: [],
      maxTurns: 2,
      provider: textProvider("done"),
      toolExecutor: new MockToolExecutor(),
      events: createEventStream(),
      session: session as never,
      drainBackgroundShellNotifications: () => {
        drained += 1;
        return drained === 1
          ? ["[background-shell] bg-abc123 exited 0: `npm run build`. Read output with shell_bg_status."]
          : [];
      },
    });

    expect(drained).toBe(1);
    const notice = result.messages.find(
      (message) =>
        message.role === "user" &&
        JSON.stringify(message.content).includes("[background-shell] bg-abc123"),
    );
    expect(notice).toBeDefined();
    expect(
      appended.some(
        (entry) => entry.type === "message" && JSON.stringify(entry.message).includes("[background-shell]"),
      ),
    ).toBe(true);
  });
});
