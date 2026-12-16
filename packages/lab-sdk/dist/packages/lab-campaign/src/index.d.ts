/** Budgeted closed-loop campaign orchestration with offline-verifiable evidence. */
import { type CampaignEvidenceBundle, type CampaignObjective, type ExperimentProposal, type ExperimentResult, type OptimizationPolicy, type OptimizationReport, type ReproducibilityManifest } from "../../lab-contracts/src/index.js";
import { verifyCampaignBundle, type CampaignSealOptions } from "../../lab-evidence/src/index.js";
export type CampaignInstrument = (proposal: ExperimentProposal) => Promise<ExperimentResult> | ExperimentResult;
export interface CampaignInput {
    readonly campaign_id: string;
    readonly objective: CampaignObjective;
    readonly policy: OptimizationPolicy;
    readonly seed?: number;
    readonly instrument: CampaignInstrument;
    readonly agent?: string;
    readonly seal?: CampaignSealOptions;
    readonly clock?: () => Date;
    readonly policy_version?: string;
    readonly harness_version?: string;
}
export interface CampaignRunResult {
    readonly ok: boolean;
    readonly report: OptimizationReport;
    readonly evidence: CampaignEvidenceBundle;
    readonly reproducibility: ReproducibilityManifest;
    readonly verification: ReturnType<typeof verifyCampaignBundle>;
    readonly errors: readonly string[];
}
export declare function runCampaign(input: CampaignInput): Promise<CampaignRunResult>;
