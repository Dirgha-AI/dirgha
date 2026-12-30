import { describe, expect, it } from "vitest";
import {
  PROVIDER_CATALOGUES,
  PROVIDER_ENV,
  PROVIDER_ENV_FALLBACKS,
  isProviderConfigured,
} from "../catalogues.js";
import { defaultModel } from "../catalogue.js";

describe("PROVIDER_CATALOGUES", () => {
  it("aggregates every provider catalogue exactly once", () => {
    const providers = PROVIDER_CATALOGUES.map((entry) => entry.provider);
    expect(providers).toEqual([
      "anthropic",
      "openai",
      "gemini",
      "nvidia",
      "deepseek",
      "xai",
      "groq",
      "mistral",
      "cohere",
      "cerebras",
      "together",
      "perplexity",
    ]);
    expect(new Set(providers).size).toBe(providers.length);
  });

  it("gives every provider a non-empty catalogue with a resolvable default model", () => {
    for (const { provider, models } of PROVIDER_CATALOGUES) {
      expect(models.length, provider).toBeGreaterThan(0);
      const chosen = defaultModel(models);
      expect(chosen, provider).toBeDefined();
      expect(models).toContain(chosen);
      expect(new Set(models.map((m) => m.id)).size, `${provider} unique ids`).toBe(models.length);
    }
  });

  it("configures an environment variable for every catalogued provider", () => {
    for (const { provider } of PROVIDER_CATALOGUES) {
      expect(Object.prototype.hasOwnProperty.call(PROVIDER_ENV, provider), provider).toBe(true);
      expect(PROVIDER_ENV[provider], provider).toBeTruthy();
    }
  });

  it("keeps every fallback key attached to a known provider", () => {
    for (const [provider, names] of Object.entries(PROVIDER_ENV_FALLBACKS)) {
      expect(Object.prototype.hasOwnProperty.call(PROVIDER_ENV, provider), provider).toBe(true);
      expect(names.length, provider).toBeGreaterThan(0);
    }
  });
});

describe("isProviderConfigured", () => {
  it("rejects unknown providers instead of treating them as keyless", () => {
    expect(isProviderConfigured("not-a-provider", {})).toBe(false);
    expect(isProviderConfigured("not-a-provider", { OPENAI_API_KEY: "x" })).toBe(false);
  });

  it("treats a provider with an empty env mapping as keyless", () => {
    expect(PROVIDER_ENV.ollama).toBe("");
    expect(isProviderConfigured("ollama", {})).toBe(true);
    expect(PROVIDER_ENV.llamacpp).toBe("");
    expect(isProviderConfigured("llamacpp", {})).toBe(true);
  });

  it("is false when the provider's key is missing, empty or whitespace", () => {
    expect(isProviderConfigured("anthropic", {})).toBe(false);
    expect(isProviderConfigured("anthropic", { ANTHROPIC_API_KEY: "" })).toBe(false);
    expect(isProviderConfigured("anthropic", { ANTHROPIC_API_KEY: "   " })).toBe(false);
    expect(isProviderConfigured("anthropic", { OPENAI_API_KEY: "sk-test" })).toBe(false);
  });

  it("is true when the provider's key is set", () => {
    expect(isProviderConfigured("anthropic", { ANTHROPIC_API_KEY: "sk-ant-test" })).toBe(true);
    expect(isProviderConfigured("groq", { GROQ_API_KEY: " gsk-test " })).toBe(true);
  });

  it("accepts the fallback key for providers that have one", () => {
    expect(PROVIDER_ENV.zai).toBe("ZAI_API_KEY");
    expect(PROVIDER_ENV_FALLBACKS.zai).toContain("GLM_API_KEY");
    expect(isProviderConfigured("zai", { GLM_API_KEY: "glm-test" })).toBe(true);
    expect(isProviderConfigured("zai", { ZAI_API_KEY: "zai-test" })).toBe(true);
    expect(isProviderConfigured("zai", { GLM_API_KEY: "  " })).toBe(false);
  });

  it("reads process.env by default", () => {
    const previous = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      expect(isProviderConfigured("openai")).toBe(false);
      process.env.OPENAI_API_KEY = "sk-default-env";
      expect(isProviderConfigured("openai")).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });
});
