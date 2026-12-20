/**
 * Durable campaign run state with atomic saves and schema migrations.
 *
 * The current schema is `dirgha.lab.campaign-state/2`. Legacy v1 files are
 * migrated deterministically on load and can be re-saved as v2. Saves write a
 * temp file beside the target, fsync it, then rename over the target so a crash
 * never leaves a half-written state file.
 */
import { type CampaignObjective, type CampaignStopReason, type ExperimentResult, type OptimizationPolicy } from "../../lab-contracts/src/index.js";
export declare const CAMPAIGN_STATE_SCHEMA: "dirgha.lab.campaign-state/2";
export declare const CAMPAIGN_STATE_VERSION: 2;
export declare const LEGACY_CAMPAIGN_STATE_SCHEMA_V1: "dirgha.lab.campaign-state/1";
export interface CampaignLogEntry {
    readonly type: string;
    readonly payload: Readonly<Record<string, unknown>>;
}
export interface CampaignRunState {
    readonly schema: typeof CAMPAIGN_STATE_SCHEMA;
    readonly schema_version: typeof CAMPAIGN_STATE_VERSION;
    readonly campaign_id: string;
    readonly objective: CampaignObjective;
    readonly policy: OptimizationPolicy;
    readonly seed: number;
    readonly agent: string;
    readonly policy_version: string;
    readonly harness_version: string;
    readonly started_at: string;
    readonly status: "running" | "completed";
    readonly history: readonly ExperimentResult[];
    readonly total_cost_cents: number;
    readonly best_value: number | null;
    readonly best_parameters: Readonly<Record<string, number>> | null;
    readonly stopped_reason: CampaignStopReason | null;
    readonly event_log: readonly CampaignLogEntry[];
    readonly report_sha256: string | null;
}
export type CampaignStateErrorCode = "CAMPAIGN_STATE_IO" | "CAMPAIGN_STATE_INVALID" | "CAMPAIGN_STATE_MIGRATION" | "CAMPAIGN_STATE_MISMATCH";
export declare class CampaignStateError extends Error {
    readonly code: CampaignStateErrorCode;
    readonly details: Readonly<Record<string, unknown>>;
    constructor(code: CampaignStateErrorCode, message: string, details?: Readonly<Record<string, unknown>>);
}
/** Validate the current v2 state shape and all cross-field invariants. */
export declare function validateCampaignRunState(raw: unknown): string[];
/**
 * Migrate a legacy v1 state, or validate and clone a current v2 state.
 * Migration is pure and deterministic; the same legacy bytes always yield the
 * same v2 state.
 */
export declare function migrateCampaignState(raw: unknown): CampaignRunState;
export declare function serializeCampaignState(state: CampaignRunState): string;
/** Atomically persist a campaign state with temp file + fsync + rename. */
export declare function saveCampaignState(path: string, state: CampaignRunState): void;
/** Load a campaign state, migrating legacy files to the current schema. */
export declare function loadCampaignState(path: string): CampaignRunState;
/** Restore a validated backup over a target atomically. */
export declare function restoreCampaignState(backupPath: string, targetPath: string): CampaignRunState;
