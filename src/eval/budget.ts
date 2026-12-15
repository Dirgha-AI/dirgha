// Licensed under the Apache License, Version 2.0.

/**
 * Cumulative token, cost and wall-clock budget tracking for eval runs.
 *
 * Usage is monotonic: every added value is clamped to a finite
 * non-negative number, so a bad input can never lower the total or
 * poison it with NaN/Infinity. A cap is exhausted once usage reaches
 * it (`>=`), not only after crossing it.
 */

import type { EvalUsage } from './types.js';

export interface EvalBudget {
  maxUsd?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxWallMs?: number;
}

export type BudgetExhausted = 'usd' | 'input_tokens' | 'output_tokens' | 'wall_time';

/**
 * Budget usage. The token fields are the shared {@link EvalUsage} fields;
 * `usd` is the budget's historical name for `EvalUsage.costUsd` and `wallMs`
 * is wall-clock time, which usage does not carry. Use {@link toBudgetUsage}
 * to project an `EvalUsage` into this shape without re-mapping fields by hand.
 */
export interface BudgetUsage extends Pick<EvalUsage, 'inputTokens' | 'outputTokens'> {
  usd: number;
  wallMs: number;
}

/** Project shared eval usage into the budget shape (`costUsd` -> `usd`). */
export function toBudgetUsage(usage: EvalUsage, wallMs = 0): BudgetUsage {
  return {
    usd: usage.costUsd,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    wallMs,
  };
}

export interface BudgetState extends BudgetUsage {
  exhausted: BudgetExhausted[];
}

export interface BudgetRemaining {
  usd?: number;
  inputTokens?: number;
  outputTokens?: number;
  wallMs?: number;
}

/** Adds only finite, strictly positive numbers; anything else contributes 0. */
function amount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Keeps only finite, non-negative caps; anything else means "uncapped". */
function cap(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function remainingOf(capValue: number | undefined, used: number): number | undefined {
  return capValue === undefined ? undefined : Math.max(0, capValue - used);
}

export class BudgetTracker {
  private readonly budget: EvalBudget;
  private usd = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private wallMs = 0;

  constructor(budget: EvalBudget = {}) {
    this.budget = {
      maxUsd: cap(budget.maxUsd),
      maxInputTokens: cap(budget.maxInputTokens),
      maxOutputTokens: cap(budget.maxOutputTokens),
      maxWallMs: cap(budget.maxWallMs),
    };
  }

  addUsage(u: Partial<EvalUsage>): void {
    this.inputTokens += amount(u.inputTokens);
    this.outputTokens += amount(u.outputTokens);
    this.usd += amount(u.costUsd);
  }

  addWallMs(ms: number): void {
    this.wallMs += amount(ms);
  }

  get state(): BudgetState {
    return {
      usd: this.usd,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      wallMs: this.wallMs,
      exhausted: this.exhausted(),
    };
  }

  get isExhausted(): boolean {
    return this.exhausted().length > 0;
  }

  remaining(): BudgetRemaining {
    const out: BudgetRemaining = {};
    const usd = remainingOf(this.budget.maxUsd, this.usd);
    if (usd !== undefined) out.usd = usd;
    const inputTokens = remainingOf(this.budget.maxInputTokens, this.inputTokens);
    if (inputTokens !== undefined) out.inputTokens = inputTokens;
    const outputTokens = remainingOf(this.budget.maxOutputTokens, this.outputTokens);
    if (outputTokens !== undefined) out.outputTokens = outputTokens;
    const wallMs = remainingOf(this.budget.maxWallMs, this.wallMs);
    if (wallMs !== undefined) out.wallMs = wallMs;
    return out;
  }

  /** Exhausted dimensions in the fixed contract order. */
  private exhausted(): BudgetExhausted[] {
    const out: BudgetExhausted[] = [];
    if (this.reached(this.budget.maxUsd, this.usd)) out.push('usd');
    if (this.reached(this.budget.maxInputTokens, this.inputTokens)) out.push('input_tokens');
    if (this.reached(this.budget.maxOutputTokens, this.outputTokens)) out.push('output_tokens');
    if (this.reached(this.budget.maxWallMs, this.wallMs)) out.push('wall_time');
    return out;
  }

  private reached(capValue: number | undefined, used: number): boolean {
    return capValue !== undefined && used >= capValue;
  }
}
