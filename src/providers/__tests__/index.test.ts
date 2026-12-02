import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NvidiaProvider,
  OpenAIProvider,
  OpenRouterProvider,
  ProviderRegistry,
} from "../index.js";
import { CUSTOM_PROVIDERS, CustomProvider } from "../custom-provider.js";
import { routeModel } from "../dispatch.js";

const originalCustomProviders = [...CUSTOM_PROVIDERS.entries()];

afterEach(() => {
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
});
