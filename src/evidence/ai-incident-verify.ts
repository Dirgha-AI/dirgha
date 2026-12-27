/**
 * Offline verifier for Trace-Safety G13 AI incident records, role
 * classifications, Art. 73 notification drafts and controlled log exports.
 *
 * `verified` and `complete` are separate:
 * - `verified` is true when every integrity check passes: signatures under a
 *   trusted key valid at the verification time (or a supplied historical
 *   resolver), trigger/record ordering, role classification consistency,
 *   severity history, corrective-measure and authority-case consistency,
 *   optional G4 case/timeline link, optional log export chain/field/retention/
 *   reissue checks, and optional notification draft derivation.
 * - `complete` is true only when `verified` is true and no required field is
 *   missing or explicitly unknown, and any supplied log export and draft are
 *   complete.
 *
 * `legal_conformance` is always `NOT_ASSESSED`, `externalFiling` is always
 * `false`, and `trustedTime` is always `false`. Verification is offline and
 * makes no network calls.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "./canonical.js";
import { checkpointChainDigest, checkpointHeadDigest } from "./checkpoint.js";
import {
  AI_LOG_REQUIRED_FIELDS,
  AI_LOG_VERIFICATION_SCHEMA,
  AI_INCIDENT_VERIFICATION_SCHEMA,
  aiLogExportDigest,
  aiLogRetentionStatus,
  buildAiIncidentDraft,
  checkAiLogReissues,
  computeAiIncidentDeadlines,
  computeAiIncidentMissingFields,
  computeAiLogExportMissingFields,
  computeAiLogRecordHash,
  extractAiLogSourceFields,
  isSeriousAiIncidentSeverity,
  parseAiIncident,
  parseAiIncidentDraft,
  parseAiLogExport,
  type AiIncidentDraft,
  type AiIncidentDraftField,
  type AiIncidentRecord,
  type AiIncidentSeverity,
  type AiLogExport,
  type AiLogFieldSource,
  type AiLogRecord,
  type AiLogRequiredField,
  type AiLogRetentionPolicy,
  type AiRoleClassification,
} from "./ai-incident.js";
import {
  addMonthsUtc,
  incidentCaseDigest,
  parseIncidentCase,
  type IncidentDeadline,
  type IncidentUnknown,
} from "./incident.js";
import { verifyIncidentCase } from "./incident-verify.js";
import {
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  parseReleaseTrustStore,
  releaseKeyValidityError,
  type ReleaseSignature,
  type ReleaseTrustKey,
  type ReleaseTrustStore,
} from "./release-dossier.js";
import {
  CheckCollector,
  decodeBase64UrlSignature,
  resolveVerificationNow,
  timestampMs,
  type EvidenceCheck,
} from "./verify-common.js";

export interface AiDeadlineWarning {
  id: string;
  regime: string;
  stage: string;
  status: string;
  dueAt: string | null;
  remainingMs: number | null;
}

export interface AiLogExportSummary {
  exportId: string;
  digest: string;
  verified: boolean;
  complete: boolean;
  recordCount: number;
  reissuedLogicalIds: string[];
  missingFields: string[];
}

export interface AiIncidentDraftSummary {
  generatedAt: string;
  status: "DRAFT";
  complete: boolean;
  missingFields: string[];
  draftDigest: string;
  deadline: IncidentDeadline | null;
}

export interface AiIncidentVerificationReport {
  schema: typeof AI_INCIDENT_VERIFICATION_SCHEMA;
  incidentId: string;
  verified: boolean;
  complete: boolean;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  externalFiling: false;
  trustedTime: false;
  checkedAt: string;
  role: {
    role: string;
    intendedPurpose: string;
    highRisk: boolean;
    highRiskBasis: string;
  };
  severity: AiIncidentSeverity;
  deadlines: IncidentDeadline[];
  deadlineWarnings: AiDeadlineWarning[];
  missingFields: string[];
  unknowns: IncidentUnknown[];
  logExport: AiLogExportSummary | null;
  draft: AiIncidentDraftSummary | null;
  caseLink: { incidentId: string; caseDigest: string; verified: boolean | null } | null;
  checks: EvidenceCheck[];
  errors: string[];
  warnings: string[];
  limitations: string[];
}

export interface AiIncidentVerifyOptions {
  /** Verification clock (RFC 3339 string or Date); defaults to the system clock. */
  now?: string | Date;
  /** Trust store (`evidence.trust-store/1`) for the incident, role, draft and log export signatures. */
  trustStore?: unknown;
  /** Optional signed `evidence.ai-log-export/1` to verify against the incident. */
  logExport?: unknown;
  /** Optional G4 `evidence.incident/1` case linked by `caseRef`. */
  case?: unknown;
  /** Optional G4 timeline for the linked case; requires `case`. */
  timeline?: unknown;
  /** Optional signed `evidence.ai-incident-draft/1` notification draft. */
  draft?: unknown;
  /** Maximum allowed future skew for record timestamps in milliseconds (default 120000). */
  maxFutureSkewMs?: number;
  /** Optional historical key-validity resolver (signing time instead of verification time). */
  keyValidityAt?: (key: ReleaseTrustKey, signedAt: string) => string | null;
}

export interface AiLogVerificationReport {
  schema: typeof AI_LOG_VERIFICATION_SCHEMA;
  exportId: string;
  verified: boolean;
  complete: boolean;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  externalFiling: false;
  trustedTime: false;
  checkedAt: string;
  recordCount: number;
  reissuedLogicalIds: string[];
  retention: {
    policy: AiLogRetentionPolicy | null;
    minimumMonths: number | null;
    legalHold: boolean;
    earliestRetainUntil: string | null;
    disposalEligibleCount: number;
  };
  missingFields: string[];
  checks: EvidenceCheck[];
  errors: string[];
  warnings: string[];
  limitations: string[];
}

export interface AiLogVerifyOptions {
  /** Verification clock (RFC 3339 string or Date); defaults to the system clock. */
  now?: string | Date;
  /** Trust store (`evidence.trust-store/1`) for the export signature. */
  trustStore?: unknown;
  /** Optional AI incident record the export must bind to. */
  incident?: unknown;
  /** Maximum allowed future skew for record timestamps in milliseconds (default 120000). */
  maxFutureSkewMs?: number;
  /** Optional historical key-validity resolver (signing time instead of verification time). */
  keyValidityAt?: (key: ReleaseTrustKey, signedAt: string) => string | null;
}

