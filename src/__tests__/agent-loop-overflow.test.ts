/**
 * Overflow recovery in the agent loop: one compact-and-retry on a
 * provider context-length error, then the error is surfaced. No loop.
 */

import { describe, it, expect } from "vitest";
import { runAgentLoop } from "../kernel/agent-loop.js";
import { createEventStream } from "../kernel/event-stream.js";
import type { AgentEvent, Message, Provider, StreamRequest } from "../kernel/types.js";
import { MockToolExecutor } from "./fixtures/mock-executor.js";

class ContextErrorProvider implements Provider {
  readonly id = "context-error";
  calls = 0;
  constructor(private readonly failures: number) {}
  supportsTools(): boolean {
    return true;
  }
  supportsThinking(): boolean {
    return false;
  }
  async *stream(_req: StreamRequest): AsyncIterable<AgentEvent> {
    this.calls += 1;
    if (this.calls <= this.failures) {
      throw new Error("This model's maximum context length is 8192 tokens.");
    }
    yield { type: "text_start" };
    yield { type: "text_delta", delta: "recovered" };
    yield { type: "text_end" };
  }
}

const bigHistory = (): Message[] => [
  { role: "system", content: "you are dirgha" },
  { role: "user", content: "first task ".repeat(200) },
  { role: "assistant", content: "first answer ".repeat(200) },
  { role: "user", content: "second task ".repeat(200) },
  { role: "assistant", content: "second answer ".repeat(200) },
  { role: "user", content: "latest question" },
];

function run(provider: Provider, contextTransform: (msgs: Message[]) => Promise<Message[]>) {
  return runAgentLoop({
    sessionId: "overflow-test",
    model: "mock-model",
    messages: bigHistory(),
    tools: [],
    maxTurns: 5,
    provider,
    toolExecutor: new MockToolExecutor(),
    events: createEventStream(),
    contextTransform,
  });
}

describe("context-length overflow recovery", () => {
  it("compacts and retries once, then succeeds", async () => {
    const provider = new ContextErrorProvider(1);
    let transforms = 0;
    const result = await run(provider, async (msgs) => {
      transforms += 1;
      // Drop the oldest non-system messages to make the request smaller.
      const system = msgs.filter((m) => m.role === "system");
      const rest = msgs.filter((m) => m.role !== "system").slice(1);
      return [...system, ...rest];
    });

    expect(provider.calls).toBe(2);
    expect(transforms).toBe(3); // pre-call, recovery, pre-retry
    expect(result.stopReason).toBe("end_turn");
  });

  it("surfaces the error after the single recovery attempt instead of looping", async () => {
    const provider = new ContextErrorProvider(Infinity);
    let transforms = 0;
    const result = await run(provider, async (msgs) => {
      transforms += 1;
      const system = msgs.filter((m) => m.role === "system");
      const rest = msgs.filter((m) => m.role !== "system").slice(1);
      return [...system, ...rest];
    });

    expect(provider.calls).toBe(2);
    expect(transforms).toBe(3); // pre-call, recovery, pre-retry
    expect(result.stopReason).toBe("error");
  });

  it("does not retry when compaction cannot reduce the history", async () => {
    const provider = new ContextErrorProvider(Infinity);
    let transforms = 0;
    const result = await run(provider, async (msgs) => {
      transforms += 1;
      return [...msgs];
    });

    expect(provider.calls).toBe(1);
    // Called once for the request and once for the (ineffective) recovery.
    expect(transforms).toBe(2);
    expect(result.stopReason).toBe("error");
  });
});
