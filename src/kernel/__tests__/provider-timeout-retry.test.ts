/**
 * Regression for SANC-640 D4: a provider timeout or stall retries the turn
 * instead of ending the run with stopReason "aborted".
 */

import { describe, it, expect, vi } from "vitest";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import { createErrorClassifier } from "../../intelligence/error-classifier.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";
import type { Session } from "../../context/session.js";
import type { AgentEvent, Provider } from "../types.js";

function timeoutThenOk(): Provider & { calls: number } {
  const provider = {
    id: "fake",
    calls: 0,
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(): AsyncIterable<AgentEvent> {
      provider.calls += 1;
      if (provider.calls === 1) {
        throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
      }
      yield { type: "text_start" };
      yield { type: "text_delta", delta: "recovered" };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 2, outputTokens: 1 };
    },
  };
  return provider as Provider & { calls: number };
}

function fakeSession(): Session {
  return {
    id: "sess-timeout",
    path: "/tmp/sess-timeout.jsonl",
    append: vi.fn().mockResolvedValue(undefined),
  } as unknown as Session;
}

describe("provider timeout retry", () => {
  it("retries a timed-out stream instead of ending aborted", async () => {
    const provider = timeoutThenOk();
    const result = await runAgentLoop({
      sessionId: "sess-timeout",
      model: "fake-model",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      maxTurns: 3,
      provider,
      toolExecutor: new MockToolExecutor(),
      events: createEventStream(),
      session: fakeSession(),
      errorClassifier: createErrorClassifier(),
    });
    expect(result.stopReason).not.toBe("aborted");
    expect(result.stopReason).toBe("end_turn");
    expect(provider.calls).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(result.messages)).toContain("recovered");
  });
});
