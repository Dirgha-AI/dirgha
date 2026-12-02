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
});
