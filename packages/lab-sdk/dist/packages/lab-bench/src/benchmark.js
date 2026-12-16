/** Deterministic benchmark execution and policy comparison. */
import { canonicalJson, sha256 } from "./canonical.js";
import { assertBenchmarkObjectiveSpec } from "./objectives.js";
import { resolveBenchmarkPolicy } from "./policy.js";
import { verifyReproducibility } from "./reproducibility.js";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validateParameters(parameters, spec) {
    const errors = [];
    const names = Object.keys(spec.bounds).sort();
    const supplied = Object.keys(parameters).sort();
    if (supplied.length !== names.length || supplied.some((name, index) => name !== names[index])) {
        errors.push(`parameters must match bounds: ${names.join(", ")}`);
    }
    for (const name of names) {
        const value = parameters[name];
        const bound = spec.bounds[name];
        if (value === undefined || !Number.isFinite(value))
            errors.push(`parameter ${name} must be finite`);
        else if (bound !== undefined && (value < bound.min || value > bound.max))
            errors.push(`parameter ${name} is outside its bound`);
    }
    return errors;
}
function normalizeProposal(value) {
    if (isRecord(value) && isRecord(value.parameters))
        return value;
    return { parameters: value, rationale: "custom policy proposal" };
}
function failureReport(policy, input, spec, experiments, bestParameters, totalCost, stoppedReason, errors) {
    const best = experiments.length === 0 ? null : experiments.reduce((current, experiment) => experiment.value < current.value ? experiment : current).value;
    const canonical = canonicalJson(experiments.map(({ experiment_id, parameters, value, cost_cents, raw_sha256 }) => ({ experiment_id, parameters, value, cost_cents, raw_sha256 })));
    return {
        policy: policy.id,
        policy_version: policy.version ?? "unversioned",
        seed: input.seed,
        objective_spec: spec,
        experiments,
        best_value: best,
        best_parameters: bestParameters,
        experiments_to_target: null,
        cost_to_target: null,
        total_cost_cents: totalCost,
        stopped_reason: stoppedReason,
        reproducibility_ok: false,
        canonical_experiment_sequence: canonical,
        experiment_sequence_sha256: sha256(JSON.parse(canonical)),
        errors,
    };
}
async function executeOnce(input) {
    const spec = input.objective_spec;
    assertBenchmarkObjectiveSpec(spec);
    if (typeof input.objective_fn !== "function")
        throw new Error("objective_fn must be a function");
    if (!Number.isSafeInteger(input.seed))
        throw new Error("seed must be a safe integer");
    const costPerExperiment = input.cost_per_experiment ?? 0;
    if (!Number.isFinite(costPerExperiment) || costPerExperiment < 0)
        throw new Error("cost_per_experiment must be non-negative");
    const policy = resolveBenchmarkPolicy(input.policy, input.seed);
    if (policy.version !== undefined && (typeof policy.version !== "string" || policy.version.trim() === "")) {
        throw new Error("policy version must be a non-empty string when supplied");
    }
    const experiments = [];
    let bestValue = null;
    let bestParameters = null;
    let totalCost = 0;
    let experimentsToTarget = null;
    let costToTarget = null;
    for (let index = 0; index < spec.max_experiments; index += 1) {
        if (spec.max_cost_cents !== undefined && totalCost + costPerExperiment > spec.max_cost_cents) {
            return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "budget_cost", ["next experiment exceeds max_cost_cents"]);
        }
        let proposal;
        try {
            const proposed = await policy.propose({
                seed: input.seed,
                objective_spec: spec,
                experiment_index: index,
                previous_results: experiments,
            });
            if (proposed === null) {
                return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "policy_stop", ["policy requested stop"]);
            }
            proposal = normalizeProposal(proposed);
        }
        catch (error) {
            return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "proposer_failure", [error instanceof Error ? error.message : String(error)]);
        }
        const parameterErrors = validateParameters(proposal.parameters, spec);
        const experimentCost = proposal.cost_cents ?? costPerExperiment;
        if (!Number.isFinite(experimentCost) || experimentCost < 0)
            parameterErrors.push("proposal cost_cents must be non-negative");
        if (spec.max_cost_cents !== undefined && totalCost + experimentCost > spec.max_cost_cents) {
            return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "budget_cost", ["next experiment exceeds max_cost_cents"]);
        }
        if (parameterErrors.length > 0) {
            return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "proposer_failure", parameterErrors);
        }
        let value;
        try {
            value = await input.objective_fn(proposal.parameters, { spec, seed: input.seed, experiment_index: index });
        }
        catch (error) {
            return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "instrument_failure", [error instanceof Error ? error.message : String(error)]);
        }
        if (!Number.isFinite(value)) {
            return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "instrument_failure", ["objective returned a non-finite value"]);
        }
        const experimentId = `${policy.id}:${input.seed}:${index + 1}`;
        const rationale = proposal.rationale ?? "benchmark experiment";
        if (typeof rationale !== "string") {
            return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "proposer_failure", ["proposal rationale must be a string"]);
        }
        const experiment = {
            experiment_id: experimentId,
            parameters: { ...proposal.parameters },
            value,
            cost_cents: experimentCost,
            rationale,
            raw_sha256: sha256({ experiment_id: experimentId, parameters: proposal.parameters, value, cost_cents: experimentCost, rationale }),
        };
        experiments.push(experiment);
        totalCost += experimentCost;
        if (bestValue === null || value < bestValue) {
            bestValue = value;
            bestParameters = { ...proposal.parameters };
        }
        if (spec.target !== undefined && value <= spec.target) {
            experimentsToTarget = experiments.length;
            costToTarget = totalCost;
            return {
                ...failureReport(policy, input, spec, experiments, bestParameters, totalCost, "target_reached", []),
                experiments_to_target: experiments.length,
                cost_to_target: totalCost,
            };
        }
    }
    return failureReport(policy, input, spec, experiments, bestParameters, totalCost, "budget_experiments", []);
}
/**
 * Run a pure policy/objective twice, report the first trace, and measure whether
 * the second canonical trace and metrics are identical.
 */
