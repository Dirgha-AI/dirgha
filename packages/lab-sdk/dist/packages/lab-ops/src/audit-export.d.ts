/**
 * Tamper-evident audit log export for lab operations.
 *
 * `exportAuditLog` writes each entry as canonical JSON on its own JSONL line
 * and returns a manifest whose SHA-256 chain binds every entry to its sequence
 * number and to the previous link. `verifyAuditExport` recomputes the chain
 * from the JSONL and fails closed on an altered entry, a reordered entry, an
 * altered manifest field, or a truncated log.
 *
 * The manifest is integrity evidence, not a signature. Deliver it through a
 * separate trusted channel: an attacker who can rewrite both the JSONL and the
 * manifest can regenerate a consistent pair.
 */
export declare const AUDIT_EXPORT_SCHEMA: "dirgha.lab.audit-export/1";
/** Previous-hash value for the first link: 64 zero hex characters. */
export declare const AUDIT_GENESIS_SHA256: string;
export type AuditJsonValue = null | boolean | number | string | AuditJsonValue[] | {
    readonly [key: string]: AuditJsonValue;
};
export type AuditEntry = {
    readonly [key: string]: AuditJsonValue;
};
export interface AuditChainLink {
    readonly seq: number;
    readonly sha256: string;
    readonly prev_sha256: string;
}
export interface AuditExportManifest {
    readonly schema: typeof AUDIT_EXPORT_SCHEMA;
    readonly entries: number;
    readonly head_sha256: string;
    readonly chain: readonly AuditChainLink[];
    /** Optional informational metadata; not covered by the hash chain. */
    readonly exported_at?: string;
    readonly tenant_id?: string;
}
export interface AuditExportOptions {
    readonly exported_at?: string;
    readonly tenant_id?: string;
}
export interface AuditExport {
    readonly jsonl: string;
    readonly manifest: AuditExportManifest;
}
export interface AuditExportVerification {
    readonly valid: boolean;
    readonly errors: readonly string[];
}
/** Export entries as canonical JSONL plus a chained manifest. */
export declare function exportAuditLog(entries: ReadonlyArray<AuditEntry>, options?: AuditExportOptions): AuditExport;
/**
 * Recompute the export from its JSONL and compare it with the manifest.
 * Returns a verdict instead of throwing so a malformed pair is reported as
 * invalid rather than crashing an auditor's tooling.
 */
export declare function verifyAuditExport(jsonl: string, manifest: AuditExportManifest): AuditExportVerification;
