// Licensed under the Apache License, Version 2.0.

/**
 * Named gate policies for `evaluateGate`.
 *
 * - `smoke` is the lenient pre-merge check: regressions are tolerated within a
 *   small allowance, significance is not required, and the task floor matches
 *   the committed five-task smoke suite instead of the gate default of 10.
 * - `release` is the ship bar: no regressions, a 2pp minimum lift and a
 *   significant McNemar result at alpha 0.05.
 * - `rsi` is the stricter self-improvement bar: a 3pp minimum lift, at most a
 *   10% cost increase and alpha 0.01.
 *
 * Presets are templates, not shared state: `resolveGatePreset` always returns
 * a fresh object so callers can tune the result without mutating
 * `GATE_PRESETS`.
 */

import type { GatePolicy } from './gate.js';

export const GATE_PRESETS: { smoke: GatePolicy; release: GatePolicy; rsi: GatePolicy } = {
  smoke: {
    // The committed smoke suite (datasets/eval/regression-smoke.json) has
    // exactly five tasks, and `minTotal` counts paired tasks. Inheriting the
    // gate default of 10 made `npm run eval:smoke` fail with
    // "too few tasks: 5 < 10" regardless of run quality (cli-review H2), so
    // the floor is pinned to the suite size. Raise it if the suite grows.
    minTotal: 5,
    maxRegressionPp: 20,
    requireSignificance: false,
  },
  release: {
    maxRegressionPp: 0,
    minLiftPp: 2,
    requireSignificance: true,
    alpha: 0.05,
  },
  rsi: {
    maxRegressionPp: 0,
    minLiftPp: 3,
    maxCostIncreasePct: 10,
    requireSignificance: true,
    alpha: 0.01,
  },
};

/**
 * Resolve a preset name to a fresh policy, or copy an explicit policy.
 * Throws on a name that is not an own key of `GATE_PRESETS`; the type system
 * rejects unknown names, but a cast can still reach this at runtime.
 */
export function resolveGatePreset(name: keyof typeof GATE_PRESETS | GatePolicy): GatePolicy {
  if (typeof name === 'string') {
    if (!Object.prototype.hasOwnProperty.call(GATE_PRESETS, name)) {
      throw new Error(`unknown gate preset: ${name}`);
    }
    return { ...GATE_PRESETS[name as keyof typeof GATE_PRESETS] };
  }
  return { ...name };
}
