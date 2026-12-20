/**
 * Tamper-evident, optionally Ed25519-signed audit log export for lab operations.
 *
 * `exportAuditLog` writes each entry as canonical JSON on its own JSONL line
 * and returns a manifest whose SHA-256 chain binds every entry to its sequence
 * number and to the previous link. New exports require an Ed25519 signing key;
 * `allowUnsigned: true` is an explicit development-only opt-in.
 *
 * `verifyAuditExport` recomputes the chain from the JSONL and fails closed on
 * an altered entry, a reordered entry, an altered manifest field, or a
 * truncated log. Signed exports additionally require a trusted Ed25519 public
 * key (or trust store) and reject unsigned exports unless explicitly allowed.
 *
 * An optional `anchorHook` receives the core manifest digest so callers can
 * attach an external timestamp/transparency anchor record. The anchor is bound
 * to the manifest digest and covered by the signature; no network call is made
 * by this package.
 */
import { type Ed25519Key } from "../../lab-evidence/src/crypto.js";
import { type LabTrustStore } from "../../lab-evidence/src/trust-store.js";
export declare const AUDIT_EXPORT_SCHEMA: "dirgha.lab.audit-export/1";
/** Previous-hash value for the first link: 64 zero hex characters. */
export declare const AUDIT_GENESIS_SHA256: string;
export declare const AUDIT_EXPORT_SIGNATURE_DOMAIN: "dirgha.lab.audit-export-signature/1";
export declare const AUDIT_EXPORT_SCHEMES: readonly ["unsigned-dev", "ed25519-v1"];
export type AuditExportScheme = (typeof AUDIT_EXPORT_SCHEMES)[number];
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
export interface AuditAnchor {
    readonly type: string;
    readonly ref: string;
    readonly anchored_sha256: string;
    readonly anchored_at?: string;
}
export interface AuditAnchorInput {
    readonly schema: typeof AUDIT_EXPORT_SCHEMA;
    readonly entries: number;
    readonly head_sha256: string;
    readonly manifest_sha256: string;
}
export type AuditAnchorHook = (input: AuditAnchorInput) => AuditAnchor;
export interface AuditExportManifest {
    readonly schema: typeof AUDIT_EXPORT_SCHEMA;
    readonly entries: number;
    readonly head_sha256: string;
    readonly chain: readonly AuditChainLink[];
    /** Optional informational metadata; covered by the signature but not the chain. */
    readonly exported_at?: string;
    readonly tenant_id?: string;
    /** Optional external anchor record bound to the core manifest digest. */
    readonly anchor?: AuditAnchor;
    readonly scheme?: AuditExportScheme;
    readonly key_id?: string;
    readonly signature?: string | null;
}
export interface AuditExportOptions {
    readonly exported_at?: string;
    readonly tenant_id?: string;
    /** Ed25519 private key used to sign the manifest. Required unless allowUnsigned is true. */
    readonly signingKey?: Ed25519Key;
    /** Optional trust-store key identifier included in the signed manifest. */
    readonly keyId?: string;
    /** Explicit development-only opt-in for unsigned-dev exports. Default: false. */
    readonly allowUnsigned?: boolean;
    /** Precomputed external anchor record. */
    readonly anchor?: AuditAnchor;
    /** Hook invoked with the core manifest digest to produce an anchor record. */
    readonly anchorHook?: AuditAnchorHook;
}
export interface AuditExportVerifyOptions {
    readonly publicKey?: Ed25519Key;
    readonly trustStore?: LabTrustStore;
    readonly keyId?: string;
    readonly now?: Date | string;
    /** Explicit development-only opt-in for unsigned-dev manifests. Default: false. */
    readonly allowUnsigned?: boolean;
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
export declare function verifyAuditExport(jsonl: string, manifest: AuditExportManifest, options?: AuditExportVerifyOptions): AuditExportVerification;
