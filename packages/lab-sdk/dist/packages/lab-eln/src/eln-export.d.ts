/**
 * RO-Crate and .eln export plus an offline structural validator.
 *
 * The archive is a deterministic ZIP containing `mimetype`,
 * `ro-crate-metadata.json`, and immutable JSON/JSONL snapshots of records,
 * samples and the audit export. Validation is structural only: it is not a
 * full JSON-LD/RDF validator and makes no compliance claim.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type AuditExportOptions } from "./audit.js";
import { type ElnStore, type ElnVerification } from "./records.js";
export declare const ELN_MIMETYPE: "application/vnd.eln+zip";
export declare const ELN_ARCHIVE_MEDIA_TYPE: "application/vnd.eln+zip";
export declare const RO_CRATE_CONTEXT: "https://w3id.org/ro/crate/1.1/context";
export declare const RO_CRATE_PROFILE: "https://w3id.org/ro/crate/1.1";
export declare const RO_CRATE_METADATA: "ro-crate-metadata.json";
export declare const RO_CRATE_METADATA_FILE: "ro-crate-metadata.json";
export interface ElnArchiveOptions {
    readonly name: string;
    readonly description?: string;
    readonly license?: string;
    readonly exported_at?: string;
    /**
     * Explicit development-only opt-in to export an unsigned audit manifest.
     * The audit export is fail-closed: with neither `allowUnsigned` nor a
     * `signingKey`, `buildElnArchive` rejects the request.
     */
    readonly allowUnsigned?: boolean;
    readonly signingKey?: AuditExportOptions["signingKey"];
}
export interface ElnArchiveValidation extends ElnVerification {
    readonly entries?: readonly string[];
}
/** Build a deterministic .eln archive (RO-Crate + records/samples/audit). */
export declare function buildElnArchive(store: ElnStore, options: ElnArchiveOptions): Uint8Array;
/** Offline structural validation of a .eln archive. Never throws. */
export declare function validateElnArchive(input: unknown, options?: {
    allowUnsigned?: boolean;
}): ElnArchiveValidation;
