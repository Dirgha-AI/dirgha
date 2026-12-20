/**
 * Status bar: rendered between turns. Shows model, session, turn count
 * and cumulative cost/tokens.
 */

import { style, defaultTheme } from './theme.js';
import type { UsageTotal } from '../kernel/types.js';

export interface StatusBarState {
  model: string;
  sessionId: string;
  turn: number;
  usage: UsageTotal;
  /** Tokens currently in the active history (post-compaction). */
  contextTokens?: number;
  /** Model context window, for the "ctx used/window" readout. */
  contextWindow?: number;
}

export function renderStatusBar(state: StatusBarState, width = 80): string {
  const short = state.sessionId.slice(0, 8);
  const cost = state.usage.costUsd.toFixed(4);
  const tokens = `${state.usage.inputTokens}/${state.usage.outputTokens}`;
  const ctx =
    state.contextTokens !== undefined &&
    state.contextWindow !== undefined &&
    state.contextWindow > 0
      ? ` • ctx ${state.contextTokens}/${state.contextWindow}`
      : "";
  const left = `[${state.model}] session:${short} turn:${state.turn}`;
  const right = `tokens ${tokens}${ctx} • $${cost}`;
  const gap = Math.max(1, width - left.length - right.length);
  const line = `${left}${' '.repeat(gap)}${right}`;
  return style(defaultTheme.muted, line);
}
