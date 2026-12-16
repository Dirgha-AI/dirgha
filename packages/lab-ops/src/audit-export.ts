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

import { createHash } from "node:crypto";
import { LabOpsError } from "./errors.js";
import { requireNonEmptyString, timestampMs } from "./internal.js";

export const AUDIT_EXPORT_SCHEMA = "dirgha.lab.audit-export/1" as const;
/** Previous-hash value for the first link: 64 zero hex characters. */
export const AUDIT_GENESIS_SHA256 = "0".repeat(64);

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export type AuditJsonValue = null | boolean | number | string | AuditJsonValue[] | { readonly [key: string]: AuditJsonValue };
export type AuditEntry = { readonly [key: string]: AuditJsonValue };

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
export function exportAuditLog(entries: ReadonlyArray<AuditEntry>, options: AuditExportOptions = {}): AuditExport {
  if (!Array.isArray(entries)) {
    throw new LabOpsError("AUDIT_EXPORT_INVALID", "entries must be an array");
  }
  if (typeof options !== "object" || options === null) {
    throw new LabOpsError("AUDIT_EXPORT_INVALID", "options must be an object");
  }
  if (options.exported_at !== undefined) timestampMs(options.exported_at, "exported_at");
  if (options.tenant_id !== undefined) requireNonEmptyString(options.tenant_id, "tenant_id");

  const lines: string[] = [];
  const chain: AuditChainLink[] = [];
  let previous = AUDIT_GENESIS_SHA256;
  entries.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new LabOpsError("AUDIT_EXPORT_INVALID", `entries[${index}] must be an object`, { index });
    }
    lines.push(canonicalJson(entry, `entries[${index}]`));
    const hash = entryHash(index, entry);
    chain.push({ seq: index, sha256: hash, prev_sha256: previous });
    previous = hash;
  });

  const manifest: AuditExportManifest = {
    schema: AUDIT_EXPORT_SCHEMA,
    entries: lines.length,
    head_sha256: previous,
    chain,
    ...(options.exported_at === undefined ? {} : { exported_at: options.exported_at }),
    ...(options.tenant_id === undefined ? {} : { tenant_id: options.tenant_id }),
  };
  return { jsonl: lines.length === 0 ? "" : `${lines.join("\n")}\n`, manifest };
}

/**
 * Recompute the export from its JSONL and compare it with the manifest.
 * Returns a verdict instead of throwing so a malformed pair is reported as
 * invalid rather than crashing an auditor's tooling.
 */
export function verifyAuditExport(jsonl: string, manifest: AuditExportManifest): AuditExportVerification {
  if (typeof jsonl !== "string") return { valid: false, errors: ["jsonl must be a string"] };
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    return { valid: false, errors: ["manifest must be an object"] };
  }

  const errors: string[] = [];
  if (manifest.schema !== AUDIT_EXPORT_SCHEMA) errors.push(`manifest schema must be ${AUDIT_EXPORT_SCHEMA}`);
  if (!Number.isInteger(manifest.entries) || manifest.entries < 0) errors.push("manifest entries must be a non-negative integer");
  if (typeof manifest.head_sha256 !== "string" || !SHA256_PATTERN.test(manifest.head_sha256)) {
    errors.push("manifest head_sha256 must be lowercase sha256 hex");
  }
  if (!Array.isArray(manifest.chain)) errors.push("manifest chain must be an array");

  // Exactly one trailing newline is allowed and ignored; interior blank lines
  // are not, because every line must carry one entry.
  const normalized = jsonl.endsWith("\n") ? jsonl.slice(0, -1) : jsonl;
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  if (jsonl !== "" && normalized.length === 0) errors.push("JSONL contains a blank line");

  const entries: AuditJsonValue[] = [];
  lines.forEach((line, index) => {
    if (line.trim().length === 0) {
      errors.push(`JSONL line ${index + 1} is blank`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      errors.push(`JSONL line ${index + 1} is not valid JSON`);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      errors.push(`JSONL line ${index + 1} must be a JSON object`);
      return;
    }
    if (canonicalJson(parsed) !== line) errors.push(`JSONL line ${index + 1} is not canonical JSON`);
    entries.push(parsed as AuditJsonValue);
  });

  if (entries.length === lines.length) {
    if (Number.isInteger(manifest.entries) && manifest.entries !== entries.length) {
      errors.push(`manifest declares ${manifest.entries} entries but JSONL contains ${entries.length}`);
    }
    if (Array.isArray(manifest.chain) && manifest.chain.length !== entries.length) {
      errors.push(`manifest chain has ${manifest.chain.length} links but JSONL contains ${entries.length} entries`);
    }
  }

  let previous = AUDIT_GENESIS_SHA256;
  const recomputed: AuditChainLink[] = [];
  entries.forEach((entry, index) => {
    const hash = entryHash(index, entry);
    recomputed.push({ seq: index, sha256: hash, prev_sha256: previous });
    previous = hash;
  });

  if (Array.isArray(manifest.chain)) {
    manifest.chain.forEach((link, index) => {
      const expected = recomputed[index];
      if (expected === undefined) {
        errors.push(`manifest chain link ${index} has no matching entry`);
        return;
      }
      if (typeof link !== "object" || link === null) {
        errors.push(`manifest chain link ${index} must be an object`);
        return;
      }
      if (link.seq !== expected.seq) errors.push(`manifest chain link ${index} seq mismatch`);
      if (link.sha256 !== expected.sha256) errors.push(`manifest chain link ${index} sha256 mismatch`);
      if (link.prev_sha256 !== expected.prev_sha256) errors.push(`manifest chain link ${index} prev_sha256 mismatch`);
    });
  }

  if (manifest.head_sha256 !== previous) errors.push("manifest head_sha256 does not match the exported log");
  return { valid: errors.length === 0, errors };
}

function entryHash(seq: number, entry: AuditJsonValue): string {
  return sha256Hex(canonicalJson({ seq, entry }));
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Strict canonical JSON: sorted keys, no non-JSON values, no class instances. */
function canonicalJson(value: unknown, path = "value"): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new LabOpsError("AUDIT_EXPORT_INVALID", `${path} must be a finite number`, { path });
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonicalJson(item, `${path}[${index}]`)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new LabOpsError("AUDIT_EXPORT_INVALID", `${path} must be a plain JSON object`, { path });
    }
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], `${path}.${key}`)}`)
      .join(",")}}`;
  }
  throw new LabOpsError("AUDIT_EXPORT_INVALID", `${path} is not a JSON value`, { path });
}