const INCIDENT_LIMITATIONS = [
  "Offline verification checks AI incident record, role classification, draft and log export integrity and completeness only; it does not establish legal conformance, certification, factual truth, or that a notification was filed.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time.",
  "Deadlines are computed by the G4 engine from the recorded awareness time and severity category; a missing awareness time leaves the clock unknown.",
  "No external filing is performed or claimed: externalFiling is always false and notification drafts are always DRAFT.",
  "A valid signature proves integrity and key possession, not that the signer was authorized for the role or that the role/severity classification is legally correct.",
  "Log source records are preserved losslessly and digested; native verification of Savvy/Dirgha source signatures is owned by the G6 receipt bridge and is not performed here.",
] as const;

const LOG_LIMITATIONS = [
  "Offline verification checks log export chain, field provenance, retention and reissue persistence only; it does not establish legal conformance or that the source logs are complete.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time.",
  "Native verification of Savvy/Dirgha source signatures is owned by the G6 receipt bridge; this layer records nativeVerification NOT_PERFORMED.",
  "Retention is a minimum: disposal is permitted only after retainUntil and only when no legal hold applies.",
] as const;

function verifyEd25519(
  signature: ReleaseSignature,
  payload: unknown,
  publicKeyPem: string,
): boolean {
  const signatureBytes = decodeBase64UrlSignature(signature.value);
  if (signatureBytes === null) return false;
  try {
    return cryptoVerify(
      null,
      Buffer.from(canonicalizeJcs(payload), "utf8"),
      createPublicKey(publicKeyPem),
      signatureBytes,
    );
  } catch {
    return false;
  }
}

function deadlineBinding(deadline: IncidentDeadline | null): Record<string, unknown> | null {
  if (deadline === null) return null;
  return {
    id: deadline.id,
    regime: deadline.regime,
    stage: deadline.stage,
    label: deadline.label,
    citation: deadline.citation,
    rule: deadline.rule,
    anchor: deadline.anchor,
    anchorAt: deadline.anchorAt,
    dueAt: deadline.dueAt,
    extendedDueAt: deadline.extendedDueAt,
    submittedAt: deadline.submittedAt,
  };
}

function makeKeyValidity(
  options: { keyValidityAt?: (key: ReleaseTrustKey, signedAt: string) => string | null },
  nowMicros: number,
): (key: ReleaseTrustKey, signedAt: string) => string | null {
  return options.keyValidityAt
    ? options.keyValidityAt
    : (key) => releaseKeyValidityError(key, nowMicros);
}

function makeSignatureVerifier(
  trustStore: ReleaseTrustStore,
  checks: CheckCollector,
  keyErrors: string[],
  keyValidity: (key: ReleaseTrustKey, signedAt: string) => string | null,
): (signature: ReleaseSignature | null, payload: unknown, signedAt: string, checkId: string) => boolean {
  return (signature, payload, signedAt, checkId) => {
    if (signature === null) {
      checks.fail(checkId, "unsigned");
      return false;
    }
    const key = trustStore.keys.find((entry) => entry.keyId === signature.kid);
    if (!key) {
      keyErrors.push(`unknown key: ${signature.kid}`);
      checks.fail(checkId, `cannot verify signature: unknown key ${signature.kid}`);
      return false;
    }
    const keyError = keyValidity(key, signedAt);
    if (keyError) keyErrors.push(`${keyError}: ${key.keyId}`);
    const ok = verifyEd25519(signature, payload, key.publicKeyPem);
    checks.add(
      checkId,
      "integrity",
      ok,
      ok
        ? `Ed25519 signature verified with key ${key.keyId}`
        : "signature verification failed",
    );
    return ok;
  };
}

function isPresent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

// ---------------------------------------------------------------------------
// Log export verification
// ---------------------------------------------------------------------------

interface ExpectedLogFieldState {
  preservedFields: Record<AiLogRequiredField, string | null>;
  fieldSources: Record<AiLogRequiredField, AiLogFieldSource>;
  missingFields: string[];
  errors: string[];
}

function deriveExpectedLogFieldState(record: AiLogRecord): ExpectedLogFieldState {
  const extracted = extractAiLogSourceFields(record.source.format, record.source.record);
  const structured: Record<AiLogRequiredField, string | null> = {
    recordId: record.recordId,
    occurredAt: record.occurredAt,
    kind: record.kind,
    "model.modelId": record.model?.modelId ?? null,
    "model.version": record.model?.version ?? null,
    "policy.policyId": record.policy?.policyId ?? null,
    "policy.version": record.policy?.version ?? null,
    "release.releaseId": record.release?.releaseId ?? null,
    "release.releaseDigest": record.release?.releaseDigest ?? null,
    "actor.identity": record.actor?.identity ?? null,
  };
  const extractedValues: Record<AiLogRequiredField, string | null> = {
    recordId: extracted.recordId,
    occurredAt: extracted.occurredAt,
    kind: extracted.kind,
    "model.modelId": extracted.model?.modelId ?? null,
    "model.version": extracted.model?.version ?? null,
    "policy.policyId": extracted.policy?.policyId ?? null,
    "policy.version": extracted.policy?.version ?? null,
    "release.releaseId": extracted.release?.releaseId ?? null,
    "release.releaseDigest": extracted.release?.releaseDigest ?? null,
    "actor.identity": extracted.actor?.identity ?? null,
  };
  const errors: string[] = [];
  const preservedFields = {} as Record<AiLogRequiredField, string | null>;
  const fieldSources = {} as Record<AiLogRequiredField, AiLogFieldSource>;
  for (const field of AI_LOG_REQUIRED_FIELDS) {
    const value = structured[field];
    const source = record.fieldSources[field];
    const extractedValue = extractedValues[field];
    preservedFields[field] = value;
    fieldSources[field] = source;
    if (record.preservedFields[field] !== value) {
      errors.push(`${field}: preservedFields differs from the structured record value`);
    }
    if (source === "source") {
      if (extractedValue === null || extractedValue !== value) {
        errors.push(`${field}: marked source but the source record does not yield that value`);
      }
    } else if (source === "override") {
      if (!isPresent(value)) errors.push(`${field}: marked override but the value is missing`);
    } else if (source === "binding") {
      if (extractedValue !== null) {
        errors.push(`${field}: marked binding but the source record already supplies a value`);
      }
      if (!isPresent(value)) errors.push(`${field}: marked binding but the value is missing`);
    } else if (source === "missing") {
      if (value !== null) errors.push(`${field}: marked missing but a value is present`);
      if (extractedValue !== null) {
        errors.push(`${field}: marked missing but the source record supplies a value`);
      }
    }
  }
  const missingFields = AI_LOG_REQUIRED_FIELDS.filter((field) => !isPresent(preservedFields[field]));
  return { preservedFields, fieldSources, missingFields, errors };
}

/**
 * Verify an `evidence.ai-log-export/1` export offline: signature, hash chain,
 * source digests, required-field provenance, retention minimums and reissue
 * persistence. Throws `ReleaseInputError` for malformed input.
 */
