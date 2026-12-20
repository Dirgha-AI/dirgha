/**
 * Dirgha Lab frozen contracts.
 *
 * The JSON Schemas in `schemas/` are the canonical wire contracts. These
 * TypeScript types and validators mirror them for runtime producers and
 * consumers. Validation is structural and fail-closed; it is not a safety
 * certification or a claim that a protocol is scientifically valid.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export * from "./artifact.js";
export * from "./compiler.js";
export * from "./authoring.js";
export * from "./runtime.js";
export * from "./evidence.js";
export * from "./driver.js";
export * from "./assay.js";
export * from "./campaign.js";
export declare const LAB_PROTOCOL_SCHEMA: "dirgha.lab.protocol/1";
export declare const LAB_EXPERIMENT_SCHEMA: "dirgha.lab.experiment/1";
export declare const LAB_OBSERVATION_SCHEMA: "dirgha.lab.observation/1";
export declare const LAB_OUTCOME_SCHEMA: "dirgha.lab.outcome/1";
export declare const LAB_CAPABILITY_SCHEMA: "dirgha.lab-capability/1";
export declare const LAB_PROVENANCE: readonly ["real", "simulated"];
export type LabProvenance = (typeof LAB_PROVENANCE)[number];
export declare const LAB_ACTION_EFFECTS: readonly ["read", "simulate", "physical", "safety"];
export type LabActionEffect = (typeof LAB_ACTION_EFFECTS)[number];
export declare const LAB_RISK_LEVELS: readonly ["low", "moderate", "high", "critical"];
export type LabRiskLevel = (typeof LAB_RISK_LEVELS)[number];
export declare const LAB_EXPERIMENT_STATUSES: readonly ["draft", "approved", "running", "verifying", "done", "failed", "canceled"];
export type LabExperimentStatus = (typeof LAB_EXPERIMENT_STATUSES)[number];
export declare const LAB_QC_STATUSES: readonly ["pass", "fail", "warn", "unknown"];
export type LabQcStatus = (typeof LAB_QC_STATUSES)[number];
export interface LabProtocolStep {
    readonly id: string;
    readonly action: string;
    readonly instrument?: string;
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly preconditions?: readonly string[];
    readonly postconditions?: readonly string[];
    readonly max_duration_s?: number;
    readonly hazard?: LabRiskLevel;
}
export interface LabProtocol {
    readonly schema: typeof LAB_PROTOCOL_SCHEMA;
    readonly protocol_id: string;
    readonly version: string;
    readonly name: string;
    readonly steps: readonly LabProtocolStep[];
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly hazards: readonly LabRiskLevel[];
    readonly stop_conditions: readonly string[];
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface LabProtocolRef {
    readonly protocol_id: string;
    readonly version: string;
    readonly sha256: string;
}
export interface LabSample {
    readonly sample_id: string;
    readonly kind: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface LabBudget {
    readonly max_cost_cents?: number;
    readonly max_duration_s?: number;
    readonly max_experiments?: number;
}
export interface LabExperiment {
    readonly schema: typeof LAB_EXPERIMENT_SCHEMA;
    readonly experiment_id: string;
    readonly hypothesis_id: string;
    readonly protocol: LabProtocolRef;
    readonly samples: readonly LabSample[];
    readonly instruments: readonly string[];
    readonly budget: LabBudget;
    readonly approvals: readonly string[];
    readonly status: LabExperimentStatus;
    readonly provenance: LabProvenance;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface LabRawArtifact {
    readonly sha256: string;
    readonly uri?: string;
    readonly media_type?: string;
}
export interface LabObservation {
    readonly schema: typeof LAB_OBSERVATION_SCHEMA;
    readonly observation_id: string;
    readonly experiment_id: string;
    readonly sample_id: string;
    readonly instrument_id: string;
    readonly occurred_at: string;
    readonly unit: string;
    readonly value: number;
    readonly raw_artifact: LabRawArtifact;
    readonly qc: LabQcStatus;
    readonly provenance: LabProvenance;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface LabOutcome {
    readonly schema: typeof LAB_OUTCOME_SCHEMA;
    readonly outcome_id: string;
    readonly experiment_id: string;
    readonly status: "succeeded" | "failed" | "unknown";
    readonly reason: string;
    readonly artifacts: readonly LabRawArtifact[];
    readonly stopped_reason?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface LabCapabilityAction {
    readonly name: string;
    readonly effect: LabActionEffect;
    readonly risk: LabRiskLevel;
    readonly reversible: boolean;
    readonly parameters?: Readonly<Record<string, unknown>>;
}
export interface LabCapability {
    readonly schema: typeof LAB_CAPABILITY_SCHEMA;
    readonly instrument_id: string;
    readonly kind: string;
    readonly firmware?: string;
    readonly actions: readonly LabCapabilityAction[];
    readonly limits: Readonly<Record<string, number>>;
    readonly health: "healthy" | "degraded" | "unavailable" | "unknown";
    readonly provenance: LabProvenance;
}
export declare function validateProtocol(raw: unknown): string[];
export declare function validateExperiment(raw: unknown): string[];
export declare function validateObservation(raw: unknown): string[];
export declare function validateDriverReadResult(raw: unknown): string[];
export declare function validateDriverExecuteResult(raw: unknown): string[];
export declare function validateOutcome(raw: unknown): string[];
export declare function validateCapability(raw: unknown): string[];
