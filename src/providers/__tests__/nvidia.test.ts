import { afterEach, describe, expect, it, vi } from "vitest";
import { NvidiaProvider } from "../nvidia.js";
import { ProviderError } from "../iface.js";
import type { AgentEvent, StreamRequest } from "../../kernel/types.js";

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect(iterable: AsyncIterable<unknown>): Promise<void>;
async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]>;
async function collect(iterable: AsyncIterable<unknown>): Promise<AgentEvent[] | void> {
  const events: AgentEvent[] = [];
  for await (const _item of iterable) {
    events.push(_item as AgentEvent);
  }
  return events;
}

function eventResponse(payloads: string[]): Response {
  return sseResponse(payloads.map((payload) => `data: ${payload}\n\n`));
}

function request(overrides: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model: "moonshotai/kimi-k2.6",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("NvidiaProvider NIM request shaping", () => {
  it("forwards the canonical catalogue model id and disables default-on thinking in the actual body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    await collect(
      provider.stream({
        model: "moonshotai/kimi-k2.6",
        messages: [{ role: "user", content: "hello" }],
        thinking: "high",
      }),
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.model).toBe("moonshotai/kimi-k2.6");
    expect(body.chat_template_kwargs).toEqual({ thinking: false });
  });

  it("leaves opt-in thinking absent by default and enables it only when requested", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });
    const model = "qwen/qwen3-coder-480b-a35b-instruct";

    await collect(provider.stream({ model, messages: [{ role: "user", content: "hello" }] }));
    const defaultBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(defaultBody.chat_template_kwargs).toBeUndefined();

    await collect(
      provider.stream({ model, messages: [{ role: "user", content: "hello" }], thinking: "high" }),
    );
    const optedInBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(optedInBody.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  it("does not inject a thinking override for an always-on model", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    await collect(
      provider.stream({
        model: "moonshotai/kimi-k2-thinking",
        messages: [{ role: "user", content: "hello" }],
        thinking: "off",
      }),
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.model).toBe("moonshotai/kimi-k2-thinking");
    expect(body.chat_template_kwargs).toBeUndefined();
  });

  it("refuses a deprecated NIM id before making a request", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    expect(() =>
      provider.stream({
        model: "moonshotai/kimi-k2-instruct",
        messages: [{ role: "user", content: "hello" }],
      }),
    ).toThrow(ProviderError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("NvidiaProvider stream mapping", () => {
  it("maps text, reasoning, tool calls, usage, and stream completion to AgentEvents", async () => {
    const fetchMock = vi.fn().mockResolvedValue(eventResponse([
      JSON.stringify({ choices: [{ delta: { content: "hello " }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { reasoning_content: "check this" }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { content: "world" }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "read_file", arguments: '{"path":' } }] }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } } }),
      "[DONE]",
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    const events = await collect(provider.stream(request()));
    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "hello " },
      { type: "text_end" },
      { type: "thinking_start" },
      { type: "thinking_delta", delta: "check this" },
      { type: "thinking_end" },
      { type: "text_start" },
      { type: "text_delta", delta: "world" },
      { type: "text_end" },
      { type: "toolcall_start", id: "call-1", name: "read_file" },
      { type: "toolcall_delta", id: "call-1", deltaJson: '{"path":' },
      { type: "toolcall_delta", id: "call-1", deltaJson: '"a.ts"}' },
      { type: "toolcall_end", id: "call-1", input: { path: "a.ts" } },
      { type: "stop_reason", reason: "tool_use" },
      { type: "usage", inputTokens: 12, outputTokens: 4, cachedTokens: 3 },
    ]);
  });

  it("buffers partial tool JSON and degrades malformed arguments to the repair result", async () => {
    const fetchMock = vi.fn().mockResolvedValue(eventResponse([
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-partial", function: { name: "read_file", arguments: '{"pa' } }] }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "[DONE]",
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });
    const events = await collect(provider.stream(request()));

    expect(events).toEqual([
      { type: "toolcall_start", id: "call-partial", name: "read_file" },
      { type: "toolcall_delta", id: "call-partial", deltaJson: '{"pa' },
      { type: "toolcall_delta", id: "call-partial", deltaJson: 'th":"a.ts"}' },
      { type: "toolcall_end", id: "call-partial", input: { path: "a.ts" } },
      { type: "stop_reason", reason: "tool_use" },
    ]);

    fetchMock.mockResolvedValue(eventResponse([
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-bad", function: { name: "bad", arguments: "{not json" } }] }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "[DONE]",
    ]));
    const malformed = await collect(provider.stream(request()));
    expect(malformed.find((e) => e.type === "toolcall_end")).toEqual({
      type: "toolcall_end",
      id: "call-bad",
      input: { __dirgha_json_parse_failed: true, raw: "{not json" },
    });
  });

  it("skips malformed and unknown SSE payloads while mapping recognized events", async () => {
    const fetchMock = vi.fn().mockResolvedValue(eventResponse([
      "not json",
      JSON.stringify({ choices: [{ delta: { future_delta: "ignored" }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: { content: "still works" }, finish_reason: "stop" }] }),
      "[DONE]",
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    expect(await collect(provider.stream(request()))).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "still works" },
      { type: "text_end" },
      { type: "stop_reason", reason: "end_turn" },
    ]);
  });

  it("propagates HTTP errors with NVIDIA provider identity and status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("invalid key", { status: 401, statusText: "Unauthorized" }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    let caught: unknown;
    try {
      await collect(provider.stream(request()));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({ provider: "nvidia", status: 401, retryable: false });
    expect((caught as Error).message).toContain("invalid key");
  });
});
