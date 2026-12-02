import { describe, expect, it } from "vitest";
import {
  NvidiaProvider,
  OpenAIProvider,
  OpenRouterProvider,
  ProviderRegistry,
  routeModel,
} from "../index.js";

describe("provider registry model routing", () => {
  const registry = () =>
    new ProviderRegistry({
      nvidia: { apiKey: "nvapi-test" },
      openai: { apiKey: "openai-test" },
      openrouter: { apiKey: "openrouter-test" },
    });

  it("resolves catalogue and native model ids to their provider classes", () => {
    const providers = registry();

    expect(providers.forModel("moonshotai/kimi-k2.6")).toBeInstanceOf(NvidiaProvider);
    expect(providers.forModel("gpt-4o")).toBeInstanceOf(OpenAIProvider);
  });

  it("routes an unmatched namespaced id to OpenRouter, but rejects an unmatched bare id", () => {
    const providers = registry();

    expect(routeModel("unlisted-vendor/unlisted-model")).toBe("openrouter");
    expect(providers.forModel("unlisted-vendor/unlisted-model")).toBeInstanceOf(OpenRouterProvider);
    expect(() => routeModel("unlisted-model")).toThrow(/No provider configured/);
    expect(() => providers.forModel("unlisted-model")).toThrow(/No provider configured/);
  });

  it("preserves the dispatcher's observed mixed case sensitivity", () => {
    expect(routeModel("gpt-4o")).toBe("openai");
    expect(() => routeModel("GPT-4o")).toThrow(/No provider configured/);

    // The native o-series regex is case-insensitive even though the gpt prefix is not.
    expect(routeModel("o3")).toBe("openai");
    expect(routeModel("O3")).toBe("openai");

    expect(routeModel("mistral/custom-model")).toBe("mistral");
    // An uppercase explicit prefix misses its rule and reaches the namespaced fallback.
    expect(routeModel("MISTRAL/custom-model")).toBe("openrouter");
  });
});
