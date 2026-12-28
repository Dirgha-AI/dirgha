import { describe, expect, it } from "vitest";
import { estimateStepCost } from "../cost-ledger.js";
import { findPrice } from "../prices.js";

describe("prefixed model ids price against the entry they route to", () => {
  it("prices openrouter/deepseek/... as the OpenRouter deepseek entry", () => {
    const price = findPrice("openrouter", "openrouter/deepseek/deepseek-v4-flash");
    expect(price).toMatchObject({
      provider: "openrouter",
      model: "deepseek/deepseek-v4-flash",
    });
    const step = estimateStepCost("openrouter", "openrouter/deepseek/deepseek-v4-flash", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cachedTokens: 0,
    });
    expect(step.pricing).toBe("known");
    expect(step.costUsd).toBeCloseTo(0.42, 6);
  });

  it("prices deepseek/... as the native deepseek entry", () => {
    const price = findPrice("deepseek", "deepseek/deepseek-v4-flash");
    expect(price).toMatchObject({ provider: "deepseek", model: "deepseek-v4-flash" });
  });

  it("keeps exact matches and unknown ids unchanged", () => {
    expect(findPrice("openrouter", "deepseek/deepseek-v4-flash")).toBeDefined();
    expect(findPrice("openrouter", "no-such-vendor/no-such-model")).toBeUndefined();
  });
});
