import { describe, expect, it } from "vitest";
import { buildModelCatalogue, modelIdsForCompletion } from "../model-catalogue.js";
import { PRICES, listModelAliases } from "../prices.js";

describe("buildModelCatalogue", () => {
  it("deduplicates by model id and covers every priced model", () => {
    const catalogue = buildModelCatalogue();
    const ids = catalogue.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const price of PRICES) {
      expect(ids, `missing ${price.model}`).toContain(price.model);
    }
  });

  it("carries display labels from the provider catalogues", () => {
    const catalogue = buildModelCatalogue();
    const sonnet = catalogue.find((m) => m.id === "claude-sonnet-4-6");
    expect(sonnet?.label).toBe("Claude Sonnet 4.6");
    expect(sonnet?.provider).toBe("anthropic");
    expect(sonnet?.inputPerM).toBe(3);
    expect(sonnet?.outputPerM).toBe(15);
    expect(sonnet?.free).toBe(false);
  });

  it("marks free models and their prices", () => {
    const catalogue = buildModelCatalogue();
    const free = catalogue.filter((m) => m.free);
    expect(free.length).toBeGreaterThan(0);
    for (const m of free) {
      expect(m.inputPerM).toBe(0);
      expect(m.outputPerM).toBe(0);
    }
  });

  it("carries reasoning variants and surface metadata from the provider catalogue", () => {
    const catalogue = buildModelCatalogue();
    const sonnet = catalogue.find((m) => m.id === "claude-sonnet-4-6");
    expect(sonnet?.variants).toEqual(["off", "low", "medium", "high"]);
    expect(sonnet?.thinkingMode).toBe("opt-in");
    expect(sonnet?.tools).toBe(true);
    expect(sonnet?.vision).toBe(true);
    expect(sonnet?.maxOutputTokens).toBeGreaterThan(0);
    expect(sonnet?.family).toBe("claude");
    expect(sonnet?.cachedInputPerM).toBeGreaterThan(0);
  });

  it("gives a model with thinking disabled no reasoning variants", () => {
    const catalogue = buildModelCatalogue();
    expect(catalogue.find((m) => m.id === "gpt-5")?.variants).toEqual([]);
  });

  it("marks favourite models from the caller's list", () => {
    const catalogue = buildModelCatalogue({
      favorites: ["claude-sonnet-4-6"],
    });
    expect(catalogue.find((m) => m.id === "claude-sonnet-4-6")?.favorite).toBe(true);
    expect(catalogue.find((m) => m.id === "claude-opus-4-7")?.favorite).toBeUndefined();
  });

  it("marks the default and recently used models", () => {
    const catalogue = buildModelCatalogue({
      defaultModel: "claude-sonnet-4-6",
      recentModels: ["moonshotai/kimi-k2.6", "deepseek-ai/deepseek-v4-flash"],
    });
    expect(catalogue.find((m) => m.id === "claude-sonnet-4-6")?.default).toBe(true);
    expect(catalogue.find((m) => m.id === "moonshotai/kimi-k2.6")?.recent).toBe(true);
    expect(catalogue.find((m) => m.id === "deepseek-ai/deepseek-v4-flash")?.recent).toBe(true);
    expect(catalogue.find((m) => m.id === "claude-opus-4-7")?.default).toBeUndefined();
    expect(catalogue.find((m) => m.id === "claude-opus-4-7")?.recent).toBeUndefined();
  });
});

describe("modelIdsForCompletion", () => {
  it("includes every catalogue id and alias, sorted and unique", () => {
    const ids = modelIdsForCompletion();
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids]).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
    for (const m of buildModelCatalogue()) {
      expect(ids).toContain(m.id);
    }
    for (const alias of listModelAliases()) {
      expect(ids).toContain(alias.alias);
    }
  });
});

describe("custom model variants", () => {
  it("merges user-defined variants after the built-in ones", () => {
    const catalogue = buildModelCatalogue({
      customVariants: { "claude-sonnet-4-6": ["turbo", "Turbo", "1bad"] },
    });
    expect(catalogue.find((m) => m.id === "claude-sonnet-4-6")?.variants).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "turbo",
    ]);
  });

  it("adds custom variants to a model that has no built-in variants", () => {
    const catalogue = buildModelCatalogue({ customVariants: { "gpt-5": ["deep"] } });
    expect(catalogue.find((m) => m.id === "gpt-5")?.variants).toEqual(["deep"]);
  });

  it("accepts a provider/id key as well as the bare model id", () => {
    const catalogue = buildModelCatalogue({
      customVariants: { "anthropic/claude-opus-4-7": ["think-hard"] },
    });
    expect(catalogue.find((m) => m.id === "claude-opus-4-7")?.variants).toContain("think-hard");
  });
});
