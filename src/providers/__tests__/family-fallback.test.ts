import { describe, it, expect } from "vitest";
import { detectFamily, familyAlternatives } from "../family-fallback.js";

describe("detectFamily", () => {
  it.each([
    ["claude-sonnet-4-6", "claude"],
    ["anthropic/claude-haiku-4-5", "claude"],
    ["gpt-5.4", "gpt"],
    ["openai/gpt-5.4-mini", "gpt"],
    ["o3-mini", "gpt"],
    ["gemini-3.1-pro-preview", "gemini"],
    ["llama-3.3-70b-versatile", "llama"],
    ["meta-llama/llama-4-maverick", "llama"],
    ["deepseek-chat", "deepseek"],
    ["deepseek/deepseek-v3.2", "deepseek"],
    ["kimi-k2.6", "kimi"],
    ["moonshotai/kimi-k2-thinking", "kimi"],
    ["qwen/qwen3-coder", "qwen"],
    ["minimaxai/minimax-m2.7", "minimax"],
    ["inclusionai/ring-2.6-1t:free", "ring"],
    ["mistral-large-2", "mistral"],
  ])("maps %s to %s", (id, family) => {
    expect(detectFamily(id)).toBe(family);
  });

  it("returns null for unknown models and partial matches", () => {
    for (const id of ["grok-4", "some-random-model", "ring-2.6", ""]) {
      expect(detectFamily(id)).toBeNull();
    }
  });
});

describe("familyAlternatives", () => {
  it("returns the full alternate list for a known family", () => {
    expect(familyAlternatives("claude-sonnet-4-6")).toEqual([
      { provider: "openrouter", model: "anthropic/claude-sonnet-4-6" },
      { provider: "openrouter", model: "anthropic/claude-haiku-4-5" },
    ]);
    expect(familyAlternatives("llama-3.1-8b")).toHaveLength(3);
  });

  it("keeps same-provider entries and drops the excluded provider", () => {
    const deepseek = familyAlternatives("deepseek-chat");
    expect(deepseek).toContainEqual({ provider: "deepseek", model: "deepseek-chat" });
    expect(familyAlternatives("deepseek-chat", "deepseek")).not.toContainEqual(
      expect.objectContaining({ provider: "deepseek" })
    );
    expect(familyAlternatives("claude-sonnet-4-6", "openrouter")).toEqual([]);
  });

  it("returns an empty list for unknown families", () => {
    expect(familyAlternatives("grok-4")).toEqual([]);
  });
});
