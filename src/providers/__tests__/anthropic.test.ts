/**
 * Anthropic adapter tests.
 *
 * No network and no API key: the transport is `fetch`, so it is stubbed and fed
 * a canned SSE stream. That is the same approach `http.test.ts` already uses,
 * and it means this suite costs nothing and runs in CI with no secrets.
 *
 * What is worth asserting here is the wire format, because Anthropic does not
 * share the OpenAI-compatible adapter: its event names, its system-prompt
 * placement, its tool-use blocks and its thinking control are all bespoke. A
 * regression in any of them produces a stream that looks fine and is wrong.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AnthropicProvider } from "../anthropic.js";
import { ProviderError } from "../iface.js";
import type { AgentEvent, Message } from "../../kernel/types.js";
import type { StreamRequest } from "../iface.js";

/** A well-formed SSE response whose every payload is JSON-serialised. */
function sseResponse(events: unknown[]): Response {
  return sseRaw(events.map((e) => JSON.stringify(e)));
}

/** A response whose payloads are taken literally, for malformed-input tests. */
function sseRaw(payloads: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of payloads) controller.enqueue(encoder.encode(`data: ${p}\n\n`));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of iterable) out.push(e);
  return out;
}

function req(over: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model: "claude-sonnet-4-6",
    messages: [{ role: "user", content: "hi" }],
    ...over,
  };
}

/** One event, so the stream is never empty. */
const PING = { type: "message_delta", usage: { input_tokens: 1, output_tokens: 1 } };

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ANTHROPIC_API_KEY;
});

const urlOf = (call = 0): string => fetchMock.mock.calls[call]?.[0];
const initOf = (call = 0): { headers: Record<string, string>; body: string } =>
  fetchMock.mock.calls[call]?.[1];
const bodyOf = (call = 0): Record<string, any> => JSON.parse(initOf(call).body);

describe("AnthropicProvider construction", () => {
  it("refuses to construct without a key and names all three ways to set one", () => {
    delete process.env.ANTHROPIC_API_KEY;
    let caught: unknown;
    try {
      new AnthropicProvider({});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const err = caught as ProviderError;
    expect(err.provider).toBe("anthropic");
    // The message is the only documentation a user sees at the failure point.
    expect(err.message).toContain("ANTHROPIC_API_KEY");
    expect(err.message).toContain("dirgha login --provider=anthropic");
    expect(err.message).toContain("/keys");
  });

  it("reads the key from the environment", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-env";
    expect(() => new AnthropicProvider({})).not.toThrow();
  });

  it("prefers an explicit key over the environment", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-env";
    const provider = new AnthropicProvider({ apiKey: "sk-ant-explicit" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req()));
    expect(initOf().headers["x-api-key"]).toBe("sk-ant-explicit");
  });

  it("advertises tool support unconditionally", () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    expect(provider.supportsTools("anything")).toBe(true);
  });
});

