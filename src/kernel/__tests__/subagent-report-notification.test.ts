/**
 * Background subagent reports are injected at the parent's next turn
 * boundary (A-06), the same way background-shell notices are.
 */

import { describe, expect, it } from "vitest";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import type { AgentEvent, Provider } from "../types.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";
import { clearSubagentReports, queueSubagentReport } from "../../subagents/reports.js";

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

describe("background subagent report notice", () => {
  it("is injected once at the next turn boundary and persisted", async () => {
    clearSubagentReports();
    queueSubagentReport("sub-report-test", {
      sessionId: "sub-report-test-sub-1",
      agent: "explore",
      task: "map the test layout",
      stopReason: "end_turn",
      output: "three suites cover the kernel",
    });

    const appended: Array<{ type: string; message?: unknown }> = [];
    const session = {
      id: "sub-report-test",
      path: "/tmp/sub-report-test.jsonl",
      append: async (entry: { type: string; message?: unknown }) => {
        appended.push(entry);
      },
      writeSnapshot: async () => {},
    };
    let drained = 0;
    const result = await runAgentLoop({
      sessionId: "sub-report-test",
      model: "fake/model",
      messages: [{ role: "user", content: "start the review" }],
      tools: [],
      maxTurns: 2,
      provider: textProvider("done"),
      toolExecutor: new MockToolExecutor(),
      events: createEventStream(),
      session: session as never,
      drainSubagentReports: () => {
        drained += 1;
        return drained === 1
          ? [
              "[subagent report] explore (sub-report-test-sub-1) stopped: end_turn — \"map the test layout\"\nthree suites cover the kernel",
            ]
          : [];
      },
    });

    expect(drained).toBe(1);
    const notice = result.messages.find(
      (message) =>
        message.role === "user" && JSON.stringify(message.content).includes("[subagent report]"),
    );
    expect(notice).toBeDefined();
    expect(
      appended.some(
        (entry) =>
          entry.type === "message" && JSON.stringify(entry.message).includes("three suites cover the kernel"),
      ),
    ).toBe(true);
  });
});
