import { describe, it, expect, vi, afterEach } from "vitest";
import { GeminiProvider } from "../gemini.js";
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

function sse(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function textPart(text: string): Record<string, unknown> {
  return { candidates: [{ content: { parts: [{ text }] } }] };
}

async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of iterable) out.push(ev);
  return out;
}

/** Run one stream against a canned "ok" SSE body and return the request sent. */
async function send(
  provider: GeminiProvider,
  req: StreamRequest,
): Promise<{ url: string; init: RequestInit; body: Record<string, unknown> }> {
  const fetchMock = vi.fn().mockResolvedValue(sseResponse([sse(textPart("ok"))]));
  vi.stubGlobal("fetch", fetchMock);
  await collect(provider.stream(req));
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> };
}

const provider = new GeminiProvider({ apiKey: "sk-test" });
const baseReq: StreamRequest = {
  model: "gemini-2.5-flash",
  messages: [{ role: "user", content: "hi" }],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("GeminiProvider construction", () => {
  it("throws a helpful ProviderError when no key is configured or in the environment", () => {
    vi.stubEnv("GEMINI_API_KEY", undefined);
    vi.stubEnv("GOOGLE_API_KEY", undefined);
    let thrown: unknown;
    try {
      new GeminiProvider({});
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ProviderError);
    const e = thrown as ProviderError;
    expect(e.provider).toBe("gemini");
    expect(e.message).toBe("GEMINI_API_KEY or GOOGLE_API_KEY is required");
  });

  it("falls back to the environment for the key, GEMINI_API_KEY before GOOGLE_API_KEY", async () => {
    vi.stubEnv("GEMINI_API_KEY", "gemini-env-key");
    vi.stubEnv("GOOGLE_API_KEY", "google-env-key");
    const fromGemini = await send(new GeminiProvider({}), {
      model: "gemini-2.5-flash",
      messages: [],
    });
    const header = (init: RequestInit) =>
      (init.headers as Record<string, string>)["x-goog-api-key"];
    expect(header(fromGemini.init)).toBe("gemini-env-key");
    expect(fromGemini.url).not.toContain("gemini-env-key");

    vi.stubEnv("GEMINI_API_KEY", undefined);
    const fromGoogle = await send(new GeminiProvider({}), {
      model: "gemini-2.5-flash",
      messages: [],
    });
    expect(header(fromGoogle.init)).toBe("google-env-key");
    expect(fromGoogle.url).not.toContain("google-env-key");
  });

  it("lets an explicit apiKey override the environment", async () => {
    vi.stubEnv("GEMINI_API_KEY", "gemini-env-key");
    const sent = await send(new GeminiProvider({ apiKey: "sk-test" }), {
      model: "gemini-2.5-flash",
      messages: [],
    });
    expect((sent.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("sk-test");
    expect(sent.url).not.toContain("sk-test");
    expect(sent.url).not.toContain("gemini-env-key");
  });
});

describe("GeminiProvider request shape", () => {
  it("targets streamGenerateContent with alt=sse, the key in the x-goog-api-key header and no Authorization header", async () => {
    const sent = await send(new GeminiProvider({ apiKey: "sk-test" }), baseReq);
    expect(sent.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
    expect(sent.init.method).toBe("POST");
    expect(sent.init.headers).toEqual({
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      "x-goog-api-key": "sk-test",
    });
    expect(sent.body).toEqual({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    });
  });

  it("strips google/ and gemini/ model prefixes and trailing slashes from baseUrl", async () => {
    const base = new GeminiProvider({
      apiKey: "sk-test",
      baseUrl: "https://gemini.example/v1beta//",
    });
    for (const modelId of ["google/gemini-2.5-flash", "gemini/gemini-2.5-flash", "gemini-2.5-flash"]) {
      const sent = await send(base, { ...baseReq, model: modelId });
      expect(sent.url).toBe(
        "https://gemini.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
      );
    }
  });

  it("lifts system messages into systemInstruction and keeps them out of contents", async () => {
    const sent = await send(provider, {
      model: "gemini-2.5-flash",
      messages: [
        { role: "system", content: [{ type: "text", text: "Be " }, { type: "text", text: "terse." }] },
        { role: "user", content: "hi" },
      ],
    });
    expect(sent.body.systemInstruction).toEqual({ parts: [{ text: "Be terse." }] });
    expect(sent.body.contents).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);
  });

  it("maps tool_use and tool_result to functionCall/functionResponse, resolving the tool name", async () => {
    const sent = await send(provider, {
      model: "gemini-2.5-flash",
      messages: [
        { role: "user", content: "weather?" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "get_weather", input: { city: "Paris" } }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "t1", content: "sunny" },
            { type: "text", text: "summarise" },
          ],
        },
      ],
    });
    expect(sent.body.contents).toEqual([
      { role: "user", parts: [{ text: "weather?" }] },
      { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Paris" } } }] },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "get_weather", response: { result: "sunny" } } },
          { text: "summarise" },
        ],
      },
    ]);
  });

  it("declares tools as functionDeclarations and maps temperature/maxTokens into generationConfig", async () => {
    const tools: ToolDefinition[] = [
      {
        name: "get_weather",
        description: "Get the weather",
        inputSchema: { type: "object", properties: { city: { type: "string" } } },
      },
    ];
    const sent = await send(provider, {
      ...baseReq,
      tools,
      temperature: 0.4,
      maxTokens: 128,
    });
    expect(sent.body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "get_weather",
            description: "Get the weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        ],
      },
    ]);
    expect(sent.body.generationConfig).toEqual({ temperature: 0.4, maxOutputTokens: 128 });
  });

  it("injects the catalogue thinkingConfig only for thinking-capable models when thinking is requested", async () => {
    const cases: Array<[string, StreamRequest["thinking"], Record<string, unknown> | undefined]> = [
      ["gemini-2.5-pro", "high", { thinkingConfig: { thinkingBudget: 8192 } }],
      ["gemini-2.5-pro", undefined, undefined],
      ["gemini-2.5-flash", "low", { thinkingConfig: { thinkingBudget: 8192 } }],
      ["gemini-2.5-flash", "off", undefined],
      ["gemini-2.5-flash-lite", "high", undefined],
    ];
    for (const [model, thinking, expected] of cases) {
      const sent = await send(provider, {
        model,
        thinking,
        messages: [{ role: "user", content: "hi" }],
      });
      if (expected === undefined) {
        expect(sent.body.generationConfig).toBeUndefined();
      } else {
        expect(sent.body.generationConfig).toEqual(expected);
      }
    }
  });
});

