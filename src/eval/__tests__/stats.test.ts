// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the eval statistics helpers.
 */

import { describe, it, expect } from 'vitest';
import { mean, pairedComparison, percentile, wilsonInterval } from '../stats.js';

describe('wilsonInterval', () => {
  it('returns all zeros for an empty sample', () => {
    expect(wilsonInterval(0, 0)).toEqual({ rate: 0, low: 0, high: 0 });
  });

  it('computes the textbook 95% interval for 5 of 10', () => {
    const interval = wilsonInterval(5, 10);
    expect(interval.rate).toBe(0.5);
    expect(interval.low).toBeCloseTo(0.2366, 3);
    expect(interval.high).toBeCloseTo(0.7634, 3);
  });

  it('clamps successes into [0, total]', () => {
    expect(wilsonInterval(-3, 10)).toEqual(wilsonInterval(0, 10));
    expect(wilsonInterval(13, 10)).toEqual(wilsonInterval(10, 10));
  });

  it('stays inside [0, 1] at the extremes', () => {
    const none = wilsonInterval(0, 10);
    expect(none.rate).toBe(0);
    expect(none.low).toBe(0);
    expect(none.high).toBeGreaterThan(0);
    expect(none.high).toBeLessThan(1);

    const all = wilsonInterval(10, 10);
    expect(all.rate).toBe(1);
    expect(all.high).toBe(1);
    expect(all.low).toBeGreaterThan(0);
    expect(all.low).toBeLessThan(1);
  });

  it('widens as z grows', () => {
    const narrow = wilsonInterval(3, 10, 1);
    const wide = wilsonInterval(3, 10, 2.5);
    expect(wide.low).toBeLessThan(narrow.low);
    expect(wide.high).toBeGreaterThan(narrow.high);
  });

  it('keeps low <= rate <= high', () => {
    const samples: Array<[number, number]> = [[0, 1], [1, 3], [7, 10], [10, 10], [99, 100]];
    for (const [successes, total] of samples) {
      const interval = wilsonInterval(successes, total);
      expect(interval.low).toBeLessThanOrEqual(interval.rate);
      expect(interval.rate).toBeLessThanOrEqual(interval.high);
    }
  });
});

describe('mean', () => {
  it('returns 0 for an empty list', () => {
    expect(mean([])).toBe(0);
  });

  it('averages values, including negatives and fractions', () => {
    expect(mean([1, 2, 3])).toBe(2);
    expect(mean([-2, 0, 2])).toBe(0);
    expect(mean([0.5])).toBe(0.5);
    expect(mean([1, 2])).toBe(1.5);
  });
});

describe('percentile', () => {
  it('returns 0 for an empty list', () => {
    expect(percentile([], 0.5)).toBe(0);
  });

  it('returns the single value for any p', () => {
    expect(percentile([42], 0)).toBe(42);
    expect(percentile([42], 0.5)).toBe(42);
    expect(percentile([42], 1)).toBe(42);
  });

  it('interpolates linearly between sorted neighbours', () => {
    const values = [1, 2, 3, 4];
    expect(percentile(values, 0)).toBe(1);
    expect(percentile(values, 0.25)).toBe(1.75);
    expect(percentile(values, 0.5)).toBe(2.5);
    expect(percentile(values, 0.75)).toBe(3.25);
    expect(percentile(values, 1)).toBe(4);
  });

  it('sorts a copy without mutating the input', () => {
    const values = [4, 1, 3, 2];
    expect(percentile(values, 0.5)).toBe(2.5);
    expect(values).toEqual([4, 1, 3, 2]);
  });

  it('clamps p into [0, 1]', () => {
    expect(percentile([1, 2, 3], -1)).toBe(1);
    expect(percentile([1, 2, 3], 2)).toBe(3);
  });
});

describe('pairedComparison', () => {
  function discordant(aOnly: number, bOnly: number, both = 0, neither = 0): { a: boolean[]; b: boolean[] } {
    const a: boolean[] = [];
    const b: boolean[] = [];
    for (let i = 0; i < aOnly; i += 1) { a.push(true); b.push(false); }
    for (let i = 0; i < bOnly; i += 1) { a.push(false); b.push(true); }
    for (let i = 0; i < both; i += 1) { a.push(true); b.push(true); }
    for (let i = 0; i < neither; i += 1) { a.push(false); b.push(false); }
    return { a, b };
  }

  function run(aOnly: number, bOnly: number, both = 0, neither = 0) {
    const { a, b } = discordant(aOnly, bOnly, both, neither);
    return pairedComparison(a, b);
  }

  it('throws on length mismatch', () => {
    expect(() => pairedComparison([true], [])).toThrow(/length/);
  });

  it('counts the four contingency cells', () => {
    const counts = run(2, 3, 4, 5);
    expect(counts).toMatchObject({ aOnly: 2, bOnly: 3, both: 4, neither: 5 });
  });

  it('returns pValue 1 with no discordant pairs', () => {
    expect(pairedComparison([], []).pValue).toBe(1);
    expect(pairedComparison([true, false], [true, false]).pValue).toBe(1);
  });

  it('computes the exact McNemar p-value', () => {
    // 5 discordant pairs, all one way: 2 * (1/2)^5.
    expect(run(5, 0).pValue).toBeCloseTo(0.0625, 10);
    // 0 vs 10: 2 * (1/2)^10.
    expect(run(0, 10).pValue).toBeCloseTo(0.001953125, 10);
    // 1 vs 9: 2 * (C(10,0) + C(10,1)) / 2^10.
    expect(run(1, 9).pValue).toBeCloseTo(0.021484375, 10);
    // 5 vs 15: 2 * sum(C(20,i), i=0..5) / 2^20.
    expect(run(5, 15).pValue).toBeCloseTo(0.04138946533203125, 10);
  });

  it('ignores concordant pairs', () => {
    expect(run(1, 4, 10, 10).pValue).toBeCloseTo(0.375, 10);
  });

  it('is symmetric in a and b', () => {
    expect(run(2, 7).pValue).toBe(run(7, 2).pValue);
  });

  it('caps the doubled tail at 1', () => {
    expect(run(3, 3).pValue).toBe(1);
    expect(run(1, 1).pValue).toBe(1);
  });

  it('does not underflow at large balanced discordant counts', () => {
    // 0.5^1200 and 0.5^2150 are 0 in double precision; the log-space
    // accumulation must still return the correct p of 1.
    expect(run(600, 600).pValue).toBe(1);
    expect(run(1075, 1075).pValue).toBe(1);
  });

  it('stays positive and symmetric at a large asymmetric count', () => {
    const pValue = run(400, 800).pValue;
    expect(pValue).toBeGreaterThan(0);
    expect(pValue).toBeLessThan(1e-20);
    expect(run(800, 400).pValue).toBe(pValue);
  });
});