describe("AnthropicProvider request shape", () => {
  it("posts to /messages on the default base URL with the API-version header", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req()));

    expect(urlOf()).toBe("https://api.anthropic.com/v1/messages");
    expect(initOf().headers["anthropic-version"]).toBe("2023-06-01");
    expect(initOf().headers["x-api-key"]).toBe("sk-ant-test");
    expect(bodyOf().stream).toBe(true);
  });

  it("strips a leading anthropic/ from the model id", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req({ model: "anthropic/claude-sonnet-4-6" })));
    expect(bodyOf().model).toBe("claude-sonnet-4-6");
  });

  it("honours a custom base URL and trims its trailing slashes", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test", baseUrl: "https://proxy.internal/v1///" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req()));
    expect(urlOf()).toBe("https://proxy.internal/v1/messages");
  });

  it("defaults max_tokens to 4096 and sends temperature only when it is set", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req()));
    expect(bodyOf().max_tokens).toBe(4096);
    expect(bodyOf()).not.toHaveProperty("temperature");

    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req({ temperature: 0.25 })));
    expect(bodyOf(1).temperature).toBe(0.25);
  });

  /**
   * Anthropic has no `system` role in the message list; the system prompt is a
   * top-level field. Sending it as a message is rejected, so this split is the
   * difference between working and a 400.
   */
  it("lifts system messages out of the list into the top-level system field", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(
      provider.stream(
        req({
          messages: [
            { role: "system", content: "be terse" },
            { role: "system", content: "and correct" },
            { role: "user", content: "hi" },
          ],
        }),
      ),
    );

    expect(bodyOf().system).toBe("be terse\n\nand correct");
    expect(bodyOf().messages).toHaveLength(1);
    expect(bodyOf().messages[0].role).toBe("user");
  });

  it("collects text parts from a structured system message", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(
      provider.stream(
        req({
          messages: [
            { role: "system", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
            { role: "user", content: "hi" },
          ],
        }),
      ),
    );
    expect(bodyOf().system).toBe("ab");
  });

  it("maps tools to input_schema and defaults a missing schema to an empty object", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(
      provider.stream(
        req({
          tools: [
            { name: "read_file", description: "read", inputSchema: { type: "object", properties: { path: {} } } },
            { name: "no_schema", description: "none" } as never,
          ],
        }),
      ),
    );

    expect(bodyOf().tools).toEqual([
      { name: "read_file", description: "read", input_schema: { type: "object", properties: { path: {} } } },
      { name: "no_schema", description: "none", input_schema: { type: "object", properties: {} } },
    ]);
  });

  it("converts assistant tool_use and tool_result parts into Anthropic blocks", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    const messages: Message[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a" } }] },
      { role: "tool", content: [{ type: "tool_result", toolUseId: "tu_1", content: "ok" }] },
    ];
    await collect(provider.stream(req({ messages })));

    expect(bodyOf().messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a" } }],
    });
    // A tool result is a user-turn block in the Messages API, not a `tool` role.
    expect(bodyOf().messages[2]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }],
    });
  });
});

describe("AnthropicProvider thinking control", () => {
  it("reports thinking support from the catalogue and refuses an unknown model", () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    expect(provider.supportsThinking("claude-sonnet-4-6")).toBe(true);
    expect(provider.supportsThinking("anthropic/claude-sonnet-4-6")).toBe(true);
    expect(provider.supportsThinking("not-a-real-model")).toBe(false);
  });

  it("enables thinking with a budget only when asked", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req()));
    expect(bodyOf()).not.toHaveProperty("thinking");

    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req({ thinking: "medium" })));
    expect(bodyOf(1).thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  });

  it("scales the budget with the requested level", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    const budgets: Array<[StreamRequest["thinking"], number]> = [
      ["low", 1024],
      ["high", 16384],
    ];
    for (const [level, budget] of budgets) {
      fetchMock.mockResolvedValue(sseResponse([PING]));
      await collect(provider.stream(req({ thinking: level })));
      expect(bodyOf().thinking).toEqual({ type: "enabled", budget_tokens: budget });
      fetchMock.mockClear();
    }
  });

  it("ignores a thinking request on a model that does not support it", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req({ model: "not-a-real-model", thinking: "high" })));
    expect(bodyOf()).not.toHaveProperty("thinking");
  });

  it("does not enable thinking when it is explicitly off", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([PING]));
    await collect(provider.stream(req({ thinking: "off" })));
    expect(bodyOf()).not.toHaveProperty("thinking");
  });
});

