/**
 * Optional protocol interchange adapters with clean-room minimal formats.
 *
 * These adapters map `dirgha.lab.protocol/1` documents to and from small,
 * self-contained fixture formats inspired by analytical-data and simple-model
 * interchange shapes. They are NOT implementations of any external standard,
 * vendor no external schema text, and make no conformance claim. They exist so
 * integrations can swap adapters behind one interface.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type LabProtocol } from "../../lab-contracts/src/index.js";
export type InterchangeAdapterId = "animl-minimal-xml" | "asm-minimal-json";
export interface ProtocolImportResult {
    readonly ok: boolean;
    readonly protocol: LabProtocol | null;
    readonly errors: readonly string[];
}
export interface ProtocolExportResult {
    readonly ok: boolean;
    readonly data: string | null;
    readonly errors: readonly string[];
}
export interface ProtocolInterchangeAdapter {
    readonly id: InterchangeAdapterId;
    readonly format: InterchangeAdapterId;
    readonly format_version: "1";
    importProtocol(input: string): ProtocolImportResult;
    exportProtocol(protocol: LabProtocol): ProtocolExportResult;
}
export declare function exportAnimlMinimal(protocol: LabProtocol): ProtocolExportResult;
export declare function importAnimlMinimal(input: string): ProtocolImportResult;
export declare function exportAsmMinimal(protocol: LabProtocol): ProtocolExportResult;
export declare function importAsmMinimal(input: string): ProtocolImportResult;
export declare const ANIML_MINIMAL_ADAPTER: ProtocolInterchangeAdapter;
export declare const ASM_MINIMAL_ADAPTER: ProtocolInterchangeAdapter;
