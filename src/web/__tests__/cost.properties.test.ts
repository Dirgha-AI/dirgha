/**
 * Property-based tests for the web cost aggregator (T-09).
 *
 * aggregateCost folds an audit log into a per-model spend summary that the cost
 * dashboard renders. The example tests in cost.test.ts pin a few rows; these
 * properties pin the shape that must hold for *any* log: only `turn-end` rows
 * are counted, the per-model totals partition the grand totals exactly (nothing
 * lost or double-counted), the table is ordered by cost, the window is the
 * min/max timestamp of the counted rows, and the whole result is independent of
 * row order.
 *
 * The generators mix counted and uncounted rows, present and absent usage
 * blocks, missing model ids and empty timestamps, so the invariants are exercised
 * on the awkward inputs rather than the tidy ones.
 */
import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { aggregateCost, type CostAuditEntry, type CostSummary, type ModelTotal } from '../cost.js';

const MODEL_KEYS = [
  'claude-opus-4-7', // priced, routed to anthropic
  'inclusionai/ling-2.6-1t:free', // `:free` -> openrouter, no price entry
  'definitely-not-a-real-model', // bare id -> routeModel throws, treated as free
];

const optNat = fc.option(fc.nat({ max: 5_000_000 }), { nil: undefined });

const usageArb = fc.oneof(
  fc.constant(undefined),
  fc.record(
    { inputTokens: optNat, outputTokens: optNat, cachedTokens: optNat },
    { requiredKeys: [] },
  ),
);

const tsArb = fc.oneof(
  fc.constant(''),
  fc
    .date({ min: new Date('2026-01-01T00:00:00Z'), max: new Date('2026-12-31T23:59:59Z') })
    // fast-check may draw an invalid Date; treat it as an absent timestamp, the
    // way a malformed audit line would arrive.
    .map((d) => (Number.isNaN(d.getTime()) ? '' : d.toISOString())),
);

const entryArb: fc.Arbitrary<CostAuditEntry> = fc.record({
  ts: tsArb,
  kind: fc.option(fc.constantFrom('turn-end', 'assistant', 'tool', 'turn-start'), { nil: undefined }),
  model: fc.option(fc.constantFrom(...MODEL_KEYS), { nil: undefined }),
  usage: usageArb,
});

const isCounted = (entry: CostAuditEntry): boolean => entry.kind === 'turn-end';

const sumBy = <T, K extends keyof T>(rows: readonly T[], key: K): number =>
  rows.reduce((acc, row) => acc + Number(row[key]), 0);

const closeTo = (actual: number, expected: number): void => {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-6 * Math.max(1, Math.abs(expected)));
};

const totalsByModel = (summary: CostSummary): Map<string, ModelTotal> =>
  new Map(summary.totals.map((total) => [total.model, total]));

