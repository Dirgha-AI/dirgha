import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AnthropicProvider,
  ClusterProvider,
  DeepSeekProvider,
  DirghaProvider,
  FireworksProvider,
  GeminiProvider,
  LlamaCppProvider,
  Machine1Provider,
  NvidiaProvider,
  OllamaProvider,
  OpenAIProvider,
  OpenRouterProvider,
  ProviderError,
  ProviderRegistry,
  VllmProvider,
} from "../index.js";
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
import { CUSTOM_PROVIDERS, CustomProvider } from "../custom-provider.js";
import { routeModel } from "../dispatch.js";

const originalCustomProviders = [...CUSTOM_PROVIDERS.entries()];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  CUSTOM_PROVIDERS.clear();
  for (const [id, provider] of originalCustomProviders) CUSTOM_PROVIDERS.set(id, provider);
});

describe("ProviderRegistry", () => {
  it("resolves native and catalogue model ids and caches providers", () => {
    const registry = new ProviderRegistry({
      nvidia: { apiKey: "nvapi-test" },
      openai: { apiKey: "sk-test-openai" },
    });

    const nvidia = registry.forModel("moonshotai/kimi-k2.6");
    expect(nvidia).toBeInstanceOf(NvidiaProvider);
    expect(registry.forModel("moonshotai/kimi-k2.6")).toBe(nvidia);
    expect(registry.forModel("gpt-4o")).toBeInstanceOf(OpenAIProvider);
  });

  it("routes unmatched namespaced ids to OpenRouter but refuses unmatched bare ids", () => {
    const registry = new ProviderRegistry({ openrouter: { apiKey: "sk-test-openrouter" } });

    expect(routeModel("unlisted-vendor/unlisted-model")).toBe("openrouter");
    expect(registry.forModel("unlisted-vendor/unlisted-model")).toBeInstanceOf(OpenRouterProvider);
    expect(() => routeModel("unlisted-bare-model")).toThrow(/No provider configured/);
    expect(() => registry.forModel("unlisted-bare-model")).toThrow(/No provider configured/);
  });

  it("preserves observed case-sensitive routing for gpt prefixes and namespaced providers", () => {
    expect(routeModel("gpt-4o")).toBe("openai");
    expect(() => routeModel("GPT-4o")).toThrow(/No provider configured/);
    expect(routeModel("o3")).toBe("openai");
    expect(routeModel("O3")).toBe("openai");
    expect(routeModel("mistral/custom-model")).toBe("mistral");
    expect(routeModel("MISTRAL/custom-model")).toBe("openrouter");
  });

  it("falls back to OpenRouter for deepseek/<model> when no DeepSeek key is configured", () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const registry = new ProviderRegistry({ openrouter: { apiKey: "sk-test-openrouter" } });
    expect(registry.forModel("deepseek/deepseek-v4-flash")).toBeInstanceOf(OpenRouterProvider);
    const native = new ProviderRegistry({ deepseek: { apiKey: "sk-test-deepseek" } });
    expect(native.forModel("deepseek/deepseek-v4-flash")).toBeInstanceOf(DeepSeekProvider);
  });

  it("checks custom provider prefixes before built-in routing", () => {
    const custom = new CustomProvider({ id: "private", label: "Private", baseUrl: "https://custom.example/v1" });
    CUSTOM_PROVIDERS.set("private", custom);
    const registry = new ProviderRegistry();

    expect(registry.forModel("private/arbitrary-model")).toBe(custom);
  });

  it("reconstructs cached providers after targeted and bulk invalidation", () => {
    const registry = new ProviderRegistry({ openai: { apiKey: "sk-test" } });
    const first = registry.forModel("gpt-4o");
    registry.invalidate("openai");
    const second = registry.forModel("gpt-4o");
    expect(second).not.toBe(first);

    registry.invalidateAll();
    expect(registry.forModel("gpt-4o")).not.toBe(second);
  });

  it("reconstructs an expired cache entry and wraps providers when rate limiting is configured", () => {
    vi.useFakeTimers();
    const registry = new ProviderRegistry({
      openai: { apiKey: "sk-test" },
      rateLimit: { rps: 1, burst: 1, maxWaitMs: 0 },
    });
    const first = registry.forModel("gpt-4o");
    expect(first).not.toBeInstanceOf(OpenAIProvider);

    vi.advanceTimersByTime(30 * 60 * 1000 + 1);
    const afterExpiry = registry.forModel("gpt-4o");
    expect(afterExpiry).not.toBe(first);
    expect(afterExpiry.id).toBe("openai");
  });

  it("constructs every remaining routed provider from registry config", () => {
    const keyed = { apiKey: "sk-test-registry" };
    const registry = new ProviderRegistry({
      anthropic: keyed,
      gemini: keyed,
      fireworks: keyed,
      deepseek: keyed,
      mistral: keyed,
      cohere: keyed,
      cerebras: keyed,
      together: keyed,
      perplexity: keyed,
      xai: keyed,
      groq: keyed,
      zai: keyed,
      ollama: keyed,
      llamacpp: keyed,
      vllm: keyed,
      machine1: keyed,
      cluster: keyed,
      dirgha: keyed,
    });

    const cases: Array<[string, abstract new (...args: never[]) => unknown, string]> = [
      ["claude-3-5-sonnet-20241022", AnthropicProvider, "anthropic"],
      ["gemini-2.0-flash", GeminiProvider, "gemini"],
      ["ollama/llama3.1", OllamaProvider, "ollama"],
      ["llamacpp/qwen2.5-coder", LlamaCppProvider, "llamacpp"],
      ["vllm/Qwen/Qwen3-8B", VllmProvider, "vllm"],
      ["fireworks/accounts/fireworks/models/llama-v3p1-8b-instruct", FireworksProvider, "fireworks"],
      ["deepseek/deepseek-chat", DeepSeekProvider, "deepseek"],
      ["mistral/mistral-large-latest", MistralProvider, "mistral"],
      ["cohere/command-a-03-2025", CohereProvider, "cohere"],
      ["cerebras/llama-3.3-70b", CerebrasProvider, "cerebras"],
      ["together/meta-llama/Llama-3.3-70B-Instruct-Turbo", TogetherProvider, "together"],
      ["perplexity/sonar-pro", PerplexityProvider, "perplexity"],
      ["xai/grok-3", XaiProvider, "xai"],
      ["groq/llama-3.3-70b-versatile", GroqProvider, "groq"],
      ["zai/glm-4.5", ZaiProvider, "zai"],
      ["machine1:latest", Machine1Provider, "machine1"],
      ["cluster/qwen3-32b", ClusterProvider, "cluster"],
      ["dirgha/some-model", DirghaProvider, "dirgha"],
    ];

    for (const [model, cls, id] of cases) {
      const provider = registry.forModel(model);
      expect(provider, model).toBeInstanceOf(cls);
      expect(provider.id, model).toBe(id);
    }
  });

  it("constructs keyless local providers from an empty config", () => {
    const registry = new ProviderRegistry();
    expect(registry.forModel("ollama/llama3.1")).toBeInstanceOf(OllamaProvider);
    expect(registry.forModel("llamacpp/qwen2.5-coder")).toBeInstanceOf(LlamaCppProvider);
    expect(registry.forModel("vllm/Qwen/Qwen3-8B")).toBeInstanceOf(VllmProvider);
    expect(registry.forModel("machine1")).toBeInstanceOf(Machine1Provider);
    expect(registry.forModel("local/qwen3-32b")).toBeInstanceOf(ClusterProvider);
    expect(registry.forModel("dirgha/some-model")).toBeInstanceOf(DirghaProvider);
  });

  it("surfaces the provider's own missing-key error when a keyed provider has no config or env key", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const registry = new ProviderRegistry();
    let thrown: unknown;
    try {
      registry.forModel("claude-3-5-sonnet-20241022");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ProviderError);
    expect((thrown as ProviderError).provider).toBe("anthropic");
    expect((thrown as ProviderError).message).toContain("ANTHROPIC_API_KEY is required");
  });
});
