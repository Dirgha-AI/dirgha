/**
 * Provider-aware default model resolution and the missing-key error hint.
 */

import { describe, expect, it } from "vitest";
import {
  BUILTIN_DEFAULT_MODEL,
  PROVIDER_DEFAULTS,
  authenticatedProviderEnvs,
  enrichProviderKeyError,
  resolveDefaultModel,
} from "../provider-defaults.js";
import { PRICES } from "../../intelligence/prices.js";
import { routeModel } from "../../providers/dispatch.js";

describe("resolveDefaultModel", () => {
  it("keeps the built-in default when no provider key is stored", () => {
    expect(resolveDefaultModel({})).toBe(BUILTIN_DEFAULT_MODEL);
    expect(resolveDefaultModel({ OPENROUTER_API_KEY: "   " })).toBe(
      BUILTIN_DEFAULT_MODEL,
    );
  });

  it("resolves a live OpenRouter model when only OPENROUTER_API_KEY is stored", () => {
    const model = resolveDefaultModel({ OPENROUTER_API_KEY: "sk-or-v1-test" });
    expect(model).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(routeModel(model)).toBe("openrouter");
  });

  it("keeps the built-in default when DEEPSEEK_API_KEY is stored", () => {
    expect(resolveDefaultModel({ DEEPSEEK_API_KEY: "sk-deepseek-test" })).toBe(
      BUILTIN_DEFAULT_MODEL,
    );
    expect(
      resolveDefaultModel({
        DEEPSEEK_API_KEY: "sk-deepseek-test",
        OPENROUTER_API_KEY: "sk-or-v1-test",
      }),
    ).toBe(BUILTIN_DEFAULT_MODEL);
  });

  it("resolves each provider's default from its own key", () => {
    expect(resolveDefaultModel({ ANTHROPIC_API_KEY: "sk-ant-test" })).toBe(
      "claude-sonnet-4-6",
    );
    expect(resolveDefaultModel({ OPENAI_API_KEY: "sk-proj-test" })).toBe(
      "gpt-4o-mini",
    );
    expect(resolveDefaultModel({ GEMINI_API_KEY: "AIza-test" })).toBe(
      "gemini-2.5-flash",
    );
    expect(resolveDefaultModel({ NVIDIA_API_KEY: "nvapi-test" })).toBe(
      "moonshotai/kimi-k2.6",
    );
    expect(resolveDefaultModel({ GROQ_API_KEY: "gsk_test" })).toBe(
      "groq/llama-3.3-70b-versatile",
    );
  });

  it("every provider default is an active catalogue entry routed to that provider", () => {
    const byModel = new Map(PRICES.map((p) => [p.model, p]));
    const providerByEnv: Record<string, string> = {
      NVIDIA_API_KEY: "nvidia",
      OPENROUTER_API_KEY: "openrouter",
      DEEPSEEK_API_KEY: "deepseek",
      ANTHROPIC_API_KEY: "anthropic",
      OPENAI_API_KEY: "openai",
      GEMINI_API_KEY: "gemini",
      FIREWORKS_API_KEY: "fireworks",
      GROQ_API_KEY: "groq",
      MISTRAL_API_KEY: "mistral",
      COHERE_API_KEY: "cohere",
      CEREBRAS_API_KEY: "cerebras",
      PERPLEXITY_API_KEY: "perplexity",
      XAI_API_KEY: "xai",
      ZAI_API_KEY: "zai",
    };
    for (const [envVar, model] of Object.entries(PROVIDER_DEFAULTS)) {
      if (envVar !== "FIREWORKS_API_KEY") {
        const row = byModel.get(model);
        expect(row, `${envVar} -> ${model} missing from PRICES`).toBeDefined();
        expect(row?.retired, `${envVar} -> ${model} is retired`).toBeFalsy();
        expect(row?.estimated, `${envVar} -> ${model} is estimated`).toBeFalsy();
      }
      expect(
        routeModel(model),
        `${envVar} -> ${model} must route to ${providerByEnv[envVar]}`,
      ).toBe(providerByEnv[envVar]);
    }
  });
});

describe("authenticatedProviderEnvs", () => {
  it("lists stored provider keys in priority order", () => {
    expect(
      authenticatedProviderEnvs({
        OPENROUTER_API_KEY: "sk-or-v1-test",
        DEEPSEEK_API_KEY: "sk-deepseek-test",
        ANTHROPIC_API_KEY: "sk-ant-test",
      }),
    ).toEqual([
      "DEEPSEEK_API_KEY",
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
    ]);
  });

  it("ignores empty values and unrelated env vars", () => {
    expect(
      authenticatedProviderEnvs({
        OPENROUTER_API_KEY: "  ",
        PATH: "/usr/bin",
      }),
    ).toEqual([]);
  });
});

describe("enrichProviderKeyError", () => {
  const missing =
    "DEEPSEEK_API_KEY is required. Set it via one of: (1) export DEEPSEEK_API_KEY=sk-... in your shell.";

  it("names the stored keys and a ready-to-run -m hint", () => {
    const out = enrichProviderKeyError(missing, {
      OPENROUTER_API_KEY: "sk-or-v1-test",
    });
    expect(out).toContain("DEEPSEEK_API_KEY is required");
    expect(out).toContain("Stored keys: OPENROUTER_API_KEY");
    expect(out).toContain("-m nvidia/nemotron-3.5-lightning:free");
  });

  it("leaves the message unchanged when no provider key is stored", () => {
    expect(enrichProviderKeyError(missing, {})).toBe(missing);
  });

  it("leaves non-key errors unchanged", () => {
    expect(
      enrichProviderKeyError("HTTP 404 Not Found", {
        OPENROUTER_API_KEY: "sk-or-v1-test",
      }),
    ).toBe("HTTP 404 Not Found");
  });

  it("asks for -m when the stored provider has no default model", () => {
    const out = enrichProviderKeyError(missing, {
      TOGETHER_API_KEY: "together-test",
    });
    expect(out).toContain("Stored keys: TOGETHER_API_KEY");
    expect(out).toContain("-m <model-id>");
  });
});
