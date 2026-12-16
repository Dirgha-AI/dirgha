/**
 * Parameterized assay protocol templates for Dirgha Lab.
 *
 * A template turns a small, validated parameter set (replicate count, sample
 * IDs, control inclusion) into a contract-valid LabProtocol plus deterministic
 * metadata. Generation uses no clock, randomness, or external state.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type LabProtocol } from "../../lab-contracts/src/index.js";
export declare const ASSAY_TEMPLATE_SCHEMA: "dirgha.lab.assay-template/1";
/** Assay families are listed in deterministic lexical order. */
export declare const ASSAY_FAMILIES: readonly ["fluorescence", "thermostability"];
export type AssayFamily = (typeof ASSAY_FAMILIES)[number];
export interface AssayTemplateBuildOptions {
    /** Replicates per sample. Production QC requires at least two. */
    readonly replicates: number;
    readonly sampleIds: readonly string[];
    /** Include positive and negative control steps. Default: true. */
    readonly includeControl?: boolean;
}
export type ThermostabilityTemplateOptions = AssayTemplateBuildOptions;
export type FluorescenceTemplateOptions = AssayTemplateBuildOptions;
export interface AssayTemplateMetadata {
    readonly schema: typeof ASSAY_TEMPLATE_SCHEMA;
    readonly template_id: string;
    readonly family: AssayFamily;
    readonly version: string;
    readonly replicates: number;
    readonly sample_count: number;
    readonly sample_ids: readonly string[];
    readonly includes_control: boolean;
    readonly step_count: number;
    /** Canonical SHA-256 of the generated protocol. */
    readonly protocol_sha256: string;
}
export interface AssayTemplateBuild {
    readonly protocol: LabProtocol;
    readonly metadata: AssayTemplateMetadata;
}
export interface AssayTemplateDefinition {
    readonly id: string;
    readonly family: AssayFamily;
    readonly name: string;
    readonly version: string;
    readonly description: string;
    readonly build: (options: AssayTemplateBuildOptions) => AssayTemplateBuild;
}
export interface AssayTemplateSummary {
    readonly id: string;
    readonly family: AssayFamily;
    readonly name: string;
    readonly version: string;
    readonly description: string;
}
/** Raised when template parameters cannot produce a valid protocol. */
export declare class AssayTemplateInputError extends Error {
    readonly errors: readonly string[];
    constructor(errors: readonly string[]);
}
export declare function buildThermostabilityTemplate(options: ThermostabilityTemplateOptions): AssayTemplateBuild;
export declare function buildFluorescenceTemplate(options: FluorescenceTemplateOptions): AssayTemplateBuild;
/**
 * List template summaries in deterministic order: by template ID, then family.
 * Optionally filter to one assay family.
 */
export declare function listAssayTemplates(family?: AssayFamily): readonly AssayTemplateSummary[];
/** Look up a template by ID. Unknown IDs fail closed. */
export declare function getAssayTemplate(id: string): AssayTemplateDefinition;
