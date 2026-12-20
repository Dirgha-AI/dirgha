/**
 * Property-based tests for the dirgha cost tracker (T-09).
 *
 * The example tests in cost.test.ts pin a handful of known cases. These draw
 * hundreds of random usage records instead and assert what must hold for *any*
 * input, not just the ones we thought of: the tracker never emits a negative,
 * fractional or non-finite token count no matter what a provider reports, a
 * session total is exactly the sum of that session's own records, and a budget
 * verdict is always consistent with the total it is derived from.
 *
 * The generators deliberately include NaN, +Infinity, -Infinity, negative
 * integers and fractions. A provider that reports a broken usage block must
 * produce a zero-cost, zero-token record - never a poisoned total that makes
 * every later budget check meaningless.
 */
import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { createCostTracker } from '../cost.js';
import { findPrice } from '../prices.js';
import type { UsageTotal } from '../../kernel/types.js';

// Priced pairs: each folds a non-zero price. Free and unknown pairs exercise the
// zero-cost branches (a real price of 0, and no price entry at all).
const PRICED = [
  { provider: 'anthropic', model: 'claude-opus-4-7' },
  { provider: 'openai', model: 'gpt-5.5' },
  { provider: 'deepseek', model: 'deepseek-chat' },
  { provider: 'gemini', model: 'gemini-2.5-flash' },
];
const FREE = [
  { provider: 'nvidia', model: 'deepseek-ai/deepseek-v4-pro' },
  { provider: 'openrouter', model: 'qwen/qwen3-coder:free' },
];
const UNKNOWN = { provider: 'acme', model: 'no-such-model' };
const PAIRS = [...PRICED, ...FREE, UNKNOWN];

const numberArb = fc.oneof(
  fc.nat({ max: 5_000_000 }),
  fc.integer({ min: -1_000_000, max: -1 }),
  fc.double({ min: -1e6, max: 1e6 }),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);

const usageArb: fc.Arbitrary<UsageTotal> = fc.record({
  inputTokens: numberArb,
  outputTokens: numberArb,
  cachedTokens: numberArb,
  // Present because UsageTotal requires it; the tracker ignores it.
  costUsd: numberArb,
});

const pairArb = fc.constantFrom(...PAIRS);
const sessionArb = fc.constantFrom('session-a', 'session-b', 'session-c');
const itemArb = fc.tuple(pairArb, usageArb, sessionArb);

/** The tracker's own sanitisation rule, re-implemented independently. */
const sanitize = (n: number): number => (Number.isFinite(n) && n >= 0 ? Math.round(n) : 0);

const sumBy = <T, K extends keyof T>(rows: readonly T[], key: K): number =>
  rows.reduce((acc, row) => acc + Number(row[key]), 0);

/** Money is summed in different orders, so compare to a relative tolerance. */
const closeTo = (actual: number, expected: number): void => {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-6 * Math.max(1, Math.abs(expected)));
};

