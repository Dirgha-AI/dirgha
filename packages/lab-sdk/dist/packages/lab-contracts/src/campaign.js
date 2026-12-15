/** Closed-loop campaign and optimization contracts. */
export const OPTIMIZATION_POLICIES = ["random", "grid", "kernel-ucb"];
export const CAMPAIGN_STOP_REASONS = ["target_reached", "budget_experiments", "budget_cost", "wallclock", "policy_stop", "instrument_failure", "proposer_failure"];
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}
export function validateCampaignObjective(raw) {
    const errors = [];
    if (!isRecord(raw))
        return ["campaign objective must be an object"];
    if (!isNonEmptyString(raw.metric))
        errors.push("metric must be a non-empty string");
    if (raw.direction !== "maximize" && raw.direction !== "minimize")
        errors.push("direction must be maximize or minimize");
    if (!isRecord(raw.bounds) || Object.keys(raw.bounds).length === 0)
        errors.push("bounds must be a non-empty object");
    else
        for (const [name, bound] of Object.entries(raw.bounds)) {
            if (!isNonEmptyString(name) || !isRecord(bound) || !isFiniteNumber(bound.min) || !isFiniteNumber(bound.max) || bound.min > bound.max)
                errors.push(`bounds.${name} must have finite min <= max`);
        }
    if (!Number.isInteger(raw.max_experiments) || Number(raw.max_experiments) < 1)
        errors.push("max_experiments must be a positive integer");
    if (raw.target !== undefined && !isFiniteNumber(raw.target))
        errors.push("target must be finite");
    if (raw.max_cost_cents !== undefined && (!isFiniteNumber(raw.max_cost_cents) || raw.max_cost_cents < 0))
        errors.push("max_cost_cents must be non-negative");
    if (raw.max_duration_s !== undefined && (!isFiniteNumber(raw.max_duration_s) || raw.max_duration_s <= 0))
        errors.push("max_duration_s must be positive");
    return errors;
}
export function validateExperimentResult(raw) {
    const errors = [];
    if (!isRecord(raw))
        return ["experiment result must be an object"];
    if (!isNonEmptyString(raw.experiment_id))
        errors.push("experiment_id must be a non-empty string");
    if (!isRecord(raw.parameters) || Object.values(raw.parameters).some((value) => !isFiniteNumber(value)))
        errors.push("parameters must be an object of finite numbers");
    if (!isFiniteNumber(raw.value))
        errors.push("value must be finite");
    if (!isFiniteNumber(raw.cost_cents) || raw.cost_cents < 0)
        errors.push("cost_cents must be non-negative");
    if (typeof raw.raw_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.raw_sha256))
        errors.push("raw_sha256 must be lowercase sha256 hex");
    return errors;
}
export function validateReproducibilityManifest(raw) {
    const errors = [];
    if (!isRecord(raw))
        return ["reproducibility manifest must be an object"];
    if (raw.schema !== "dirgha.lab.reproducibility/1")
        errors.push("schema must be dirgha.lab.reproducibility/1");
    if (!isNonEmptyString(raw.campaign_id))
        errors.push("campaign_id must be a non-empty string");
    if (!OPTIMIZATION_POLICIES.includes(raw.policy))
        errors.push("policy is unknown");
    if (!Number.isInteger(raw.seed) || Number(raw.seed) < 0)
        errors.push("seed must be a non-negative integer");
    errors.push(...validateCampaignObjective(raw.objective).map((error) => `objective: ${error}`));
    if (!isNonEmptyString(raw.policy_version))
        errors.push("policy_version must be a non-empty string");
    if (!isNonEmptyString(raw.harness_version))
        errors.push("harness_version must be a non-empty string");
    if (!Array.isArray(raw.experiments))
        errors.push("experiments must be an array");
    else
        raw.experiments.forEach((experiment, index) => errors.push(...validateExperimentResult(experiment).map((error) => `experiments[${index}]: ${error}`)));
    if (typeof raw.report_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.report_sha256))
        errors.push("report_sha256 must be lowercase sha256 hex");
    return errors;
}
export function validateOptimizationReport(raw) {
    const errors = [];
    if (!isRecord(raw))
        return ["optimization report must be an object"];
    if (!OPTIMIZATION_POLICIES.includes(raw.policy))
        errors.push("policy is unknown");
    if (!Array.isArray(raw.experiments))
        errors.push("experiments must be an array");
    else
        raw.experiments.forEach((experiment, index) => errors.push(...validateExperimentResult(experiment).map((error) => `experiments[${index}]: ${error}`)));
    if (raw.best_value !== null && !isFiniteNumber(raw.best_value))
        errors.push("best_value must be finite or null");
    if (raw.best_parameters !== null && (!isRecord(raw.best_parameters) || Object.values(raw.best_parameters).some((value) => !isFiniteNumber(value))))
        errors.push("best_parameters must be finite numbers or null");
    if (!isFiniteNumber(raw.total_cost_cents) || raw.total_cost_cents < 0)
        errors.push("total_cost_cents must be non-negative");
    if (!CAMPAIGN_STOP_REASONS.includes(raw.stopped_reason))
        errors.push("stopped_reason is unknown");
    return errors;
}