export function verifyAiLogExport(
  exportInput: unknown,
  options: AiLogVerifyOptions = {},
): AiLogVerificationReport {
  const exported: AiLogExport = parseAiLogExport(exportInput);
  if (options.trustStore === undefined) {
    throw new ReleaseInputError("log export verification requires a trust store");
  }
  const trustStore = parseReleaseTrustStore(options.trustStore);
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new ReleaseInputError("verification options must be an object");
  }
  if (
    options.maxFutureSkewMs !== undefined &&
    (typeof options.maxFutureSkewMs !== "number" ||
      !Number.isFinite(options.maxFutureSkewMs) ||
      options.maxFutureSkewMs < 0)
  ) {
    throw new ReleaseInputError("maxFutureSkewMs must be a non-negative number");
  }
  if (options.keyValidityAt !== undefined && typeof options.keyValidityAt !== "function") {
    throw new ReleaseInputError("keyValidityAt must be a function");
  }
  const nowMs = resolveVerificationNow(options.now);
  const nowMicros = nowMs * 1000;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  const checks = new CheckCollector();
  const keyErrors: string[] = [];
  const keyValidity = makeKeyValidity(options, nowMicros);
  const verifySigned = makeSignatureVerifier(trustStore, checks, keyErrors, keyValidity);

  checks.warn(
    "time.trusted",
    "verification time is caller-supplied or the local system clock; not independently trusted time",
  );
  if (timestampMs(exported.generatedAt) > nowMs + maxFutureSkewMs) {
    checks.fail("time.skew", "log export generatedAt is in the future of the verification clock");
  } else {
    checks.pass("time.skew", "log export generatedAt is not in the future of the verification clock");
  }
  const futureRecords: string[] = [];
  exported.records.forEach((record, index) => {
    if (timestampMs(record.recordedAt) > nowMs + maxFutureSkewMs) {
      futureRecords.push(`records[${index}].recordedAt`);
    }
    if (record.occurredAt && timestampMs(record.occurredAt) > nowMs + maxFutureSkewMs) {
      futureRecords.push(`records[${index}].occurredAt`);
    }
    if (record.reissuedAt && timestampMs(record.reissuedAt) > nowMs + maxFutureSkewMs) {
      futureRecords.push(`records[${index}].reissuedAt`);
    }
  });
  if (futureRecords.length > 0) {
    checks.fail("time.records", `future-dated record timestamp(s): ${futureRecords.join(", ")}`);
  } else {
    checks.pass("time.records", "record timestamps are not in the future of the verification clock");
  }

  const { signature: _exportSignature, ...exportPayload } = exported;
  verifySigned(exported.signature, exportPayload, exported.generatedAt, "signature.export");
  if (keyErrors.length > 0) {
    checks.fail("trust.key", [...new Set(keyErrors)].join("; "));
  } else {
    checks.pass("trust.key", "no untrusted or invalid signing keys");
  }

  const chainErrors: string[] = [];
  const linkErrors: string[] = [];
  const sourceErrors: string[] = [];
  const fieldErrors: string[] = [];
  const retentionErrors: string[] = [];
  exported.records.forEach((record, index) => {
    const expectedPrevious = index === 0 ? null : exported.records[index - 1]!.recordHash;
    if (record.previousRecordHash !== expectedPrevious) {
      linkErrors.push(`records[${index}]: previousRecordHash mismatch`);
    }
    if (computeAiLogRecordHash(record) !== record.recordHash) {
      linkErrors.push(`records[${index}]: recordHash mismatch`);
    }
    const expectedSourceDigest = `sha256:${sha256Hex(canonicalizeJcs(record.source.record))}`;
    if (record.source.digest !== expectedSourceDigest) {
      sourceErrors.push(`records[${index}]: source.digest does not match the canonical source record`);
    }
    const fieldState = deriveExpectedLogFieldState(record);
    for (const error of fieldState.errors) {
      fieldErrors.push(`records[${index}]: ${error}`);
    }
    if (
      canonicalizeJcs(record.preservedFields) !== canonicalizeJcs(fieldState.preservedFields)
    ) {
      fieldErrors.push(`records[${index}]: preservedFields differs from the derived fields`);
    }
    if (canonicalizeJcs(record.fieldSources) !== canonicalizeJcs(fieldState.fieldSources)) {
      fieldErrors.push(`records[${index}]: fieldSources differs from the derived provenance`);
    }
    if (canonicalizeJcs(record.missingFields) !== canonicalizeJcs(fieldState.missingFields)) {
      fieldErrors.push(`records[${index}]: missingFields differs from the derived missing fields`);
    }
    if (
      (record.retention.policy === "ART_19_PROVIDER" ||
        record.retention.policy === "ART_26_DEPLOYER") &&
      record.retention.minimumMonths < 6
    ) {
      retentionErrors.push(
        `records[${index}]: ${record.retention.policy} requires at least 6 months, got ${record.retention.minimumMonths}`,
      );
    }
    const anchor = record.occurredAt ?? record.recordedAt;
    const minimumUntil = addMonthsUtc(anchor, record.retention.minimumMonths);
    if (timestampMs(record.retention.retainUntil) < timestampMs(minimumUntil)) {
      retentionErrors.push(
        `records[${index}]: retainUntil ${record.retention.retainUntil} is before ${minimumUntil} (${record.retention.minimumMonths} months from ${anchor})`,
      );
    }
  });
  const head = {
    count: exported.records.length,
    headDigest: checkpointHeadDigest(exported.records),
    chainDigest: checkpointChainDigest(exported.records),
  };
  if (head.count !== exported.chain.count) {
    chainErrors.push(`count ${head.count} != ${exported.chain.count}`);
  }
  if (head.headDigest !== exported.chain.headDigest) {
    chainErrors.push("headDigest mismatch");
  }
  if (head.chainDigest !== exported.chain.chainDigest) {
    chainErrors.push("chainDigest mismatch");
  }
  checks.add(
    "logs.chain",
    "integrity",
    chainErrors.length === 0,
    chainErrors.length === 0
      ? `chain head matches ${exported.records.length} record(s)`
      : chainErrors.join("; "),
  );
  checks.add(
    "logs.link",
    "integrity",
    linkErrors.length === 0,
    linkErrors.length === 0
      ? "previousRecordHash and recordHash links are valid"
      : linkErrors.join("; "),
  );
  checks.add(
    "logs.source_digest",
    "integrity",
    sourceErrors.length === 0,
    sourceErrors.length === 0
      ? "every source.digest matches the canonical source record"
      : sourceErrors.join("; "),
  );
  checks.add(
    "logs.fields",
    "integrity",
    fieldErrors.length === 0,
    fieldErrors.length === 0
      ? "required fields and provenance match the source records and bindings"
      : fieldErrors.join("; "),
  );
  checks.add(
    "logs.retention",
    "integrity",
    retentionErrors.length === 0,
    retentionErrors.length === 0
      ? "retention meets the Art. 19 / Art. 26(6) six-month minimum"
      : retentionErrors.join("; "),
  );

  const reissueErrors = checkAiLogReissues(exported.records);
  checks.add(
    "logs.reissue_persistence",
    "integrity",
    reissueErrors.length === 0,
    reissueErrors.length === 0
      ? "revisions are contiguous and every reissue supersedes the prior revision digest"
      : reissueErrors.join("; "),
  );

  const expectedMissing = computeAiLogExportMissingFields(exported);
  const expectedComplete = expectedMissing.length === 0 && reissueErrors.length === 0;
  const completenessErrors: string[] = [];
  if (canonicalizeJcs(exported.missingFields) !== canonicalizeJcs(expectedMissing)) {
    completenessErrors.push(
      `missingFields differs from derived missing fields (${expectedMissing.join(", ") || "(none)"})`,
    );
  }
  if (exported.complete !== expectedComplete) {
    completenessErrors.push(`complete ${exported.complete} != expected ${expectedComplete}`);
  }
  checks.add(
    "logs.completeness",
    "integrity",
    completenessErrors.length === 0,
    completenessErrors.length === 0
      ? `missingFields and complete are consistent (${expectedMissing.length} missing)`
      : completenessErrors.join("; "),
  );

  if (options.incident !== undefined) {
    const incident = parseAiIncident(options.incident);
    const bindingErrors: string[] = [];
    if (exported.incidentId !== incident.incidentId) {
      bindingErrors.push(
        `export incidentId ${exported.incidentId ?? "(null)"} != incident ${incident.incidentId}`,
      );
    }
    if (
      exported.release === null ||
      canonicalizeJcs(exported.release) !== canonicalizeJcs(incident.release)
    ) {
      bindingErrors.push("export release binding differs from the incident release");
    }
    if (
      exported.model === null ||
      canonicalizeJcs(exported.model) !== canonicalizeJcs(incident.model)
    ) {
      bindingErrors.push("export model binding differs from the incident model");
    }
    if (
      exported.policy === null ||
      canonicalizeJcs(exported.policy) !== canonicalizeJcs(incident.policy)
    ) {
      bindingErrors.push("export policy binding differs from the incident policy");
    }
    checks.add(
      "logs.incident_binding",
      "integrity",
      bindingErrors.length === 0,
      bindingErrors.length === 0
        ? "export incident, release, model and policy bindings match the AI incident record"
        : bindingErrors.join("; "),
    );
  } else {
    checks.pass("logs.incident_binding", "no incident record supplied; binding not compared");
  }

  const verified = checks.items.every((check) => check.result !== "FAIL");
  const complete = verified && exported.complete;
  const errors = checks.items
    .filter((check) => check.result === "FAIL")
    .map((check) => `${check.id}: ${check.detail}`);
  const warnings = checks.items
    .filter((check) => check.result === "WARN")
    .map((check) => `${check.id}: ${check.detail}`);

  const policies = [...new Set(exported.records.map((record) => record.retention.policy))];
  const retentionPolicy: AiLogRetentionPolicy | null =
    policies.length === 1 ? policies[0]! : null;
  const minimumMonths =
    exported.records.length === 0
      ? null
      : Math.min(...exported.records.map((record) => record.retention.minimumMonths));
  const earliestRetainUntil =
    exported.records.length === 0
      ? null
      : exported.records
          .map((record) => record.retention.retainUntil)
          .reduce((min, value) => (timestampMs(value) < timestampMs(min) ? value : min));
  const disposalEligibleCount = exported.records.filter(
    (record) => aiLogRetentionStatus(record, new Date(nowMs)).disposalEligible,
  ).length;
  const reissuedLogicalIds = [
    ...new Set(
      exported.records
        .filter((record) => record.revision > 1)
        .map((record) => record.logicalId),
    ),
  ].sort();

  return {
    schema: AI_LOG_VERIFICATION_SCHEMA,
    exportId: exported.exportId,
    verified,
    complete,
    legal_conformance: LEGAL_CONFORMANCE,
    externalFiling: false,
    trustedTime: false,
    checkedAt: formatCheckedAt(nowMs),
    recordCount: exported.records.length,
    reissuedLogicalIds,
    retention: {
      policy: retentionPolicy,
      minimumMonths,
      legalHold: exported.records.some((record) => record.retention.legalHold),
      earliestRetainUntil,
      disposalEligibleCount,
    },
    missingFields: expectedMissing,
    checks: checks.items,
    errors,
    warnings,
    limitations: [...LOG_LIMITATIONS],
  };
}

