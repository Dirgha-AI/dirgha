/**
 * Shared types for the Dirgha Lab protocol library.
 *
 * A catalog entry pairs a frozen `LabProtocol` contract with an assay family,
 * the capabilities a workcell must provide, and a human-readable summary.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import type { LabProtocol } from "../../lab-contracts/src/index.js";
/** Assay families understood by the reference catalog. */
export declare const ASSAY_FAMILIES: readonly ["thermostability", "fluorescence", "absorbance", "amplification", "crystallization"];
export type AssayFamily = (typeof ASSAY_FAMILIES)[number];
export interface ProtocolCatalogEntry {
    /** Stable identifier of this catalog record, independent of protocol identity. */
    readonly catalog_id: string;
    readonly family: AssayFamily;
    readonly protocol: LabProtocol;
    /**
     * Capabilities the workcell must provide, formatted `instrument_id:action`.
     * Every entry must also be used by at least one protocol step.
     */
    readonly required_capabilities: readonly string[];
    readonly summary: string;
}
export declare const PROTOCOL_CATALOG_SCHEMA: "dirgha.lab.protocol-catalog/1";
export interface ProtocolCatalog {
    readonly schema: typeof PROTOCOL_CATALOG_SCHEMA;
    readonly catalog_id: string;
    readonly version: string;
    readonly entries: readonly ProtocolCatalogEntry[];
}
export interface ProtocolCatalogOptions {
    readonly catalog_id?: string;
    readonly version?: string;
}
export interface ProtocolFilter {
    readonly family?: AssayFamily;
    /** Exact `instrument_id:action` capability requirement. */
    readonly capability?: string;
}
/** Deterministic, serializable view of a catalog entry. */
export interface ProtocolSummary {
    readonly catalog_id: string;
    readonly family: AssayFamily;
    readonly protocol_id: string;
    readonly version: string;
    readonly name: string;
    readonly summary: string;
    readonly required_capabilities: readonly string[];
}
