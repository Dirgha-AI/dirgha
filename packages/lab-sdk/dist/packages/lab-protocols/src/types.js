/**
 * Shared types for the Dirgha Lab protocol library.
 *
 * A catalog entry pairs a frozen `LabProtocol` contract with an assay family,
 * the capabilities a workcell must provide, and a human-readable summary.
 *
 * Licensed under the Apache License, Version 2.0.
 */
/** Assay families understood by the reference catalog. */
export const ASSAY_FAMILIES = [
    "thermostability",
    "fluorescence",
    "absorbance",
    "amplification",
    "crystallization",
];
export const PROTOCOL_CATALOG_SCHEMA = "dirgha.lab.protocol-catalog/1";
