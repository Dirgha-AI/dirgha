import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";

const file = vi.hoisted(() => ({ readFileSync: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: file.readFileSync };
});
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => "C:\\custom-provider-test-home" };
});

import {
  CerebrasProvider,
  CohereProvider,
  GroqProvider,
  MistralProvider,
  PerplexityProvider,
  TogetherProvider,
  XaiProvider,
  ZaiProvider,
} from "../extra-providers.js";
import { CustomProvider, CUSTOM_PROVIDERS, loadCustomProviders } from "../custom-provider.js";
import { ProviderRegistry } from "../index.js";
import type { StreamRequest } from "../../kernel/types.js";
import { ProviderError } from "../iface.js";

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

const request = (model: string): StreamRequest => ({
  model,
  messages: [{ role: "user", content: "hello" }],
});

const originalCustomProviders = [...CUSTOM_PROVIDERS.entries()];

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.GLM_API_KEY;
  delete process.env.ZAI_API_KEY;
  delete process.env.CUSTOM_PRIVATE_API_KEY;
  delete process.env.CUSTOM_GHOST_API_KEY;
  delete process.env.CUSTOM_BASE_URL;
  delete process.env.CUSTOM_API_KEY;
  delete process.env.CUSTOM_MODEL;
  file.readFileSync.mockReset().mockImplementation(() => {
    throw new Error("file not present");
  });
  CUSTOM_PROVIDERS.clear();
  for (const [id, provider] of originalCustomProviders) CUSTOM_PROVIDERS.set(id, provider);
});

