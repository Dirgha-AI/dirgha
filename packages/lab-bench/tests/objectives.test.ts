import { describe, expect, it } from "vitest";
import {
  createObjective,
  noisyQuadratic,
  quadratic,
  rosenbrock,
  validateBenchmarkObjectiveSpec,
  type BenchmarkObjectiveSpec,
} from "../src/index.js";

function spec(overrides: Partial<BenchmarkObjectiveSpec> = {}): BenchmarkObjectiveSpec {
  return {
    kind: "quadratic",
    metric: "error",
    direction: "minimize",
    bounds: { x: { min: -5, max: 5 }, y: { min: -5, max: 5 } },
    max_experiments: 10,
    ...overrides,
  };
}

describe("benchmark objectives", () => {
  it("computes quadratic value at zero", () => {
    expect(quadratic({ x: 0, y: 0 })).toBe(0);
  });

  it("computes quadratic distance from a configured optimum", () => {
    expect(quadratic({ x: 4, y: -2 }, spec({ optimum: [1, 3] }))).toBe(34);
  });

  it("rejects missing or extra quadratic parameters", () => {
    expect(() => quadratic({ x: 1 }, spec())).toThrow(/must match bounds/);
    expect(() => quadratic({ x: 1, y: 2, z: 3 }, spec())).toThrow(/must match bounds/);
  });

  it("produces identical noisy values for the same seed and index", () => {
    const context = { seed: 42, experiment_index: 3, noise_scale: 0.5 };
    expect(noisyQuadratic({ x: 1, y: 2 }, context)).toBe(noisyQuadratic({ x: 1, y: 2 }, context));
  });

  it("changes noisy values when the seed changes", () => {
    expect(noisyQuadratic({ x: 1 }, { seed: 1, experiment_index: 0 })).not.toBe(
      noisyQuadratic({ x: 1 }, { seed: 2, experiment_index: 0 }),
    );
  });

  it("supports zero noise scale", () => {
    expect(noisyQuadratic({ x: 3, y: 4 }, { seed: 9, experiment_index: 2, noise_scale: 0 })).toBe(25);
  });

  it("computes the Rosenbrock minimum", () => {
    expect(rosenbrock({ x: 1, y: 1 })).toBe(0);
    expect(rosenbrock({ x: 0, y: 0 })).toBe(1);
  });

  it("rejects Rosenbrock dimensions other than two", () => {
    expect(() => rosenbrock({ x: 1 })).toThrow(/exactly two/);
    expect(() => rosenbrock({ x: 1, y: 1, z: 1 })).toThrow(/exactly two/);
  });

  it("binds every supported objective through createObjective", async () => {
    const context = { spec: spec(), seed: 4, experiment_index: 0 };
    expect(await createObjective(spec())({ x: 2, y: 3 }, context)).toBe(13);
    expect(await createObjective(spec({ kind: "noisy-quadratic", noise_scale: 0 }))({ x: 2, y: 3 }, context)).toBe(13);
    expect(await createObjective(spec({ kind: "rosenbrock" }))({ x: 1, y: 1 }, context)).toBe(0);
  });
});

describe("objective spec validation", () => {
  it("rejects an unknown objective kind", () => {
    const invalid = { ...spec(), kind: "unknown" } as unknown as BenchmarkObjectiveSpec;
    expect(validateBenchmarkObjectiveSpec(invalid)).toContain("kind must be quadratic, noisy-quadratic, or rosenbrock");
  });

  it("rejects a non-positive experiment budget", () => {
    expect(validateBenchmarkObjectiveSpec(spec({ max_experiments: 0 }))).toContain("max_experiments must be a positive integer");
  });

  it("rejects Rosenbrock without exactly two bounds", () => {
    expect(validateBenchmarkObjectiveSpec(spec({ kind: "rosenbrock", bounds: { x: { min: 0, max: 1 } } }))).toContain(
      "rosenbrock requires exactly two bounded parameters",
    );
  });

  it("rejects an optimum with the wrong coordinate count", () => {
    expect(validateBenchmarkObjectiveSpec(spec({ optimum: [0] }))).toContain(
      "optimum must contain one finite coordinate per alphabetically sorted bound",
    );
  });

  it("rejects negative noise and noise on deterministic objectives", () => {
    expect(validateBenchmarkObjectiveSpec(spec({ kind: "noisy-quadratic", noise_scale: -1 }))).toContain(
      "noise_scale must be non-negative",
    );
    expect(validateBenchmarkObjectiveSpec(spec({ noise_scale: 1 }))).toContain("noise_scale is only valid for noisy-quadratic");
  });
});
