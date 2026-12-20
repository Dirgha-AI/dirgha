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

import {
  exportAuditLog,
  verifyAuditExport,
  type AuditEntry,
  type AuditExport,
  type AuditExportManifest,
  type AuditExportOptions,
} from "../../lab-ops/src/index.js";
import { isRecord } from "./canonical.js";
import { ElnError } from "./errors.js";
import { verifyElnAuditTrail, type ElnAuditEvent, type ElnVerification } from "./records.js";

export type { AuditExport, AuditExportManifest, AuditExportOptions } from "../../lab-ops/src/index.js";

/** Export a validated ELN audit trail as canonical JSONL plus a chained manifest. */
export function exportElnAudit(events: readonly ElnAuditEvent[], options: AuditExportOptions = {}): AuditExport {
  const check = verifyElnAuditTrail(events);
  if (!check.valid) {
    throw new ElnError("INVALID_EXPORT", `Cannot export an invalid audit trail: ${check.errors.join("; ")}`);
  }
  try {
    return exportAuditLog(events as unknown as AuditEntry[], options);
  } catch (error) {
    throw new ElnError("INVALID_EXPORT", error instanceof Error ? error.message : String(error));
  }
}

/**
 * Verify both the lab-ops JSONL chain manifest and the internal ELN audit
 * event hashes and required fields. Never throws.
 */
export function verifyElnAuditExport(
  jsonl: string,
  manifest: AuditExportManifest,
  options: { allowUnsigned?: boolean } = {},
): ElnVerification {
  const errors: string[] = [];
  let outerValid = false;
  try {
    const outer = verifyAuditExport(jsonl, manifest, { allowUnsigned: options.allowUnsigned });
    if (!outer.valid) errors.push(...outer.errors.map((error) => `export: ${error}`));
    outerValid = outer.valid;
  } catch (error) {
    return { valid: false, errors: [`export verification failed: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (typeof jsonl !== "string") return { valid: false, errors: errors.length > 0 ? errors : ["jsonl must be a string"] };

  const normalized = jsonl.endsWith("\n") ? jsonl.slice(0, -1) : jsonl;
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  const events: unknown[] = [];
  for (const [index, line] of lines.entries()) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        errors.push(`audit[${index}] must be a JSON object`);
        continue;
      }
      events.push(parsed);
    } catch {
      errors.push(`audit[${index}] is not valid JSON`);
    }
  }
  if (events.length === lines.length) {
    const inner = verifyElnAuditTrail(events);
    if (!inner.valid) errors.push(...inner.errors);
  }
  return { valid: outerValid && errors.length === 0, errors };
}