function formatCheckedAt(ms: number): string {
  const iso = new Date(ms).toISOString();
  return ms % 1000 === 0 ? iso.replace(".000Z", "Z") : iso;
}

// ---------------------------------------------------------------------------
// AI incident verification
// ---------------------------------------------------------------------------

function draftFieldsMatch(
  expected: readonly AiIncidentDraftField[],
  supplied: readonly AiIncidentDraftField[],
): boolean {
  return canonicalizeJcs(expected) === canonicalizeJcs(supplied);
}

/**
 * Verify an `evidence.ai-incident/1` record, its role classification and
 * (optionally) a linked G4 case/timeline, a signed log export and a signed
 * Art. 73 notification draft offline. Throws `ReleaseInputError` for
 * malformed input (CLI exit 2); verification and completeness failures are
 * reported in the returned report (CLI exit 1).
 */
export function verifyAiIncident(
  recordInput: unknown,
  options: AiIncidentVerifyOptions = {},
): AiIncidentVerificationReport {
  const record: AiIncidentRecord = parseAiIncident(recordInput);
  if (options.trustStore === undefined) {
    throw new ReleaseInputError("AI incident verification requires a trust store");
  }
  const trustStore = parseReleaseTrustStore(options.trustStore);
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new ReleaseInputError("verification options must be an object");
  }
  if (
    options.maxFutureSkewMs !== undefined &&
    (typeof options.maxFutureSkewMs !== "number" ||
      !Number.isFinite(options.maxFutureSkewMs) ||
      options.maxFutureSkewMs < 0)
  ) {
    throw new ReleaseInputError("maxFutureSkewMs must be a non-negative number");
  }
  if (options.keyValidityAt !== undefined && typeof options.keyValidityAt !== "function") {
    throw new ReleaseInputError("keyValidityAt must be a function");
  }
  const nowMs = resolveVerificationNow(options.now);
  const nowMicros = nowMs * 1000;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  const checks = new CheckCollector();
  const keyErrors: string[] = [];
  const keyValidity = makeKeyValidity(options, nowMicros);
  const verifySigned = makeSignatureVerifier(trustStore, checks, keyErrors, keyValidity);

  // --- time ---------------------------------------------------------------
  checks.warn(
    "time.trusted",
    "verification time is caller-supplied or the local system clock; not independently trusted time",
  );
  if (timestampMs(record.recordedAt) > nowMs + maxFutureSkewMs) {
    checks.fail("time.skew", "AI incident recordedAt is in the future of the verification clock");
  } else {
    checks.pass("time.skew", "AI incident recordedAt is not in the future of the verification clock");
  }
  const recordTimes: Array<{ label: string; value: string }> = [
    { label: "createdAt", value: record.createdAt },
    { label: "recordedAt", value: record.recordedAt },
    { label: "role.assertedAt", value: record.role.assertedAt },
    { label: "trigger.detectedAt", value: record.trigger.detectedAt },
  ];
  if (record.trigger.occurredAt) {
    recordTimes.push({ label: "trigger.occurredAt", value: record.trigger.occurredAt });
  }
  if (record.trigger.awarenessAt) {
    recordTimes.push({ label: "trigger.awarenessAt", value: record.trigger.awarenessAt });
  }
  if (record.severity.classifiedAt) {
    recordTimes.push({ label: "severity.classifiedAt", value: record.severity.classifiedAt });
  }
  record.severityHistory.forEach((decision, index) => {
    if (decision.classifiedAt) {
      recordTimes.push({
        label: `severityHistory[${index}].classifiedAt`,
        value: decision.classifiedAt,
      });
    }
  });
  record.correctiveMeasures.forEach((measure, index) => {
    if (measure.completedAt) {
      recordTimes.push({
        label: `correctiveMeasures[${index}].completedAt`,
        value: measure.completedAt,
      });
    }
  });
  if (record.authorityCase.openedAt) {
    recordTimes.push({ label: "authorityCase.openedAt", value: record.authorityCase.openedAt });
  }
  if (record.authorityCase.filedAt) {
    recordTimes.push({ label: "authorityCase.filedAt", value: record.authorityCase.filedAt });
  }
  const futureRecords = recordTimes.filter(
    ({ value }) => timestampMs(value) > nowMs + maxFutureSkewMs,
  );
  if (futureRecords.length > 0) {
    checks.fail(
      "time.records",
      `future-dated record timestamp(s): ${futureRecords.map((entry) => entry.label).join(", ")}`,
    );
  } else {
    checks.pass("time.records", "record timestamps are not in the future of the verification clock");
  }

  // --- ordering -----------------------------------------------------------
  const orderErrors: string[] = [];
  if (timestampMs(record.recordedAt) < timestampMs(record.createdAt)) {
    orderErrors.push("recordedAt is before createdAt");
  }
  if (
    record.trigger.occurredAt &&
    timestampMs(record.trigger.occurredAt) > timestampMs(record.trigger.detectedAt)
  ) {
    orderErrors.push("trigger.occurredAt is after detectedAt");
  }
  if (
    record.trigger.awarenessAt &&
    timestampMs(record.trigger.awarenessAt) < timestampMs(record.trigger.detectedAt)
  ) {
    orderErrors.push("trigger.awarenessAt is before detectedAt");
  }
  if (
    record.trigger.occurredAt &&
    record.trigger.awarenessAt &&
    timestampMs(record.trigger.occurredAt) > timestampMs(record.trigger.awarenessAt)
  ) {
    orderErrors.push("trigger.occurredAt is after awarenessAt");
  }
  if (orderErrors.length > 0) {
    checks.fail("trigger.order", orderErrors.join("; "));
  } else {
    checks.pass(
      "trigger.order",
      "record and trigger timestamps are ordered createdAt <= recordedAt and occurredAt <= detectedAt <= awarenessAt",
    );
  }

  // --- signatures ---------------------------------------------------------
  const { signature: _incidentSignature, ...incidentPayload } = record;
  verifySigned(record.signature, incidentPayload, record.recordedAt, "signature.incident");
  const { signature: roleSignature, ...rolePayload } = record.role;
  if (roleSignature !== null) {
    verifySigned(roleSignature, rolePayload, record.role.assertedAt, "signature.role");
  } else {
    checks.warn(
      "signature.role",
      "role classification is unsigned; it is covered only by the incident record signature",
    );
  }
  // --- role classification ------------------------------------------------
  checks.pass(
    "role.classification",
    `${record.role.role} asserted per intended purpose "${record.role.intendedPurpose}" (highRisk ${record.role.highRisk ? "true" : "false"}, basis ${record.role.highRiskBasis}${record.role.annexIIIArea ? `, area ${record.role.annexIIIArea}` : ""}${record.role.applicabilityDate ? `, applies ${record.role.applicabilityDate}` : ""})`,
  );
  if (timestampMs(record.role.assertedAt) > timestampMs(record.recordedAt)) {
    checks.warn("role.order", "role classification was asserted after the incident record time");
  }

  // --- bindings -----------------------------------------------------------
  checks.pass(
    "binding.release",
    `release ${record.release.releaseId} digest ${record.release.releaseDigest} (${record.release.environment})`,
  );
  checks.pass("binding.model", `model ${record.model.modelId}@${record.model.version}`);
  checks.pass("binding.policy", `policy ${record.policy.policyId}@${record.policy.version}`);

  // --- severity -----------------------------------------------------------
  const severityErrors: string[] = [];
  if (record.severityHistory.length === 0) {
    severityErrors.push("severityHistory is empty");
  } else {
    const latest = record.severityHistory[record.severityHistory.length - 1]!;
    if (canonicalizeJcs(latest) !== canonicalizeJcs(record.severity)) {
      severityErrors.push("latest severityHistory entry differs from severity");
    }
  }
  if (
    record.severity.classifiedAt &&
    record.trigger.awarenessAt &&
    timestampMs(record.severity.classifiedAt) < timestampMs(record.trigger.awarenessAt)
  ) {
    severityErrors.push("severity.classifiedAt is before trigger.awarenessAt");
  }
  checks.add(
    "severity.history",
    "integrity",
    severityErrors.length === 0,
    severityErrors.length === 0
      ? `severity ${record.severity.severity} consistent with ${record.severityHistory.length} decision(s)`
      : severityErrors.join("; "),
  );

  // --- corrective measures ------------------------------------------------
  const correctiveErrors: string[] = [];
  record.correctiveMeasures.forEach((measure, index) => {
    if (measure.status === "DONE" && measure.completedAt === null) {
      correctiveErrors.push(`correctiveMeasures[${index}] (${measure.id}): DONE requires completedAt`);
    }
    if (measure.status !== "DONE" && measure.completedAt !== null) {
      correctiveErrors.push(
        `correctiveMeasures[${index}] (${measure.id}): completedAt is only allowed when status is DONE`,
      );
    }
  });
  checks.add(
    "corrective.consistency",
    "integrity",
    correctiveErrors.length === 0,
    correctiveErrors.length === 0
      ? `${record.correctiveMeasures.length} corrective measure(s) consistent`
      : correctiveErrors.join("; "),
  );

  // --- authority case -----------------------------------------------------
  const authorityErrors: string[] = [];
  const state = record.authorityCase.state;
  if (state === "FILED_BY_OWNER" || state === "ACKNOWLEDGED" || state === "CLOSED") {
    if (record.authorityCase.filedAt === null) {
      authorityErrors.push(`state ${state} requires filedAt`);
    }
    if (record.authorityCase.reference === null) {
      authorityErrors.push(`state ${state} requires an authority-case reference`);
    }
  }
  if (state === "NOT_OPENED") {
    if (record.authorityCase.filedAt !== null) {
      authorityErrors.push("state NOT_OPENED must not have filedAt");
    }
    if (record.authorityCase.openedAt !== null) {
      authorityErrors.push("state NOT_OPENED must not have openedAt");
    }
  }
  if (state === "DRAFT" || state === "READY_TO_FILE") {
    if (record.authorityCase.filedAt !== null) {
      authorityErrors.push(`state ${state} must not have filedAt`);
    }
  }
  if (
    record.authorityCase.filedAt &&
    record.trigger.awarenessAt &&
    timestampMs(record.authorityCase.filedAt) < timestampMs(record.trigger.awarenessAt)
  ) {
    authorityErrors.push("authorityCase.filedAt is before trigger.awarenessAt");
  }
  if (
    (record.authorityCase.receiptRef === null) !==
    (record.authorityCase.receiptDigest === null)
  ) {
    authorityErrors.push("receiptRef and receiptDigest must be supplied together");
  }
  checks.add(
    "authorityCase.workflow",
    "integrity",
    authorityErrors.length === 0,
    authorityErrors.length === 0
      ? `authority case state ${state}${record.authorityCase.reference ? ` (${record.authorityCase.reference})` : ""}`
      : authorityErrors.join("; "),
  );

  // --- deadlines ----------------------------------------------------------
  const deadlines = computeAiIncidentDeadlines(record, { now: new Date(nowMs) });
  const deadlineWarnings: AiDeadlineWarning[] = deadlines
    .filter(
      (deadline) =>
        deadline.status === "DUE" || deadline.status === "OVERDUE" || deadline.status === "LATE",
    )
    .map((deadline) => ({
      id: deadline.id,
      regime: deadline.regime,
      stage: deadline.stage,
      status: deadline.status,
      dueAt: deadline.dueAt,
      remainingMs: deadline.remainingMs,
    }));
  checks.pass(
    "deadlines.computed",
    `${deadlines.length} deadline(s) computed; ${deadlineWarnings.length} warning(s)`,
  );

  // --- required fields and unknowns --------------------------------------
  const missingFields = computeAiIncidentMissingFields(record);
  if (missingFields.length > 0) {
    checks.warn(
      "incident.missing_fields",
      `missing or explicitly unknown required field(s): ${missingFields.join(", ")}`,
    );
  } else {
    checks.pass("incident.fields", "all required AI incident fields are present");
  }
  checks.pass(
    "unknowns.preserved",
    `${record.unknowns.length} explicit unknown(s) preserved`,
  );

  // --- optional G4 case link ---------------------------------------------
  let caseLink: { incidentId: string; caseDigest: string; verified: boolean | null } | null = null;
  if (record.caseRef !== null) {
    if (options.case !== undefined) {
      const linkedCase = parseIncidentCase(options.case);
      const linkErrors: string[] = [];
      const actualDigest = incidentCaseDigest(linkedCase);
      if (actualDigest !== record.caseRef.caseDigest) {
        linkErrors.push(
          `case digest ${actualDigest} != caseRef.caseDigest ${record.caseRef.caseDigest}`,
        );
      }
      if (linkedCase.incidentId !== record.caseRef.incidentId) {
        linkErrors.push(
          `case incidentId ${linkedCase.incidentId} != caseRef.incidentId ${record.caseRef.incidentId}`,
        );
      }
      const decision = linkedCase.classification.regimes.AI_ACT;
      if (isSeriousAiIncidentSeverity(record.severity.severity)) {
        if (!decision || !decision.applicable) {
          linkErrors.push("linked G4 case has no applicable AI_ACT classification decision");
        } else if (decision.aiActCategory !== record.severity.severity) {
          linkErrors.push(
            `linked G4 case aiActCategory ${decision.aiActCategory ?? "(none)"} != severity ${record.severity.severity}`,
          );
        }
      } else if (record.severity.severity === "NOT_SERIOUS") {
        if (!decision || decision.applicable) {
          linkErrors.push("linked G4 case AI_ACT decision is not NOT_APPLICABLE for NOT_SERIOUS");
        }
      }
      checks.add(
        "case.link",
        "integrity",
        linkErrors.length === 0,
        linkErrors.length === 0
          ? `linked G4 case ${record.caseRef.incidentId} digest and AI_ACT classification match`
          : linkErrors.join("; "),
      );
      let caseVerified: boolean | null = null;
      if (options.timeline !== undefined) {
        const g4Report = verifyIncidentCase(linkedCase, options.timeline, trustStore, {
          now: new Date(nowMs),
          keyValidityAt: options.keyValidityAt,
        });
        caseVerified = g4Report.verified;
        checks.add(
          "case.verify",
          "integrity",
          g4Report.verified,
          g4Report.verified
            ? `linked G4 case and timeline verified (${g4Report.checks.length} checks)`
            : `linked G4 case/timeline failed verification: ${g4Report.errors.join("; ")}`,
        );
      } else {
        checks.warn("case.timeline", "linked G4 case supplied without a timeline; timeline not verified");
      }
      caseLink = {
        incidentId: record.caseRef.incidentId,
        caseDigest: record.caseRef.caseDigest,
        verified: caseVerified,
      };
    } else {
      checks.warn("case.not_supplied", "record has a caseRef but no G4 case was supplied");
      caseLink = {
        incidentId: record.caseRef.incidentId,
        caseDigest: record.caseRef.caseDigest,
        verified: null,
      };
    }
  } else if (options.case !== undefined) {
    checks.fail("case.link", "G4 case supplied but the AI incident record has no caseRef");
  }

  // --- optional log export ------------------------------------------------
  let logExportSummary: AiLogExportSummary | null = null;
  let logExportComplete = true;
  if (options.logExport !== undefined) {
    const exported = parseAiLogExport(options.logExport);
    const exportDigest = aiLogExportDigest(exported);
    const refMatch = record.logRefs.some((ref) => ref.digest === exportDigest);
    checks.add(
      "logs.export_ref",
      "integrity",
      refMatch,
      refMatch
        ? `log export digest ${exportDigest} matches a logRefs entry`
        : `log export digest ${exportDigest} does not match any logRefs entry`,
    );
    const logReport = verifyAiLogExport(exported, {
      now: new Date(nowMs),
      trustStore,
      incident: record,
      maxFutureSkewMs,
      keyValidityAt: options.keyValidityAt,
    });
    checks.add(
      "logs.export",
      "integrity",
      logReport.verified,
      logReport.verified
        ? `log export ${exported.exportId} verified (${logReport.recordCount} record(s))`
        : `log export failed verification: ${logReport.errors.join("; ")}`,
    );
    if (logReport.complete) {
      checks.pass("logs.complete", "log export is complete");
    } else {
      checks.warn(
        "logs.complete",
        `log export is incomplete: ${logReport.missingFields.join(", ") || "reissue persistence errors"}`,
      );
    }
    logExportComplete = logReport.complete;
    logExportSummary = {
      exportId: exported.exportId,
      digest: exportDigest,
      verified: logReport.verified,
      complete: logReport.complete,
      recordCount: logReport.recordCount,
      reissuedLogicalIds: logReport.reissuedLogicalIds,
      missingFields: logReport.missingFields,
    };
  } else if (record.logRefs.length > 0) {
    checks.warn("logs.not_supplied", "record has logRefs but no log export was supplied");
  } else {
    checks.warn("logs.empty", "record has no logRefs");
  }

  // --- optional notification draft ---------------------------------------
  let draftSummary: AiIncidentDraftSummary | null = null;
  let draftComplete = true;
  if (options.draft !== undefined) {
    const draft: AiIncidentDraft = parseAiIncidentDraft(options.draft);
    const { signature: _draftSignature, ...draftPayload } = draft;
    verifySigned(draft.signature, draftPayload, draft.generatedAt, "signature.draft");
    if (timestampMs(draft.generatedAt) > nowMs + maxFutureSkewMs) {
      checks.fail("draft.time", "draft generatedAt is in the future of the verification clock");
    } else {
      checks.pass("draft.time", "draft generatedAt is not in the future of the verification clock");
    }
    checks.add(
      "draft.incident",
      "integrity",
      draft.incidentId === record.incidentId,
      draft.incidentId === record.incidentId
        ? "draft incidentId matches the AI incident record"
        : `draft incidentId ${draft.incidentId} != ${record.incidentId}`,
    );
    checks.pass("draft.draft_state", `draft status ${draft.status} (externalFiling false)`);
    checks.pass("draft.legal_conformance", `legal_conformance ${draft.legal_conformance}`);
    const expectedDraft = buildAiIncidentDraft(record, {
      now: draft.generatedAt,
      generatedAt: draft.generatedAt,
    });
    const fieldsMatch = draftFieldsMatch(expectedDraft.fields, draft.fields);
    checks.add(
      "draft.fields",
      "integrity",
      fieldsMatch,
      fieldsMatch
        ? "draft fields match the AI incident record"
        : "draft fields differ from the AI incident record",
    );
    const unknownsMatch =
      canonicalizeJcs(draft.unknowns) === canonicalizeJcs(expectedDraft.unknowns);
    checks.add(
      "draft.unknowns",
      "integrity",
      unknownsMatch,
      unknownsMatch
        ? `${draft.unknowns.length} unknown(s) preserved from the AI incident record`
        : "draft unknowns differ from the AI incident record unknowns",
    );
    const expectedMissing = expectedDraft.missingFields;
    const completenessMatch =
      canonicalizeJcs(draft.missingFields) === canonicalizeJcs(expectedMissing) &&
      draft.complete === (expectedMissing.length === 0);
    checks.add(
      "draft.completeness",
      "integrity",
      completenessMatch,
      completenessMatch
        ? `missingFields and complete are consistent (${expectedMissing.length} missing)`
        : `missingFields/complete inconsistent with fields (expected missing ${expectedMissing.join(", ") || "(none)"})`,
    );
    const textMatch = draft.draftText === expectedDraft.draftText;
    checks.add(
      "draft.text",
      "integrity",
      textMatch,
      textMatch
        ? "escaped draft text matches the draft fields"
        : "draft text does not match the escaped rendering of the draft",
    );
    const htmlMatch = draft.draftHtml === expectedDraft.draftHtml;
    checks.add(
      "draft.html",
      "integrity",
      htmlMatch,
      htmlMatch
        ? "escaped draft HTML matches the draft fields"
        : "draft HTML does not match the escaped rendering of the draft",
    );
    const computedDeadline = deadlines.find((deadline) => deadline.regime === "AI_ACT") ?? null;
    const deadlineMatch =
      canonicalizeJcs(deadlineBinding(draft.deadline)) ===
      canonicalizeJcs(deadlineBinding(computedDeadline));
    checks.add(
      "draft.deadline",
      "integrity",
      deadlineMatch,
      deadlineMatch
        ? "draft deadline matches the computed AI Act Art. 73 deadline"
        : "draft deadline differs from the computed AI Act Art. 73 deadline",
    );
    if (draft.complete) {
      checks.pass("draft.complete", "notification draft is complete");
    } else {
      checks.warn(
        "draft.complete",
        `notification draft is incomplete: ${draft.missingFields.join(", ")}`,
      );
    }
    draftComplete = draft.complete;
    draftSummary = {
      generatedAt: draft.generatedAt,
      status: "DRAFT",
      complete: draft.complete,
      missingFields: draft.missingFields,
      draftDigest: `sha256:${sha256Hex(draft.draftText)}`,
      deadline: draft.deadline,
    };
  }

  if (keyErrors.length > 0) {
    checks.fail("trust.key", [...new Set(keyErrors)].join("; "));
  } else {
    checks.pass("trust.key", "no untrusted or invalid signing keys");
  }

  const verified = checks.items.every((check) => check.result !== "FAIL");
  const complete =
    verified && missingFields.length === 0 && logExportComplete && draftComplete;
  const errors = checks.items
    .filter((check) => check.result === "FAIL")
    .map((check) => `${check.id}: ${check.detail}`);
  const warnings = [
    ...checks.items
      .filter((check) => check.result === "WARN")
      .map((check) => `${check.id}: ${check.detail}`),
    ...deadlineWarnings.map(
      (warning) =>
        `deadline.${warning.status.toLowerCase()}: ${warning.id} due ${warning.dueAt ?? "unknown"}`,
    ),
  ];

  return {
    schema: AI_INCIDENT_VERIFICATION_SCHEMA,
    incidentId: record.incidentId,
    verified,
    complete,
    legal_conformance: LEGAL_CONFORMANCE,
    externalFiling: false,
    trustedTime: false,
    checkedAt: formatCheckedAt(nowMs),
    role: {
      role: record.role.role,
      intendedPurpose: record.role.intendedPurpose,
      highRisk: record.role.highRisk,
      highRiskBasis: record.role.highRiskBasis,
    },
    severity: record.severity.severity,
    deadlines,
    deadlineWarnings,
    missingFields,
    unknowns: record.unknowns,
    logExport: logExportSummary,
    draft: draftSummary,
    caseLink,
    checks: checks.items,
    errors,
    warnings,
    limitations: [...INCIDENT_LIMITATIONS],
  };
}

