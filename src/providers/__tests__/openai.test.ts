import { describe, it, expect, vi, afterEach } from "vitest";
import { OpenAIProvider } from "../openai.js";
import { ProviderError } from "../iface.js";
import type {
  AgentEvent,
  ImageGenRequest,
  StreamRequest,
  ToolDefinition,
} from "../../kernel/types.js";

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

function sse(payload: string | Record<string, unknown>): string {
  const data = typeof payload === "string" ? payload : JSON.stringify(payload);
  return `data: ${data}\n\n`;
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) => ({
  choices: [{ delta, finish_reason: finish, index: 0 }],
  ...(usage ? { usage } : {}),
});

async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of iterable) out.push(ev);
  return out;
}

/** Run one stream against canned SSE chunks and return the request plus events. */
async function run(
  provider: OpenAIProvider,
  chunks: string[],
  req: StreamRequest,
): Promise<{
  events: AgentEvent[];
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}> {
  const fetchMock = vi.fn().mockResolvedValue(sseResponse(chunks));
  vi.stubGlobal("fetch", fetchMock);
  const events = await collect(provider.stream(req));
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { events, url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> };
}

const provider = new OpenAIProvider({ apiKey: "sk-test" });
const baseReq: StreamRequest = { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OpenAIProvider construction", () => {
  it("throws a helpful ProviderError when no key is configured or in the environment", () => {
    vi.stubEnv("OPENAI_API_KEY", undefined);
    let thrown: unknown;
    try {
      new OpenAIProvider({});
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ProviderError);
    const e = thrown as ProviderError;
    expect(e.provider).toBe("openai");
    expect(e.message).toContain("OPENAI_API_KEY is required");
    expect(e.message).toContain("dirgha login --provider=openai");
  });

  it("falls back to OPENAI_API_KEY from the environment", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-env-key");
    const envProvider = new OpenAIProvider({});
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([sse(chunk({}, "stop")), sse("[DONE]")]),
    );
    vi.stubGlobal("fetch", fetchMock);
    await collect(envProvider.stream(baseReq));
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.headers).toMatchObject({ Authorization: "Bearer sk-env-key" });
  });

  it("lets an explicit apiKey override the environment", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-env-key");
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([sse(chunk({}, "stop")), sse("[DONE]")]),
    );
    vi.stubGlobal("fetch", fetchMock);
    await collect(new OpenAIProvider({ apiKey: "sk-test" }).stream(baseReq));
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.headers).toMatchObject({ Authorization: "Bearer sk-test" });
  });
});

describe("OpenAIProvider request shape", () => {
  it("posts to /chat/completions with the openai/ prefix stripped, Bearer auth and SSE accept", async () => {
    const base = new OpenAIProvider({ apiKey: "sk-test", baseUrl: "https://api.openai.test/v1/" });
    const sent = await run(base, [sse(chunk({}, "stop")), sse("[DONE]")], {
      model: "openai/gpt-4o",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      temperature: 0.7,
      maxTokens: 256,
    });
    expect(sent.url).toBe("https://api.openai.test/v1/chat/completions");
    expect(sent.init.method).toBe("POST");
    expect(sent.init.headers).toEqual({
      Authorization: "Bearer sk-test",
      Accept: "text/event-stream",
      "Content-Type": "application/json",
    });
    expect(sent.body).toMatchObject({
      model: "gpt-4o",
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.7,
      max_tokens: 256,
    });
    expect(sent.body.tools).toBeUndefined();
  });

  it("keeps system messages inline in the message list (unlike Gemini)", async () => {
    const sent = await run(provider, [sse(chunk({}, "stop")), sse("[DONE]")], {
      model: "gpt-4o",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
    });
    expect(sent.body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ]);
  });

  it("sends OpenAI-Organization when configured", async () => {
    const org = new OpenAIProvider({ apiKey: "sk-test", organization: "org-123" });
    const sent = await run(org, [sse(chunk({}, "stop")), sse("[DONE]")], baseReq);
    expect(sent.init.headers).toMatchObject({ "OpenAI-Organization": "org-123" });
  });

  it("declares tools as OpenAI function tools when provided", async () => {
    const tools: ToolDefinition[] = [
      {
        name: "get_weather",
        description: "Get the weather",
        inputSchema: { type: "object", properties: { city: { type: "string" } } },
      },
    ];
    const sent = await run(provider, [sse(chunk({}, "stop")), sse("[DONE]")], {
      ...baseReq,
      tools,
    });
    expect(sent.body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get the weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ]);
  });
});

