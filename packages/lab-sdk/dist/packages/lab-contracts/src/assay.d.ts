/** Production assay result and QC contracts. */
import type { LabProvenance, LabRawArtifact } from "./index.js";
export declare const ASSAY_RESULT_SCHEMA: "dirgha.lab.assay-result/1";
export declare const ASSAY_QC_STATUSES: readonly ["pass", "fail", "warn", "unknown"];
export type AssayQcStatus = (typeof ASSAY_QC_STATUSES)[number];
export interface AssaySampleResult {
    readonly sample_id: string;
    readonly value: number;
    readonly unit: string;
    readonly replicates: readonly number[];
    readonly raw_artifact: LabRawArtifact;
    readonly qc: AssayQcStatus;
}
export interface AssayControlResult {
    readonly control_id: string;
    readonly expected: string;
    readonly observed: string;
    readonly passed: boolean;
}
export interface AssayQcCheck {
    readonly name: string;
    readonly passed: boolean;
    readonly details: string;
}
export interface AssayQcReport {
    readonly passed: boolean;
    readonly checks: readonly AssayQcCheck[];
}
export interface AssayResult {
    readonly schema: typeof ASSAY_RESULT_SCHEMA;
    readonly assay_id: string;
    readonly campaign_id: string;
    readonly protocol_sha256: string;
    readonly kind: string;
    readonly samples: readonly AssaySampleResult[];
    readonly controls: readonly AssayControlResult[];
    readonly qc: AssayQcReport;
    readonly provenance: LabProvenance;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export declare function validateAssayResult(raw: unknown): string[];
