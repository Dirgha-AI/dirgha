/**
 * Minimal offline ELN record model for the Dirgha Lab SDK.
 *
 * This is a versioned local record (append-only entries, canonical SHA-256
 * seal). It is not a .eln/RO-Crate export and no ELN interoperability or
 * regulatory claim is made here.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export declare const ELN_RECORD_SCHEMA: "dirgha.lab.eln-record/1";
export declare const ELN_SEAL_SCHEMA: "dirgha.lab.eln-seal/1";
export declare const ELN_ENTRY_KINDS: readonly ["note", "protocol", "run", "artifact", "observation"];
export type ElnEntryKind = (typeof ELN_ENTRY_KINDS)[number];
export interface ElnEntry {
    readonly entry_id: string;
    readonly kind: ElnEntryKind;
    readonly title: string;
    readonly created_at: string;
    readonly body: string;
    readonly artifact_ids?: readonly string[];
    readonly protocol_id?: string;
    readonly campaign_id?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface ElnRecord {
    readonly schema: typeof ELN_RECORD_SCHEMA;
    readonly record_id: string;
    readonly title: string;
    readonly created_at: string;
    readonly entries: readonly ElnEntry[];
}
export interface ElnSeal {
    readonly schema: typeof ELN_SEAL_SCHEMA;
    readonly record_id: string;
    readonly record_sha256: string;
    readonly entry_count: number;
}
export interface CreateElnRecordInput {
    readonly record_id?: string;
    readonly title: string;
    readonly created_at?: string;
    readonly entries?: readonly ElnEntry[];
}
export declare function validateElnEntry(raw: unknown, path?: string): string[];
export declare function validateElnRecord(raw: unknown): string[];
export declare function createElnRecord(input: CreateElnRecordInput): ElnRecord;
/** Append one entry; the input is never mutated and duplicate ids are refused. */
export declare function appendElnEntry(record: ElnRecord, entry: ElnEntry): ElnRecord;
/** Canonical seal over the whole record. */
export declare function sealElnRecord(record: ElnRecord): ElnSeal;
/** Deterministic JSON export (2-space indent, trailing newline). */
export declare function exportElnRecord(record: ElnRecord): string;
