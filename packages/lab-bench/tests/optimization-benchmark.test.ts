import { describe, expect, it } from "vitest";
import {
  OPTIMIZATION_BENCHMARK_OBJECTIVES,
  OPTIMIZATION_BENCHMARK_POLICIES,
  OPTIMIZATION_BENCHMARK_SEEDS,
  optimizationSectionSha256,
  runOptimizationBenchmark,
  type OptimizationBenchmarkSection,
} from "../src/index.js";

const SHA256_HEX = /^[a-f0-9]{64}$/;

function objective(section: OptimizationBenchmarkSection, objectiveId: string) {
  const found = section.objectives.find((entry) => entry.objective_id === objectiveId);
  expect(found).toBeDefined();
  return found!;
}

describe("optimization benchmark", () => {
  it("runs every policy on every objective across the fixed seeds", async () => {
    const section = await runOptimizationBenchmark();
    expect(section.seeds).toEqual([...OPTIMIZATION_BENCHMARK_SEEDS]);
    expect(section.policies).toEqual([...OPTIMIZATION_BENCHMARK_POLICIES]);
    expect(section.policies).toEqual(["grid", "kernel-ucb", "random"]);
    expect(section.objectives.map((entry) => entry.objective_id)).toEqual(
      OPTIMIZATION_BENCHMARK_OBJECTIVES.map((entry) => entry.objective_id).sort(),
    );

    for (const entry of section.objectives) {
      expect(entry.results.map((result) => result.policy)).toEqual(["grid", "kernel-ucb", "random"]);
      for (const result of entry.results) {
        expect(result.evaluations).toBe(OPTIMIZATION_BENCHMARK_SEEDS.length * entry.objective_spec.max_experiments);
        expect(result.best_value === null || Number.isFinite(result.best_value)).toBe(true);
        expect(result.reproducible).toBe(true);
        expect(result.reproducibility_sha256).toMatch(SHA256_HEX);
      }
    }
  });

  it("is stable across two runs", async () => {
    const first = await runOptimizationBenchmark();
    const second = await runOptimizationBenchmark();
    expect(second).toEqual(first);
    expect(optimizationSectionSha256(second)).toBe(optimizationSectionSha256(first));
  });

  it("never ranks kernel-UCB worse than random on the fixed budget for at least one objective", async () => {
    const section = await runOptimizationBenchmark();
    const comparisons = section.objectives.map((entry) => {
      const kernel = entry.results.find((result) => result.policy === "kernel-ucb");
      const random = entry.results.find((result) => result.policy === "random");
      expect(kernel?.best_value).not.toBeNull();
      expect(random?.best_value).not.toBeNull();
      return (kernel?.best_value ?? Number.POSITIVE_INFINITY) <= (random?.best_value ?? Number.NEGATIVE_INFINITY);
    });
    expect(comparisons).toContain(true);
    // The quadratic objective is centered on the origin, so kernel-UCB's
    // center-first proposal reaches the global optimum of 0.
    expect(objective(section, "quadratic-2d").results.find((result) => result.policy === "kernel-ucb")?.best_value).toBe(0);
  });

  it("respects explicit seeds, policies and objectives", async () => {
    const section = await runOptimizationBenchmark({
      seeds: [11, 3],
      policies: ["random"],
      objectives: [OPTIMIZATION_BENCHMARK_OBJECTIVES[0]!],
    });
    expect(section.seeds).toEqual([3, 11]);
    expect(section.policies).toEqual(["random"]);
    expect(section.objectives).toHaveLength(1);
    expect(section.objectives[0]?.results).toHaveLength(1);
    expect(section.objectives[0]?.results[0]?.evaluations).toBe(2 * OPTIMIZATION_BENCHMARK_OBJECTIVES[0]!.objective_spec.max_experiments);
  });

  it("rejects malformed run inputs", async () => {
    await expect(runOptimizationBenchmark({ seeds: [] })).rejects.toThrow(/seeds/);
    await expect(runOptimizationBenchmark({ seeds: [1, 1] })).rejects.toThrow(/unique/);
    await expect(runOptimizationBenchmark({ seeds: [-1] })).rejects.toThrow(/non-negative/);
    await expect(runOptimizationBenchmark({ policies: ["bayes" as never] })).rejects.toThrow(/unknown optimization benchmark policy/);
    await expect(runOptimizationBenchmark({ objectives: [] })).rejects.toThrow(/objectives/);
    const duplicate = [OPTIMIZATION_BENCHMARK_OBJECTIVES[0]!, OPTIMIZATION_BENCHMARK_OBJECTIVES[0]!];
    await expect(runOptimizationBenchmark({ objectives: duplicate })).rejects.toThrow(/duplicate objective_id/);
  });
});