describe('aggregateCost - properties (T-09)', () => {
  it('Q1: counts only turn-end rows and the per-model totals partition every grand total', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 60 }), (entries) => {
        const summary = aggregateCost(entries);
        const counted = entries.filter(isCounted);

        expect(summary.totalTurns).toBe(counted.length);
        expect(summary.modelCount).toBe(summary.totals.length);
        expect(summary.modelCount).toBe(new Set(counted.map((e) => e.model ?? 'unknown')).size);

        // The table partitions the summary exactly.
        expect(sumBy(summary.totals, 'turns')).toBe(summary.totalTurns);
        expect(sumBy(summary.totals, 'inputTokens')).toBe(summary.totalInputTokens);
        expect(sumBy(summary.totals, 'outputTokens')).toBe(summary.totalOutputTokens);
        expect(sumBy(summary.totals, 'cachedTokens')).toBe(summary.totalCachedTokens);
        closeTo(sumBy(summary.totals, 'costUsd'), summary.totalCostUsd);

        // ... and the summary equals the sum of the counted rows themselves.
        expect(summary.totalInputTokens).toBe(
          counted.reduce((acc, e) => acc + (e.usage?.inputTokens ?? 0), 0),
        );
        expect(summary.totalOutputTokens).toBe(
          counted.reduce((acc, e) => acc + (e.usage?.outputTokens ?? 0), 0),
        );
        expect(summary.totalCachedTokens).toBe(
          counted.reduce((acc, e) => acc + (e.usage?.cachedTokens ?? 0), 0),
        );
      }),
      { numRuns: 300 },
    );
  });

  it('Q2: the table is ordered by descending cost and nothing is negative', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 60 }), (entries) => {
        const summary = aggregateCost(entries);
        for (let i = 1; i < summary.totals.length; i++) {
          expect(summary.totals[i - 1].costUsd).toBeGreaterThanOrEqual(summary.totals[i].costUsd);
        }
        for (const total of summary.totals) {
          expect(total.costUsd).toBeGreaterThanOrEqual(0);
          expect(total.inputTokens).toBeGreaterThanOrEqual(0);
          expect(total.outputTokens).toBeGreaterThanOrEqual(0);
          expect(total.cachedTokens).toBeGreaterThanOrEqual(0);
          expect(total.turns).toBeGreaterThan(0);
        }
        expect(summary.totalCostUsd).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 300 },
    );
  });

  it('Q3: the window is the min and max timestamp of the counted rows', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 60 }), (entries) => {
        const summary = aggregateCost(entries);
        const stamps = entries
          .filter(isCounted)
          .map((e) => e.ts)
          .filter((ts): ts is string => Boolean(ts));
        const expectedFrom = stamps.length ? stamps.reduce((a, b) => (a < b ? a : b)) : undefined;
        const expectedTo = stamps.length ? stamps.reduce((a, b) => (a > b ? a : b)) : undefined;
        expect(summary.windowFromTs).toBe(expectedFrom);
        expect(summary.windowToTs).toBe(expectedTo);
      }),
      { numRuns: 300 },
    );
  });

  it('Q4: the result is deterministic for the same input', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 40 }), (entries) => {
        expect(JSON.stringify(aggregateCost(entries))).toBe(JSON.stringify(aggregateCost(entries)));
      }),
      { numRuns: 200 },
    );
  });

  it('Q5: row order does not change the totals', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 60 }), (entries) => {
        const forward = aggregateCost(entries);
        const reversed = aggregateCost([...entries].reverse());

        expect(reversed.totalTurns).toBe(forward.totalTurns);
        expect(reversed.totalInputTokens).toBe(forward.totalInputTokens);
        expect(reversed.totalOutputTokens).toBe(forward.totalOutputTokens);
        expect(reversed.totalCachedTokens).toBe(forward.totalCachedTokens);
        expect(reversed.modelCount).toBe(forward.modelCount);
        expect(reversed.windowFromTs).toBe(forward.windowFromTs);
        expect(reversed.windowToTs).toBe(forward.windowToTs);
        closeTo(reversed.totalCostUsd, forward.totalCostUsd);

        const left = totalsByModel(forward);
        const right = totalsByModel(reversed);
        expect(right.size).toBe(left.size);
        for (const [model, total] of left) {
          const mirrored = right.get(model);
          expect(mirrored).toBeDefined();
          expect(mirrored?.turns).toBe(total.turns);
          expect(mirrored?.inputTokens).toBe(total.inputTokens);
          expect(mirrored?.outputTokens).toBe(total.outputTokens);
          expect(mirrored?.cachedTokens).toBe(total.cachedTokens);
          closeTo(mirrored?.costUsd ?? Number.NaN, total.costUsd);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('Q6: counted rows with no model land in the unknown bucket at zero cost', () => {
    fc.assert(
      fc.property(fc.array(usageArb, { maxLength: 20 }), (usages) => {
        const entries: CostAuditEntry[] = usages.map((usage) => ({
          ts: '2026-04-26T10:00:00Z',
          kind: 'turn-end',
          usage,
        }));
        const summary = aggregateCost(entries);
        expect(summary.totalCostUsd).toBe(0);
        expect(summary.totals.every((total) => total.model === 'unknown' && total.costUsd === 0)).toBe(
          true,
        );
      }),
      { numRuns: 200 },
    );
  });

  it('Q7: a priced row folds at the catalogue rate (claude-opus-4-7: 15 / 75 / 1.5 per M)', () => {
    fc.assert(
      fc.property(usageArb, (usage) => {
        const input = usage?.inputTokens ?? 0;
        const output = usage?.outputTokens ?? 0;
        const cached = usage?.cachedTokens ?? 0;
        const summary = aggregateCost([
          { ts: '2026-04-26T10:00:00Z', kind: 'turn-end', model: 'claude-opus-4-7', usage },
        ]);
        const expected = (input / 1_000_000) * 15 + (output / 1_000_000) * 75 + (cached / 1_000_000) * 1.5;
        closeTo(summary.totalCostUsd, expected);
        expect(summary.totals).toHaveLength(1);
        closeTo(summary.totals[0].costUsd, expected);
      }),
      { numRuns: 300 },
    );
  });

  it('the generators draw the awkward rows, so the properties above are not vacuous', async () => {
    // fast-check 5 returns a promise from sample().
    const entries = await fc.sample(entryArb, { numRuns: 3000 });
    expect(entries.some((e) => e.kind === 'turn-end')).toBe(true);
    expect(entries.some((e) => e.kind !== 'turn-end')).toBe(true);
    expect(entries.some((e) => e.ts === '')).toBe(true);
    expect(entries.some((e) => e.ts !== '')).toBe(true);
    expect(entries.some((e) => e.usage === undefined)).toBe(true);
    expect(entries.some((e) => e.model === undefined)).toBe(true);
    expect(entries.some((e) => e.model === 'claude-opus-4-7')).toBe(true);
    expect(entries.some((e) => e.model === 'inclusionai/ling-2.6-1t:free')).toBe(true);
  });
});