export async function runBenchmark(input) {
    const first = await executeOnce(input);
    const second = await executeOnce(input);
    const verification = verifyReproducibility(first, second);
    return { ...first, reproducibility_ok: verification.ok };
}
function mean(values) {
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function nullableMean(values) {
    const present = values.filter((value) => value !== null);
    return present.length === 0 ? null : mean(present);
}
function aggregate(policy, reports) {
    const targets = reports.map((report) => report.experiments_to_target);
    const costs = reports.map((report) => report.cost_to_target);
    return {
        policy,
        runs: reports.length,
        mean_best_value: mean(reports.map((report) => report.best_value ?? Number.POSITIVE_INFINITY)),
        mean_experiments: mean(reports.map((report) => report.experiments.length)),
        mean_total_cost_cents: mean(reports.map((report) => report.total_cost_cents)),
        mean_experiments_to_target: nullableMean(targets),
        mean_cost_to_target: nullableMean(costs),
        target_hit_rate: targets.filter((value) => value !== null).length / reports.length,
        reproducibility_rate: reports.filter((report) => report.reproducibility_ok).length / reports.length,
    };
}
function compareAggregates(a, b, hasTarget) {
    if (hasTarget && a.target_hit_rate !== b.target_hit_rate)
        return b.target_hit_rate - a.target_hit_rate;
    if (hasTarget) {
        const aExperiments = a.mean_experiments_to_target ?? Number.POSITIVE_INFINITY;
        const bExperiments = b.mean_experiments_to_target ?? Number.POSITIVE_INFINITY;
        if (aExperiments !== bExperiments)
            return aExperiments - bExperiments;
        const aCost = a.mean_cost_to_target ?? Number.POSITIVE_INFINITY;
        const bCost = b.mean_cost_to_target ?? Number.POSITIVE_INFINITY;
        if (aCost !== bCost)
            return aCost - bCost;
    }
    if (a.mean_best_value !== b.mean_best_value)
        return a.mean_best_value - b.mean_best_value;
    if (a.mean_experiments !== b.mean_experiments)
        return a.mean_experiments - b.mean_experiments;
    if (a.mean_total_cost_cents !== b.mean_total_cost_cents)
        return a.mean_total_cost_cents - b.mean_total_cost_cents;
    return a.policy < b.policy ? -1 : a.policy > b.policy ? 1 : 0;
}
export async function comparePolicies(policies, seeds, objective_fn, objective_spec) {
    assertBenchmarkObjectiveSpec(objective_spec);
    if (policies.length === 0)
        throw new Error("policies must not be empty");
    if (seeds.length === 0)
        throw new Error("seeds must not be empty");
    if (seeds.some((seed) => !Number.isSafeInteger(seed)))
        throw new Error("every seed must be a safe integer");
    const ids = policies.map((policy) => resolveBenchmarkPolicy(policy).id);
    if (ids.some((id) => typeof id !== "string" || id.trim() === "") || new Set(ids).size !== ids.length) {
        throw new Error("policy ids must be non-empty and unique");
    }
    const reports = [];
    const aggregates = [];
    for (let index = 0; index < policies.length; index += 1) {
        const policy = policies[index];
        if (policy === undefined)
            continue;
        const policyReports = [];
        for (const seed of seeds) {
            const report = await runBenchmark({ policy, objective_fn, objective_spec, seed });
            reports.push(report);
            policyReports.push(report);
        }
        aggregates.push(aggregate(resolveBenchmarkPolicy(policy).id, policyReports));
    }
    const winner = [...aggregates].sort((a, b) => compareAggregates(a, b, objective_spec.target !== undefined))[0]?.policy ?? null;
    return { objective_spec, seeds: [...seeds], policies: aggregates, winner, reports };
}
