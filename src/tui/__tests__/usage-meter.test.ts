/**
 * CLI-24 evidence: per-turn tokens, tokens/second and context-% meter.
 *
 * Feeds a synthetic event stream through the meter with an injectable
 * clock, so TPS is an exact measured value rather than a wall-clock
 * flake. Also pins the status-bar rendering of the turn metrics.
 */

import { describe, expect, it } from "vitest";
import { createUsageMeter } from "../usage-meter.js";
import { renderStatusBar } from "../status-bar.js";
import { createFakeClock, writeEvidence } from "./evidence-helpers.js";

describe("CLI-24 usage meter evidence", () => {
  it("measures per-turn TPS and context percentage from a synthetic stream", () => {
    const clock = createFakeClock(1_000_000);
    const meter = createUsageMeter({ clock, contextWindow: 10_000 });

    meter.observe({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    clock.advance(250);
    meter.observe({ type: "text_delta", delta: "a".repeat(40) });
    clock.advance(250);
    meter.observe({
      type: "usage",
      inputTokens: 1000,
      outputTokens: 20,
      cachedTokens: 5,
    });
    clock.advance(1500);
    meter.observe({ type: "turn_end", turnId: "t0", stopReason: "end_turn" });

    const first = meter.lastTurn();
    expect(first).toMatchObject({
      turn: 1,
      inputTokens: 1000,
      outputTokens: 20,
      cachedTokens: 5,
      durationMs: 2000,
      tokensPerSecond: 10,
      contextTokens: 1020,
      contextWindow: 10_000,
      contextPercent: 10.2,
      estimated: false,
    });

    // Second turn: half the duration, half the output -> same TPS.
    clock.advance(10);
    meter.observe({ type: "turn_start", turnId: "t1", turnIndex: 1 });
    clock.advance(500);
    meter.observe({
      type: "usage",
      inputTokens: 500,
      outputTokens: 10,
      cachedTokens: 0,
    });
    meter.observe({ type: "turn_end", turnId: "t1", stopReason: "end_turn" });

    const second = meter.lastTurn();
    expect(second).toMatchObject({
      turn: 2,
      tokensPerSecond: 20,
      contextTokens: 510,
      contextPercent: 5.1,
    });
    expect(meter.history()).toHaveLength(2);
    expect(meter.totals()).toMatchObject({
      inputTokens: 1500,
      outputTokens: 30,
      cachedTokens: 5,
    });
    expect(meter.statusSegment()).toBe("20 tok/s · ctx 5%");

    writeEvidence("cli-24-usage-meter.json", {
      row: "CLI-24",
      turns: meter.history(),
      totals: meter.totals(),
      statusSegment: meter.statusSegment(),
    });
  });

  it("reports a live snapshot mid-turn and marks estimated tokens", () => {
    const clock = createFakeClock();
    const meter = createUsageMeter({ clock, contextWindow: 1000 });
    meter.observe({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    clock.advance(1000);

    // No provider usage yet: 8 characters -> 2 estimated tokens.
    meter.observe({ type: "text_delta", delta: "abcdefgh" });
    expect(meter.snapshot()).toMatchObject({
      outputTokens: 2,
      tokensPerSecond: 2,
      estimated: true,
      contextPercent: 0.2,
    });

    // Provider usage arrives and wins over the estimate.
    meter.observe({
      type: "usage",
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
    });
    expect(meter.snapshot()).toMatchObject({
      outputTokens: 50,
      tokensPerSecond: 50,
      estimated: false,
    });
    expect(meter.lastTurn()).toBeUndefined();
  });

  it("clamps the context meter at 100% and stays quiet without a window", () => {
    const clock = createFakeClock();
    const big = createUsageMeter({ clock, contextWindow: 100 });
    big.observe({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    big.observe({ type: "usage", inputTokens: 500, outputTokens: 500, cachedTokens: 0 });
    clock.advance(1000);
    big.observe({ type: "turn_end", turnId: "t0", stopReason: "end_turn" });
    expect(big.lastTurn()?.contextPercent).toBe(100);

    const noWindow = createUsageMeter({ clock });
    noWindow.observe({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    noWindow.observe({ type: "usage", inputTokens: 1, outputTokens: 2, cachedTokens: 0 });
    clock.advance(1000);
    noWindow.observe({ type: "turn_end", turnId: "t0", stopReason: "end_turn" });
    expect(noWindow.lastTurn()?.contextPercent).toBe(0);
    expect(noWindow.statusSegment()).toBe("2 tok/s");
  });

  it("renders the per-turn metrics in the status bar", () => {
    const usage = { inputTokens: 1234, outputTokens: 567, cachedTokens: 0, costUsd: 0.0123 };
    const withMeter = renderStatusBar({
      model: "deepseek-v4",
      sessionId: "abcdef123456",
      turn: 3,
      usage,
      turnMetrics: { outputTokens: 20, tokensPerSecond: 10, contextPercent: 10.2 },
    });
    expect(withMeter).toContain("+20 tok · 10 tok/s · ctx 10%");
    expect(withMeter).toContain("tokens 1234/567");
    expect(withMeter).toContain("$0.0123");
    expect(withMeter).toContain("turn:3");

    const without = renderStatusBar({
      model: "deepseek-v4",
      sessionId: "abcdef123456",
      turn: 3,
      usage,
    });
    expect(without).not.toContain("tok/s");
    expect(without).not.toContain("ctx");
  });
});
