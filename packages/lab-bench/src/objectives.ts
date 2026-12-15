/** Deterministic minimization objectives. No global random state is used. */

import { validateCampaignObjective } from "../../lab-contracts/src/index.js";
import { sha256 } from "./canonical.js";
import type {
  BenchmarkObjectiveFn,
  BenchmarkObjectiveKind,
  BenchmarkObjectiveSpec,
  ObjectiveContext,
} from "./types.js";

export function validateBenchmarkObjectiveSpec(spec: BenchmarkObjectiveSpec): string[] {
  const errors = validateCampaignObjective(spec);
  const kinds: readonly BenchmarkObjectiveKind[] = ["quadratic", "noisy-quadratic", "rosenbrock"];
  if (!kinds.includes(spec.kind)) errors.push("kind must be quadratic, noisy-quadratic, or rosenbrock");
  if (spec.direction !== "minimize") errors.push("benchmark objective direction must be minimize");

  const names = Object.keys(spec.bounds).sort();
  if (spec.kind === "rosenbrock" && names.length !== 2) {
    errors.push("rosenbrock requires exactly two bounded parameters");
  }
  if (spec.optimum !== undefined) {
    if (!Array.isArray(spec.optimum) || spec.optimum.length !== names.length || spec.optimum.some((value) => !Number.isFinite(value))) {
      errors.push("optimum must contain one finite coordinate per alphabetically sorted bound");
    }
  }
  if (spec.noise_scale !== undefined && spec.kind !== "noisy-quadratic") {
    errors.push("noise_scale is only valid for noisy-quadratic");
  }
  if (spec.kind === "noisy-quadratic" && spec.noise_scale !== undefined && (!Number.isFinite(spec.noise_scale) || spec.noise_scale < 0)) {
    errors.push("noise_scale must be non-negative");
  }
  return errors;
}

export function assertBenchmarkObjectiveSpec(spec: BenchmarkObjectiveSpec): void {
  const errors = validateBenchmarkObjectiveSpec(spec);
  if (errors.length > 0) throw new Error(`invalid objective spec: ${errors.join("; ")}`);
}

function sortedBounds(spec?: BenchmarkObjectiveSpec): string[] {
  return spec === undefined ? [] : Object.keys(spec.bounds).sort();
}

function coordinates(parameters: Readonly<Record<string, number>>, spec?: BenchmarkObjectiveSpec): number[] {
  const names = spec === undefined ? Object.keys(parameters).sort() : sortedBounds(spec);
  if (names.length === 0) throw new Error("objective requires at least one parameter");
  const supplied = Object.keys(parameters).sort();
  if (supplied.length !== names.length || supplied.some((name, index) => name !== names[index])) {
    throw new Error(`objective parameters must match bounds: ${names.join(", ")}`);
  }
  return names.map((name) => {
    const value = parameters[name];
    if (value === undefined || !Number.isFinite(value)) throw new Error(`objective parameter ${name} must be finite`);
    return value;
  });
}

function optimum(spec: BenchmarkObjectiveSpec | undefined, size: number): number[] {
  if (spec?.optimum !== undefined) return [...spec.optimum];
  return Array.from({ length: size }, () => 0);
}

/** Sum of squared distances from zero (or spec.optimum). */
export function quadratic(parameters: Readonly<Record<string, number>>, spec?: BenchmarkObjectiveSpec): number {
  const values = coordinates(parameters, spec);
  const center = optimum(spec, values.length);
  return values.reduce((sum, value, index) => sum + (value - (center[index] ?? 0)) ** 2, 0);
}

function uniformFromDigest(seed: number, index: number): number {
  const digest = sha256({ seed, index });
  return Number.parseInt(digest.slice(0, 8), 16) / 0x1_0000_0000;
}

/** Quadratic plus Gaussian noise derived only from seed and experiment index. */
export function noisyQuadratic(
  parameters: Readonly<Record<string, number>>,
  context: { readonly spec?: BenchmarkObjectiveSpec; readonly seed?: number; readonly experiment_index?: number; readonly noise_scale?: number } = {},
): number {
  const values = coordinates(parameters, context.spec);
  const center = optimum(context.spec, values.length);
  const base = values.reduce((sum, value, index) => sum + (value - (center[index] ?? 0)) ** 2, 0);
  const seed = context.seed ?? 0;
  const index = context.experiment_index ?? 0;
  const scale = context.spec?.noise_scale ?? context.noise_scale ?? 0.1;
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(index) || index < 0) {
    throw new Error("noise seed must be a safe integer and experiment_index a non-negative safe integer");
  }
  if (!Number.isFinite(scale) || scale < 0) throw new Error("noise_scale must be non-negative");
  const u1 = (uniformFromDigest(seed, index) + 0.5) / 0x1_0000_0000;
  const u2 = (uniformFromDigest(seed, index + 1) + 0.5) / 0x1_0000_0000;
  const standardNormal = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return base + scale * standardNormal;
}

/** Classic two-dimensional Rosenbrock valley. */
export function rosenbrock(parameters: Readonly<Record<string, number>>, spec?: BenchmarkObjectiveSpec): number {
  const values = coordinates(parameters, spec);
  if (values.length !== 2) throw new Error("rosenbrock requires exactly two parameters");
  const [x, y] = values;
  if (x === undefined || y === undefined) throw new Error("rosenbrock requires exactly two parameters");
  return (1 - x) ** 2 + 100 * (y - x ** 2) ** 2;
}

/** Bind an objective specification to a function usable by runBenchmark. */
export function createObjective(spec: BenchmarkObjectiveSpec): BenchmarkObjectiveFn {
  assertBenchmarkObjectiveSpec(spec);
  return (parameters, context) => {
    switch (spec.kind) {
      case "quadratic":
        return quadratic(parameters, spec);
      case "noisy-quadratic":
        return noisyQuadratic(parameters, { ...context, spec });
      case "rosenbrock":
        return rosenbrock(parameters, spec);
    }
  };
}