describe("OpenAIProvider SSE → AgentEvent mapping", () => {
  it("maps content deltas to text_start/delta/end and stops at [DONE]", async () => {
    const sent = await run(
      provider,
      [
        `${sse(chunk({ content: "Hel" }))}da`,
        `ta: ${JSON.stringify(chunk({ content: "lo" }, "stop"))}\r\n\r\n`,
        sse("[DONE]"),
      ],
      baseReq,
    );
    expect(sent.events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_delta", delta: "lo" },
      { type: "text_end" },
      { type: "stop_reason", reason: "end_turn" },
    ]);
  });

  it("buffers partial tool-call JSON across chunks and emits toolcall_end only at the finish", async () => {
    const sent = await run(
      provider,
      [
        sse(chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "get_weather", arguments: '{"ci' } }] })),
        sse(chunk({ tool_calls: [{ index: 0, function: { arguments: 'ty": "Paris"}' } }] })),
        sse(chunk({}, "tool_calls")),
        sse("[DONE]"),
      ],
      baseReq,
    );
    expect(sent.events).toEqual([
      { type: "toolcall_start", id: "call_1", name: "get_weather" },
      { type: "toolcall_delta", id: "call_1", deltaJson: '{"ci' },
      { type: "toolcall_delta", id: "call_1", deltaJson: 'ty": "Paris"}' },
      { type: "toolcall_end", id: "call_1", input: { city: "Paris" } },
      { type: "stop_reason", reason: "tool_use" },
    ]);
  });

  it("defaults tool input to {} when no argument fragments arrive", async () => {
    const sent = await run(
      provider,
      [
        sse(chunk({ tool_calls: [{ index: 0, id: "call_2", function: { name: "ping" } }] })),
        sse(chunk({}, "tool_calls")),
        sse("[DONE]"),
      ],
      baseReq,
    );
    expect(sent.events).toEqual([
      { type: "toolcall_start", id: "call_2", name: "ping" },
      { type: "toolcall_end", id: "call_2", input: {} },
      { type: "stop_reason", reason: "tool_use" },
    ]);
  });

  it("does not throw on unparseable tool-call JSON, flagging the raw payload instead", async () => {
    const sent = await run(
      provider,
      [
        sse(chunk({ tool_calls: [{ index: 0, id: "call_3", function: { name: "ping", arguments: "not-json" } }] })),
        sse(chunk({}, "stop")),
        sse("[DONE]"),
      ],
      baseReq,
    );
    expect(sent.events.find((e) => e.type === "toolcall_end")).toEqual({
      type: "toolcall_end",
      id: "call_3",
      input: { __dirgha_json_parse_failed: true, raw: "not-json" },
    });
  });

  it("reports merged usage once, with cached tokens", async () => {
    const sent = await run(
      provider,
      [
        sse(chunk({ content: "x" })),
        sse(chunk({}, "stop", { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 7 } })),
        sse(chunk({}, null, { prompt_tokens: 99, completion_tokens: 99 })),
        sse("[DONE]"),
      ],
      baseReq,
    );
    expect(sent.events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "x" },
      { type: "text_end" },
      { type: "stop_reason", reason: "end_turn" },
      { type: "usage", inputTokens: 99, outputTokens: 99, cachedTokens: 7 },
    ]);
  });

  it("ignores keepalives, malformed payloads and unknown events without crashing", async () => {
    const sent = await run(
      provider,
      [
        ": keepalive\n\n",
        "event: ping\n\n",
        sse("not-json"),
        sse({ unknown: true }),
        sse(chunk({ content: "ok" }, "stop")),
        sse("[DONE]"),
      ],
      baseReq,
    );
    expect(sent.events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "ok" },
      { type: "text_end" },
      { type: "stop_reason", reason: "end_turn" },
    ]);
  });
});

