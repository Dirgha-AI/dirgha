import { describe, expect, it } from "vitest";
import { resolveModelFlag } from "../model-flag.js";

describe("resolveModelFlag", () => {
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
});