describe("AnthropicProvider stream mapping", () => {
  it("maps a text block to start, delta, end in that order", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: "content_block_start", index: 0, content_block: { type: "text" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
        { type: "content_block_stop", index: 0 },
      ]),
    );

    expect(await collect(provider.stream(req()))).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_delta", delta: "lo" },
      { type: "text_end" },
    ]);
  });

  it("maps a thinking block separately from text", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking", thinking: "hmm" } },
        { type: "content_block_stop", index: 0 },
      ]),
    );

    expect(await collect(provider.stream(req()))).toEqual([
      { type: "thinking_start" },
      { type: "thinking_delta", delta: "hmm" },
      { type: "thinking_end" },
    ]);
  });

  /**
   * Tool arguments arrive as a stream of partial JSON fragments. The adapter has
   * to buffer them and only emit a parsed object at the end — emitting on every
   * fragment would hand the kernel unparseable half-objects.
   */
  it("buffers tool-call fragments and emits the parsed input once, at the end", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_9", name: "read_file" } },
        { type: "content_block_delta", index: 0, delta: { partial_json: '{"pa' } },
        { type: "content_block_delta", index: 0, delta: { partial_json: 'th":"a.ts"}' } },
        { type: "content_block_stop", index: 0 },
      ]),
    );

    expect(await collect(provider.stream(req()))).toEqual([
      { type: "toolcall_start", id: "tu_9", name: "read_file" },
      { type: "toolcall_delta", id: "tu_9", deltaJson: '{"pa' },
      { type: "toolcall_delta", id: "tu_9", deltaJson: 'th":"a.ts"}' },
      { type: "toolcall_end", id: "tu_9", input: { path: "a.ts" } },
    ]);
  });

  it("degrades malformed tool JSON to an empty object instead of throwing", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "x" } },
        { type: "content_block_delta", index: 0, delta: { partial_json: "{not json" } },
        { type: "content_block_stop", index: 0 },
      ]),
    );

    const events = await collect(provider.stream(req()));
    expect(events.at(-1)).toEqual({ type: "toolcall_end", id: "tu_1", input: {} });
  });

  it("falls back to a generated id when a tool block omits one", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", name: "x" } },
        { type: "content_block_stop", index: 2 },
      ]),
    );

    const events = await collect(provider.stream(req()));
    expect(events[0]).toEqual({ type: "toolcall_start", id: "tu-2", name: "x" });
  });

  it("reports token usage from message_delta", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseResponse([
        {
          type: "message_delta",
          usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 3 },
        },
      ]),
    );

    expect(await collect(provider.stream(req()))).toEqual([
      { type: "usage", inputTokens: 11, outputTokens: 22, cachedTokens: 3 },
    ]);
  });

  it("treats missing usage counters as zero", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(sseResponse([{ type: "message_delta", usage: {} }]));
    expect(await collect(provider.stream(req()))).toEqual([
      { type: "usage", inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    ]);
  });

  it("ignores an unknown event type rather than crashing the stream", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: "some_future_event", index: 0 },
        { type: "content_block_start", index: 0, content_block: { type: "text" } },
        { type: "content_block_stop", index: 0 },
      ]),
    );
    expect(await collect(provider.stream(req()))).toEqual([{ type: "text_start" }, { type: "text_end" }]);
  });

  it("skips a payload that is not valid JSON", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseRaw(["not json at all", JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text" } }), JSON.stringify({ type: "content_block_stop", index: 0 })]),
    );
    expect(await collect(provider.stream(req()))).toEqual([{ type: "text_start" }, { type: "text_end" }]);
  });

  it("ignores a delta for a block it never saw start", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      sseResponse([{ type: "content_block_delta", index: 7, delta: { text: "orphan" } }]),
    );
    expect(await collect(provider.stream(req()))).toEqual([]);
  });
});

describe("AnthropicProvider failure handling", () => {
  it("raises a ProviderError carrying the status on a non-2xx response", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });
    fetchMock.mockResolvedValue(
      new Response("bad key", { status: 401, statusText: "Unauthorized" }),
    );

    await expect(collect(provider.stream(req()))).rejects.toBeInstanceOf(ProviderError);
    try {
      await collect(provider.stream(req()));
    } catch (error) {
      const err = error as ProviderError;
      expect(err.provider).toBe("anthropic");
      expect(err.status).toBe(401);
    }
  });

  it("marks a 429 as retryable and a 401 as not", async () => {
    const provider = new AnthropicProvider({ apiKey: "sk-ant-test" });

    fetchMock.mockResolvedValue(new Response("slow down", { status: 429, statusText: "Too Many Requests" }));
    const retryable = await collect(provider.stream(req())).catch((e) => e as ProviderError);
    expect(retryable).toBeInstanceOf(ProviderError);
    expect((retryable as ProviderError).retryable).toBe(true);

    fetchMock.mockResolvedValue(new Response("no", { status: 401, statusText: "Unauthorized" }));
    const fatal = await collect(provider.stream(req())).catch((e) => e as ProviderError);
    expect((fatal as ProviderError).retryable).toBe(false);
  });
});