describe("GeminiProvider SSE → AgentEvent mapping", () => {
  it("emits text_start, one text_delta per part, then text_end, reassembling split lines", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          `${sse(textPart("Hel"))}da`,
          `ta: ${JSON.stringify(textPart("lo"))}\r\n\r\n`,
        ]),
      ),
    );
    const events = await collect(provider.stream(baseReq));
    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_delta", delta: "lo" },
      { type: "text_end" },
    ]);
  });

  it("closes open text before a functionCall and numbers tool calls across the stream", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          sse({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "Let me check " },
                    { functionCall: { name: "get_weather", args: { city: "Paris" } } },
                  ],
                },
              },
            ],
          }),
          sse({
            candidates: [{ content: { parts: [{ functionCall: { name: "lookup" } }] } }],
          }),
        ]),
      ),
    );
    const events = await collect(provider.stream(baseReq));
    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Let me check " },
      { type: "text_end" },
      { type: "toolcall_start", id: "fc-0", name: "get_weather" },
      { type: "toolcall_end", id: "fc-0", input: { city: "Paris" } },
      { type: "toolcall_start", id: "fc-1", name: "lookup" },
      { type: "toolcall_end", id: "fc-1", input: {} },
    ]);
  });

  it("reports usageMetadata as a usage event with cached tokens", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          sse({
            candidates: [{ content: { parts: [{ text: "ok" }] } }],
            usageMetadata: {
              promptTokenCount: 12,
              candidatesTokenCount: 3,
              cachedContentTokenCount: 5,
            },
          }),
        ]),
      ),
    );
    const events = await collect(provider.stream(baseReq));
    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "ok" },
      { type: "usage", inputTokens: 12, outputTokens: 3, cachedTokens: 5 },
      { type: "text_end" },
    ]);
  });

  it("ignores keepalives, malformed JSON, empty candidate lists and unknown parts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          ": keepalive\n\n",
          "event: ping\n\n",
          "data: not-json\n\n",
          "data:   \n\n",
          sse({ candidates: [] }),
          sse({ candidates: [{ content: { parts: [{ fileData: { uri: "ignored" } }] } }] }),
          sse(textPart("still here")),
        ]),
      ),
    );
    const events = await collect(provider.stream(baseReq));
    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "still here" },
      { type: "text_end" },
    ]);
  });
});

