import { afterEach, describe, expect, it, vi } from "vitest";
import { DeepSeekProvider, DEEPSEEK_MODELS, DEEPSEEK_MODEL_IDS } from "../deepseek.js";
import { DEEPSEEK_CATALOGUE, DEEPSEEK_DEFAULT, DEEPSEEK_ACTIVE } from "../deepseek-catalogue.js";
import { ProviderError } from "../iface.js";
import type { AgentEvent, StreamRequest, ToolDefinition } from "../../kernel/types.js";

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

const sse = (payload: string | Record<string, unknown>): string =>
  `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;

const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) => ({
  choices: [{ delta, finish_reason: finish, index: 0 }],
  ...(usage ? { usage } : {}),
});

async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of iterable) out.push(ev);
  return out;
}

async function run(
  provider: DeepSeekProvider,
  chunks: string[],
  req: StreamRequest,
): Promise<{ events: AgentEvent[]; url: string; init: RequestInit; body: Record<string, unknown> }> {
  const fetchMock = vi.fn().mockResolvedValue(sseResponse(chunks));
  vi.stubGlobal("fetch", fetchMock);
  const events = await collect(provider.stream(req));
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { events, url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> };
}

const baseReq: StreamRequest = { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] };
const stopChunks = [sse(chunk({ content: "ok" }, "stop")), sse("[DONE]")];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("DeepSeekProvider construction", () => {
  it("throws a helpful ProviderError when no key is configured or in the environment", () => {
    vi.stubEnv("DEEPSEEK_API_KEY", undefined);
    let thrown: unknown;
    try {
      new DeepSeekProvider({});
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ProviderError);
    const e = thrown as ProviderError;
    expect(e.provider).toBe("deepseek");
    expect(e.message).toContain("DEEPSEEK_API_KEY is required");
    expect(e.message).toContain("dirgha login --provider=deepseek");
  });

  it("falls back to DEEPSEEK_API_KEY from the environment and lets an explicit key win", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-env-key");
    const envFetch = vi.fn().mockResolvedValue(sseResponse(stopChunks));
    vi.stubGlobal("fetch", envFetch);
    await collect(new DeepSeekProvider({}).stream(baseReq));
    expect((envFetch.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer sk-env-key",
    });

    const explicitFetch = vi.fn().mockResolvedValue(sseResponse(stopChunks));
    vi.stubGlobal("fetch", explicitFetch);
    await collect(new DeepSeekProvider({ apiKey: "sk-explicit" }).stream(baseReq));
    expect((explicitFetch.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer sk-explicit",
    });
  });
});

describe("DeepSeekProvider capabilities", () => {
  const provider = new DeepSeekProvider({ apiKey: "sk-test" });

  it("always supports tools", () => {
    expect(provider.id).toBe("deepseek");
    expect(provider.supportsTools("deepseek-chat")).toBe(true);
    expect(provider.supportsTools("anything-else")).toBe(true);
  });

  it("reports thinking from the catalogue, through every recognised vendor prefix", () => {
    expect(provider.supportsThinking("deepseek-reasoner")).toBe(true); // always-on
    expect(provider.supportsThinking("deepseek-v4-pro")).toBe(true); // opt-in
    expect(provider.supportsThinking("deepseek-v4-flash")).toBe(true); // opt-in
    expect(provider.supportsThinking("deepseek-chat")).toBe(false); // none
    expect(provider.supportsThinking("deepseek-unknown-model")).toBe(false);
    expect(provider.supportsThinking("deepseek/deepseek-reasoner")).toBe(true);
    expect(provider.supportsThinking("deepseek-ai/deepseek-v4-pro")).toBe(true);
    expect(provider.supportsThinking("deepseek-native/deepseek-chat")).toBe(false);
    expect(provider.supportsThinking("deepseek/deepseek-chat")).toBe(false);
  });

  it("derives DEEPSEEK_MODELS and the catalogue default from the catalogue", () => {
    expect(DEEPSEEK_MODELS).toEqual(DEEPSEEK_CATALOGUE.map((m) => ({ id: m.id, label: m.label })));
    expect([...DEEPSEEK_MODEL_IDS]).toEqual(DEEPSEEK_CATALOGUE.map((m) => m.id));
    expect(DEEPSEEK_DEFAULT?.id).toBe("deepseek-v4-pro");
    expect(DEEPSEEK_ACTIVE).toEqual(DEEPSEEK_CATALOGUE.filter((m) => !m.deprecated));
  });
});

describe("DeepSeekProvider request shape", () => {
  const provider = new DeepSeekProvider({ apiKey: "sk-test", baseUrl: "https://api.deepseek.test/v1///" });

  it("posts to the configured base with trailing slashes stripped and the model prefix removed", async () => {
    const cases: Array<[string, string]> = [
      ["deepseek-chat", "deepseek-chat"],
      ["deepseek/deepseek-chat", "deepseek-chat"],
      ["deepseek-ai/deepseek-v4-pro", "deepseek-v4-pro"],
      ["deepseek-native/deepseek-reasoner", "deepseek-reasoner"],
    ];
    for (const [model, expected] of cases) {
      const sent = await run(provider, stopChunks, { ...baseReq, model });
      expect(sent.url).toBe("https://api.deepseek.test/v1/chat/completions");
      expect(sent.body.model).toBe(expected);
      expect(sent.init.headers).toMatchObject({ Authorization: "Bearer sk-test" });
    }
  });

  it("defaults to api.deepseek.com/v1 when no base URL is configured", async () => {
    const sent = await run(new DeepSeekProvider({ apiKey: "sk-test" }), stopChunks, baseReq);
    expect(sent.url).toBe("https://api.deepseek.com/v1/chat/completions");
  });

  it("honours DEEPSEEK_BASE_URL for self-hosted gateways; explicit config wins", async () => {
    vi.stubEnv("DEEPSEEK_BASE_URL", "http://127.0.0.1:9000/v1/");
    const envSent = await run(new DeepSeekProvider({ apiKey: "sk-test" }), stopChunks, baseReq);
    expect(envSent.url).toBe("http://127.0.0.1:9000/v1/chat/completions");

    const explicitSent = await run(
      new DeepSeekProvider({ apiKey: "sk-test", baseUrl: "https://gateway.example/v1" }),
      stopChunks,
      baseReq,
    );
    expect(explicitSent.url).toBe("https://gateway.example/v1/chat/completions");
  });

  it("forwards temperature, maxTokens and tools, and streams content plus usage", async () => {
    const tools: ToolDefinition[] = [
      {
        name: "read_file",
        description: "Read a file",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      },
    ];
    const sent = await run(
      provider,
      [
        sse(chunk({ content: "Hel" })),
        sse(chunk({ content: "lo" }, "stop", { prompt_tokens: 9, completion_tokens: 2 })),
        sse("[DONE]"),
      ],
      { ...baseReq, temperature: 0.3, maxTokens: 128, tools },
    );
    expect(sent.body).toMatchObject({ temperature: 0.3, max_tokens: 128, stream: true });
    expect(sent.body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ]);
    expect(sent.events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_delta", delta: "lo" },
      { type: "text_end" },
      { type: "stop_reason", reason: "end_turn" },
      { type: "usage", inputTokens: 9, outputTokens: 2, cachedTokens: 0 },
    ]);
  });

  it("surfaces reasoning_content as thinking events for a reasoner model, with thinking off and on", async () => {
    const chunks = [
      sse(chunk({ reasoning_content: "let me think" })),
      sse(chunk({ content: "answer" }, "stop")),
      sse("[DONE]"),
    ];
    for (const thinking of [undefined, "off", "high"] as const) {
      const sent = await run(provider, chunks, { ...baseReq, model: "deepseek-reasoner", thinking });
      expect(sent.events).toContainEqual({ type: "thinking_delta", delta: "let me think" });
      expect(sent.events).toContainEqual({ type: "text_delta", delta: "answer" });
    }
  });
});

describe("DeepSeekProvider error paths", () => {
  const provider = new DeepSeekProvider({ apiKey: "sk-test" });

  it("maps HTTP statuses to ProviderError with deepseek identity, retryable only for 429/5xx", async () => {
    const cases: Array<[number, boolean]> = [
      [400, false],
      [401, false],
      [429, true],
      [503, true],
    ];
    for (const [status, retryable] of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("insufficient balance", { status, statusText: "X" })),
      );
      const err = await collect(provider.stream(baseReq)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      const e = err as ProviderError;
      expect(e.provider).toBe("deepseek");
      expect(e.status).toBe(status);
      expect(e.retryable).toBe(retryable);
      expect(e.message).toContain("insufficient balance");
    }
  });

  it("wraps network failures in a retryable ProviderError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch failed")));
    const err = await collect(provider.stream(baseReq)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    const e = err as ProviderError;
    expect(e.provider).toBe("deepseek");
    expect(e.retryable).toBe(true);
    expect(e.message).toContain("Network error");
  });
});
