/**
 * The agent loop must adopt a context transform's compacted view.
 *
 * Contract under test:
 *   - A transform that reports `compacted` replaces the loop's working
 *     history: every later provider request of the same run starts from the
 *     summary, never from the pre-compaction prefix.
 *   - Exactly one compaction happens across a multi-turn tool run.
 *   - The adopted history is snapshotted into the durable session store.
 *   - A transform that does not compact leaves the working history untouched.
 *   - The post-400 overflow path still recovers exactly once.
 */

import { describe, it, expect, vi } from "vitest";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import type { Session } from "../../context/session.js";
import type { AgentEvent, Message, Provider, StreamRequest } from "../types.js";
import type {
  ContextTransformOptions,
  ContextTransformResult,
} from "../context-transform.js";
import {
  MockProvider,
  type ScriptStep,
} from "../../__tests__/fixtures/mock-provider.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";

const PREFIX = "PRE-COMPACTION-PREFIX";
const SUMMARY = "COMPACTED-SUMMARY";
const INJECTION = "PER-TURN-INJECTION";

function seededHistory(): Message[] {
  return [
    { role: "system", content: "you are dirgha" },
    { role: "user", content: `${PREFIX} first question` },
    { role: "assistant", content: "old answer ".repeat(40) },
    { role: "user", content: "run the task" },
  ];
}

/** Wraps MockProvider and records every request the provider receives. */
class RecordingProvider implements Provider {
  readonly id = "recording";
  readonly requests: StreamRequest[] = [];
  private readonly inner: MockProvider;

  constructor(script: ScriptStep[]) {
    this.inner = new MockProvider(script);
  }

  supportsTools(): boolean {
    return true;
  }

  supportsThinking(): boolean {
    return false;
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    this.requests.push(req);
    yield* this.inner.stream(req);
  }
}

function sent(req: StreamRequest | undefined): string {
  return JSON.stringify(req?.messages ?? []);
}

function fakeSession(): Session & {
  append: ReturnType<typeof vi.fn>;
  writeSnapshot: ReturnType<typeof vi.fn>;
} {
  return {
    id: "sess-adopt",
    path: "/tmp/sess-adopt.jsonl",
    append: vi.fn().mockResolvedValue(undefined),
    writeSnapshot: vi.fn().mockResolvedValue(undefined),
  } as unknown as Session & {
    append: ReturnType<typeof vi.fn>;
    writeSnapshot: ReturnType<typeof vi.fn>;
  };
}

