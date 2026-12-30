import { describe, it, expect, vi, afterEach } from "vitest";
import { streamChatCompletions } from "../openai-compat.js";
import type { Message, ToolDefinition } from "../../kernel/types.js";

function sseResponse(payloads: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of payloads) controller.enqueue(encoder.encode(`data: ${p}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

async function run(chunks: unknown[], messages: Message[] = [], extra = {}) {
  const fetchMock = vi.fn().mockResolvedValue(
    sseResponse([...chunks.map((c) => JSON.stringify(c)), "[DONE]"])
  );
  vi.stubGlobal("fetch", fetchMock);
  const events: Array<Record<string, unknown>> = [];
  for await (const ev of streamChatCompletions({
    endpoint: "https://api.example/v1/chat/completions",
    apiKey: "sk-test",
    model: "test-model",
    providerName: "example",
    messages,
    ...extra,
  })) {
    events.push(ev as unknown as Record<string, unknown>);
  }
  return { events, init: fetchMock.mock.calls[0][1] as RequestInit };
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) => ({
  choices: [{ delta, finish_reason: finish, index: 0 }],
  ...(usage ? { usage } : {}),
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("streamChatCompletions request shape", () => {
  it("posts a streaming request with usage and no tool fields when tool-less", async () => {
    const { init } = await run([chunk({ content: "hi" }, "stop")]);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      model: "test-model",
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(body.tools).toBeUndefined();
    expect(init.headers.Authorization).toBe("Bearer sk-test");
  });

  it("maps assistant thinking, tool calls and tool results in order", async () => {
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "reasoning" },
          { type: "text", text: "running it" },
          { type: "tool_use", id: "t1", name: "fs_read", input: { path: "a.ts" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "t1", content: "contents" },
          { type: "text", text: "now summarise" },
        ],
      },
    ];
    const { init } = await run([chunk({ content: "ok" }, "stop")], messages);
    const body = JSON.parse(String(init.body));
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: "running it",
        tool_calls: [
          {
            id: "t1",
            type: "function",
            function: { name: "fs_read", arguments: '{"path":"a.ts"}' },
          },
        ],
        reasoning_content: "reasoning",
      },
      { role: "tool", tool_call_id: "t1", content: "contents" },
      { role: "user", content: "now summarise" },
    ]);
  });

  it("maps tools with sanitised descriptions and tool_choice", async () => {
    const tools: ToolDefinition[] = [
      {
        name: "fs_read",
        description: "read a file",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      },
    ];
    const { init } = await run([chunk({ content: "x" }, "stop")], [], {
      tools,
      sanitizeToolDescriptions: (d: string) => `S:${d}`,
      toolChoice: "required",
      temperature: 0.2,
      maxTokens: 99,
      extraBody: { top_p: 0.9 },
    });
    const body = JSON.parse(String(init.body));
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(99);
    expect(body.top_p).toBe(0.9);
    expect(body.tool_choice).toBe("required");
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "fs_read",
          description: "S:read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ]);
  });
});

describe("streamChatCompletions events", () => {
  it("streams text with start/delta/end", async () => {
    const { events } = await run([
      chunk({ content: "Hel" }),
      chunk({ content: "lo" }),
      chunk({}, "stop"),
    ]);
    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_delta", delta: "lo" },
      { type: "text_end" },
      { type: "stop_reason", reason: "end_turn" },
    ]);
  });

  it("emits reasoning_content and inline think blocks as thinking", async () => {
    const { events } = await run([
      chunk({ reasoning_content: "deep " }),
      chunk({ content: "visible" }),
      chunk({ content: "a " + "<thinking>" + "status" + "</thinking>" + " b", finish: "stop" }),
    ]);
    const types = events.map((e) => e.type);
    expect(types).toContain("thinking_start");
    expect(types).toContain("thinking_end");
    expect(events).toContainEqual({ type: "thinking_delta", delta: "deep " });
    expect(events).toContainEqual({ type: "text_delta", delta: "visible" });
    expect(events).toContainEqual({ type: "text_delta", delta: "a  b" });
  });

  it("assembles tool calls across chunks and parses the arguments", async () => {
    const { events } = await run([
      chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "fs_read", arguments: '{"pa' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] }),
      chunk({}, "tool_calls"),
    ]);
    expect(events).toEqual([
      { type: "toolcall_start", id: "call_1", name: "fs_read" },
      { type: "toolcall_delta", id: "call_1", deltaJson: '{"pa' },
      { type: "toolcall_delta", id: "call_1", deltaJson: 'th":"a.ts"}' },
      { type: "toolcall_end", id: "call_1", input: { path: "a.ts" } },
      { type: "stop_reason", reason: "tool_use" },
    ]);
  });

  it("synthesises an id when the provider omits one and repairs broken JSON", async () => {
    const { events } = await run([
      chunk({ tool_calls: [{ index: 0, function: { name: "fs_read", arguments: '{"path": ' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.ts"' } }] }),
      chunk({}, "stop"),
    ]);
    const start = events.find((e) => e.type === "toolcall_start")!;
    expect(String(start.id)).toMatch(/^tc-0-/);
    const end = events.find((e) => e.type === "toolcall_end")!;
    expect(end.input).toEqual({ path: "a.ts" });
  });

  it("closes text and thinking before a tool call begins", async () => {
    const { events } = await run([
      chunk({ reasoning_content: "think" }),
      chunk({ content: "text" }),
      chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "x", arguments: "{}" } }] }),
      chunk({}, "tool_calls"),
    ]);
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "text_start",
      "text_delta",
      "text_end",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "stop_reason",
    ]);
  });

  it("emits one merged usage event with cached tokens", async () => {
    const { events } = await run([
      chunk({ content: "x" }),
      chunk({}, "stop", {
        prompt_tokens: 12,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: 7 },
      }),
      chunk({}, "stop", { prompt_tokens: 99, completion_tokens: 99 }),
    ]);
    const usage = events.filter((e) => e.type === "usage");
    expect(usage).toEqual([
      { type: "usage", inputTokens: 99, outputTokens: 99, cachedTokens: 7 },
    ]);
  });

  it("keeps the final token counts when every chunk carries cumulative usage", async () => {
    const { events } = await run([
      chunk({ content: "" }, null, {
        prompt_tokens: 37,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 26 },
      }),
      chunk({ content: "hel" }, null, {
        prompt_tokens: 37,
        completion_tokens: 4,
        prompt_tokens_details: { cached_tokens: 0 },
      }),
      chunk({ content: "lo" }, null, {
        prompt_tokens: 37,
        completion_tokens: 9,
        prompt_tokens_details: { cached_tokens: 0 },
      }),
      chunk({ content: "" }, "stop", {
        prompt_tokens: 37,
        completion_tokens: 11,
        prompt_tokens_details: { cached_tokens: 0 },
      }),
    ]);
    const usage = events.filter((e) => e.type === "usage");
    expect(usage).toEqual([
      { type: "usage", inputTokens: 37, outputTokens: 11, cachedTokens: 26 },
    ]);
    expect(events.at(-1)).toEqual(usage[0]);
  });

  it("finalises an unterminated stream on [DONE]", async () => {
    const { events } = await run([chunk({ content: "tail" })]);
    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "tail" },
      { type: "text_end" },
    ]);
  });

  it("accumulates chunked tool_calls emitted after reasoning_content, even when the id arrives late", async () => {
    const { events } = await run([
      chunk({ reasoning_content: "I need to inspect the file first. " }),
      chunk({
        tool_calls: [
          { index: 0, function: { name: "fs_read", arguments: '{"pa' } },
        ],
      }),
      // The id arrives in a LATER chunk than the name/arguments. Previously
      // this created a second tool call and orphaned the first one.
      chunk({
        tool_calls: [
          { index: 0, id: "call_late", function: { arguments: 'th":"math.mjs"}' } },
        ],
      }),
      chunk({}, "tool_calls"),
    ]);

    const starts = events.filter((e) => e.type === "toolcall_start");
    expect(starts).toHaveLength(1);
    const emittedId = (starts[0] as { id: string }).id;
    expect(String(emittedId)).toMatch(/^tc-0-/);

    const deltas = events.filter((e) => e.type === "toolcall_delta");
    expect(deltas).toHaveLength(2);
    expect(deltas.every((d) => (d as { id: string }).id === emittedId)).toBe(true);
    expect(
      (events.find((e) => e.type === "toolcall_end") as { input: unknown }).input,
    ).toEqual({ path: "math.mjs" });

    const types = events.map((e) => e.type);
    expect(types.indexOf("thinking_start")).toBeLessThan(
      types.indexOf("toolcall_start"),
    );
    expect(types.filter((t) => t === "toolcall_start")).toHaveLength(1);
  });
});
