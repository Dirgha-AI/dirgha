import { describe, expect, it } from "vitest";
import {
  MULTI_OBJECTIVE_SCHEMA,
  dominates,
  optimizeMultiObjective,
  paretoFront,
  type MultiObjectiveSample,
  type MultiObjectiveSpace,
} from "../src/index.js";

const SPACE: MultiObjectiveSpace = {
  bounds: { x: { min: 0, max: 1 }, y: { min: 0, max: 1 } },
  objectives: [
    { name: "yield", direction: "maximize" },
    { name: "purity", direction: "maximize" },
  ],
  constraints: [{ name: "cost", direction: "minimize", threshold: 1.05 }],
};

function fixture(parameters: Readonly<Record<string, number>>) {
  const x = parameters.x!;
  const y = parameters.y!;
  return {
    objectives: {
      yield: 1 - (x - 0.2) ** 2 - (y - 0.2) ** 2,
      purity: 1 - (x - 0.8) ** 2 - (y - 0.8) ** 2,
    },
    constraints: { cost: x + y },
  };
}

function sample(
  x: number,
  y: number,
  yieldValue: number,
  purityValue: number,
  feasible = true,
): MultiObjectiveSample {
  return {
    parameters: { x, y },
    objectives: { yield: yieldValue, purity: purityValue },
    constraints: { cost: x + y },
    feasible,
    violations: feasible ? [] : ["cost constraint"],
  };
}

describe("multi-objective optimization", () => {
  it("returns a feasible, non-dominated Pareto front under constraints", () => {
    const report = optimizeMultiObjective(SPACE, fixture, { budget: 96, seed: 7 });
    expect(report.schema).toBe(MULTI_OBJECTIVE_SCHEMA);
    expect(report.evaluated).toBe(96);
    expect(report.feasible).toBeGreaterThan(0);
    expect(report.feasible).toBeLessThan(report.evaluated);
    expect(report.pareto.length).toBeGreaterThan(1);

    for (const point of report.pareto) {
      expect(point.feasible).toBe(true);
      expect(point.violations).toEqual([]);
      expect(point.constraints.cost!).toBeLessThanOrEqual(1.05);
      expect(point.parameters.x).toBeGreaterThanOrEqual(0);
      expect(point.parameters.x).toBeLessThanOrEqual(1);
      expect(point.parameters.y).toBeGreaterThanOrEqual(0);
      expect(point.parameters.y).toBeLessThanOrEqual(1);
    }
    for (let i = 0; i < report.pareto.length; i += 1) {
      for (let j = 0; j < report.pareto.length; j += 1) {
        if (i === j) continue;
        expect(dominates(report.pareto[i]!, report.pareto[j]!, SPACE.objectives)).toBe(false);
      }
    }
  });

  it("is byte-identical for the same seed and inputs", () => {
    const first = optimizeMultiObjective(SPACE, fixture, { budget: 64, seed: 11 });
    const second = optimizeMultiObjective(SPACE, fixture, { budget: 64, seed: 11 });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("changes the sampled design when the seed changes", () => {
    const first = optimizeMultiObjective(SPACE, fixture, { budget: 32, seed: 1 });
    const second = optimizeMultiObjective(SPACE, fixture, { budget: 32, seed: 2 });
    expect(JSON.stringify(second.pareto)).not.toBe(JSON.stringify(first.pareto));
  });

  it("reports constraint violations and excludes infeasible points from the front", () => {
    const report = optimizeMultiObjective(
      SPACE,
      (parameters) => ({ ...fixture(parameters), constraints: { cost: 9 } }),
      { budget: 8, seed: 3 },
    );
    expect(report.feasible).toBe(0);
    expect(report.pareto).toEqual([]);
  });

  it("handles minimize directions and pure Pareto dominance", () => {
    const objectives = [
      { name: "a", direction: "minimize" as const },
      { name: "b", direction: "maximize" as const },
    ];
    const dominated = { ...sample(0.1, 0.1, 2, 1), objectives: { a: 2, b: 1 } };
    const winner = { ...sample(0.2, 0.2, 1, 2), objectives: { a: 1, b: 2 } };
    const tradeoff = { ...sample(0.3, 0.3, 2, 3), objectives: { a: 2, b: 3 } };
    const infeasible = { ...sample(0.4, 0.4, 0, 9, false), objectives: { a: 0, b: 9 } };
    expect(dominates(winner, dominated, objectives)).toBe(true);
    expect(dominates(dominated, winner, objectives)).toBe(false);
    expect(paretoFront([dominated, winner, tradeoff, infeasible], objectives)).toEqual([winner, tradeoff]);
  });

  it("validates space, evaluator output, budget and seed", () => {
    expect(() => optimizeMultiObjective(SPACE, fixture, { budget: 0 })).toThrow(/budget/);
    expect(() => optimizeMultiObjective(SPACE, fixture, { budget: 1.5 })).toThrow(/budget/);
    expect(() => optimizeMultiObjective(SPACE, fixture, { budget: 4, seed: -1 })).toThrow(/seed/);
    expect(() => optimizeMultiObjective({ ...SPACE, objectives: [] }, fixture, { budget: 4 })).toThrow(/objectives/);
    expect(() => optimizeMultiObjective(SPACE, () => ({ objectives: { yield: 1 } }), { budget: 4 })).toThrow(/purity/);
    expect(() => optimizeMultiObjective(SPACE, () => ({ objectives: { yield: 1, purity: Number.NaN } }), { budget: 4 })).toThrow(/purity/);
  });
});
