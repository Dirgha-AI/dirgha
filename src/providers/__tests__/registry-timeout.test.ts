/**
 * Provider request-timeout configuration: a registry-level `timeoutMs`
 * (from `--provider-timeout-ms`, DIRGHA_PROVIDER_TIMEOUT_MS, or
 * `config.providerTimeoutMs`) applies to every provider whose own config does
 * not set a timeout, and OpenRouter's built-in default is 300 s rather than
 * the old 90 s.
 */

import { describe, expect, it } from "vitest";
import { OpenRouterProvider, ProviderRegistry } from "../index.js";

function timeoutOf(provider: unknown): number | undefined {
  return (provider as { timeoutMs?: number }).timeoutMs;
}

describe("provider request timeout", () => {
  it("OpenRouter defaults to 300 s", () => {
    const provider = new OpenRouterProvider({ apiKey: "sk-or-test" });
    expect(timeoutOf(provider)).toBe(300_000);
  });

  it("registry-level timeoutMs applies to providers without their own timeout", () => {
    const registry = new ProviderRegistry({
      timeoutMs: 240_000,
      openrouter: { apiKey: "sk-or-test" },
      openai: { apiKey: "sk-test-openai" },
    });
    expect(timeoutOf(registry.forModel("nvidia/nemotron-3.5-lightning:free"))).toBe(240_000);
    expect(timeoutOf(registry.forModel("gpt-4o"))).toBe(240_000);
  });

  it("a per-provider timeout wins over the registry-level default", () => {
    const registry = new ProviderRegistry({
      timeoutMs: 240_000,
      openrouter: { apiKey: "sk-or-test", timeoutMs: 45_000 },
    });
    expect(timeoutOf(registry.forModel("nvidia/nemotron-3.5-lightning:free"))).toBe(45_000);
  });

  it("without a registry-level timeout each provider keeps its own default", () => {
    const registry = new ProviderRegistry({
      openrouter: { apiKey: "sk-or-test" },
    });
    expect(timeoutOf(registry.forModel("nvidia/nemotron-3.5-lightning:free"))).toBe(300_000);
  });
});