// ---------------------------------------------------------------------------
// Text renderers
// ---------------------------------------------------------------------------

/** Render the AI incident verification report as escaped text. JSON is authoritative. */
export function renderAiIncidentVerificationText(report: AiIncidentVerificationReport): string {
  const e = escapeText;
  const lines = [
    "AI incident verification",
    `Incident: ${e(report.incidentId)}`,
    `Verified: ${report.verified ? "true" : "false"}`,
    `Complete: ${report.complete ? "true" : "false"}`,
    `Role: ${e(report.role.role)} — intended purpose: ${e(report.role.intendedPurpose)} — high risk: ${report.role.highRisk ? "true" : "false"} (${e(report.role.highRiskBasis)})`,
    `Severity: ${report.severity}`,
    `Legal conformance: ${report.legal_conformance}`,
    `External filing: ${report.externalFiling ? "true" : "false"}`,
    `Trusted time: ${report.trustedTime ? "true" : "false"}`,
    `Checked at: ${e(report.checkedAt)}`,
    `Missing required fields: ${report.missingFields.length === 0 ? "(none)" : report.missingFields.map(e).join(", ")}`,
    "",
    "Deadlines:",
    ...(report.deadlines.length === 0
      ? ["  (none)"]
      : report.deadlines.map(
          (deadline) =>
            `  [${deadline.status}] ${e(deadline.id)} — ${e(deadline.label)} — due ${deadline.dueAt ? e(deadline.dueAt) : "unknown"} — ${e(deadline.citation)}`,
        )),
    "",
    "Deadline warnings:",
    ...(report.deadlineWarnings.length === 0
      ? ["  (none)"]
      : report.deadlineWarnings.map(
          (warning) =>
            `  - ${e(warning.id)}: ${warning.status} (due ${warning.dueAt ? e(warning.dueAt) : "unknown"})`,
        )),
    "",
    `Log export: ${report.logExport ? `${e(report.logExport.exportId)} verified ${report.logExport.verified ? "true" : "false"} complete ${report.logExport.complete ? "true" : "false"} (${report.logExport.recordCount} record(s), reissued: ${report.logExport.reissuedLogicalIds.length === 0 ? "(none)" : report.logExport.reissuedLogicalIds.map(e).join(", ")})` : "(not supplied)"}`,
    `Draft: ${report.draft ? `status ${report.draft.status} complete ${report.draft.complete ? "true" : "false"} missing: ${report.draft.missingFields.length === 0 ? "(none)" : report.draft.missingFields.map(e).join(", ")}` : "(not supplied)"}`,
    `Case link: ${report.caseLink ? `${e(report.caseLink.incidentId)} (${e(report.caseLink.caseDigest)}) verified ${report.caseLink.verified === null ? "not checked" : report.caseLink.verified ? "true" : "false"}` : "(none)"}`,
    "",
    "Checks:",
    ...report.checks.map(
      (check) => `  [${check.result}] ${e(check.id)} (${check.category}): ${e(check.detail)}`,
    ),
    "",
    "Limitations:",
    ...report.limitations.map((limitation) => `  - ${e(limitation)}`),
  ];
  return `${lines.join("\n")}\n`;
}

