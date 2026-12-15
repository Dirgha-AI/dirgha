import { describe, expect, it } from "vitest";
import {
  comparePolicies,
  createObjective,
  runBenchmark,
  verifyReproducibility,
  type BenchmarkObjectiveSpec,
  type BenchmarkPolicy,
} from "../src/index.js";

function spec(overrides: Partial<BenchmarkObjectiveSpec> = {}): BenchmarkObjectiveSpec {
  return {
    kind: "quadratic",
    metric: "error",
    direction: "minimize",
    bounds: { x: { min: -5, max: 5 } },
    max_experiments: 4,
    ...overrides,
  };
}

function fixedPolicy(id: string, x: number, cost = 0): BenchmarkPolicy {
  return { id, propose: () => ({ parameters: { x }, cost_cents: cost }) };
}

describe("comparePolicies", () => {
  it("returns per-policy aggregates and a deterministic winner", async () => {
    const objectiveSpec = spec();
    const comparison = await comparePolicies([fixedPolicy("edge", 5), fixedPolicy("center", 0)], [1, 2], createObjective(objectiveSpec), objectiveSpec);
    expect(comparison.policies).toHaveLength(2);
    expect(comparison.reports).toHaveLength(4);
    expect(comparison.policies.find((policy) => policy.policy === "center")).toMatchObject({
      runs: 2,
      mean_best_value: 0,
      mean_experiments: 4,
      target_hit_rate: 0,
      reproducibility_rate: 1,
    });
    expect(comparison.winner).toBe("center");
  });

  it("prioritizes target hit rate over best value", async () => {
    const objectiveSpec = spec({ target: 1 });
    const comparison = await comparePolicies([fixedPolicy("miss", 2), fixedPolicy("hit", 1)], [1], createObjective(objectiveSpec), objectiveSpec);
    expect(comparison.policies.find((policy) => policy.policy === "hit")?.target_hit_rate).toBe(1);
    expect(comparison.policies.find((policy) => policy.policy === "miss")?.target_hit_rate).toBe(0);
    expect(comparison.winner).toBe("hit");
  });

  it("uses cost to target as a tie breaker", async () => {
    const objectiveSpec = spec({ target: 0 });
    const comparison = await comparePolicies([fixedPolicy("expensive", 0, 9), fixedPolicy("cheap", 0, 2)], [1], createObjective(objectiveSpec), objectiveSpec);
    expect(comparison.winner).toBe("cheap");
    expect(comparison.policies.find((policy) => policy.policy === "cheap")?.mean_cost_to_target).toBe(2);
  });

  it("supports built-in policy names", async () => {
    const objectiveSpec = spec();
    const comparison = await comparePolicies(["random", "grid"], [1], createObjective(objectiveSpec), objectiveSpec);
    expect(comparison.policies.map((policy) => policy.policy)).toEqual(["random", "grid"]);
  });

  it("rejects empty policy and seed lists", async () => {
    const objectiveSpec = spec();
    await expect(comparePolicies([], [1], createObjective(objectiveSpec), objectiveSpec)).rejects.toThrow(/policies/);
    await expect(comparePolicies(["random"], [], createObjective(objectiveSpec), objectiveSpec)).rejects.toThrow(/seeds/);
  });

  it("rejects duplicate policy ids", async () => {
    const objectiveSpec = spec();
    await expect(comparePolicies([fixedPolicy("same", 0), fixedPolicy("same", 1)], [1], createObjective(objectiveSpec), objectiveSpec)).rejects.toThrow(/unique/);
  });
});

describe("verifyReproducibility", () => {
  it("accepts identical reports", async () => {
    const objectiveSpec = spec();
    const input = { policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 11 };
    const a = await runBenchmark(input);
    const b = await runBenchmark(input);
    expect(verifyReproducibility(a, b)).toMatchObject({ ok: true, identity_matches: true, experiment_sequences_match: true, metrics_match: true });
  });

  it("detects different experiment sequences", async () => {
    const objectiveSpec = spec();
    const a = await runBenchmark({ policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 11 });
    const b = await runBenchmark({ policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 12 });
    const result = verifyReproducibility(a, b);
    expect(result.ok).toBe(false);
    expect(result.experiment_sequences_match).toBe(false);
  });

  it("detects metric differences even when the trace is unchanged", async () => {
    const objectiveSpec = spec();
    const a = await runBenchmark({ policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 11 });
    const b = { ...a, total_cost_cents: a.total_cost_cents + 1 };
    const result = verifyReproducibility(a, b);
    expect(result.ok).toBe(false);
    expect(result.experiment_sequences_match).toBe(true);
    expect(result.metrics_match).toBe(false);
  });

  it("detects run identity differences", async () => {
    const objectiveSpec = spec();
    const a = await runBenchmark({ policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 11 });
    const result = verifyReproducibility(a, { ...a, seed: 12 });
    expect(result.ok).toBe(false);
    expect(result.identity_matches).toBe(false);
  });

  it("canonicalizes parameter key order", async () => {
    const objectiveSpec = spec({ bounds: { x: { min: -1, max: 1 }, y: { min: -1, max: 1 } } });
    const a = await runBenchmark({
      policy: { id: "fixed", propose: () => ({ parameters: { x: 0, y: 0 } }) },
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 1,
    });
    expect(a.experiments.length).toBeGreaterThan(0);
    const b = {
      ...a,
      experiments: a.experiments.map((experiment) => ({
        ...experiment,
        parameters: { y: experiment.parameters.y ?? 0, x: experiment.parameters.x ?? 0 },
      })),
    };
    expect(verifyReproducibility(a, b).ok).toBe(true);
  });
});
