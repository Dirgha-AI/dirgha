/**
 * Per-turn usage meter.
 *
 * Consumes the kernel event stream and keeps one record per turn:
 * input/output tokens, wall-clock duration, tokens per second and the
 * percentage of the model's context window consumed. The clock is
 * injectable so tests drive time deterministically instead of sleeping.
 *
 * TPS is real measurement, not a guess: output tokens come from provider
 * usage events, duration from the clock. When a provider reports no usage
 * for a turn, the streamed character count is converted with a
 * conservative estimator and the snapshot marks `estimated: true`.
 */

import type { AgentEvent, UsageTotal } from "../kernel/types.js";

export interface UsageClock {
  now(): number;
}

export const usageSystemClock: UsageClock = { now: () => Date.now() };

export interface TurnUsageSnapshot {
  /** 1-based turn index. */
  turn: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  durationMs: number;
  tokensPerSecond: number;
  contextTokens: number;
  contextWindow: number;
  /** 0-100, one decimal. */
  contextPercent: number;
  /** True when output tokens were derived from streamed characters. */
  estimated: boolean;
}

export interface UsageMeterOptions {
  clock?: UsageClock;
  /** Model context window in tokens. 0 disables the context meter. */
  contextWindow?: number;
  /** Characters -> tokens estimator used when usage is missing. */
  tokenEstimator?: (text: string) => number;
}

export interface UsageMeter {
  observe(event: AgentEvent): void;
  beginTurn(): void;
  addUsage(usage: Partial<UsageTotal>): void;
  endTurn(): TurnUsageSnapshot | undefined;
  snapshot(): TurnUsageSnapshot | undefined;
  lastTurn(): TurnUsageSnapshot | undefined;
  history(): TurnUsageSnapshot[];
  totals(): UsageTotal;
  statusSegment(): string;
}

/** Rough fallback: ~4 characters per token for English/code. */
export function estimateTokensFromText(text: string): number {
  return Math.ceil(text.length / 4);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function createUsageMeter(opts: UsageMeterOptions = {}): UsageMeter {
  const clock = opts.clock ?? usageSystemClock;
  const contextWindow = Math.max(0, opts.contextWindow ?? 0);
  const tokenEstimator = opts.tokenEstimator ?? estimateTokensFromText;

  const totals: UsageTotal = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
  const history: TurnUsageSnapshot[] = [];
  let turn = 0;
  let startedAt: number | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let costUsd = 0;
  let streamedText = "";

  const build = (): TurnUsageSnapshot | undefined => {
    if (startedAt === undefined) return undefined;
    const now = clock.now();
    const durationMs = Math.max(0, now - startedAt);
    const estimatedTokens = tokenEstimator(streamedText);
    const output = outputTokens > 0 ? outputTokens : estimatedTokens;
    const estimated = outputTokens === 0 && streamedText.length > 0;
    const seconds = durationMs / 1000;
    const tokensPerSecond = seconds > 0 ? round1(output / seconds) : 0;
    const contextTokens = inputTokens + output;
    const contextPercent =
      contextWindow > 0 ? round1(Math.min(100, (contextTokens / contextWindow) * 100)) : 0;
    return {
      turn,
      inputTokens,
      outputTokens: output,
      cachedTokens,
      costUsd: Math.round(costUsd * 10_000) / 10_000,
      durationMs,
      tokensPerSecond,
      contextTokens,
      contextWindow,
      contextPercent,
      estimated,
    };
  };

  const meter: UsageMeter = {
    beginTurn() {
      turn += 1;
      startedAt = clock.now();
      inputTokens = 0;
      outputTokens = 0;
      cachedTokens = 0;
      costUsd = 0;
      streamedText = "";
    },
    addUsage(usage) {
      if (startedAt === undefined) meter.beginTurn();
      inputTokens += usage.inputTokens ?? 0;
      outputTokens += usage.outputTokens ?? 0;
      cachedTokens += usage.cachedTokens ?? 0;
      costUsd += usage.costUsd ?? 0;
      totals.inputTokens += usage.inputTokens ?? 0;
      totals.outputTokens += usage.outputTokens ?? 0;
      totals.cachedTokens += usage.cachedTokens ?? 0;
      totals.costUsd += usage.costUsd ?? 0;
    },
    endTurn() {
      const snap = build();
      if (snap) history.push(snap);
      startedAt = undefined;
      return snap;
    },
    snapshot() {
      return build();
    },
    lastTurn() {
      return history.at(-1);
    },
    history() {
      return [...history];
    },
    totals() {
      return { ...totals };
    },
    statusSegment() {
      const snap = meter.lastTurn();
      if (!snap) return "";
      const parts: string[] = [];
      if (snap.tokensPerSecond > 0) parts.push(`${Math.round(snap.tokensPerSecond)} tok/s`);
      if (snap.contextWindow > 0) parts.push(`ctx ${Math.round(snap.contextPercent)}%`);
      return parts.join(" · ");
    },
    observe(event) {
      switch (event.type) {
        case "turn_start":
          meter.beginTurn();
          return;
        case "usage":
          meter.addUsage({
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            cachedTokens: event.cachedTokens,
          });
          return;
        case "text_delta":
          streamedText += event.delta;
          return;
        case "turn_end":
          meter.endTurn();
          return;
        case "agent_end":
          if (startedAt !== undefined) meter.endTurn();
          return;
        default:
          return;
      }
    },
  };
  return meter;
}
