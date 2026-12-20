/**
 * Status bar: rendered between turns. Shows model, session, turn count
 * and cumulative cost/tokens, plus the per-turn meter (output tokens,
 * tokens per second, context-window percentage) when one is available.
 */

import { style, defaultTheme } from './theme.js';
import type { UsageTotal } from '../kernel/types.js';

/** Per-turn metrics produced by the usage meter. */
export interface StatusBarTurnMetrics {
  outputTokens: number;
  tokensPerSecond: number;
  /** 0-100; rendered only when the context window is known. */
  contextPercent: number;
}

export interface StatusBarState {
  model: string;
  sessionId: string;
  turn: number;
  usage: UsageTotal;
  turnMetrics?: StatusBarTurnMetrics;
}

export function renderStatusBar(state: StatusBarState, width = 80): string {
  const short = state.sessionId.slice(0, 8);
  const cost = state.usage.costUsd.toFixed(4);
  const tokens = `${state.usage.inputTokens}/${state.usage.outputTokens}`;
  const left = `[${state.model}] session:${short} turn:${state.turn}`;
  const meter = state.turnMetrics
    ? [
        `+${state.turnMetrics.outputTokens} tok`,
        `${Math.round(state.turnMetrics.tokensPerSecond)} tok/s`,
        `ctx ${Math.round(state.turnMetrics.contextPercent)}%`,
      ].join(' · ')
    : '';
  const right = `${meter ? `${meter} • ` : ''}tokens ${tokens} • $${cost}`;
  const gap = Math.max(1, width - left.length - right.length);
  const line = `${left}${' '.repeat(gap)}${right}`;
  return style(defaultTheme.muted, line);
}
