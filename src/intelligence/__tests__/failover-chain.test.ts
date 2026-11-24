import { describe, it, expect, vi, afterEach } from "vitest";
import {
  buildFailoverChain,
  recordFailover,
} from "../failover-chain.js";
import { PRICES } from "../prices.js";
import { recordFailoverEvent, resetHealth } from "../health-monitor.js";

const touched: Array<{ provider: string; model: string }> = [];

function blacklist(model: string): void {
  const entry = PRICES.find((p) => p.model === model);
  if (!entry) throw new Error(`fixture model not in catalogue: ${model}`);
  touched.push({ provider: entry.provider, model });
  for (let i = 0; i < 3; i++) recordFailoverEvent(entry.provider, model);
}

afterEach(() => {
  for (const { provider, model } of touched.splice(0)) {
    resetHealth(provider, model);
  }
});

describe("buildFailoverChain", () => {
  const model = "claude-sonnet-4-6";

  it("starts with the user-selected model and never repeats one", () => {
    const chain = buildFailoverChain(model);
    expect(chain.tiers[0]).toEqual({ model, reason: "user-selected" });
    const ids = chain.tiers.map((t) => t.model);
    expect(new Set(ids).size).toBe(ids.length);
    expect(chain.exhausted).toBe(false);
  });

  it("honours maxTiers and reports exhaustion for a single tier", () => {
    for (const maxTiers of [1, 2, 3]) {
      const chain = buildFailoverChain(model, { maxTiers });
      expect(chain.tiers.length).toBeLessThanOrEqual(maxTiers);
      expect(chain.exhausted).toBe(chain.tiers.length <= 1);
    }
    expect(buildFailoverChain(model, { maxTiers: 1 })).toEqual({
      tiers: [{ model, reason: "user-selected" }],
      exhausted: true,
    });
  });

  it("adds same-family alternatives from other providers", () => {
    const primary = PRICES.find(
      (p) =>
        p.family &&
        PRICES.some((q) => q.family === p.family && q.provider !== p.provider)
    )!;
    expect(primary).toBeDefined();
    const chain = buildFailoverChain(primary.model, { maxTiers: 10 });
    const familyTiers = chain.tiers.filter((t) => t.reason.startsWith("same-family/"));
    expect(familyTiers.length).toBeGreaterThan(0);
    for (const tier of familyTiers) {
      const alt = PRICES.find((p) => p.model === tier.model);
      expect(alt?.family).toBe(primary.family);
      expect(alt?.provider).not.toBe(primary.provider);
    }
  });

  it("skips providers below the health threshold while keeping the primary", () => {
    const primary = PRICES.find((p) => p.model === model)!;
    const chain = buildFailoverChain(model, {
      maxTiers: 10,
      healthThreshold: 0.5,
      healthScores: Object.fromEntries(
        PRICES.map((p) => [p.provider, p.provider === primary.provider ? 1 : 0])
      ),
    });
    expect(chain.tiers[0].model).toBe(model);
    expect(
      chain.tiers.filter((t) => t.reason.startsWith("same-family/"))
    ).toEqual([]);
  });

  it("drops a model that has been failover-blacklisted", () => {
    const sample = PRICES.find(
      (p) => p.family && p.inputPerM + p.outputPerM > 0
    )!;
    blacklist(sample.model);
    const chain = buildFailoverChain(sample.model, { maxTiers: 10 });
    expect(chain.tiers.map((t) => t.model)).not.toContain(sample.model);
    expect(chain.tiers[0].reason).not.toBe("user-selected");
  });

  it("falls through to a free catalogue model for an unknown primary", () => {
    const free = PRICES.find((p) => p.inputPerM === 0 && p.outputPerM === 0);
    const chain = buildFailoverChain("totally-unknown-model", { maxTiers: 10 });
    expect(chain.tiers[0]).toEqual({
      model: "totally-unknown-model",
      reason: "user-selected",
    });
    if (free) {
      expect(chain.tiers.at(-1)).toEqual({
        model: free.model,
        reason: "free-fallback",
      });
    }
  });

  it("never auto-picks the demoted minimax and llama-maverick models", () => {
    const chain = buildFailoverChain("gpt-5.4", { maxTiers: 10 });
    const ids = chain.tiers.map((t) => t.model);
    expect(ids).not.toContain("minimaxai/minimax-m2.7");
    expect(ids).not.toContain("meta/llama-4-maverick-17b-128e-instruct");
  });
});

describe("recordFailover", () => {
  it("logs the event to the session logger with the model id", async () => {
    const append = vi.fn().mockResolvedValue(undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    recordFailover("claude-sonnet-4-6", { append });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0][0]).toMatchObject({
      type: "system",
      event: "failover",
      data: { model: "claude-sonnet-4-6" },
    });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("warns only once for an unknown model and survives a failing logger", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const append = vi.fn().mockRejectedValue(new Error("disk full"));
    recordFailover("unknown-model-xyz", { append });
    recordFailover("unknown-model-xyz", { append });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
