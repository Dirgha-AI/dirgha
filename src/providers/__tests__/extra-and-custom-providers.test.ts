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
});
