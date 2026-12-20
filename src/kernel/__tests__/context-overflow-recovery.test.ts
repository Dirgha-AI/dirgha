/**
 * Post-400 context-overflow recovery.
 *
 * Contract under test:
 *   - A provider 400 that says the context is too long compacts the history
 *     once (forced, regardless of the token estimate) and retries the SAME
 *     turn, preserving the user's message.
 *   - A second 400 after that retry is surfaced as an honest error. The loop
 *     never retries compact→400 forever.
 *   - Without a contextTransform the 400 is surfaced immediately.
 */

import { describe, it, expect, vi } from "vitest";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import { maybeCompact } from "../../context/compaction.js";
import type { Session } from "../../context/session.js";
import type {
  AgentEvent,
  Message,
  Provider,
  StreamRequest,
} from "../types.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";

const OVERFLOW_400 =
  "400 Bad Request: context_length_exceeded - maximum context length is 2000 tokens";

const SNAPSHOT =
  "<state_snapshot><overall_goal>recover from overflow</overall_goal></state_snapshot>";

function textProvider(text: string): Provider {
  return {
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(): AsyncIterable<AgentEvent> {
      yield { type: "text_start" };
      yield { type: "text_delta", delta: text };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 5, outputTokens: 3 };
    },
  };
}

/** Agent provider: throws the overflow 400 `failures` times, then answers. */
function overflowThenAnswer(
  failures: number,
  text = "recovered answer",
): Provider & { requests: StreamRequest[] } {
  const provider = {
    id: "fake",
    requests: [] as StreamRequest[],
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
      provider.requests.push(req);
      if (provider.requests.length <= failures) {
        throw new Error(OVERFLOW_400);
      }
      yield { type: "text_start" };
      yield { type: "text_delta", delta: text };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 5, outputTokens: 3 };
    },
  };
  return provider as Provider & { requests: StreamRequest[] };
}

function longHistory(): Message[] {
  return [
    { role: "system", content: "you are dirgha" },
    { role: "user", content: "older question ".repeat(50) },
    { role: "assistant", content: "older answer ".repeat(50) },
    { role: "user", content: "the pending question" },
  ];
}

function collect(): { events: ReturnType<typeof createEventStream>; seen: AgentEvent[] } {
  const events = createEventStream();
  const seen: AgentEvent[] = [];
  events.subscribe((ev) => {
    seen.push(ev);
  });
  return { events, seen };
}

function fakeSession(): Session & { append: ReturnType<typeof vi.fn> } {
  return {
    id: "sess-overflow",
    path: "/tmp/sess-overflow.jsonl",
    append: vi.fn().mockResolvedValue(undefined),
  } as unknown as Session & { append: ReturnType<typeof vi.fn> };
}

/**
 * Mirrors production wiring: the regular per-turn call is threshold-gated
 * (here effectively disabled), and the post-400 call is forced.
 */
function compactingTransform(session?: Session) {
  return vi.fn(
    async (
      msgs: Message[],
      callOpts?: { force?: boolean },
    ): Promise<Message[]> => {
      const result = await maybeCompact(
        msgs,
        {
          triggerTokens: Number.MAX_SAFE_INTEGER,
          preserveLastTurns: 1,
          summarizer: textProvider(SNAPSHOT),
          summaryModel: "fake-model",
          ...(callOpts?.force ? { force: true, mode: "overflow" as const } : {}),
        },
        session,
      );
      return result.messages;
    },
  );
}

describe("post-400 context overflow recovery", () => {
  it("compacts once and retries the same turn, preserving the user's message", async () => {
    const provider = overflowThenAnswer(1);
    const session = fakeSession();
    const transform = compactingTransform(session);
    const { events, seen } = collect();

    const result = await runAgentLoop({
      sessionId: "sess-overflow",
      model: "fake-model",
      messages: longHistory(),
      tools: [],
      maxTurns: 3,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
      session,
      contextTransform: transform,
    });

    expect(result.stopReason).toBe("end_turn");
    // One failed request + one successful retry: exactly one retry.
    expect(provider.requests).toHaveLength(2);
    // The retry carries the compacted summary AND the pending user message.
    const retriedText = JSON.stringify(provider.requests[1].messages);
    expect(retriedText).toContain("the pending question");
    expect(retriedText).toContain(SNAPSHOT);
    // The answer produced after recovery is in the result.
    expect(JSON.stringify(result.messages)).toContain("recovered answer");
    expect(seen.some((ev) => ev.type === "error")).toBe(false);
    // The compaction is recorded with an honest overflow trigger.
    expect(session.append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compaction", trigger: "overflow" }),
    );
  });

  it("surfaces an honest error on a second 400 instead of looping", async () => {
    const provider = overflowThenAnswer(Number.POSITIVE_INFINITY);
    const transform = compactingTransform();
    const { events, seen } = collect();

    const result = await runAgentLoop({
      sessionId: "sess-overflow-2",
      model: "fake-model",
      messages: longHistory(),
      tools: [],
      maxTurns: 3,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
      contextTransform: transform,
    });

    expect(result.stopReason).toBe("error");
    // Exactly one compaction retry, then the second 400 is reported.
    expect(provider.requests).toHaveLength(2);
    const errors = seen.filter((ev) => ev.type === "error");
    expect(errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(errors)).toContain("context_length_exceeded");
  });

  it("fails closed without a contextTransform", async () => {
    const provider = overflowThenAnswer(Number.POSITIVE_INFINITY);
    const { events } = collect();

    const result = await runAgentLoop({
      sessionId: "sess-overflow-3",
      model: "fake-model",
      messages: longHistory(),
      tools: [],
      maxTurns: 3,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
    });

    expect(result.stopReason).toBe("error");
    expect(provider.requests).toHaveLength(1);
  });
});