describe("additional OpenAI-compatible providers", () => {
  it("exports providers with their ids and catalogue-specific capability branches", () => {
    const providers = [
      new MistralProvider({ apiKey: "sk-test" }),
      new CohereProvider({ apiKey: "sk-test" }),
      new CerebrasProvider({ apiKey: "sk-test" }),
      new TogetherProvider({ apiKey: "sk-test" }),
      new PerplexityProvider({ apiKey: "sk-test" }),
      new XaiProvider({ apiKey: "sk-test" }),
      new GroqProvider({ apiKey: "sk-test" }),
      new ZaiProvider({ apiKey: "sk-test" }),
    ];
    expect(providers.map((provider) => provider.id)).toEqual([
      "mistral", "cohere", "cerebras", "together", "perplexity", "xai", "groq", "zai",
    ]);

    const perplexity = providers[4];
    expect(perplexity.supportsTools("sonar-pro")).toBe(true);
    expect(perplexity.supportsTools("sonar-reasoning-pro")).toBe(false);
    expect(perplexity.supportsTools("unknown-sonar-model")).toBe(true);
    expect(perplexity.supportsThinking("sonar-reasoning-pro")).toBe(true);
    expect(perplexity.supportsThinking("sonar-pro")).toBe(false);
    expect(providers[0].supportsThinking("mistral/magistral-medium-latest")).toBe(true);
    expect(providers[6].supportsThinking("groq/qwen-qwq-32b")).toBe(true);
  });

  it("strips provider prefixes where specified, preserves Together vendor slugs, and honors Z.AI key fallback", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);

    const mistral = new MistralProvider({ apiKey: "sk-test", baseUrl: "https://mistral.example/v1///" });
    await consume(mistral.stream(request("mistral/mistral-large-latest")));
    expect(fetchMock.mock.calls[0][0]).toBe("https://mistral.example/v1/chat/completions");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("mistral-large-latest");

    const together = new TogetherProvider({ apiKey: "sk-test" });
    await consume(together.stream(request("meta-llama/Llama-3.3-70B-Instruct-Turbo")));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).model).toBe("meta-llama/Llama-3.3-70B-Instruct-Turbo");

    process.env.GLM_API_KEY = "sk-test-glm-fallback";
    const zai = new ZaiProvider();
    await consume(zai.stream(request("glm/glm-4.5")));
    expect(fetchMock.mock.calls[2][1].headers.Authorization).toBe("Bearer sk-test-glm-fallback");
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).model).toBe("glm-4.5");
  });

  it("resolves thinking and tools per catalogue for the remaining extra providers", () => {
    const mistral = new MistralProvider({ apiKey: "sk-test" });
    expect(mistral.supportsThinking("mistral/mistral-large-latest")).toBe(false);
    expect(mistral.supportsThinking("mistral/no-such-model")).toBe(false);
    expect(mistral.supportsTools("mistral/mistral-large-latest")).toBe(true);
    expect(mistral.supportsTools("mistral/no-such-model")).toBe(true);

    const cohere = new CohereProvider({ apiKey: "sk-test" });
    expect(cohere.supportsThinking("cohere/command-a-03-2025")).toBe(false);
    expect(cohere.supportsThinking("cohere/no-such-model")).toBe(false);
    expect(cohere.supportsTools("cohere/command-a-03-2025")).toBe(true);
    expect(cohere.supportsTools("cohere/no-such-model")).toBe(true);

    const cerebras = new CerebrasProvider({ apiKey: "sk-test" });
    expect(cerebras.supportsThinking("cerebras/qwen-3-32b")).toBe(true);
    expect(cerebras.supportsThinking("cerebras/llama-3.3-70b")).toBe(false);
    expect(cerebras.supportsThinking("cerebras/no-such-model")).toBe(false);
    expect(cerebras.supportsTools("cerebras/qwen-3-32b")).toBe(true);
    expect(cerebras.supportsTools("cerebras/no-such-model")).toBe(true);

    const together = new TogetherProvider({ apiKey: "sk-test" });
    expect(together.supportsThinking("deepseek-ai/DeepSeek-R1")).toBe(true);
    expect(together.supportsThinking("meta-llama/Llama-3.3-70B-Instruct-Turbo")).toBe(false);
    expect(together.supportsThinking("no-such-model")).toBe(false);
    expect(together.supportsTools("deepseek-ai/DeepSeek-R1")).toBe(true);
    expect(together.supportsTools("no-such-model")).toBe(true);

    const perplexity = new PerplexityProvider({ apiKey: "sk-test" });
    expect(perplexity.supportsThinking("perplexity/sonar-reasoning-pro")).toBe(true);
    expect(perplexity.supportsThinking("perplexity/sonar-pro")).toBe(false);
    expect(perplexity.supportsTools("perplexity/sonar-pro")).toBe(true);
    expect(perplexity.supportsTools("perplexity/sonar-reasoning-pro")).toBe(false);

    const xai = new XaiProvider({ apiKey: "sk-test" });
    expect(xai.supportsThinking("xai/grok-3-mini")).toBe(true);
    expect(xai.supportsThinking("grok-3-mini")).toBe(true);
    expect(xai.supportsThinking("xai/grok-3")).toBe(false);
    expect(xai.supportsThinking("xai/no-such-model")).toBe(false);
    expect(xai.supportsTools("xai/grok-3")).toBe(true);
    expect(xai.supportsTools("xai/no-such-model")).toBe(true);

    const groq = new GroqProvider({ apiKey: "sk-test" });
    expect(groq.supportsThinking("groq/llama-3.3-70b-versatile")).toBe(false);
    expect(groq.supportsThinking("groq/no-such-model")).toBe(false);
    expect(groq.supportsTools("groq/llama-3.3-70b-versatile")).toBe(true);
    expect(groq.supportsTools("groq/no-such-model")).toBe(true);

    // Z.AI defines no capability callbacks, so the factory defaults apply.
    const zai = new ZaiProvider({ apiKey: "sk-test" });
    expect(zai.supportsTools("glm-4.5")).toBe(true);
    expect(zai.supportsThinking("glm-4.5")).toBe(false);
  });

  it("prefers ZAI_API_KEY over the GLM_API_KEY fallback and strips the z-ai/ prefix", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    process.env.ZAI_API_KEY = "sk-zai-primary";
    process.env.GLM_API_KEY = "sk-glm-secondary";

    await consume(new ZaiProvider().stream(request("z-ai/glm-4.5")));

    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-zai-primary");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("glm-4.5");
  });

  it("throws a ProviderError naming both env vars when Z.AI has no key at all", () => {
    delete process.env.ZAI_API_KEY;
    delete process.env.GLM_API_KEY;

    let thrown: unknown;
    try {
      new ZaiProvider();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ProviderError);
    expect((thrown as ProviderError).provider).toBe("zai");
    expect((thrown as ProviderError).message).toBe("ZAI_API_KEY or GLM_API_KEY is required");
  });
});

