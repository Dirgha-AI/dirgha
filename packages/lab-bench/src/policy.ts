/** Built-in benchmark policies and adapters for @dirgha/lab-optimize. */

import { RandomPolicy, type OptimizationPolicyBase } from "../../lab-optimize/src/index.js";
import type { PolicyProposalContext } from "./types.js";

export interface BenchmarkProposal {
  readonly parameters: Readonly<Record<string, number>>;
  readonly rationale?: string;
  readonly cost_cents?: number;
}

/**
 * Benchmark policy seam. Policies should be pure: every run invokes propose
 * from experiment_index 0. External lab-optimize policies are also accepted.
 */
export interface BenchmarkPolicy {
  readonly id: string;
  readonly version?: string;
  propose(
    context: PolicyProposalContext,
  ): BenchmarkProposal | Readonly<Record<string, number>> | null | Promise<BenchmarkProposal | Readonly<Record<string, number>> | null>;
}

export function createRandomPolicy(seed = 0): BenchmarkPolicy {
  const optimizer = new RandomPolicy({ seed: seed >>> 0 });
  return {
    id: "random",
    version: "1.0.0",
    propose(context) {
      return optimizer.propose(context.objective_spec, context.previous_results);
    },
  };
}

export function createGridPolicy(pointsPerDimension = 5): BenchmarkPolicy {
  if (!Number.isInteger(pointsPerDimension) || pointsPerDimension < 2) {
    throw new Error("grid pointsPerDimension must be an integer >= 2");
  }
  return {
    id: "grid",
    version: "1.0.0",
    propose(context) {
      const names = Object.keys(context.objective_spec.bounds).sort();
      let remainder = context.experiment_index;
      const parameters: Record<string, number> = {};
      for (const name of names) {
        const bound = context.objective_spec.bounds[name];
        if (bound === undefined) throw new Error(`missing bound ${name}`);
        const point = remainder % pointsPerDimension;
        remainder = Math.floor(remainder / pointsPerDimension);
        parameters[name] = pointsPerDimension === 1 ? (bound.min + bound.max) / 2 : bound.min + (point / (pointsPerDimension - 1)) * (bound.max - bound.min);
      }
      if (remainder > 0) return null;
      return { parameters, rationale: `deterministic ${pointsPerDimension}-point grid proposal` };
    },
  };
}

export function resolveBenchmarkPolicy(policy: string | BenchmarkPolicy | OptimizationPolicyBase, seed = 0): BenchmarkPolicy {
  if (typeof policy === "string") {
    if (policy === "random") return createRandomPolicy(seed);
    if (policy === "grid") return createGridPolicy();
    throw new Error(`unknown benchmark policy: ${policy}`);
  }
  if (!policy || typeof policy.propose !== "function") throw new Error("policy must have a propose function");
  if ("id" in policy && typeof policy.id === "string" && policy.id.trim() !== "") return policy as BenchmarkPolicy;

  const optimizer = policy as OptimizationPolicyBase;
  const className = optimizer.constructor?.name;
  return {
    id: className && className.length > 0 ? className : "external-optimizer",
    version: "lab-optimize",
    propose(context) {
      return optimizer.propose(context.objective_spec, context.previous_results);
    },
  };
}
