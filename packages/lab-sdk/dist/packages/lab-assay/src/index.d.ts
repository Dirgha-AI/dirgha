/**
 * Deterministic, fail-closed thermostability assay QC for Dirgha Lab.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type AssayResult, type LabProvenance } from "../../lab-contracts/src/index.js";
import { type AssayControlInput } from "./internal.js";
export interface ThermostabilitySampleInput {
    readonly sample_id: string;
    readonly tm_c: number;
    readonly replicates?: readonly number[];
    readonly raw_sha256?: string;
}
/** Controls are family-agnostic: an expected/observed pair plus a verdict. */
export type ThermostabilityControlInput = AssayControlInput;
export interface ThermostabilityInput {
    readonly campaign_id: string;
    readonly protocol_sha256: string;
    readonly samples: readonly ThermostabilitySampleInput[];
    readonly controls: readonly ThermostabilityControlInput[];
    readonly provenance: LabProvenance;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface ThermostabilityAssayOptions {
    readonly assay_id?: string;
    readonly max_cv?: number;
}
/** Raised when input cannot produce a contract-valid assay result. */
export declare class ThermostabilityAssayInputError extends Error {
    readonly errors: readonly string[];
    constructor(errors: readonly string[]);
}
/**
 * Build a thermostability assay result without hardware, network, clock, or
 * randomness. Representable QC failures are returned; malformed input fails
 * closed with ThermostabilityAssayInputError.
 */
export declare function runThermostabilityAssay(input: ThermostabilityInput, options?: ThermostabilityAssayOptions): AssayResult;
export * from "./fluorescence.js";
export * from "./templates.js";
