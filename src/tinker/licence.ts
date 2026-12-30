/**
 * tinker/licence.ts — the licence gate in front of a live training run.
 *
 * A live trainer may only fine-tune a base model and read a dataset whose
 * licence is on record and permits training use. The record is a plain
 * JSON document (`dirgha.kiln-licences.v1`) supplied by the operator; the
 * gate is fail-closed: a missing record, a missing model or dataset entry,
 * a malformed SPDX id, or a licence outside the training allowlist is a
 * refusal with a named reason, never a default.
 *
 * Dataset entries may also carry an SPDX `LicenseRef-…` id for customer-
 * owned or internal data. Base-model licence ids must sit in the explicit
 * allowlist below — GPL/AGPL/SSPL/non-commercial licences are refused by
 * name.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const KILN_LICENCE_RECORD_SCHEMA_VERSION = "dirgha.kiln-licences.v1" as const;

/** SPDX identifier or an SPDX custom `LicenseRef-<id>`. */
const SPDX_ID_RE =
  /^(?:[A-Za-z0-9][A-Za-z0-9.+-]{0,63}|LicenseRef-[A-Za-z0-9.-]{1,64})$/;

/**
 * Licences that permit fine-tuning and derivative weights for commercial
 * use. Deliberately narrow: permissive open-source licences plus the
 * community model licences whose terms allow training.
 */
export const TRAINING_PERMITTED_LICENCES: ReadonlySet<string> = new Set([
  "Apache-2.0",
  "MIT",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "CC0-1.0",
  "Unlicense",
  "CC-BY-4.0",
  "Llama-3.1-Community",
  "Llama-3.2-Community",
  "Llama-3.3-Community",
  "Llama-4-Community",
]);

export interface KilnLicenceEntry {
  /** SPDX identifier (e.g. `Apache-2.0`) or `LicenseRef-…` for internal data. */
  licence: string;
  /** Where the licence and the asset came from (URL or provenance note). */
  source: string;
}

export interface KilnLicenceRecord {
  schemaVersion: typeof KILN_LICENCE_RECORD_SCHEMA_VERSION;
  /** Keyed by Hugging Face repository id, e.g. `Qwen/Qwen2.5-0.5B-Instruct`. */
  models: Record<string, KilnLicenceEntry>;
  /** Keyed by the recipe's `datasetRef`. */
  datasets: Record<string, KilnLicenceEntry>;
}

export interface LicenceRecordValidation {
  valid: boolean;
  errors: string[];
  record?: KilnLicenceRecord;
}

export interface LicenceGateDecision {
  allowed: boolean;
  reason?: string;
  baseModel?: KilnLicenceEntry;
  dataset?: KilnLicenceEntry;
}

const RECORD_FIELDS = new Set(["schemaVersion", "models", "datasets"]);
const ENTRY_FIELDS = new Set(["licence", "source"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateEntries(
  raw: unknown,
  label: "models" | "datasets",
  errors: string[],
): Record<string, KilnLicenceEntry> | undefined {
  if (!isRecord(raw)) {
    errors.push(`licence_record_invalid:${label}`);
    return undefined;
  }
  const entries: Record<string, KilnLicenceEntry> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.trim().length === 0 || key.length > 256) {
      errors.push(`licence_record_invalid:${label}.${key}`);
      continue;
    }
    if (!isRecord(value)) {
      errors.push(`licence_record_invalid:${label}.${key}`);
      continue;
    }
    for (const field of Object.keys(value)) {
      if (!ENTRY_FIELDS.has(field)) {
        errors.push(`licence_record_unknown_field:${label}.${key}.${field}`);
      }
    }
    const licence = value.licence;
    const source = value.source;
    if (typeof licence !== "string" || !SPDX_ID_RE.test(licence)) {
      errors.push(`licence_id_invalid:${label}.${key}`);
      continue;
    }
    if (typeof source !== "string" || source.trim().length === 0 || source.length > 2048) {
      errors.push(`licence_source_missing:${label}.${key}`);
      continue;
    }
    entries[key] = { licence, source: source.trim() };
  }
  return entries;
}

/**
 * Validate a licence record document. Fails closed: wrong schema, unknown
 * fields or a malformed entry invalidates the whole record.
 */
export function validateLicenceRecord(raw: unknown): LicenceRecordValidation {
  if (!isRecord(raw)) {
    return { valid: false, errors: ["licence_record_missing"] };
  }
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!RECORD_FIELDS.has(key)) errors.push(`unknown_field:${key}`);
  }
  if (raw.schemaVersion !== KILN_LICENCE_RECORD_SCHEMA_VERSION) {
    errors.push(`licence_record_schema_unsupported:${String(raw.schemaVersion)}`);
  }
  const models = validateEntries(raw.models, "models", errors);
  const datasets = validateEntries(raw.datasets, "datasets", errors);
  if (errors.length > 0 || !models || !datasets) {
    return { valid: false, errors };
  }
  return {
    valid: true,
    errors: [],
    record: {
      schemaVersion: KILN_LICENCE_RECORD_SCHEMA_VERSION,
      models,
      datasets,
    },
  };
}

/** Whether a dataset licence permits training; internal `LicenseRef-…` data does. */
export function datasetLicencePermitted(licence: string): boolean {
  return TRAINING_PERMITTED_LICENCES.has(licence) || licence.startsWith("LicenseRef-");
}

/**
 * Check the licence record for one training target. The result carries a
 * single named reason when refused, or the two entries when allowed.
 */
export function checkTrainingLicence(
  record: KilnLicenceRecord | undefined,
  target: { baseModel: string; datasetRef: string },
): LicenceGateDecision {
  if (!record) return { allowed: false, reason: "licence_record_missing" };

  const baseModel = record.models[target.baseModel];
  if (!baseModel) {
    return { allowed: false, reason: `model_licence_missing:${target.baseModel}` };
  }
  if (!TRAINING_PERMITTED_LICENCES.has(baseModel.licence)) {
    return {
      allowed: false,
      reason: `model_licence_not_permitted:${baseModel.licence}`,
    };
  }

  const dataset = record.datasets[target.datasetRef];
  if (!dataset) {
    return { allowed: false, reason: `dataset_licence_missing:${target.datasetRef}` };
  }
  if (!datasetLicencePermitted(dataset.licence)) {
    return {
      allowed: false,
      reason: `dataset_licence_not_permitted:${dataset.licence}`,
    };
  }

  return { allowed: true, baseModel, dataset };
}
