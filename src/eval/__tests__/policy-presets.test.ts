// Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from 'vitest';
import { evaluateGate } from '../gate.js';
import { GATE_PRESETS, resolveGatePreset } from '../policy-presets.js';
import type { EvalReport } from '../types.js';

function makeReport(entries: Array<[string, boolean]>): EvalReport {
  const results = entries.map(([taskId, ok]) => ({
    taskId,
    ok,
    reason: ok ? 'pass' : 'fail',
    durationMs: 1,
  }));
  return {
    suite: 'fixture',
    model: 'fixture-model',
    runAt: '2026-12-15T00:00:00.000Z',
    total: results.length,
    passed: results.filter(result => result.ok).length,
    failed: results.filter(result => !result.ok).length,
    durationMs: 1,
    results,
  };
}

/** Ten tasks named task-1..task-10 where the first `passed` ones pass. */
function taskSet(passed: number): Array<[string, boolean]> {
  return Array.from({ length: 10 }, (_, index) => [`task-${index + 1}`, index < passed]);
}

describe('GATE_PRESETS', () => {
  it('defines smoke as lenient, not significance-gated, and sized for the 5-task smoke suite', () => {
    expect(GATE_PRESETS.smoke).toEqual({
      minTotal: 5,
      maxRegressionPp: 20,
      requireSignificance: false,
    });
  });

  it('defines release as no regressions, significant, 2pp minimum lift', () => {
    expect(GATE_PRESETS.release).toEqual({
      maxRegressionPp: 0,
      minLiftPp: 2,
      requireSignificance: true,
      alpha: 0.05,
    });
  });

  it('defines rsi as stricter than release', () => {
    expect(GATE_PRESETS.rsi).toEqual({
      maxRegressionPp: 0,
      minLiftPp: 3,
      maxCostIncreasePct: 10,
      requireSignificance: true,
      alpha: 0.01,
    });
  });

  it('orders the presets from most to least permissive', () => {
    expect(GATE_PRESETS.smoke.maxRegressionPp).toBeGreaterThan(GATE_PRESETS.release.maxRegressionPp ?? 0);
    expect(GATE_PRESETS.smoke.requireSignificance).toBe(false);
    expect(GATE_PRESETS.release.requireSignificance).toBe(true);
    expect(GATE_PRESETS.rsi.minLiftPp).toBeGreaterThan(GATE_PRESETS.release.minLiftPp ?? 0);
    expect(GATE_PRESETS.rsi.alpha).toBeLessThan(GATE_PRESETS.release.alpha ?? 1);
    expect(GATE_PRESETS.rsi.maxCostIncreasePct).toBeDefined();
  });
});

describe('resolveGatePreset', () => {
  it('resolves every preset by name', () => {
    expect(resolveGatePreset('smoke')).toEqual(GATE_PRESETS.smoke);
    expect(resolveGatePreset('release')).toEqual(GATE_PRESETS.release);
    expect(resolveGatePreset('rsi')).toEqual(GATE_PRESETS.rsi);
  });

  it('returns a fresh copy rather than the stored preset', () => {
    for (const name of ['smoke', 'release', 'rsi'] as const) {
      expect(resolveGatePreset(name)).not.toBe(GATE_PRESETS[name]);
    }
  });

  it('does not mutate the constant when the result is mutated', () => {
    const resolved = resolveGatePreset('release');
    resolved.alpha = 0.5;
    resolved.minLiftPp = 99;
    resolved.requireSignificance = false;
    expect(GATE_PRESETS.release).toEqual({
      maxRegressionPp: 0,
      minLiftPp: 2,
      requireSignificance: true,
      alpha: 0.05,
    });
  });

  it('returns a copy of an explicit policy', () => {
    const policy = { minTotal: 5, minLiftPp: 1, requireSignificance: true };
    const resolved = resolveGatePreset(policy);
    expect(resolved).toEqual(policy);
    expect(resolved).not.toBe(policy);
    resolved.minTotal = 50;
    expect(policy.minTotal).toBe(5);
  });

  it('rejects unknown names at runtime despite the cast', () => {
    expect(() => resolveGatePreset('nightly' as keyof typeof GATE_PRESETS)).toThrow(
      'unknown gate preset: nightly',
    );
  });

  it('rejects inherited object keys', () => {
    expect(() => resolveGatePreset('toString' as keyof typeof GATE_PRESETS)).toThrow(
      'unknown gate preset: toString',
    );
  });

  it('passes a perfect 5/5 report under smoke but fails a 4/5 report with a regression', () => {
    // The committed smoke suite has exactly five tasks
    // (datasets/eval/regression-smoke.json), so smoke.minTotal must admit five
    // paired tasks; the gate default of 10 made the preset unsatisfiable.
    const perfect: Array<[string, boolean]> = Array.from({ length: 5 }, (_, index) => [
      `task-${index + 1}`,
      true,
    ]);

    const clean = evaluateGate(
      { baseline: makeReport(perfect), candidate: makeReport(perfect) },
      GATE_PRESETS.smoke,
    );
    expect(clean.pass).toBe(true);
    expect(clean.reasons).toEqual([]);

    const regressed: Array<[string, boolean]> = perfect.map(([taskId, ok]) => [taskId, ok]);
    regressed[4] = ['task-5', false];
    const failed = evaluateGate(
      { baseline: makeReport(perfect), candidate: makeReport(regressed) },
      GATE_PRESETS.smoke,
    );
    // One regression in five tasks is exactly the 20pp allowance, so the
    // failure comes from the negative lift (-20pp < 0); the regression is
    // still reported in the decision.
    expect(failed.regressions).toEqual(['task-5']);
    expect(failed.liftPp).toBe(-20);
    expect(failed.pass).toBe(false);
  });

  it('keeps smoke lenient where release fails', () => {
    // One regression, two improvements: lift +10pp, one regression (10pp).
    const baseline = taskSet(5);
    const entries = taskSet(5);
    entries[4] = ['task-5', false];
    entries[5] = ['task-6', true];
    entries[6] = ['task-7', true];
    const candidate = makeReport(entries);

    const smoke = evaluateGate({ baseline: makeReport(baseline), candidate }, GATE_PRESETS.smoke);
    expect(smoke.regressions).toEqual(['task-5']);
    expect(smoke.liftPp).toBe(10);
    expect(smoke.pass).toBe(true);

    const release = evaluateGate({ baseline: makeReport(baseline), candidate }, GATE_PRESETS.release);
    expect(release.pass).toBe(false);
    expect(release.reasons.some(reason => reason.includes('regressions'))).toBe(true);
  });
});
