import { describe, expect, it } from "vitest";
import { RandomPolicy } from "../../lab-optimize/src/index.js";
import {
  createObjective,
  runBenchmark,
  type BenchmarkObjectiveSpec,
  type BenchmarkPolicy,
  type PolicyProposalContext,
} from "../src/index.js";

function spec(overrides: Partial<BenchmarkObjectiveSpec> = {}): BenchmarkObjectiveSpec {
  return {
    kind: "quadratic",
    metric: "error",
    direction: "minimize",
    bounds: { x: { min: -5, max: 5 } },
    max_experiments: 5,
    ...overrides,
  };
}

function fixedPolicy(value: number, cost_cents?: number): BenchmarkPolicy {
  return {
    id: "fixed",
    version: "1.0.0",
    propose: () => ({ parameters: { x: value }, rationale: "fixed test proposal", cost_cents }),
  };
}

describe("runBenchmark", () => {
  it("stops immediately when the first experiment reaches target", async () => {
    const objectiveSpec = spec({ target: 0 });
    const report = await runBenchmark({ policy: fixedPolicy(0), objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 1 });
    expect(report).toMatchObject({
      best_value: 0,
      experiments_to_target: 1,
      cost_to_target: 0,
      total_cost_cents: 0,
      stopped_reason: "target_reached",
      reproducibility_ok: true,
    });
    expect(report.experiments).toHaveLength(1);
  });

  it("counts the target experiment and cumulative cost correctly", async () => {
    const objectiveSpec = spec({ target: 4 });
    const report = await runBenchmark({
      policy: { id: "sequence", propose: ({ experiment_index }: PolicyProposalContext) => ({ parameters: { x: 3 - experiment_index } }) },
      // x = 3, 2: squared errors 9, 4, so the second observation reaches target 4.
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 1,
      cost_per_experiment: 2,
    });
    expect(report.experiments_to_target).toBe(2);
    expect(report.cost_to_target).toBe(4);
    expect(report.total_cost_cents).toBe(4);
  });

  it("stops at the experiment budget when target is not reached", async () => {
    const objectiveSpec = spec({ max_experiments: 3, target: 0 });
    const report = await runBenchmark({ policy: fixedPolicy(2), objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 1 });
    expect(report.experiments).toHaveLength(3);
    expect(report.stopped_reason).toBe("budget_experiments");
    expect(report.experiments_to_target).toBeNull();
    expect(report.cost_to_target).toBeNull();
  });

  it("stops before an experiment that would exceed the cost budget", async () => {
    const objectiveSpec = spec({ max_cost_cents: 3, target: 0 });
    const report = await runBenchmark({
      policy: fixedPolicy(2),
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 1,
      cost_per_experiment: 2,
    });
    expect(report.experiments).toHaveLength(1);
    expect(report.total_cost_cents).toBe(2);
    expect(report.stopped_reason).toBe("budget_cost");
  });

  it("does no work when the cost budget cannot fund one experiment", async () => {
    const objectiveSpec = spec({ max_cost_cents: 1 });
    const report = await runBenchmark({
      policy: fixedPolicy(0),
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 1,
      cost_per_experiment: 2,
    });
    expect(report.experiments).toHaveLength(0);
    expect(report.best_value).toBeNull();
    expect(report.total_cost_cents).toBe(0);
    expect(report.stopped_reason).toBe("budget_cost");
  });

  it("allows an experiment that exactly exhausts the cost budget", async () => {
    const objectiveSpec = spec({ max_cost_cents: 2, target: 0 });
    const report = await runBenchmark({
      policy: fixedPolicy(0),
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 1,
      cost_per_experiment: 2,
    });
    expect(report.stopped_reason).toBe("target_reached");
    expect(report.total_cost_cents).toBe(2);
  });

  it("honors proposal-specific costs", async () => {
    const objectiveSpec = spec({ max_cost_cents: 10, target: 0 });
    const report = await runBenchmark({
      policy: fixedPolicy(0, 7),
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 1,
      cost_per_experiment: 2,
    });
    expect(report.total_cost_cents).toBe(7);
    expect(report.cost_to_target).toBe(7);
  });

  it("tracks the best value and parameters", async () => {
    const objectiveSpec = spec();
    const report = await runBenchmark({
      policy: { id: "sequence", propose: ({ experiment_index }: PolicyProposalContext) => ({ parameters: { x: experiment_index + 1 } }) },
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 1,
    });
    expect(report.best_value).toBe(1);
    expect(report.best_parameters).toEqual({ x: 1 });
  });

  it("supports a policy-requested stop", async () => {
    const objectiveSpec = spec();
    const report = await runBenchmark({ policy: { id: "stop", propose: () => null }, objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 1 });
    expect(report.stopped_reason).toBe("policy_stop");
    expect(report.experiments).toHaveLength(0);
  });

  it("fails closed on out-of-bounds proposals", async () => {
    const objectiveSpec = spec();
    const report = await runBenchmark({ policy: fixedPolicy(99), objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 1 });
    expect(report.stopped_reason).toBe("proposer_failure");
    expect(report.experiments).toHaveLength(0);
    expect(report.errors.join(" ")).toContain("outside its bound");
  });

  it("reports objective exceptions as instrument failures", async () => {
    const objectiveSpec = spec();
    const report = await runBenchmark({
      policy: fixedPolicy(0),
      objective_fn: () => { throw new Error("sensor offline"); },
      objective_spec: objectiveSpec,
      seed: 1,
    });
    expect(report.stopped_reason).toBe("instrument_failure");
    expect(report.errors).toContain("sensor offline");
  });

  it("rejects non-finite objective values", async () => {
    const objectiveSpec = spec();
    const report = await runBenchmark({ policy: fixedPolicy(0), objective_fn: () => Number.NaN, objective_spec: objectiveSpec, seed: 1 });
    expect(report.stopped_reason).toBe("instrument_failure");
  });

  it("reproduces the same trace for the same seed", async () => {
    const objectiveSpec = spec();
    const input = { policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 7 };
    const a = await runBenchmark(input);
    const b = await runBenchmark(input);
    expect(a.experiments).toEqual(b.experiments);
    expect(a.experiment_sequence_sha256).toBe(b.experiment_sequence_sha256);
    expect(a.reproducibility_ok).toBe(true);
  });

  it("changes random proposals for different seeds", async () => {
    const objectiveSpec = spec();
    const a = await runBenchmark({ policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 7 });
    const b = await runBenchmark({ policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 8 });
    expect(a.experiments[0]?.parameters).not.toEqual(b.experiments[0]?.parameters);
  });

  it("keeps built-in random proposals within bounds", async () => {
    const objectiveSpec = spec({ bounds: { x: { min: -2, max: 3 }, y: { min: 10, max: 10 } }, max_experiments: 12 });
    const report = await runBenchmark({ policy: "random", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 3 });
    expect(report.experiments).toHaveLength(12);
    for (const experiment of report.experiments) {
      expect(experiment.parameters.x).toBeGreaterThanOrEqual(-2);
      expect(experiment.parameters.x).toBeLessThanOrEqual(3);
      expect(experiment.parameters.y).toBe(10);
    }
  });

  it("lets a finite grid request policy_stop after exhaustion", async () => {
    const objectiveSpec = spec({ max_experiments: 10 });
    const report = await runBenchmark({ policy: "grid", objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 3 });
    expect(report.experiments).toHaveLength(5);
    expect(report.stopped_reason).toBe("policy_stop");
  });

  it("adapts an external lab-optimize policy", async () => {
    const objectiveSpec = spec({ max_experiments: 2 });
    const report = await runBenchmark({
      policy: new RandomPolicy({ seed: 5 }),
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 5,
    });
    expect(report.policy).toBe("RandomPolicy");
    expect(report.policy_version).toBe("lab-optimize");
    expect(report.experiments).toHaveLength(2);
    expect(report.reproducibility_ok).toBe(false);
  });

  it("detects a stateful non-reproducible policy automatically", async () => {
    let calls = 0;
    const objectiveSpec = spec({ max_experiments: 2 });
    const report = await runBenchmark({
      policy: { id: "stateful", propose: () => ({ parameters: { x: calls++ } }) },
      objective_fn: createObjective(objectiveSpec),
      objective_spec: objectiveSpec,
      seed: 1,
    });
    expect(report.reproducibility_ok).toBe(false);
  });

  it("rejects invalid objective specs", async () => {
    const objectiveSpec = spec({ max_experiments: 0 });
    await expect(runBenchmark({ policy: fixedPolicy(0), objective_fn: createObjective as never, objective_spec: objectiveSpec, seed: 1 })).rejects.toThrow(
      /invalid objective spec/,
    );
  });

  it("rejects invalid seeds and experiment costs", async () => {
    const objectiveSpec = spec();
    await expect(runBenchmark({ policy: fixedPolicy(0), objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 1.5 })).rejects.toThrow(/seed/);
    await expect(runBenchmark({ policy: fixedPolicy(0), objective_fn: createObjective(objectiveSpec), objective_spec: objectiveSpec, seed: 1, cost_per_experiment: -1 })).rejects.toThrow(/cost_per_experiment/);
  });
});