describe("GeminiProvider error paths", () => {
  it("raises a ProviderError with the provider id and status, retryable only for 429/5xx", async () => {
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
      expect(e.provider).toBe("gemini");
      expect(e.status).toBe(status);
      expect(e.retryable).toBe(retryable);
      expect(e.message).toContain(`HTTP ${status}`);
      expect(e.message).toContain("quota exceeded");
    }
  });

  it("wraps network failures in a retryable ProviderError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch failed")));
    const err = await collect(provider.stream(baseReq)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    const e = err as ProviderError;
    expect(e.provider).toBe("gemini");
    expect(e.retryable).toBe(true);
    expect(e.message).toContain("Network error: fetch failed");
  });

  it("never puts the API key into a network error message", async () => {
    const key = ["AIza", "SySyntheticKeyForTests", "-0123456789"].join("");
    const providerWithKey = new GeminiProvider({ apiKey: key });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch failed")));
    const err = await collect(providerWithKey.stream(baseReq)).catch((e: unknown) => e);
    const message = (err as ProviderError).message;
    expect(message).toContain("check your internet connection");
    expect(message).not.toContain(key);
    expect(message).not.toContain("key=");
    expect(message).toContain(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
  });

  it("throws 'Empty response body' when the response has no stream", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
    const err = await collect(provider.stream(baseReq)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    const e = err as ProviderError;
    expect(e.provider).toBe("gemini");
    expect(e.message).toBe("Empty response body");
  });
});

describe("GeminiProvider capabilities", () => {
  it("always supports tools and mirrors the catalogue for thinking", () => {
    expect(provider.supportsTools("gemini-2.5-flash")).toBe(true);
    expect(provider.supportsThinking("gemini/gemini-2.5-pro")).toBe(true);
    expect(provider.supportsThinking("google/gemini-2.5-flash")).toBe(true);
    expect(provider.supportsThinking("gemini-2.5-flash-lite")).toBe(false);
    expect(provider.supportsThinking("gemini-2.0-flash")).toBe(false);
  });
});

describe("GeminiProvider stream robustness", () => {
  /**
   * The read loop processes only \n-terminated lines. This adapter used to break
   * out of the loop the moment the reader reported done, so a final event that
   * arrived without a trailing newline was silently dropped - and that event is
   * usually the usage chunk, which means the loss showed up as a wrong token
   * count rather than an error. streamSSE (http.ts) has always had the flush.
   */
  it("delivers a final event that arrives without a trailing newline", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        sse(textPart("hi")),
        `data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } })}`,
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const events = await collect(provider.stream(baseReq));

    expect(events).toContainEqual({
      type: "usage",
      inputTokens: 5,
      outputTokens: 2,
      cachedTokens: 0,
    });
    expect(events.at(-1)).toEqual({ type: "text_end" });
  });

  /**
   * This used to assign systemInstruction on every system message, so only the
   * last survived and the earlier prompts were dropped with no error anywhere.
   * anthropic.ts joins multiple system messages with a blank line, and the two
   * adapters must not disagree about the same input.
   */
  it("emits usage at most once, even if the provider reports it on several chunks", async () => {
    // Gemini reports usageMetadata on the final chunk today, but nothing in the
    // protocol promises it appears only once. Without the guard a mid-stream report
    // would be summed twice - the same hazard openai-compat.ts already guards with
    // usageEmitted.
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        sse({
          candidates: [{ content: { parts: [{ text: "hi" }] } }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
        }),
        sse({ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } }),
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const events = await collect(provider.stream(baseReq));
    const usage = events.filter((e) => e.type === "usage");

    expect(usage).toHaveLength(1);
    expect(usage[0]).toEqual({ type: "usage", inputTokens: 5, outputTokens: 2, cachedTokens: 0 });
  });

  /**
   * This used to assign systemInstruction on every system message, so only the
   * last survived and the earlier prompts were dropped with no error anywhere.
   * anthropic.ts joins multiple system messages with a blank line, and the two
   * adapters must not disagree about the same input.
   */
  it("concatenates multiple system messages instead of keeping only the last", async () => {
    const { body } = await send(provider, {
      ...baseReq,
      messages: [
        { role: "system", content: "Be terse." },
        { role: "system", content: "And correct." },
        { role: "user", content: "hi" },
      ],
    });

    expect(body.systemInstruction).toEqual({ parts: [{ text: "Be terse.\n\nAnd correct." }] });
    expect(body.contents).toHaveLength(1);
  });

  /**
   * T-264. The bespoke read loop had no stall detector, so a coordinator that
   * accepted the connection and then sent nothing hung the stream until the
   * total timeout. Routing through streamSSE inherits its no-bytes-in-N-ms
   * detector. Surfaces overlap with http.test.ts, but this pins that the Gemini
   * adapter is actually wired to it.
   */
  it("fails a wedged stream with a stall error instead of hanging", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse(textPart("hi"))));
        // Never enqueue again and never close: the reader stalls after the first
        // chunk, exactly like a hung upstream.
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const stalling = new GeminiProvider({ apiKey: "sk-test", stallTimeoutMs: 10 });
    await expect(collect(stalling.stream(baseReq))).rejects.toThrow(/Stream stalled/);
  });
});
