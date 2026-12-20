import { describe, expect, it } from "vitest";
import type { Message, Provider, StreamRequest, AgentEvent } from "../../kernel/types.js";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { createEventStream } from "../../kernel/event-stream.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";
import type { QueuedPrompt } from "../prompt-queue.js";
import {
  STEER_MARKER,
  SteerRelay,
  createHistorySteerTransport,
  createRecordingSteerTransport,
  createSteerBoundaryHook,
  injectSteers,
} from "../steer.js";

function queued(id: string, text: string, mode: "queue" | "steer"): QueuedPrompt {
  return { id, text, mode };
}

describe("steer relay", () => {
  it("delivers in FIFO order exactly once", async () => {
    const transport = createRecordingSteerTransport();
    const relay = new SteerRelay(transport);
    const pending = [
      { id: "1", text: "focus on the parser" },
      { id: "2", text: "and add a test" },
    ];

    expect(transport.delivered).toEqual([]); // nothing before the boundary
    expect(await relay.injectAtStepBoundary(pending)).toEqual(pending);
    expect(transport.delivered.map((m) => m.text)).toEqual([
      "focus on the parser",
      "and add a test",
    ]);
    // Same snapshot again: nothing is delivered twice.
    expect(await relay.injectAtStepBoundary(pending)).toEqual([]);
    expect(transport.delivered).toHaveLength(2);
  });

  it("injects only steer-mode items and keeps the rest in order", async () => {
    const transport = createRecordingSteerTransport();
    const relay = new SteerRelay(transport);
    const queue = [
      queued("a", "after turn", "queue"),
      queued("b", "steer now", "steer"),
      queued("c", "also after", "queue"),
      queued("d", "steer too", "steer"),
    ];

    const { injected, remaining } = await injectSteers(queue, relay);

    expect(injected.map((m) => m.id)).toEqual(["b", "d"]);
    expect(remaining.map((q) => q.id)).toEqual(["a", "c"]);
    expect(transport.delivered.map((m) => m.id)).toEqual(["b", "d"]);
  });

  it("never leaves an already-delivered steer in the remaining queue", async () => {
    const relay = new SteerRelay(createRecordingSteerTransport());
    const queue = [queued("s", "steer once", "steer")];
    await injectSteers(queue, relay);
    // Simulate a caller that failed to persist the queue after delivery.
    const second = await injectSteers(queue, relay);
    expect(second.injected).toEqual([]);
    expect(second.remaining).toEqual([]);
  });

  it("appends a marked user message to the running history", () => {
    const history: Message[] = [{ role: "user", content: "original ask" }];
    const transport = createHistorySteerTransport(history);
    transport.deliver({ id: "s1", text: "prefer a smaller diff" });
    expect(history).toEqual([
      { role: "user", content: "original ask" },
      { role: "user", content: `${STEER_MARKER} prefer a smaller diff` },
    ]);
  });
});

describe("steer boundary hook", () => {
  it("delivers only when the step boundary runs, not on enqueue", async () => {
    const history: Message[] = [];
    let queue: QueuedPrompt[] = [queued("n", "post-turn", "queue")];
    const hook = createSteerBoundaryHook({
      readQueue: () => queue,
      writeQueue: (next) => {
        queue = next;
      },
      createTransport: createHistorySteerTransport,
    });

    queue = [...queue, queued("s1", "steer one", "steer")];
    // Typing a steer must not touch the history...
    expect(history).toHaveLength(0);

    // ...the next turn boundary injects it and removes it from the queue.
    await expect(hook(0, history)).resolves.toBe("continue");
    expect(history.map((m) => m.content)).toEqual([`${STEER_MARKER} steer one`]);
    expect(queue.map((q) => q.id)).toEqual(["n"]);

    // A later steer is injected at the following boundary.
    queue = [...queue, queued("s2", "steer two", "steer")];
    await hook(1, history);
    expect(history).toHaveLength(2);
    expect(queue.map((q) => q.id)).toEqual(["n"]);
  });

  it("is a no-op when nothing is marked steer", async () => {
    const history: Message[] = [];
    const writes: QueuedPrompt[][] = [];
    const hook = createSteerBoundaryHook({
      readQueue: () => [queued("a", "plain", "queue")],
      writeQueue: (next) => writes.push(next),
      createTransport: createHistorySteerTransport,
    });
    await expect(hook(0, history)).resolves.toBe("continue");
    expect(history).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("injects into a real multi-turn agent loop at the next step boundary", async () => {
    let queue: QueuedPrompt[] = [];
    const seenMessages: Message[][] = [];

    // Wraps the scripted provider: records exactly what each model call saw
    // and enqueues a steer during the FIRST call, i.e. after the first
    // boundary but while the turn is still running.
    const inner = new MockProvider([
      { type: "tool_use", name: "fs_read", input: { path: "/tmp/x" } },
      { type: "text", content: "done" },
    ]);
    const provider: Provider = {
      id: "mock-capture",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
        seenMessages.push([...req.messages]);
        if (seenMessages.length === 1) {
          queue = [queued("s1", "prefer a smaller diff", "steer")];
        }
        yield* inner.stream(req);
      },
    };

    const hook = createSteerBoundaryHook({
      readQueue: () => queue,
      writeQueue: (next) => {
        queue = next;
      },
      createTransport: createHistorySteerTransport,
    });

    const result = await runAgentLoop({
      sessionId: "steer-integration",
      model: "mock-model",
      messages: [{ role: "user", content: "do the task" }],
      tools: [],
      maxTurns: 5,
      provider,
      toolExecutor: new MockToolExecutor(),
      events: createEventStream(),
      hooks: { beforeTurn: hook },
    });

    expect(result.stopReason).toBe("end_turn");
    expect(result.turnCount).toBe(2);
    expect(seenMessages).toHaveLength(2);
    // First call: steer typed during it is not in the prompt.
    expect(JSON.stringify(seenMessages[0])).not.toContain(STEER_MARKER);
    // Second call (next step boundary): steer is in the live history...
    expect(JSON.stringify(seenMessages[1])).toContain(
      `${STEER_MARKER} prefer a smaller diff`,
    );
    // ...and removed from the queue, so it cannot be delivered twice.
    expect(queue).toEqual([]);
  });
});