/** Render the log export verification report as escaped text. JSON is authoritative. */
export function renderAiLogVerificationText(report: AiLogVerificationReport): string {
  const e = escapeText;
  const lines = [
    "AI log export verification",
    `Export: ${e(report.exportId)}`,
    `Verified: ${report.verified ? "true" : "false"}`,
    `Complete: ${report.complete ? "true" : "false"}`,
    `Records: ${report.recordCount}`,
    `Reissued logical ids: ${report.reissuedLogicalIds.length === 0 ? "(none)" : report.reissuedLogicalIds.map(e).join(", ")}`,
    `Retention: policy ${report.retention.policy ?? "(mixed)"} — minimum months ${report.retention.minimumMonths ?? "(none)"} — legal hold ${report.retention.legalHold ? "true" : "false"} — earliest retainUntil ${report.retention.earliestRetainUntil ? e(report.retention.earliestRetainUntil) : "(none)"} — disposal eligible ${report.retention.disposalEligibleCount}`,
    `Legal conformance: ${report.legal_conformance}`,
    `External filing: ${report.externalFiling ? "true" : "false"}`,
    `Trusted time: ${report.trustedTime ? "true" : "false"}`,
    `Checked at: ${e(report.checkedAt)}`,
    `Missing required fields: ${report.missingFields.length === 0 ? "(none)" : report.missingFields.map(e).join(", ")}`,
    "",
    "Checks:",
    ...report.checks.map(
      (check) => `  [${check.result}] ${e(check.id)} (${check.category}): ${e(check.detail)}`,
    ),
    "",
    "Limitations:",
    ...report.limitations.map((limitation) => `  - ${e(limitation)}`),
  ];
  return `${lines.join("\n")}\n`;
}

/** Render a role classification as escaped text. JSON is authoritative. */
export function renderAiRoleClassificationText(role: AiRoleClassification): string {
  const e = escapeText;
  const lines = [
    "AI role classification",
    `System: ${e(role.systemId)} — ${e(role.systemName)}`,
    `Intended purpose: ${e(role.intendedPurpose)}`,
    `Role: ${role.role}`,
    `High risk: ${role.highRisk ? "true" : "false"} (${e(role.highRiskBasis)}${role.annexIIIArea ? `, ${e(role.annexIIIArea)}` : ""}${role.applicabilityDate ? `, applies ${e(role.applicabilityDate)}` : ""})`,
    `Rationale: ${e(role.rationale)}`,
    `Asserted by: ${e(role.assertedBy)} at ${e(role.assertedAt)}`,
    `Signed: ${role.signature ? `true (${e(role.signature.kid)})` : "false"}`,
  ];
  return `${lines.join("\n")}\n`;
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(
      /[\u0000-\u001f\u007f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}
