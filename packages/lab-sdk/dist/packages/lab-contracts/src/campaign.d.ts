/** Closed-loop campaign and optimization contracts. */
export declare const OPTIMIZATION_POLICIES: readonly ["random", "grid", "kernel-ucb"];
export type OptimizationPolicy = (typeof OPTIMIZATION_POLICIES)[number];
export declare const CAMPAIGN_STOP_REASONS: readonly ["target_reached", "budget_experiments", "budget_cost", "wallclock", "policy_stop", "instrument_failure", "proposer_failure"];
export type CampaignStopReason = (typeof CAMPAIGN_STOP_REASONS)[number];
export interface ParameterBound {
    readonly min: number;
    readonly max: number;
}
export interface CampaignObjective {
    readonly metric: string;
    readonly direction: "maximize" | "minimize";
    readonly bounds: Readonly<Record<string, ParameterBound>>;
    readonly target?: number;
    readonly max_experiments: number;
    readonly max_cost_cents?: number;
    readonly max_duration_s?: number;
}
export interface ExperimentProposal {
    readonly proposal_id: string;
    readonly parameters: Readonly<Record<string, number>>;
    readonly rationale: string;
}
export interface ExperimentResult {
    readonly experiment_id: string;
    readonly parameters: Readonly<Record<string, number>>;
    readonly value: number;
    readonly cost_cents: number;
    readonly raw_sha256: string;
}
export interface OptimizationReport {
    readonly policy: OptimizationPolicy;
    readonly experiments: readonly ExperimentResult[];
    readonly best_value: number | null;
    readonly best_parameters: Readonly<Record<string, number>> | null;
    readonly total_cost_cents: number;
    readonly stopped_reason: CampaignStopReason;
}
export interface ReproducibilityManifest {
    readonly schema: "dirgha.lab.reproducibility/1";
    readonly campaign_id: string;
    readonly policy: OptimizationPolicy;
    readonly seed: number;
    readonly objective: CampaignObjective;
    readonly policy_version: string;
    readonly harness_version: string;
    readonly experiments: readonly ExperimentResult[];
    readonly report_sha256: string;
}
export declare function validateCampaignObjective(raw: unknown): string[];
export declare function validateExperimentResult(raw: unknown): string[];
export declare function validateReproducibilityManifest(raw: unknown): string[];
export declare function validateOptimizationReport(raw: unknown): string[];
