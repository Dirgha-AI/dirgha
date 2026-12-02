import { afterEach, describe, expect, it, vi } from "vitest";
import { defineOpenAICompatProvider } from "../define-openai-compat.js";
import { ProviderError } from "../iface.js";
import type { StreamRequest } from "../iface.js";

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

async function consume(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of iterable) {
    // Consume the generator to make the mocked request.
  }
}

function request(overrides: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model: "acme/chat-model",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ACME_API_KEY;
  delete process.env.ACME_API_KEY_FALLBACK;
});

describe("defineOpenAICompatProvider", () => {
  it("creates a default provider with its id, base URL, bearer auth, and prefix stripping", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    process.env.ACME_API_KEY = "sk-test-env";

    const Provider = defineOpenAICompatProvider({
      id: "acme",
      defaultBaseUrl: "https://api.acme.example/v1",
      apiKeyEnv: "ACME_API_KEY",
      modelPrefixToStrip: /^acme\//,
    });
    const provider = new Provider();

    expect(provider.id).toBe("acme");
    expect(provider.supportsTools("any-model")).toBe(true);
    expect(provider.supportsThinking("any-model")).toBe(false);
    await consume(provider.stream(request()));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.acme.example/v1/chat/completions");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-test-env");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("chat-model");
  });

  it("prefers an explicit key and custom base URL, trims slashes, and honors option callbacks", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    process.env.ACME_API_KEY = "sk-test-env";
    const Provider = defineOpenAICompatProvider({
      id: "acme",
      defaultBaseUrl: "https://default.example/v1",
      apiKeyEnv: "ACME_API_KEY",
      defaultTimeoutMs: 12_000,
      modelPrefixToStrip: /^acme\//,
      supportsTools: (model) => model === "acme/tool-model",
      supportsThinking: (model) => model === "acme/reasoning-model",
      extraHeaders: { "X-Acme": "workspace" },
      extraBody: (model, thinking) => ({ route_model: model, thinking_enabled: thinking }),
      toolDescriptionCap: 10,
    });
    const provider = new Provider({
      apiKey: "sk-test-explicit",
      baseUrl: "https://proxy.example/v1///",
      timeoutMs: 2_500,
    });
    const tools = [{ name: "search", description: "description too long", inputSchema: { type: "object" } }];

    expect(provider.supportsTools("acme/tool-model")).toBe(true);
    expect(provider.supportsTools("acme/plain-model")).toBe(false);
    expect(provider.supportsThinking("acme/reasoning-model")).toBe(true);
    expect(provider.supportsThinking("acme/plain-model")).toBe(false);
    await consume(provider.stream(request({ model: "acme/reasoning-model", tools, temperature: 0.4, maxTokens: 77 })));

    expect(fetchMock.mock.calls[0][0]).toBe("https://proxy.example/v1/chat/completions");
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.Authorization).toBe("Bearer sk-test-explicit");
    expect(init.headers["X-Acme"]).toBe("workspace");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      model: "reasoning-model",
      temperature: 0.4,
      max_tokens: 77,
      route_model: "acme/reasoning-model",
      thinking_enabled: true,
    });
    // The thinking-model branch does not support tools, so tools are omitted.
    expect(body.tools).toBeUndefined();

    fetchMock.mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    await consume(provider.stream(request({ model: "acme/tool-model", tools })));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).tools[0].function.description).toBe("descrip...");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).thinking_enabled).toBe(false);
  });

  /**
   * ProviderConfig declares `extraHeaders` and the plumbing exists all the way
   * down - openai-compat forwards opts.extraHeaders into the request - but the
   * factory used to read only the spec's and silently drop the caller's, while
   * honouring apiKey, baseUrl and timeoutMs from that same object. A per-instance
   * header is how an integrator points a provider at a proxy or adds an org id.
   */
  it("merges the caller's extraHeaders with the spec's, with the caller winning a collision", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const Provider = defineOpenAICompatProvider({
      id: "acme",
      defaultBaseUrl: "https://default.example/v1",
      apiKeyEnv: "ACME_API_KEY",
      extraHeaders: { "X-Spec": "from-spec", "X-Both": "spec" },
    });

    const provider = new Provider({
      apiKey: "sk-test",
      extraHeaders: { "X-Instance": "from-caller", "X-Both": "caller" },
    });
    await consume(provider.stream(request({ model: "acme/model" })));

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers["X-Spec"]).toBe("from-spec");
    expect(headers["X-Instance"]).toBe("from-caller");
    // The instance is the more specific of the two, so it wins.
    expect(headers["X-Both"]).toBe("caller");
  });

  it("sends only the spec's headers when the caller passes none", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const Provider = defineOpenAICompatProvider({
      id: "acme",
      defaultBaseUrl: "https://default.example/v1",
      apiKeyEnv: "ACME_API_KEY",
      extraHeaders: { "X-Spec": "from-spec" },
    });

    await consume(new Provider({ apiKey: "sk-test" }).stream(request({ model: "acme/model" })));

    expect(fetchMock.mock.calls[0][1].headers["X-Spec"]).toBe("from-spec");
  });

  it("uses the fallback environment key when configured and reports both key names when missing", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const Provider = defineOpenAICompatProvider({
      id: "acme",
      defaultBaseUrl: "https://api.acme.example/v1",
      apiKeyEnv: "ACME_API_KEY",
      apiKeyEnvFallback: "ACME_API_KEY_FALLBACK",
    });

    process.env.ACME_API_KEY_FALLBACK = "sk-test-fallback";
    await consume(new Provider().stream(request({ model: "bare-model" })));
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-test-fallback");

    delete process.env.ACME_API_KEY_FALLBACK;
    let caught: unknown;
    try {
      new Provider();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as ProviderError).provider).toBe("acme");
    expect((caught as Error).message).toContain("ACME_API_KEY or ACME_API_KEY_FALLBACK");
  });
});
