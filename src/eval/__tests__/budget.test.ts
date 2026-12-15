// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the eval budget tracker.
 */

import { describe, it, expect } from 'vitest';
import { BudgetTracker, toBudgetUsage, type EvalBudget } from '../budget.js';

describe('BudgetTracker', () => {
  it('starts at zero and is never exhausted without a budget', () => {
    const tracker = new BudgetTracker();
    expect(tracker.state).toEqual({
      usd: 0,
      inputTokens: 0,
      outputTokens: 0,
      wallMs: 0,
      exhausted: [],
    });
    expect(tracker.isExhausted).toBe(false);
    expect(tracker.remaining()).toEqual({});
  });

  it('accumulates usage and wall time cumulatively', () => {
    const tracker = new BudgetTracker();
    tracker.addUsage({ inputTokens: 10, outputTokens: 4, costUsd: 0.25 });
    tracker.addUsage({ inputTokens: 5, costUsd: 0.5 });
    tracker.addWallMs(120);
    tracker.addWallMs(80);
    expect(tracker.state).toMatchObject({
      usd: 0.75,
      inputTokens: 15,
      outputTokens: 4,
      wallMs: 200,
      exhausted: [],
    });
  });

  it('ignores negative, NaN and infinite values instead of lowering totals', () => {
    const tracker = new BudgetTracker();
    tracker.addUsage({ inputTokens: 10, outputTokens: 10, costUsd: 1 });
    tracker.addUsage({ inputTokens: -5, outputTokens: Number.NaN, costUsd: Number.POSITIVE_INFINITY });
    tracker.addWallMs(-100);
    expect(tracker.state).toMatchObject({
      usd: 1,
      inputTokens: 10,
      outputTokens: 10,
      wallMs: 0,
    });
  });

  it('treats a cap as exhausted when usage is exactly equal', () => {
    const tracker = new BudgetTracker({ maxUsd: 1, maxInputTokens: 100 });
    tracker.addUsage({ costUsd: 0.5, inputTokens: 99 });
    expect(tracker.isExhausted).toBe(false);
    expect(tracker.state.exhausted).toEqual([]);
    tracker.addUsage({ costUsd: 0.5, inputTokens: 1 });
    expect(tracker.isExhausted).toBe(true);
    expect(tracker.state.exhausted).toEqual(['usd', 'input_tokens']);
  });

  it('reports exhausted dimensions in the fixed contract order', () => {
    const budget: EvalBudget = {
      maxWallMs: 1,
      maxOutputTokens: 1,
      maxInputTokens: 1,
      maxUsd: 1,
    };
    const tracker = new BudgetTracker(budget);
    tracker.addUsage({ inputTokens: 2, outputTokens: 2, costUsd: 2 });
    tracker.addWallMs(2);
    expect(tracker.state.exhausted).toEqual(['usd', 'input_tokens', 'output_tokens', 'wall_time']);
  });

  it('clamps remaining at zero and omits uncapped dimensions', () => {
    const tracker = new BudgetTracker({ maxInputTokens: 100, maxWallMs: 50 });
    tracker.addUsage({ inputTokens: 30, costUsd: 9 });
    tracker.addWallMs(70);
    expect(tracker.remaining()).toEqual({ inputTokens: 70, wallMs: 0 });
  });

  it('a zero cap is exhausted immediately', () => {
    const tracker = new BudgetTracker({ maxUsd: 0 });
    expect(tracker.isExhausted).toBe(true);
    expect(tracker.state.exhausted).toEqual(['usd']);
    expect(tracker.remaining()).toEqual({ usd: 0 });
  });

  it('treats invalid caps as uncapped', () => {
    const tracker = new BudgetTracker({
      maxUsd: Number.NaN,
      maxInputTokens: -1,
      maxOutputTokens: Number.POSITIVE_INFINITY,
    });
    tracker.addUsage({ inputTokens: 5, outputTokens: 5, costUsd: 5 });
    expect(tracker.isExhausted).toBe(false);
    expect(tracker.remaining()).toEqual({});
  });

  it('returns a fresh snapshot on every state access', () => {
    const tracker = new BudgetTracker();
    const first = tracker.state;
    first.inputTokens = 999;
    first.exhausted.push('usd');
    expect(tracker.state.inputTokens).toBe(0);
    expect(tracker.state.exhausted).toEqual([]);
  });

  it('projects shared eval usage into the budget shape', () => {
    expect(toBudgetUsage({ inputTokens: 3, outputTokens: 4, costUsd: 0.5 }, 120)).toEqual({
      usd: 0.5,
      inputTokens: 3,
      outputTokens: 4,
      wallMs: 120,
    });
    expect(toBudgetUsage({ inputTokens: 0, outputTokens: 0, costUsd: 0 })).toEqual({
      usd: 0,
      inputTokens: 0,
      outputTokens: 0,
      wallMs: 0,
    });
  });
});
