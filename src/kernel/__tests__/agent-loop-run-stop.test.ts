// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { createRunStopController } from "../../cli/run-stop.js";
import { createEventStream } from "../event-stream.js";
import { runAgentLoop } from "../agent-loop.js";
import type { AgentEvent, Provider, ToolResult } from "../types.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";

function provider(): Provider {
  return {
    id: "abort-fixture",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(): AsyncIterable<AgentEvent> {
      yield { type: "toolcall_start", id: "tool-1", name: "fake" };
      yield { type: "toolcall_end", id: "tool-1", input: {} };
      yield { type: "usage", inputTokens: 0, outputTokens: 0 };
    },
  };
}

describe("agent-tool cancellation contract", () => {
  it("ends with aborted when a tool returns an abort error instead of continuing as end_turn", async () => {
    const events = createEventStream();
    const observed: AgentEvent[] = [];
    events.subscribe((event) => { observed.push(event); });
    const result = await runAgentLoop({
      sessionId: "stop-session",
      model: "offline",
      messages: [{ role: "user", content: "abort" }],
      tools: [{ name: "fake", description: "fixture", inputSchema: { type: "object" } }],
      maxTurns: 4,
      provider: provider(),
        toolExecutor: { execute: async () => ({ content: 'Tool "fake" aborted.', isError: true, error: { kind: "aborted", retryable: false, fatal_to_loop: true } }) },
      events,
    });
    expect(observed, JSON.stringify(observed)).toContainEqual(expect.objectContaining({ type: "toolcall_start" }));
    expect(result, JSON.stringify(observed)).toMatchObject({ stopReason: "aborted", turnCount: 1 });
  });

  it.each(["AbortError", "TimeoutError", "OverflowError"])("treats an aborted provider rejection named %s as one aborted turn", async (name) => {
    const external = new AbortController();
    const events = createEventStream();
    const observed: AgentEvent[] = [];
    events.subscribe((event) => { observed.push(event); });
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const reasonProvider: Provider = {
      id: "abort-reason-fixture",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream({ signal }): AsyncIterable<AgentEvent> {
        if (!signal) throw new Error("missing test abort signal");
        notifyStarted();
        await new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    };
    const running = runAgentLoop({
      signal: external.signal,
      streamTimeoutMs: 0,
      sessionId: "abort-reason-session",
      model: "offline",
      messages: [{ role: "user", content: "abort" }],
      tools: [],
      maxTurns: 1,
      provider: reasonProvider,
      events,
    });
    await started;
    external.abort(new DOMException(`fixture ${name}`, name));
    const result = await running;
    expect(result.stopReason).toBe("aborted");
    expect(observed.filter((event) => event.type === "turn_end")).toHaveLength(1);
  });

  it("returns a tool-local timeout to the model and completes the next provider turn", async () => {
    const provider = new MockProvider([
      { type: "tool_use", name: "fake", input: {} },
      { type: "text", content: "recovered after the tool timeout" },
    ]);
    const result = await runAgentLoop({
      sessionId: "local-tool-timeout",
      model: "offline",
      messages: [{ role: "user", content: "continue after the tool timeout" }],
      tools: [{ name: "fake", description: "fixture", inputSchema: { type: "object" } }],
      maxTurns: 4,
      provider,
      toolExecutor: { execute: async () => ({
        content: "[DeadlineGuard] tool deadline expired",
        isError: true,
        error: { kind: "timeout", retryable: false, fatal_to_loop: false },
        metadata: { aborted: false, fatal_to_loop: false },
      }) },
      events: createEventStream(),
    });
    expect(result).toMatchObject({ stopReason: "end_turn", turnCount: 2 });
    expect(JSON.stringify(result.messages)).toContain("recovered after the tool timeout");
    expect(JSON.stringify(result.messages)).toContain("[DeadlineGuard] tool deadline expired");
  });

  it("keeps the loop-level tool deadline recoverable with the real executor", async () => {
    const { createToolRegistry } = await import("../../tools/registry.js");
    const { createToolExecutor } = await import("../../tools/exec.js");
    let observedSignal: AbortSignal | undefined;
    const observed: AgentEvent[] = [];
    const events = createEventStream();
    events.subscribe((event) => { observed.push(event); });
    const registry = createToolRegistry([{
      name: "fake",
      description: "fixture",
      inputSchema: { type: "object" },
      execute: (_input, ctx) => {
        observedSignal = ctx.signal;
        return new Promise<ToolResult>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            resolve({ content: "cancelled on forwarded signal", isError: true });
          }, { once: true });
        });
      },
    }]);
    const result = await runAgentLoop({
      sessionId: "loop-level-tool-timeout",
      model: "offline",
      messages: [{ role: "user", content: "continue after the loop's own deadline" }],
      tools: [{ name: "fake", description: "fixture", inputSchema: { type: "object" } }],
      maxTurns: 4,
      toolTimeoutMs: 30,
      provider: new MockProvider([
        { type: "tool_use", name: "fake", input: {} },
        { type: "text", content: "recovered after the loop deadline" },
      ]),
      toolExecutor: createToolExecutor({
        registry,
        cwd: process.cwd(),
        sessionId: "loop-level-tool-timeout",
      }),
      events,
    });
    expect(observedSignal?.aborted).toBe(true);
    expect(observed).toContainEqual(expect.objectContaining({
      type: "tool_exec_end",
      isError: true,
      output: expect.stringContaining("[TIMEOUT]"),
      metadata: expect.objectContaining({ aborted: false, fatal_to_loop: false }),
    }));
    expect(JSON.stringify(result.messages)).toContain("[TIMEOUT]");
    expect(JSON.stringify(result.messages)).toContain("recovered after the loop deadline");
    expect(result).toMatchObject({ stopReason: "end_turn", turnCount: 2 });
  });

  it("cancels a real tool invocation directly under the run's wall-clock signal", async () => {
    // Fire the wall-clock deadline only after the tool is running: a 10 ms
    // timer that expires during setup aborts the signal before the tool
    // starts, so `settled` never flips (the coverage-instrumented flake).
    let reachDeadline!: () => void;
    const deadline = new Promise<void>((resolve) => { reachDeadline = resolve; });
    let toolEntered!: () => void;
    const entered = new Promise<void>((resolve) => { toolEntered = resolve; });
    const stop = createRunStopController({ maxWallClockMs: 10, wait: () => deadline });
    try {
      let settled = false;
      const running = runAgentLoop({
        sessionId: "signal-session",
        model: "offline",
        messages: [{ role: "user", content: "abort" }],
        tools: [{ name: "fake", description: "fixture", inputSchema: { type: "object" } }],
        maxTurns: 4,
        provider: provider(),
        toolExecutor: { execute: async (_call, signal) => {
          expect(signal.aborted).toBe(false);
          toolEntered();
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
            settled = true;
            resolve();
          }, { once: true }));
          return { content: "cancelled cooperatively", isError: true, errorKind: "aborted" };
        } },
        events: createEventStream(),
        signal: stop.signal,
      });
      await entered;
      reachDeadline();
      const result = await running;
      expect(result.stopReason).toBe("aborted");
      expect(settled).toBe(true);
    } finally {
      await stop.close();
    }
  });
});
