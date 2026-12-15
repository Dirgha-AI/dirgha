import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type HealthModule = typeof import("../health.js");

let health: HealthModule;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-01-01T00:00:00.000Z"));
  vi.resetModules();
  health = await import("../health.js");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("provider health sliding window and score", () => {
  it("scores successful, failed, and rate-limited requests using the implemented weights", () => {
    health.recordRequest("openai", true, 0);
    expect(health.healthScore("openai")).toBeCloseTo(0.86);

    health.recordRequest("openai", false, 0);
    expect(health.healthScore("openai")).toBeCloseTo(0.685);

    health.recordRateLimit("openai");
    expect(health.healthScore("openai")).toBeCloseTo(0.585);
    health.recordRateLimit("openai");
    expect(health.healthScore("openai")).toBeCloseTo(0.535);
  });

  it("counts a record inside the five-minute window and prunes it at the boundary", async () => {
    health.recordRequest("openai", false, 0);
    expect(health.healthScore("openai")).toBeCloseTo(0.26);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
    expect(health.healthScore("openai")).toBeCloseTo(0.26);

    await vi.advanceTimersByTimeAsync(1);
    // At the exact boundary, compaction filters with entry.time > cutoff.
    expect(health.healthScore("openai")).toBeCloseTo(0.81);
  });

  it("keeps rate-limit hits while any record remains, then clears them when the window empties", async () => {
    health.recordRequest("openai", true, 0);
    health.recordRateLimit("openai");

    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    health.recordRequest("openai", true, 0);

    await vi.advanceTimersByTimeAsync(60 * 1000);
    // The first entry is pruned, but the newer entry keeps the provider window alive.
    expect(health.healthScore("openai")).toBeCloseTo(0.76);

    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    // Once the newer entry also expires, compaction deletes the window and rate-limit count.
    expect(health.healthScore("openai")).toBeCloseTo(0.81);
  });

  /**
   * The module comment used to claim "score decay: exponential with 5min
   * half-life". The code has never done that. rlScore is 0.5^hits - it halves once
   * per hit, not per unit of time - and the hit counter is not aged at all: it is
   * cleared only when the provider's request window is empty. This pins the real
   * shape so the comment cannot drift back to describing a decay that is not there.
   */
  it("halves the rate-limit term once per hit, not once per unit of time", async () => {
    health.recordRequest("openai", true, 0);
    const clean = health.healthScore("openai"); // rlScore = 1

    health.recordRateLimit("openai");
    const oneHit = health.healthScore("openai"); // rlScore = 0.5
    expect(clean - oneHit).toBeCloseTo(0.2 * 0.5); // the term carries weight 0.20

    health.recordRateLimit("openai");
    const twoHits = health.healthScore("openai"); // rlScore = 0.25
    expect(oneHit - twoHits).toBeCloseTo(0.2 * 0.25);

    // Four minutes on, with the request record still inside the window, the penalty
    // is exactly where it was. A 5-minute half-life would have recovered half of it.
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    expect(health.healthScore("openai")).toBeCloseTo(twoHits);
  });

  it("reports a named error when asked for the best provider with none", () => {
    // A guard worth keeping pinned: an empty candidate list is a programming
    // error, not an empty result.
    expect(() => health.bestProvider([])).toThrow(/at least one provider/);
  });

  it("returns the only candidate when there is just one", () => {
    expect(health.bestProvider(["gemini"])).toBe("gemini");
  });

  it("keeps the first candidate on a tie instead of drifting to a later equal score", () => {
    // gemini and fireworks share the same cost factor (1.0) and, with no
    // records, the same default-latency score.
    expect(health.healthScore("gemini")).toBeCloseTo(health.healthScore("fireworks"));
    expect(health.bestProvider(["gemini", "fireworks"])).toBe("gemini");
    expect(health.bestProvider(["fireworks", "gemini"])).toBe("fireworks");
  });

  it("picks the later candidate only when its score is strictly better", () => {
    health.recordRequest("anthropic", false, 0);
    expect(health.bestProvider(["anthropic", "ollama"])).toBe("ollama");
  });

  it("keeps the first candidate when a later one has degraded", () => {
    health.recordRequest("gemini", true, 0);
    health.recordRequest("fireworks", false, 0);
    health.recordRateLimit("fireworks");
    expect(health.bestProvider(["gemini", "fireworks"])).toBe("gemini");
  });

  it("resetHealth clears both the request window and the rate-limit count", () => {
    health.recordRequest("openai", true, 0);
    health.recordRequest("openai", false, 0);
    health.recordRateLimit("openai");
    const degraded = health.healthScore("openai");
    expect(degraded).toBeLessThan(0.86);

    health.resetHealth("openai");
    // Empty window: default latency term applies and the hit count is gone.
    expect(health.healthScore("openai")).toBeCloseTo(0.81);
    expect(health.healthScore("openai")).toBeGreaterThan(degraded);
  });

  it("resetHealth is a no-op for a provider with no recorded state", () => {
    expect(() => health.resetHealth("never-seen")).not.toThrow();
    expect(health.healthScore("never-seen")).toBeCloseTo(0.85);
  });
});
