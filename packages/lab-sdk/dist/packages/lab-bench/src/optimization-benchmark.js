/**
 * Deterministic policy-comparison benchmark over the existing lab-bench
 * objectives. Runs the built-in random, grid and kernel-UCB policies across
 * fixed seeds and reports best value, evaluation count and a per-policy
 * reproducibility digest. No wall clock is read.
 */
import { KernelUCBPolicy } from "../../lab-optimize/src/index.js";
import { runBenchmark } from "./benchmark.js";
import { sha256 } from "./canonical.js";
import { createObjective } from "./objectives.js";
export const OPTIMIZATION_BENCHMARK_POLICIES = ["grid", "kernel-ucb", "random"];
export const OPTIMIZATION_BENCHMARK_SEEDS = [7, 11];
/** Existing deterministic objectives: smooth quadratic and the Rosenbrock valley. */
export const OPTIMIZATION_BENCHMARK_OBJECTIVES = [
    {
        objective_id: "quadratic-2d",
        objective_spec: {
            kind: "quadratic",
            metric: "squared_error",
            direction: "minimize",
            bounds: { x: { min: -2, max: 2 }, y: { min: -2, max: 2 } },
            max_experiments: 8,
        },
    },
    {
        objective_id: "rosenbrock-2d",
        objective_spec: {
            kind: "rosenbrock",
            metric: "rosenbrock",
            direction: "minimize",
            bounds: { x: { min: -2, max: 2 }, y: { min: -2, max: 2 } },
            max_experiments: 8,
        },
    },
];
/**
 * Fresh-per-execution adapter for KernelUCBPolicy. runBenchmark executes a
 * policy twice from experiment index 0; rebuilding the stateful optimizer on
 * index 0 keeps each execution independent and therefore reproducible.
 */
function createKernelUcbPolicy(seed) {
    let optimizer = null;
    return {
        id: "kernel-ucb",
        version: "lab-optimize",
        propose(context) {
            if (context.experiment_index === 0 || optimizer === null)
                optimizer = new KernelUCBPolicy({ seed });
            return optimizer.propose(context.objective_spec, context.previous_results);
        },
    };
}
function compareIds(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}
function normalizeSeeds(seeds) {
    if (!Array.isArray(seeds) || seeds.length === 0)
        throw new Error("seeds must be a non-empty array");
    if (seeds.some((seed) => !Number.isSafeInteger(seed) || seed < 0)) {
        throw new Error("every seed must be a non-negative safe integer");
    }
    const sorted = [...seeds].sort((left, right) => left - right);
    if (new Set(sorted).size !== sorted.length)
        throw new Error("seeds must be unique");
    return sorted;
}
function normalizePolicies(policies) {
    if (!Array.isArray(policies) || policies.length === 0)
        throw new Error("policies must be a non-empty array");
    policies.forEach((policy) => {
        if (!OPTIMIZATION_BENCHMARK_POLICIES.includes(policy)) {
            throw new Error(`unknown optimization benchmark policy: ${String(policy)}`);
        }
    });
    const sorted = [...new Set(policies)].sort(compareIds);
    if (sorted.length !== policies.length)
        throw new Error("policies must be unique");
    return sorted;
}
function normalizeObjectives(objectives) {
    if (!Array.isArray(objectives) || objectives.length === 0)
        throw new Error("objectives must be a non-empty array");
    const ids = new Set();
    for (const objective of objectives) {
        if (typeof objective?.objective_id !== "string" || objective.objective_id.trim() === "") {
            throw new Error("every objective needs a non-empty objective_id");
        }
        if (ids.has(objective.objective_id))
            throw new Error(`duplicate objective_id: ${objective.objective_id}`);
        ids.add(objective.objective_id);
    }
    return [...objectives].sort((left, right) => compareIds(left.objective_id, right.objective_id));
}
async function runPolicy(objective, policy, seeds) {
    const runs = [];
    for (const seed of seeds) {
        const report = await runBenchmark({
            policy: policy === "kernel-ucb" ? createKernelUcbPolicy(seed) : policy,
            objective_fn: createObjective(objective.objective_spec),
            objective_spec: objective.objective_spec,
            seed,
        });
        runs.push({
            seed,
            best_value: report.best_value,
            experiments: report.experiments.length,
            stopped_reason: report.stopped_reason,
            reproducibility_ok: report.reproducibility_ok,
            experiment_sequence_sha256: report.experiment_sequence_sha256,
        });
    }
    const bestValues = runs
        .map((run) => run.best_value)
        .filter((value) => value !== null);
    return {
        policy,
        best_value: bestValues.length === 0 ? null : Math.min(...bestValues),
        evaluations: runs.reduce((sum, run) => sum + run.experiments, 0),
        reproducible: runs.every((run) => run.reproducibility_ok),
        reproducibility_sha256: sha256({
            objective_id: objective.objective_id,
            policy,
            runs: runs.map((run) => ({
                seed: run.seed,
                best_value: run.best_value,
                experiments: run.experiments,
                stopped_reason: run.stopped_reason,
                experiment_sequence_sha256: run.experiment_sequence_sha256,
            })),
        }),
    };
}
/** Run every policy on every objective for every seed. Output is fully sorted. */
export async function runOptimizationBenchmark(options = {}) {
    const seeds = normalizeSeeds(options.seeds ?? OPTIMIZATION_BENCHMARK_SEEDS);
    const policies = normalizePolicies(options.policies ?? OPTIMIZATION_BENCHMARK_POLICIES);
    const objectives = normalizeObjectives(options.objectives ?? OPTIMIZATION_BENCHMARK_OBJECTIVES);
    const objectiveResults = [];
    for (const objective of objectives) {
        const results = [];
        for (const policy of policies) {
            results.push(await runPolicy(objective, policy, seeds));
        }
        objectiveResults.push({
            objective_id: objective.objective_id,
            objective_spec: objective.objective_spec,
            results,
        });
    }
    return { seeds, policies, objectives: objectiveResults };
}
/** Canonical digest of an optimization section, for cross-run stability checks. */
export function optimizationSectionSha256(section) {
    return sha256(section);
}
