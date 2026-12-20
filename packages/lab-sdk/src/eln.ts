/**
 * Minimal offline ELN record model for the Dirgha Lab SDK.
 *
 * This is a versioned local record (append-only entries, canonical SHA-256
 * seal). It is not a .eln/RO-Crate export and no ELN interoperability or
 * regulatory claim is made here.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { sha256CanonicalJson } from "../../lab-evidence/src/index.js";
import { LabSdkError } from "./io.js";

export const ELN_RECORD_SCHEMA = "dirgha.lab.eln-record/1" as const;
export const ELN_SEAL_SCHEMA = "dirgha.lab.eln-seal/1" as const;
export const ELN_ENTRY_KINDS = ["note", "protocol", "run", "artifact", "observation"] as const;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function validateElnEntry(raw: unknown, path = "entry"): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return [`${path} must be an object`];
  if (!isNonEmptyString(raw.entry_id)) errors.push(`${path}.entry_id must be a non-empty string`);
  if (!(ELN_ENTRY_KINDS as readonly unknown[]).includes(raw.kind)) errors.push(`${path}.kind is unknown`);
  if (!isNonEmptyString(raw.title)) errors.push(`${path}.title must be a non-empty string`);
  if (!isTimestamp(raw.created_at)) errors.push(`${path}.created_at must be an ISO timestamp`);
  if (typeof raw.body !== "string") errors.push(`${path}.body must be a string`);
  if (raw.artifact_ids !== undefined && (!Array.isArray(raw.artifact_ids) || !raw.artifact_ids.every(isSha256))) {
    errors.push(`${path}.artifact_ids must be an array of lowercase sha256 hex`);
  }
  if (raw.protocol_id !== undefined && !isNonEmptyString(raw.protocol_id)) errors.push(`${path}.protocol_id must be a non-empty string`);
  if (raw.campaign_id !== undefined && !isNonEmptyString(raw.campaign_id)) errors.push(`${path}.campaign_id must be a non-empty string`);
  if (raw.metadata !== undefined && !isRecord(raw.metadata)) errors.push(`${path}.metadata must be an object`);
  return errors;
}

export function validateElnRecord(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["ELN record must be an object"];
  if (raw.schema !== ELN_RECORD_SCHEMA) errors.push(`schema must be ${ELN_RECORD_SCHEMA}`);
  if (!isNonEmptyString(raw.record_id)) errors.push("record_id must be a non-empty string");
  if (!isNonEmptyString(raw.title)) errors.push("title must be a non-empty string");
  if (!isTimestamp(raw.created_at)) errors.push("created_at must be an ISO timestamp");
  if (!Array.isArray(raw.entries)) {
    errors.push("entries must be an array");
    return errors;
  }
  const seen = new Set<string>();
  raw.entries.forEach((entry, index) => {
    for (const error of validateElnEntry(entry, `entries[${index}]`)) errors.push(error);
    if (isRecord(entry) && typeof entry.entry_id === "string") {
      if (seen.has(entry.entry_id)) errors.push(`entries[${index}].entry_id must be unique`);
      seen.add(entry.entry_id);
    }
  });
  return errors;
}

export function createElnRecord(input: CreateElnRecordInput): ElnRecord {
  if (!isNonEmptyString(input?.title)) throw new LabSdkError("INVALID_INPUT", "title must be a non-empty string");
  const created_at = input.created_at ?? new Date().toISOString();
  const entries = input.entries ?? [];
  const record: ElnRecord = {
    schema: ELN_RECORD_SCHEMA,
    record_id: input.record_id ?? `eln-${sha256CanonicalJson({ title: input.title, created_at }).slice(0, 16)}`,
    title: input.title,
    created_at,
    entries,
  };
  const errors = validateElnRecord(record);
  if (errors.length > 0) throw new LabSdkError("INVALID_INPUT", `Invalid ELN record: ${errors.join("; ")}`);
  return record;
}

/** Append one entry; the input is never mutated and duplicate ids are refused. */
export function appendElnEntry(record: ElnRecord, entry: ElnEntry): ElnRecord {
  const recordErrors = validateElnRecord(record);
  if (recordErrors.length > 0) throw new LabSdkError("INVALID_INPUT", `Invalid ELN record: ${recordErrors.join("; ")}`);
  const entryErrors = validateElnEntry(entry);
  if (entryErrors.length > 0) throw new LabSdkError("INVALID_INPUT", `Invalid ELN entry: ${entryErrors.join("; ")}`);
  if (record.entries.some((existing) => existing.entry_id === entry.entry_id)) {
    throw new LabSdkError("DUPLICATE_ENTRY", `ELN entry already exists: ${entry.entry_id}`);
  }
  return { ...record, entries: [...record.entries, entry] };
}

/** Canonical seal over the whole record. */
export function sealElnRecord(record: ElnRecord): ElnSeal {
  const errors = validateElnRecord(record);
  if (errors.length > 0) throw new LabSdkError("INVALID_INPUT", `Invalid ELN record: ${errors.join("; ")}`);
  return {
    schema: ELN_SEAL_SCHEMA,
    record_id: record.record_id,
    record_sha256: sha256CanonicalJson(record),
    entry_count: record.entries.length,
  };
}

/** Deterministic JSON export (2-space indent, trailing newline). */
export function exportElnRecord(record: ElnRecord): string {
  const errors = validateElnRecord(record);
  if (errors.length > 0) throw new LabSdkError("INVALID_INPUT", `Invalid ELN record: ${errors.join("; ")}`);
  return `${JSON.stringify(record, null, 2)}\n`;
}
