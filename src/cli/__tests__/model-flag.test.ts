import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveModelFlag } from "../model-flag.js";

describe("resolveModelFlag", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps an exact model id", () => {
    expect(resolveModelFlag("claude-sonnet-4-6")).toEqual({
      model: "claude-sonnet-4-6",
    });
  });

  it("resolves aliases", () => {
    expect(resolveModelFlag("sonnet").model).toBe("claude-sonnet-4-6");
    expect(resolveModelFlag("kimi").model).toBe("moonshotai/kimi-k2.6");
    expect(resolveModelFlag("gemini-3.1").model).toBe("google/gemini-3.1-pro-preview");
  });

  it("expands a unique partial id to its canonical id", () => {
    const res = resolveModelFlag("sonnet-4");
    expect(res.error).toBeUndefined();
    expect(res.model).toBe("claude-sonnet-4-6");
    expect(res.expanded).toBe(true);
  });

  it("collapses duplicate ids across providers into one match", () => {
    const res = resolveModelFlag("kimi-k2-thinking");
    expect(res.error).toBeUndefined();
    expect(res.model).toBe("moonshotai/kimi-k2-thinking");
  });

  it("returns a clear error listing candidates when ambiguous", () => {
    const res = resolveModelFlag("claude");
    expect(res.error).toBeDefined();
    expect(res.error).toContain('Ambiguous model "claude"');
    expect(res.error).toContain("claude-sonnet-4-6");
    expect(res.error).toContain("claude-opus-4-7");
    expect(res.error).toContain("anthropic");
    expect(res.model).toBe("claude");
  });

  it("passes an unknown provider-qualified id through unchanged", () => {
    const res = resolveModelFlag("my-provider/custom-model-xyz");
    expect(res).toEqual({ model: "my-provider/custom-model-xyz" });
  });

  it("routes deepseek/<model> through OpenRouter when only an OpenRouter key is set", () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    expect(resolveModelFlag("deepseek/deepseek-v4-flash")).toEqual({
      model: "openrouter/deepseek/deepseek-v4-flash",
    });
  });

  it("keeps deepseek/<model> native when a DeepSeek key is set", () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-ds-test");
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    expect(resolveModelFlag("deepseek/deepseek-v4-flash")).toEqual({
      model: "deepseek/deepseek-v4-flash",
    });
  });

  it("splits a #variant suffix off the model id", () => {
    expect(resolveModelFlag("claude-sonnet-4-6#high")).toEqual({
      model: "claude-sonnet-4-6",
      variant: "high",
    });
  });

  it("resolves an alias with a variant suffix", () => {
    const res = resolveModelFlag("sonnet#low");
    expect(res.error).toBeUndefined();
    expect(res.model).toBe("claude-sonnet-4-6");
    expect(res.variant).toBe("low");
  });

  it("expands a unique partial id with a variant suffix", () => {
    const res = resolveModelFlag("sonnet-4#medium");
    expect(res.error).toBeUndefined();
    expect(res.model).toBe("claude-sonnet-4-6");
    expect(res.variant).toBe("medium");
  });

  it("rejects a variant the model does not accept", () => {
    const res = resolveModelFlag("claude-sonnet-4-6#turbo");
    expect(res.model).toBe("claude-sonnet-4-6");
    expect(res.error).toContain('Unknown variant "#turbo"');
    expect(res.error).toContain("Available: off, low, medium, high");
  });

  it("rejects a variant on a model with no reasoning variants", () => {
    const res = resolveModelFlag("gpt-5#high");
    expect(res.error).toContain("has no reasoning variants");
  });

  it("accepts a variant on an unknown custom model id", () => {
    expect(resolveModelFlag("my-provider/custom-model-xyz#high")).toEqual({
      model: "my-provider/custom-model-xyz",
      variant: "high",
    });
  });
});
