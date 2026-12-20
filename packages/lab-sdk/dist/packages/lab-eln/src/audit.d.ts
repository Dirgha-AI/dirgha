/**
 * Tamper-evident export and verification for the ELN audit trail.
 *
 * The export is canonical JSONL plus a hash-chain manifest from @dirgha/lab-ops,
 * and every exported entry must also satisfy the internal ELN audit event hash
 * chain (actor, reason, timestamp, target and sequence). This is integrity
 * evidence, not a signature; anchor the manifest hash externally if a trusted
 * timestamp is required.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type AuditExport, type AuditExportManifest, type AuditExportOptions } from "../../lab-ops/src/index.js";
import { type ElnAuditEvent, type ElnVerification } from "./records.js";
export type { AuditExport, AuditExportManifest, AuditExportOptions } from "../../lab-ops/src/index.js";
/** Export a validated ELN audit trail as canonical JSONL plus a chained manifest. */
export declare function exportElnAudit(events: readonly ElnAuditEvent[], options?: AuditExportOptions): AuditExport;
/**
 * Verify both the lab-ops JSONL chain manifest and the internal ELN audit
 * event hashes and required fields. Never throws.
 */
export declare function verifyElnAuditExport(jsonl: string, manifest: AuditExportManifest, options?: {
    allowUnsigned?: boolean;
}): ElnVerification;