describe("OpenAIProvider error paths", () => {
  it("raises a ProviderError with the provider id and status, retryable only for 408/429/5xx", async () => {
    const cases: Array<[number, boolean]> = [
      [400, false],
      [401, false],
      [429, true],
      [503, true],
    ];
    for (const [status, retryable] of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("quota exceeded", { status, statusText: "X" })),
      );
      const err = await collect(provider.stream(baseReq)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      const e = err as ProviderError;
      expect(e.provider).toBe("openai");
      expect(e.status).toBe(status);
      expect(e.retryable).toBe(retryable);
      expect(e.message).toContain("quota exceeded");
    }
  });

  it("wraps network failures in a retryable ProviderError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch failed")));
    const err = await collect(provider.stream(baseReq)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    const e = err as ProviderError;
    expect(e.provider).toBe("openai");
    expect(e.retryable).toBe(true);
    expect(e.message).toContain("Network error");
  });
});

describe("OpenAIProvider.generateImage", () => {
  const imageProvider = new OpenAIProvider({
    apiKey: "sk-test",
    baseUrl: "https://api.openai.test/v1",
  });

  it("posts a b64_json request to /images/generations, mapping size and aliasing the model", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ b64_json: "QUJD" }] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await imageProvider.generateImage({
      prompt: "a cat",
      model: "dall-e",
      width: 1792,
      height: 1024,
    });

    expect(result).toEqual({ base64: "QUJD", mimeType: "image/png", model: "dall-e-3" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.openai.test/v1/images/generations");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: "Bearer sk-test",
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      model: "dall-e-3",
      prompt: "a cat",
      n: 1,
      size: "1792x1024",
      response_format: "b64_json",
    });
  });

  it("defaults to a square dall-e-3, maps tall prompts to portrait and keeps dall-e-2", async () => {
    const cases: Array<[ImageGenRequest, string, string]> = [
      [{ prompt: "x" }, "dall-e-3", "1024x1024"],
      [{ prompt: "y", width: 800, height: 1000 }, "dall-e-3", "1024x1792"],
      [{ prompt: "z", model: "dall-e-2" }, "dall-e-2", "1024x1024"],
    ];
    for (const [imageReq, model, size] of cases) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: [{ b64_json: "QQ==" }] }), { status: 200 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await imageProvider.generateImage(imageReq);
      expect(result.model).toBe(model);
      const body = JSON.parse(
        String((fetchMock.mock.calls[0][1] as RequestInit).body),
      ) as Record<string, unknown>;
      expect(body.size).toBe(size);
    }
  });

  it("throws a ProviderError when the response carries no b64_json payload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: [{ url: "https://img.example/x.png" }] }), {
          status: 200,
        }),
      ),
    );
    const err = await imageProvider.generateImage({ prompt: "a cat" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    const e = err as ProviderError;
    expect(e.provider).toBe("openai");
    expect(e.message).toContain("missing b64_json");
  });

  it("surfaces non-2xx image endpoints as a ProviderError with the status preserved", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("nope", { status: 401, statusText: "Unauthorized" })),
    );
    const err = await imageProvider.generateImage({ prompt: "a cat" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    const e = err as ProviderError;
    expect(e.provider).toBe("openai");
    expect(e.status).toBe(401);
    expect(e.retryable).toBe(false);
  });
});

describe("OpenAIProvider capabilities", () => {
  it("always supports tools; thinking follows the o1/o3/o4 prefixes", () => {
    expect(provider.supportsTools("gpt-4o")).toBe(true);
    expect(provider.supportsThinking("openai/o3")).toBe(true);
    expect(provider.supportsThinking("o3")).toBe(true);
    expect(provider.supportsThinking("openai/o4-mini")).toBe(true);
    expect(provider.supportsThinking("gpt-4o")).toBe(false);
    expect(provider.supportsThinking("openai/gpt-4o")).toBe(false);
  });
});
