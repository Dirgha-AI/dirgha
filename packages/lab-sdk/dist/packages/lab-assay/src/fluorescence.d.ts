/**
 * Deterministic, fail-closed fluorescence intensity assay QC for Dirgha Lab.
 *
 * Fluorescence is the second executed assay family. It shares the assay result
 * contract and QC discipline with thermostability while measuring arbitrary
 * fluorescence units (RFU) instead of a melting temperature.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type AssayResult, type LabProvenance } from "../../lab-contracts/src/index.js";
import { type AssayControlInput } from "./internal.js";
export interface FluorescenceSampleInput {
    readonly sample_id: string;
    /** Background-corrected fluorescence intensity in relative fluorescence units. */
    readonly intensity_au: number;
    readonly replicates?: readonly number[];
    readonly raw_sha256?: string;
}
export interface FluorescenceInput {
    readonly campaign_id: string;
    readonly protocol_sha256: string;
    readonly samples: readonly FluorescenceSampleInput[];
    readonly controls: readonly AssayControlInput[];
    readonly provenance: LabProvenance;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface FluorescenceAssayOptions {
    readonly assay_id?: string;
    readonly max_cv?: number;
}
/** Raised when input cannot produce a contract-valid fluorescence result. */
export declare class FluorescenceAssayInputError extends Error {
    readonly errors: readonly string[];
    constructor(errors: readonly string[]);
}
/**
 * Build a fluorescence assay result without hardware, network, clock, or
 * randomness. Representable QC failures are returned; malformed input fails
 * closed with FluorescenceAssayInputError.
 */
export declare function runFluorescenceAssay(input: FluorescenceInput, options?: FluorescenceAssayOptions): AssayResult;
