/** Budgeted closed-loop campaign orchestration with offline-verifiable evidence. */
import { type CampaignEvidenceBundle, type CampaignObjective, type ExperimentProposal, type ExperimentResult, type OptimizationPolicy, type OptimizationReport, type ReproducibilityManifest } from "../../lab-contracts/src/index.js";
import { verifyCampaignBundle, type CampaignSealOptions } from "../../lab-evidence/src/index.js";
import { type CampaignRunState } from "./state-store.js";
export { CAMPAIGN_STATE_SCHEMA, CAMPAIGN_STATE_VERSION, CampaignStateError, LEGACY_CAMPAIGN_STATE_SCHEMA_V1, loadCampaignState, migrateCampaignState, restoreCampaignState, saveCampaignState, serializeCampaignState, validateCampaignRunState, type CampaignLogEntry, type CampaignRunState, type CampaignStateErrorCode, } from "./state-store.js";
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
export interface CampaignSignal {
    readonly aborted: boolean;
}
export interface PersistentCampaignInput extends CampaignInput {
    readonly statePath: string;
    /** Cooperative interruption checked at experiment boundaries. */
    readonly signal?: CampaignSignal;
    readonly onCheckpoint?: (state: CampaignRunState) => void;
}
export interface PersistentCampaignRunResult extends CampaignRunResult {
    readonly state: CampaignRunState;
}
/** Thrown when a persistent campaign is interrupted at a checkpoint boundary. */
export declare class CampaignInterruptedError extends Error {
    readonly completed_experiments: number;
    readonly state_path: string;
    constructor(completed_experiments: number, state_path: string);
}
export declare function runCampaign(input: CampaignInput): Promise<CampaignRunResult>;
/**
 * Run or resume a campaign backed by an atomic JSON state file. Interrupting
 * at a checkpoint and resuming with the same inputs yields byte-identical
 * persisted state and the same report digest as an uninterrupted run.
 */
export declare function runPersistentCampaign(input: PersistentCampaignInput): Promise<PersistentCampaignRunResult>;