describe("agent loop adopts a compacted context-transform view", () => {
  it("never resends the pre-compaction prefix and compacts exactly once", async () => {
    const provider = new RecordingProvider([
      { type: "tool_use", name: "shell", input: { cmd: "ls" } },
      { type: "tool_use", name: "shell", input: { cmd: "pwd" } },
      { type: "text", content: "done" },
    ]);
    const transformInputs: Message[][] = [];
    let compactions = 0;
    const transform = async (
      msgs: Message[],
      _opts?: ContextTransformOptions,
    ): Promise<ContextTransformResult> => {
      transformInputs.push(msgs);
      if (transformInputs.length !== 2) return msgs;
      compactions += 1;
      const compacted: Message[] = [
        { role: "system", content: "you are dirgha" },
        { role: "user", content: SUMMARY },
      ];
      // The call view carries a per-turn injection; the adoptable history
      // does not. The loop must keep the injection out of its history.
      return {
        messages: [...compacted, { role: "user", content: INJECTION }],
        compacted: true,
        history: compacted,
      };
    };

    const result = await runAgentLoop({
      sessionId: "sess-adopt",
      model: "mock-model",
      messages: seededHistory(),
      tools: [],
      maxTurns: 5,
      provider,
      toolExecutor: new MockToolExecutor({ shell: "ok" }),
      events: createEventStream(),
      contextTransform: transform,
    });

    expect(result.stopReason).toBe("end_turn");
    expect(compactions).toBe(1);
    expect(provider.requests).toHaveLength(3);

    // The request that triggered compaction and every request after it.
    for (const req of provider.requests.slice(1)) {
      expect(sent(req)).not.toContain(PREFIX);
      expect(sent(req)).toContain(SUMMARY);
    }
    // The per-turn injection went to the provider once, never into history.
    expect(sent(provider.requests[1])).toContain(INJECTION);
    expect(sent(provider.requests[2])).not.toContain(INJECTION);
    expect(JSON.stringify(transformInputs[2])).not.toContain(PREFIX);
    expect(JSON.stringify(transformInputs[2])).not.toContain(INJECTION);
    expect(JSON.stringify(result.messages)).not.toContain(PREFIX);
  });

  it("leaves the working history untouched when the transform does not compact", async () => {
    const provider = new RecordingProvider([
      { type: "tool_use", name: "shell", input: { cmd: "ls" } },
      { type: "text", content: "done" },
    ]);
    const transform = vi.fn(
      async (
        msgs: Message[],
        _opts?: ContextTransformOptions,
      ): Promise<ContextTransformResult> => msgs,
    );

    const result = await runAgentLoop({
      sessionId: "sess-no-adopt",
      model: "mock-model",
      messages: seededHistory(),
      tools: [],
      maxTurns: 4,
      provider,
      toolExecutor: new MockToolExecutor({ shell: "ok" }),
      events: createEventStream(),
      contextTransform: transform,
    });

    expect(result.stopReason).toBe("end_turn");
    expect(JSON.stringify(result.messages)).toContain(PREFIX);
    expect(sent(provider.requests[1])).toContain(PREFIX);
  });

  it("snapshots the adopted history into the session store", async () => {
    const session = fakeSession();
    const provider = new RecordingProvider([
      { type: "tool_use", name: "shell", input: { cmd: "ls" } },
      { type: "text", content: "done" },
    ]);
    let compacted = false;
    const transform = async (
      msgs: Message[],
    ): Promise<ContextTransformResult> => {
      if (compacted) return msgs;
      compacted = true;
      return {
        messages: [
          { role: "system", content: "you are dirgha" },
          { role: "user", content: SUMMARY },
        ],
        compacted: true,
      };
    };

    await runAgentLoop({
      sessionId: "sess-adopt",
      model: "mock-model",
      messages: seededHistory(),
      tools: [],
      maxTurns: 4,
      provider,
      toolExecutor: new MockToolExecutor({ shell: "ok" }),
      events: createEventStream(),
      session,
      contextTransform: transform,
    });

    expect(session.writeSnapshot).toHaveBeenCalled();
    const snapshot = session.writeSnapshot.mock.calls[0]?.[0] as Message[];
    expect(JSON.stringify(snapshot)).toContain(SUMMARY);
    expect(JSON.stringify(snapshot)).not.toContain(PREFIX);
  });

  it("still bounds post-400 overflow recovery to one forced compaction", async () => {
    const OVERFLOW_400 =
      "400 Bad Request: context_length_exceeded - maximum context length is 2000 tokens";
    const requests: StreamRequest[] = [];
    const provider: Provider = {
      id: "overflow",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
        requests.push(req);
        if (requests.length === 1) throw new Error(OVERFLOW_400);
        yield { type: "text_start" };
        yield { type: "text_delta", delta: "recovered" };
        yield { type: "text_end" };
        yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      },
    };
    let compactions = 0;
    const transform = async (
      msgs: Message[],
      opts?: ContextTransformOptions,
    ): Promise<ContextTransformResult> => {
      if (opts?.force !== true) return msgs;
      compactions += 1;
      return {
        messages: [
          { role: "system", content: "you are dirgha" },
          { role: "user", content: SUMMARY },
        ],
        compacted: true,
      };
    };

    const result = await runAgentLoop({
      sessionId: "sess-overflow-adopt",
      model: "mock-model",
      messages: seededHistory(),
      tools: [],
      maxTurns: 3,
      provider,
      toolExecutor: new MockToolExecutor(),
      events: createEventStream(),
      contextTransform: transform,
    });

    expect(result.stopReason).toBe("end_turn");
    expect(requests).toHaveLength(2);
    expect(compactions).toBe(1);
    expect(sent(requests[1])).toContain(SUMMARY);
    expect(sent(requests[1])).not.toContain(PREFIX);
  });
});
