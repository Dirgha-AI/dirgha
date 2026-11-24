import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  parseRateLimitHeaders,
  getOrCreateBucket,
  bucketSnapshot,
  withRateLimit,
  recordProvider429,
  recordProviderSuccess,
  isCircuitOpen,
  recordTokensUsed,
  tokensUsedInWindow,
  _resetAllBuckets,
  _resetCircuitBreakers,
  _resetTpmWindows,
} from "../rate-limiter.js";
import { ProviderError, type Provider } from "../iface.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  vi.spyOn(Math, "random").mockReturnValue(0);
  _resetAllBuckets();
  _resetCircuitBreakers();
  _resetTpmWindows();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("parseRateLimitHeaders", () => {
  it("reads every documented alias and converts seconds to milliseconds", () => {
    expect(
      parseRateLimitHeaders({
        "x-ratelimit-remaining-requests": "10",
        "x-ratelimit-reset-requests": "7",
        "retry-after": "3",
      })
    ).toEqual({ remaining: 10, resetAt: 7000, retryAfterMs: 3000 });
    expect(parseRateLimitHeaders({ "x-ratelimit-remaining-tokens": "5" })).toEqual({
      remaining: 5,
    });
    expect(parseRateLimitHeaders({ "x-ratelimit-reset-epoch": "2" })).toEqual({
      resetAt: 2000,
    });
  });

  it("ignores absent and non-numeric values", () => {
    expect(parseRateLimitHeaders({})).toEqual({});
    expect(
      parseRateLimitHeaders({
        "x-ratelimit-remaining": "n/a",
        "x-ratelimit-reset": "",
        "retry-after": "soon",
      })
    ).toEqual({});
  });
});

describe("token bucket", () => {
  it("allows a burst then refills at the configured rate", async () => {
    const opts = { rps: 1, burst: 1 };
    await getOrCreateBucket("p", opts).take(0);
    expect(bucketSnapshot("p", opts).tokens).toBeLessThan(1);
    vi.advanceTimersByTime(1000);
    expect(bucketSnapshot("p", opts).tokens).toBeGreaterThanOrEqual(1);
  });

  it("throws a retryable 429 ProviderError when no token is available", async () => {
    const opts = { rps: 1, burst: 1 };
    await getOrCreateBucket("p", opts).take(0);
    const err = await getOrCreateBucket("p", opts)
      .take(0)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(429);
    expect((err as ProviderError).retryable).toBe(true);
  });

  it("keeps buckets per provider id", async () => {
    const opts = { rps: 1, burst: 1 };
    await getOrCreateBucket("a", opts).take(0);
    await expect(getOrCreateBucket("b", opts).take(0)).resolves.toBeUndefined();
  });

  it("withRateLimit defers to the wrapped provider", async () => {
    const inner: Provider = {
      id: "wrapped",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream() {
        yield { type: "text", text: "hi" } as never;
      },
    };
    const limited = withRateLimit(inner, { rps: 100, burst: 10 });
    expect(limited.id).toBe("wrapped");
    expect(limited.supportsTools("m")).toBe(true);
    const events: unknown[] = [];
    for await (const e of limited.stream({} as never)) events.push(e);
    expect(events).toEqual([{ type: "text", text: "hi" }]);
  });
});

describe("circuit breaker", () => {
  it("opens only after five consecutive 429s", () => {
    for (let i = 0; i < 4; i++) recordProvider429("p");
    expect(isCircuitOpen("p")).toEqual({ open: false, waitMs: 0 });
    recordProvider429("p");
    const state = isCircuitOpen("p");
    expect(state.open).toBe(true);
    expect(state.waitMs).toBe(60_000);
  });

  it("honours a longer Retry-After and caps at five minutes", () => {
    for (let i = 0; i < 5; i++) recordProvider429("p", 120_000);
    expect(isCircuitOpen("p").waitMs).toBe(120_000);
    vi.advanceTimersByTime(120_000);
    expect(isCircuitOpen("p").open).toBe(false);
    for (let i = 0; i < 5; i++) recordProvider429("p", 999_999_999);
    expect(isCircuitOpen("p").waitMs).toBe(300_000);
  });

  it("doubles the cooldown on the next outage", () => {
    for (let i = 0; i < 5; i++) recordProvider429("p");
    vi.advanceTimersByTime(60_000);
    isCircuitOpen("p");
    for (let i = 0; i < 5; i++) recordProvider429("p");
    expect(isCircuitOpen("p").waitMs).toBe(120_000);
  });

  it("a success resets the failure count and closes the circuit", () => {
    for (let i = 0; i < 4; i++) recordProvider429("p");
    recordProviderSuccess("p");
    recordProvider429("p");
    expect(isCircuitOpen("p").open).toBe(false);
    for (let i = 0; i < 5; i++) recordProvider429("q");
    recordProviderSuccess("q");
    expect(isCircuitOpen("q").open).toBe(false);
  });
});

describe("TPM sliding window", () => {
  it("sums tokens inside the 60s window and evicts older ones", () => {
    recordTokensUsed("p", 100);
    vi.advanceTimersByTime(30_000);
    recordTokensUsed("p", 50);
    expect(tokensUsedInWindow("p")).toBe(150);
    vi.advanceTimersByTime(31_000);
    expect(tokensUsedInWindow("p")).toBe(50);
    vi.advanceTimersByTime(30_000);
    expect(tokensUsedInWindow("p")).toBe(0);
  });
});