describe("custom OpenAI-compatible providers", () => {
  it("loads entries by id, with the last duplicate id replacing the earlier entry", () => {
    file.readFileSync.mockReturnValue(JSON.stringify([
      { id: "private", label: "First", baseUrl: "https://first.example/v1" },
      { id: "private", label: "Second", baseUrl: "https://second.example/v1" },
      { label: "Missing id", baseUrl: "https://ignored.example/v1" },
    ]));

    const loaded = loadCustomProviders();
    // Build the expectation with join() rather than a literal path. The mocked
    // home is a Windows-style string, so path.join appends with a backslash on
    // Windows and a forward slash on Linux. Hardcoding the Windows form made this
    // pass here and fail on the Linux server.
    expect(file.readFileSync).toHaveBeenCalledWith(
      join("C:\\custom-provider-test-home", ".dirgha", "providers.json"),
      { encoding: "utf-8" },
    );
    expect([...loaded.keys()]).toEqual(["private"]);
    expect(loaded.get("private")?.entry.label).toBe("Second");
  });

  it("silently returns an empty map for malformed JSON, non-array JSON, or malformed entries", () => {
    for (const raw of ["{not json", JSON.stringify({ id: "not-an-array" }), JSON.stringify([{ id: "valid", baseUrl: "https://ok.example" }, null])]) {
      file.readFileSync.mockReturnValue(raw);
      expect(loadCustomProviders()).toEqual(new Map());
    }
    file.readFileSync.mockImplementation(() => {
      throw new Error("missing providers file");
    });
    expect(loadCustomProviders()).toEqual(new Map());
  });

  it("looks up registered custom prefixes before built-in routing and leaves unknown ids unmatched", () => {
    const custom = new CustomProvider({ id: "private", label: "Private", baseUrl: "https://private.example/v1" });
    CUSTOM_PROVIDERS.set(custom.id, custom);
    const registry = new ProviderRegistry({ openrouter: { apiKey: "sk-test" } });

    expect(registry.forModel("private/model-a")).toBe(custom);
    expect(CUSTOM_PROVIDERS.get("unknown")).toBeUndefined();
    expect(() => registry.forModel("unknown-bare-model")).toThrow(/No provider configured/);
  });

  it("applies the registry timeout default to a custom provider that has none of its own", () => {
    const bare = new CustomProvider({ id: "private", label: "Private", baseUrl: "https://private.example/v1" });
    CUSTOM_PROVIDERS.set(bare.id, bare);
    const registry = new ProviderRegistry({ timeoutMs: 500 });

    const resolved = registry.forModel("private/model-a");
    expect(resolved).not.toBe(bare);
    expect(resolved).toBeInstanceOf(CustomProvider);
    expect((resolved as CustomProvider).entry.timeoutMs).toBe(500);

    const pinned = new CustomProvider({
      id: "pinned",
      label: "Pinned",
      baseUrl: "https://pinned.example/v1",
      timeoutMs: 2000,
    });
    CUSTOM_PROVIDERS.set(pinned.id, pinned);
    expect(registry.forModel("pinned/model-a")).toBe(pinned);
  });

  it("passes through custom-provider test doubles that are not CustomProvider instances", () => {
    const stub = { id: "stub" } as unknown as CustomProvider;
    CUSTOM_PROVIDERS.set("stub", stub);
    const registry = new ProviderRegistry({ timeoutMs: 500 });
    expect(registry.forModel("stub/model-a")).toBe(stub);
  });

  it("normalizes a custom base URL and strips its escaped id prefix before the request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new CustomProvider({
      id: "private.+",
      label: "Private",
      baseUrl: "https://custom.example/v1///",
      apiKey: "sk-test-custom",
      supportsTools: false,
      supportsThinking: true,
    });

    expect(provider.supportsTools("anything")).toBe(false);
    expect(provider.supportsThinking("anything")).toBe(true);
    await consume(provider.stream(request("private.+/model-a")));

    expect(fetchMock.mock.calls[0][0]).toBe("https://custom.example/v1/chat/completions");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-test-custom");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("model-a");
  });

  it("defaults to tools on and thinking off, and falls back to CUSTOM_<ID>_API_KEY", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    process.env.CUSTOM_PRIVATE_API_KEY = "sk-env-custom";
    const provider = new CustomProvider({
      id: "private",
      label: "Private",
      baseUrl: "https://private.example/v1/",
    });

    expect(provider.supportsTools("anything")).toBe(true);
    expect(provider.supportsThinking("anything")).toBe(false);

    await consume(
      provider.stream({
        ...request("private/model-a"),
        tools: [
          {
            name: "read_file",
            description: "Read a file",
            inputSchema: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
      }),
    );

    expect(fetchMock.mock.calls[0][0]).toBe("https://private.example/v1/chat/completions");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-env-custom");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.model).toBe("model-a");
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ]);
  });

  it("routes custom/<model> through the generic provider configured by CUSTOM_BASE_URL and CUSTOM_API_KEY", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    process.env.CUSTOM_BASE_URL = "https://step.example/step_plan/v1/";
    process.env.CUSTOM_API_KEY = "sk-custom-env";

    const registry = new ProviderRegistry();
    const provider = registry.forModel("custom/step-3.7-flash");
    expect(provider.id).toBe("custom");
    await consume(provider.stream(request("custom/step-3.7-flash")));

    expect(fetchMock.mock.calls[0][0]).toBe("https://step.example/step_plan/v1/chat/completions");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-custom-env");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("step-3.7-flash");
  });

  it("uses CUSTOM_MODEL when the model is the bare custom provider id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    process.env.CUSTOM_BASE_URL = "https://step.example/step_plan/v1";
    process.env.CUSTOM_MODEL = "step-5";

    const provider = new ProviderRegistry().forModel("custom");
    await consume(provider.stream(request("custom")));

    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("step-5");
  });

  it("refuses the custom provider without a base URL", () => {
    delete process.env.CUSTOM_BASE_URL;
    expect(() => new ProviderRegistry().forModel("custom/model-a")).toThrow(
      /CUSTOM_BASE_URL is required/,
    );
  });

  it("throws a ProviderError naming the model when neither custom/<model> nor CUSTOM_MODEL is given", async () => {
    const provider = new CustomProvider({
      id: "custom",
      label: "Custom",
      baseUrl: "https://step.example/v1",
    });
    await expect(consume(provider.stream(request("custom")))).rejects.toMatchObject({
      provider: "custom",
      message: expect.stringMatching(/CUSTOM_MODEL/),
    });
  });

  it("still posts when neither an entry key nor a CUSTOM_* env key exists", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    delete process.env.CUSTOM_GHOST_API_KEY;
    const provider = new CustomProvider({
      id: "ghost",
      label: "Ghost",
      baseUrl: "https://ghost.example/v1",
    });

    await consume(provider.stream(request("ghost/model-a")));

    expect(fetchMock.mock.calls[0][0]).toBe("https://ghost.example/v1/chat/completions");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("model-a");
  });
});
