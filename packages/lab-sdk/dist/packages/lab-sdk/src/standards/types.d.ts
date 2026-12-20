/**
 * Standards-shaped import adapters (LB8).
 *
 * These adapters read *fixtures shaped like* common lab-automation data
 * standards (SiLA 2, OPC UA and LADS) and map them into the canonical Dirgha
 * Lab protocol model. They are clean-room, fixture-only mappings: nothing here
 * speaks gRPC/HTTP2, opens a socket, browses an address space or talks to an
 * instrument. No conformance to any standard is claimed or tested; the result
 * always records `conformance: "not-claimed"`.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type LabProtocol, type LabProtocolStep, type LabRiskLevel } from "../../../lab-contracts/src/index.js";
export declare const STANDARDS_IMPORT_SCHEMA: "dirgha.lab.standards-import/1";
export declare const STANDARDS_FORMATS: readonly ["sila2-shaped", "opc-ua-shaped", "lads-shaped"];
export type StandardsFormat = (typeof STANDARDS_FORMATS)[number];
export type StandardsConformance = "not-claimed";
export interface StandardsImportSource {
    readonly format: StandardsFormat;
    readonly format_version: string;
    /** Always `not-claimed`: fixtures are structural samples, not conformance runs. */
    readonly conformance: StandardsConformance;
    readonly notes: readonly string[];
}
export interface StandardsImportResult {
    readonly ok: boolean;
    readonly format: StandardsFormat;
    readonly protocol: LabProtocol | null;
    readonly source: StandardsImportSource;
    readonly errors: readonly string[];
    readonly warnings: readonly string[];
}
export interface ProtocolDraft {
    readonly protocol_id: string;
    readonly name: string;
    readonly version?: string;
    readonly steps: readonly LabProtocolStep[];
    readonly parameters?: Readonly<Record<string, unknown>>;
    readonly hazards?: readonly LabRiskLevel[];
    readonly stop_conditions?: readonly string[];
}
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function isNonEmptyString(value: unknown): value is string;
/** Deterministic identifier slug: lowercase words joined by underscores. */
export declare function slug(value: string): string;
export declare function sourceFor(format: StandardsFormat, formatVersion: string, extraNotes?: readonly string[]): StandardsImportSource;
/**
 * Validate a mapped protocol and wrap it in a deterministic import result.
 * Invalid drafts fail closed with `protocol: null`.
 */
export declare function finishImport(format: StandardsFormat, source: StandardsImportSource, draft: ProtocolDraft): StandardsImportResult;
export declare function failedImport(format: StandardsFormat, source: StandardsImportSource, errors: readonly string[]): StandardsImportResult;
export declare function uniqueStepId(base: string, used: Set<string>): string;