describe('cost tracker - properties (T-09)', () => {
  it('P1: sanitises every token count to a non-negative integer, whatever is reported', () => {
    fc.assert(
      fc.property(pairArb, usageArb, (pair, usage) => {
        const record = createCostTracker().record(pair.provider, pair.model, usage, 'session-a');
        for (const key of ['inputTokens', 'outputTokens', 'cachedTokens'] as const) {
          expect(Number.isInteger(record[key])).toBe(true);
          expect(record[key]).toBeGreaterThanOrEqual(0);
          expect(record[key]).toBe(sanitize(usage[key]));
        }
        expect(Number.isFinite(record.costUsd)).toBe(true);
        expect(record.costUsd).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 500 },
    );
  });

  it('P2: cost is the price fold for a priced model and exactly zero otherwise', () => {
    fc.assert(
      fc.property(pairArb, usageArb, (pair, usage) => {
        const record = createCostTracker().record(pair.provider, pair.model, usage, 'session-a');
        const price = findPrice(pair.provider, pair.model);
        if (!price) {
          expect(record.costUsd).toBe(0);
          return;
        }
        const expected =
          (record.inputTokens / 1_000_000) * price.inputPerM +
          (record.outputTokens / 1_000_000) * price.outputPerM +
          (record.cachedTokens / 1_000_000) * (price.cachedInputPerM ?? 0);
        closeTo(record.costUsd, expected);
      }),
      { numRuns: 500 },
    );
  });

  it('P3: a session total is exactly the sum of that session\'s own records', () => {
    fc.assert(
      fc.property(fc.array(itemArb, { maxLength: 60 }), (items) => {
        const tracker = createCostTracker();
        const recorded = items.map(([pair, usage, sessionId]) =>
          tracker.record(pair.provider, pair.model, usage, sessionId),
        );
        const sessions = new Set(recorded.map((r) => r.sessionId));
        for (const session of sessions) {
          const own = recorded.filter((r) => r.sessionId === session);
          const total = tracker.sessionTotal(session);
          expect(total.inputTokens).toBe(sumBy(own, 'inputTokens'));
          expect(total.outputTokens).toBe(sumBy(own, 'outputTokens'));
          expect(total.cachedTokens).toBe(sumBy(own, 'cachedTokens'));
          closeTo(total.costUsd, sumBy(own, 'costUsd'));
        }

        // The per-session totals must partition the whole set - nothing lost,
        // nothing double-counted.
        let inputTokens = 0;
        let outputTokens = 0;
        let cachedTokens = 0;
        let costUsd = 0;
        for (const session of sessions) {
          const total = tracker.sessionTotal(session);
          inputTokens += total.inputTokens;
          outputTokens += total.outputTokens;
          cachedTokens += total.cachedTokens;
          costUsd += total.costUsd;
        }
        expect(inputTokens).toBe(sumBy(recorded, 'inputTokens'));
        expect(outputTokens).toBe(sumBy(recorded, 'outputTokens'));
        expect(cachedTokens).toBe(sumBy(recorded, 'cachedTokens'));
        closeTo(costUsd, sumBy(recorded, 'costUsd'));
      }),
      { numRuns: 200 },
    );
  });

  it('P4: recording only ever increases a session total', () => {
    fc.assert(
      fc.property(fc.array(itemArb, { maxLength: 40 }), (items) => {
        const tracker = createCostTracker();
        let previous = tracker.sessionTotal('session-a');
        for (const [pair, usage] of items) {
          tracker.record(pair.provider, pair.model, usage, 'session-a');
          const now = tracker.sessionTotal('session-a');
          expect(now.inputTokens).toBeGreaterThanOrEqual(previous.inputTokens);
          expect(now.outputTokens).toBeGreaterThanOrEqual(previous.outputTokens);
          expect(now.cachedTokens).toBeGreaterThanOrEqual(previous.cachedTokens);
          expect(now.costUsd).toBeGreaterThanOrEqual(previous.costUsd);
          previous = now;
        }
      }),
      { numRuns: 200 },
    );
  });

  it('P5: the budget verdict is consistent with the total it is derived from', () => {
    fc.assert(
      fc.property(
        fc.array(itemArb, { maxLength: 40 }),
        fc.double({ min: 0, max: 100, noNaN: true }),
        (items, budgetUsd) => {
          const tracker = createCostTracker();
          for (const [pair, usage, sessionId] of items) {
            tracker.record(pair.provider, pair.model, usage, sessionId);
          }
          const total = tracker.sessionTotal('session-a');
          const verdict = tracker.budget('session-a', budgetUsd);
          closeTo(verdict.used, total.costUsd);
          expect(verdict.withinBudget).toBe(total.costUsd <= budgetUsd);
          closeTo(verdict.remaining, Math.max(0, budgetUsd - total.costUsd));
          expect(verdict.remaining).toBeGreaterThanOrEqual(0);
          if (verdict.withinBudget) {
            closeTo(verdict.used + verdict.remaining, budgetUsd);
          } else {
            expect(verdict.remaining).toBe(0);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('P6: a budget that cannot be read fails closed rather than reporting room', () => {
    const tracker = createCostTracker();
    tracker.record(
      'anthropic',
      'claude-opus-4-7',
      { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
      'session-a',
    );
    // NaN is what a bad config parse yields. `used <= NaN` is false, so the
    // caller is never told there is room that cannot actually be confirmed.
    expect(tracker.budget('session-a', Number.NaN).withinBudget).toBe(false);
    // Negative infinity is a budget with no room at all.
    const none = tracker.budget('session-a', Number.NEGATIVE_INFINITY);
    expect(none.withinBudget).toBe(false);
    expect(none.remaining).toBe(0);
    // Positive infinity genuinely has room.
    expect(tracker.budget('session-a', Number.POSITIVE_INFINITY).withinBudget).toBe(true);
  });

  it('P7: dailyTotal groups by the record date, and a date with no records is all zeros', () => {
    fc.assert(
      fc.property(fc.array(itemArb, { maxLength: 40 }), (items) => {
        const tracker = createCostTracker();
        const recorded = items.map(([pair, usage, sessionId]) =>
          tracker.record(pair.provider, pair.model, usage, sessionId),
        );

        const none = tracker.dailyTotal('1970-01-01');
        expect(none.inputTokens).toBe(0);
        expect(none.outputTokens).toBe(0);
        expect(none.cachedTokens).toBe(0);
        expect(none.costUsd).toBe(0);

        if (recorded.length === 0) return;
        const prefix = recorded[0].ts.slice(0, 10);
        const onThatDay = recorded.filter((r) => r.ts.startsWith(prefix));
        const daily = tracker.dailyTotal(prefix);
        expect(daily.inputTokens).toBe(sumBy(onThatDay, 'inputTokens'));
        expect(daily.outputTokens).toBe(sumBy(onThatDay, 'outputTokens'));
        expect(daily.cachedTokens).toBe(sumBy(onThatDay, 'cachedTokens'));
        closeTo(daily.costUsd, sumBy(onThatDay, 'costUsd'));
      }),
      { numRuns: 200 },
    );
  });

  it('the generators draw the awkward inputs, so the properties above are not vacuous', async () => {
    // fast-check 5 returns a promise from sample().
    const usages = await fc.sample(usageArb, { numRuns: 2000 });
    const tokens = usages.flatMap((u) => [u.inputTokens, u.outputTokens, u.cachedTokens]);
    expect(tokens.some((n) => !Number.isFinite(n))).toBe(true); // NaN / +-Infinity
    expect(tokens.some((n) => n < 0)).toBe(true); // negative
    expect(tokens.some((n) => Number.isInteger(n) && n >= 0)).toBe(true); // the good case

    const pairs = await fc.sample(pairArb, { numRuns: 200 });
    expect(pairs.some((p) => findPrice(p.provider, p.model) !== undefined)).toBe(true);
    expect(pairs.some((p) => findPrice(p.provider, p.model) === undefined)).toBe(true);
  });
});
