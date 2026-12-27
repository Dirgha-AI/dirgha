/**
 * Trace-Safety G13 — AI incident record, role classification, Art. 73
 * serious-incident deadlines and logging/records adapter.
 *
 * This layer builds on the G4 incident engine (`src/evidence/incident.ts`)
 * without changing its envelopes:
 * - `evidence.ai-role-classification/1` asserts the AI Act role (provider or
 *   deployer) per intended purpose, with the high-risk basis and named
 *   asserter. It is not derived from a generic agent binary.
 * - `evidence.ai-incident/1` links one AI incident to the exact release
 *   digest, model version and policy version, and records the trigger and
 *   awareness times, severity classification, affected persons, reporter,
 *   corrective measures, deployer contact, authority-case reference, optional
 *   G4 case link and log export refs.
 * - `computeAiIncidentDeadlines` derives an `evidence.incident/1` case from
 *   the AI incident record and delegates to the G4 deadline engine, so the
 *   AI Act Art. 73(2)–(4) clocks (15 days normally, 2 days for widespread
 *   infringement or serious critical-infrastructure disruption, 10 days for
 *   death) are computed by the same code path as G4.
 * - `evidence.ai-incident-draft/1` is an AI Act serious-incident notification
 *   draft, always `status: "DRAFT"`, `externalFiling: false` and
 *   `legal_conformance: "NOT_ASSESSED"`. The product never files.
 * - `evidence.ai-log-record/1` and `evidence.ai-log-export/1` adapt source
 *   logs (Savvy signed-v1 / legacy hash-chain receipts, Dirgha decision
 *   receipts, model-version and policy-version records) while preserving the
 *   lossless source record, required fields and their provenance, controlled
 *   retention (at least six months for high-risk provider/deployer logs under
 *   AI Act Arts. 19 and 26(6)) and reissue persistence (prior revisions stay
 *   in the export and each reissue links to the digest it supersedes).
 *
 * Native verification of Savvy/Dirgha source signatures is owned by the G6
 * receipt bridge; this adapter records `nativeVerification: "NOT_PERFORMED"`
 * and never promotes a source record to verified. A valid signature proves
 * integrity and key possession only; `legal_conformance` is always
 * `NOT_ASSESSED`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPrivateKey,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "./canonical.js";
import { checkpointChainDigest, checkpointHeadDigest } from "./checkpoint.js";
import {
  INCIDENT_TRIGGER_KINDS,
  addMonthsUtc,
  classifyIncident,
  computeIncidentDeadlines,
  createIncidentCase,
  escapeIncidentReportText,
  formatIncidentInstant,
  type IncidentActor,
  type IncidentCaseInput,
  type IncidentClassificationDecision,
  type IncidentDeadline,
  type IncidentDeadlineOptions,
  type IncidentTrigger,
  type IncidentUnknown,
} from "./incident.js";
import {
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  checkDigest,
  checkEnum,
  checkFields,
  checkObject,
  checkString,
  checkStringArray,
  checkTimestamp,
  isRecord,
  isSafeReleasePath,
  type ReleaseSignature,
} from "./release-dossier.js";
import { resolveVerificationNow, timestampMs } from "./verify-common.js";

export const AI_ROLE_CLASSIFICATION_SCHEMA = "evidence.ai-role-classification/1" as const;
export const AI_INCIDENT_SCHEMA = "evidence.ai-incident/1" as const;
export const AI_INCIDENT_DRAFT_SCHEMA = "evidence.ai-incident-draft/1" as const;
export const AI_LOG_RECORD_SCHEMA = "evidence.ai-log-record/1" as const;
export const AI_LOG_EXPORT_SCHEMA = "evidence.ai-log-export/1" as const;
export const AI_INCIDENT_VERIFICATION_SCHEMA = "evidence.ai-incident-verification/1" as const;
export const AI_LOG_VERIFICATION_SCHEMA = "evidence.ai-log-verification/1" as const;

export const AI_ACT_ROLES = ["PROVIDER", "DEPLOYER"] as const;
export type AiActRole = (typeof AI_ACT_ROLES)[number];

export const AI_HIGH_RISK_BASES = ["ANNEX_I", "ANNEX_III", "NOT_HIGH_RISK", "UNKNOWN"] as const;
export type AiHighRiskBasis = (typeof AI_HIGH_RISK_BASES)[number];

export const AI_ANNEX_III_AREAS = [
  "biometrics",
  "critical_infrastructure",
  "education",
  "employment",
  "essential_services",
  "law_enforcement",
  "migration",
  "justice",
] as const;
export type AiAnnexIIIArea = (typeof AI_ANNEX_III_AREAS)[number];

export const AI_INCIDENT_SEVERITIES = [
  "UNCLASSIFIED",
  "NOT_SERIOUS",
  "SERIOUS_INCIDENT",
  "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE",
  "DEATH",
] as const;
export type AiIncidentSeverity = (typeof AI_INCIDENT_SEVERITIES)[number];

export const AI_INCIDENT_SERIOUS_SEVERITIES = [
  "SERIOUS_INCIDENT",
  "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE",
  "DEATH",
] as const;
export type AiIncidentSeriousSeverity = (typeof AI_INCIDENT_SERIOUS_SEVERITIES)[number];

export const AI_CORRECTIVE_MEASURE_TYPES = [
  "STOP",
  "RECALL",
  "WITHDRAWAL",
  "CORRECTION",
  "SAFEGUARD",
  "OTHER",
] as const;
export type AiCorrectiveMeasureType = (typeof AI_CORRECTIVE_MEASURE_TYPES)[number];

export const AI_CORRECTIVE_MEASURE_STATUSES = ["PLANNED", "IN_PROGRESS", "DONE", "UNKNOWN"] as const;
export type AiCorrectiveMeasureStatus = (typeof AI_CORRECTIVE_MEASURE_STATUSES)[number];

export const AI_AUTHORITY_CASE_STATES = [
  "NOT_OPENED",
  "DRAFT",
  "READY_TO_FILE",
  "FILED_BY_OWNER",
  "ACKNOWLEDGED",
  "CLOSED",
  "UNKNOWN",
] as const;
export type AiAuthorityCaseState = (typeof AI_AUTHORITY_CASE_STATES)[number];

export const AI_LOG_SOURCE_FORMATS = [
  "savvy.signed-v1",
  "savvy.legacy-hash-chain",
  "dirgha.decision-receipt",
  "model-version-record",
  "policy-version-record",
  "other",
] as const;
export type AiLogSourceFormat = (typeof AI_LOG_SOURCE_FORMATS)[number];

export const AI_LOG_KINDS = [
  "policy.decision",
  "action.outcome",
  "human.approval",
  "access",
  "incident",
  "model.change",
  "policy.change",
  "system.event",
  "other",
] as const;
export type AiLogKind = (typeof AI_LOG_KINDS)[number];

export const AI_LOG_REQUIRED_FIELDS = [
  "recordId",
  "occurredAt",
  "kind",
  "model.modelId",
  "model.version",
  "policy.policyId",
  "policy.version",
  "release.releaseId",
  "release.releaseDigest",
  "actor.identity",
] as const;
export type AiLogRequiredField = (typeof AI_LOG_REQUIRED_FIELDS)[number];

export const AI_LOG_FIELD_SOURCES = ["source", "override", "binding", "missing"] as const;
export type AiLogFieldSource = (typeof AI_LOG_FIELD_SOURCES)[number];

export const AI_LOG_RETENTION_POLICIES = [
  "ART_19_PROVIDER",
  "ART_26_DEPLOYER",
  "CUSTOM",
] as const;
export type AiLogRetentionPolicy = (typeof AI_LOG_RETENTION_POLICIES)[number];

export const AI_LOG_MINIMUM_RETENTION_MONTHS = 6;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SAVVY_SIGNED_FIELDS = ["v", "seq", "prev", "kind", "payload", "hash", "sig"] as const;
const SAVVY_LEGACY_FIELDS = ["seq", "prev", "kind", "payload", "hash"] as const;
const DECISION_VALUES = ["ALLOW", "DENY", "INDETERMINATE", "ESCALATE"] as const;

// ---------------------------------------------------------------------------
// Shared validation helpers
// ---------------------------------------------------------------------------

function checkNullableString(value: unknown, locator: string): string | null {
  if (value === null) return null;
  return checkString(value, locator);
}

function checkNullableTimestamp(value: unknown, locator: string): string | null {
  if (value === null) return null;
  return checkTimestamp(value, locator);
}

function checkNullableDigest(value: unknown, locator: string): string | null {
  if (value === null) return null;
  return checkDigest(value, locator);
}

function checkNullableSafePath(value: unknown, locator: string): string | null {
  if (value === null) return null;
  if (!isSafeReleasePath(value)) {
    throw new ReleaseInputError(`${locator} must be a safe relative path`);
  }
  return value;
}

function checkNullableStringArray(value: unknown, locator: string): string[] | null {
  if (value === null) return null;
  return checkStringArray(value, locator);
}

function checkBoolean(value: unknown, locator: string): boolean {
  if (typeof value !== "boolean") throw new ReleaseInputError(`${locator} must be a boolean`);
  return value;
}

function checkNullableNonNegativeInteger(value: unknown, locator: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ReleaseInputError(`${locator} must be a non-negative integer or null`);
  }
  return value;
}

function checkNonNegativeInteger(value: unknown, locator: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ReleaseInputError(`${locator} must be a non-negative integer`);
  }
  return value;
}

function checkDateString(value: unknown, locator: string): string {
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    throw new ReleaseInputError(`${locator} must be a YYYY-MM-DD date`);
  }
  const [year, month, day] = value.split("-").map((part) => Number(part));
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month! - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new ReleaseInputError(`${locator} is not a valid calendar date`);
  }
  return value;
}

function checkSignature(value: unknown, locator: string): ReleaseSignature | null {
  if (value === null) return null;
  const sig = checkObject(value, locator);
  checkFields(sig, ["alg", "kid", "value"], [], locator);
  if (sig.alg !== "Ed25519") throw new ReleaseInputError(`${locator}.alg must be Ed25519`);
  checkString(sig.kid, `${locator}.kid`);
  checkString(sig.value, `${locator}.value`);
  return sig as unknown as ReleaseSignature;
}

function nullable(obj: Record<string, unknown>, key: string): unknown {
  return obj[key] === undefined ? null : obj[key];
}

function normalizeUnknowns(value: unknown, locator: string): IncidentUnknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  return value.map((entry, index) => {
    const itemLocator = `${locator}[${index}]`;
    const obj = checkObject(entry, itemLocator);
    checkFields(obj, ["field", "reason"], ["owner", "dueAt"], itemLocator);
    const unknown: IncidentUnknown = {
      field: checkString(obj.field, `${itemLocator}.field`),
      reason: checkString(obj.reason, `${itemLocator}.reason`),
    };
    if ("owner" in obj && obj.owner !== undefined) {
      unknown.owner = checkString(obj.owner, `${itemLocator}.owner`);
    }
    if ("dueAt" in obj && obj.dueAt !== undefined) {
      unknown.dueAt = checkTimestamp(obj.dueAt, `${itemLocator}.dueAt`);
    }
    return unknown;
  });
}

function normalizeTrigger(value: unknown, locator: string): IncidentTrigger {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["kind", "source", "occurredAt", "detectedAt", "awarenessAt"],
    ["description"],
    locator,
  );
  const trigger: IncidentTrigger = {
    kind: checkEnum(obj.kind, INCIDENT_TRIGGER_KINDS, `${locator}.kind`),
    source: checkString(obj.source, `${locator}.source`),
    occurredAt: checkNullableTimestamp(obj.occurredAt, `${locator}.occurredAt`),
    detectedAt: checkTimestamp(obj.detectedAt, `${locator}.detectedAt`),
    awarenessAt: checkNullableTimestamp(obj.awarenessAt, `${locator}.awarenessAt`),
  };
  if ("description" in obj && obj.description !== undefined) {
    trigger.description = checkString(obj.description, `${locator}.description`);
  }
  return trigger;
}

// ---------------------------------------------------------------------------
// Role classification (provider vs deployer, per intended purpose)
// ---------------------------------------------------------------------------

export interface AiRoleClassificationInput {
  systemId: string;
  systemName: string;
  intendedPurpose: string;
  role: AiActRole;
  highRisk: boolean;
  highRiskBasis: AiHighRiskBasis;
  annexIIIArea?: AiAnnexIIIArea | null;
  applicabilityDate?: string | null;
  rationale: string;
  assertedBy: string;
  assertedAt: string;
}

export interface AiRoleClassification {
  schema: typeof AI_ROLE_CLASSIFICATION_SCHEMA;
  systemId: string;
  systemName: string;
  intendedPurpose: string;
  role: AiActRole;
  highRisk: boolean;
  highRiskBasis: AiHighRiskBasis;
  annexIIIArea: AiAnnexIIIArea | null;
  applicabilityDate: string | null;
  rationale: string;
  assertedBy: string;
  assertedAt: string;
  signature: ReleaseSignature | null;
}

/** Validate and normalize an `evidence.ai-role-classification/1` record. */
export function parseAiRoleClassification(
  data: unknown,
  locator = "ai role classification",
): AiRoleClassification {
  const obj = checkObject(data, locator);
  checkFields(
    obj,
    [
      "schema",
      "systemId",
      "systemName",
      "intendedPurpose",
      "role",
      "highRisk",
      "highRiskBasis",
      "annexIIIArea",
      "applicabilityDate",
      "rationale",
      "assertedBy",
      "assertedAt",
      "signature",
    ],
    [],
    locator,
  );
  if (obj.schema !== AI_ROLE_CLASSIFICATION_SCHEMA) {
    throw new ReleaseInputError(`unsupported AI role classification schema: ${String(obj.schema)}`);
  }
  const role = checkEnum(obj.role, AI_ACT_ROLES, `${locator}.role`);
  const highRisk = checkBoolean(obj.highRisk, `${locator}.highRisk`);
  const highRiskBasis = checkEnum(obj.highRiskBasis, AI_HIGH_RISK_BASES, `${locator}.highRiskBasis`);
  const annexIIIArea =
    obj.annexIIIArea === null
      ? null
      : checkEnum(obj.annexIIIArea, AI_ANNEX_III_AREAS, `${locator}.annexIIIArea`);
  const applicabilityDate =
    obj.applicabilityDate === null
      ? null
      : checkDateString(obj.applicabilityDate, `${locator}.applicabilityDate`);
  if (highRisk) {
    if (highRiskBasis !== "ANNEX_I" && highRiskBasis !== "ANNEX_III") {
      throw new ReleaseInputError(
        `${locator}.highRiskBasis must be ANNEX_I or ANNEX_III when highRisk is true`,
      );
    }
    if (highRiskBasis === "ANNEX_III" && annexIIIArea === null) {
      throw new ReleaseInputError(`${locator}.annexIIIArea is required for ANNEX_III`);
    }
    if (highRiskBasis === "ANNEX_I" && annexIIIArea !== null) {
      throw new ReleaseInputError(`${locator}.annexIIIArea is only allowed for ANNEX_III`);
    }
    if (applicabilityDate === null) {
      throw new ReleaseInputError(
        `${locator}.applicabilityDate is required when highRisk is true`,
      );
    }
  } else {
    if (highRiskBasis !== "NOT_HIGH_RISK" && highRiskBasis !== "UNKNOWN") {
      throw new ReleaseInputError(
        `${locator}.highRiskBasis must be NOT_HIGH_RISK or UNKNOWN when highRisk is false`,
      );
    }
    if (annexIIIArea !== null) {
      throw new ReleaseInputError(`${locator}.annexIIIArea is only allowed for ANNEX_III`);
    }
  }
  return {
    schema: AI_ROLE_CLASSIFICATION_SCHEMA,
    systemId: checkString(obj.systemId, `${locator}.systemId`),
    systemName: checkString(obj.systemName, `${locator}.systemName`),
    intendedPurpose: checkString(obj.intendedPurpose, `${locator}.intendedPurpose`),
    role,
    highRisk,
    highRiskBasis,
    annexIIIArea,
    applicabilityDate,
    rationale: checkString(obj.rationale, `${locator}.rationale`),
    assertedBy: checkString(obj.assertedBy, `${locator}.assertedBy`),
    assertedAt: checkTimestamp(obj.assertedAt, `${locator}.assertedAt`),
    signature: checkSignature(obj.signature, `${locator}.signature`),
  };
}

/** Build an unsigned `evidence.ai-role-classification/1` record. */
export function createAiRoleClassification(input: AiRoleClassificationInput): AiRoleClassification {
  if (!isRecord(input)) {
    throw new ReleaseInputError("AI role classification input must be an object");
  }
  return parseAiRoleClassification({
    schema: AI_ROLE_CLASSIFICATION_SCHEMA,
    systemId: input.systemId,
    systemName: input.systemName,
    intendedPurpose: input.intendedPurpose,
    role: input.role,
    highRisk: input.highRisk,
    highRiskBasis: input.highRiskBasis,
    annexIIIArea: input.annexIIIArea ?? null,
    applicabilityDate: input.applicabilityDate ?? null,
    rationale: input.rationale,
    assertedBy: input.assertedBy,
    assertedAt: input.assertedAt,
    signature: null,
  });
}

/** `sha256:<hex>` over the canonical role classification without `signature`. */
export function aiRoleClassificationDigest(
  role: AiRoleClassification | Record<string, unknown>,
): string {
  const { signature: _signature, ...payload } = role as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical role classification payload (everything except `signature`). */
export function signAiRoleClassification(
  role: AiRoleClassification,
  privateKey: string | KeyObject,
  keyId: string,
): AiRoleClassification {
  const parsed = parseAiRoleClassification(role);
  const { signature: _signature, ...payload } = parsed;
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...parsed, signature: { alg: "Ed25519", kid: keyId, value } };
}

// ---------------------------------------------------------------------------
// AI incident record
// ---------------------------------------------------------------------------

export interface AiReleaseBindingInput {
  releaseId: string;
  releaseDigest: string;
  deploymentId?: string | null;
  environment: string;
  instanceId?: string | null;
  region?: string | null;
}

export interface AiReleaseBinding {
  releaseId: string;
  releaseDigest: string;
  deploymentId: string | null;
  environment: string;
  instanceId: string | null;
  region: string | null;
}

export interface AiModelBindingInput {
  modelId: string;
  version: string;
  digest?: string | null;
}

export interface AiModelBinding {
  modelId: string;
  version: string;
  digest: string | null;
}

export interface AiPolicyBindingInput {
  policyId: string;
  version: string;
  digest?: string | null;
}

export interface AiPolicyBinding {
  policyId: string;
  version: string;
  digest: string | null;
}

export interface AiAffectedPersons {
  count: number | null;
  categories: string[] | null;
  description: string | null;
  vulnerableGroups: string[] | null;
  memberStates: string[] | null;
}

export interface AiIncidentReporter {
  identity: string;
  role: string;
  organization: string;
  email: string | null;
  phone: string | null;
  keyId: string | null;
}

export interface AiCorrectiveMeasure {
  id: string;
  type: AiCorrectiveMeasureType;
  description: string;
  owner: string;
  status: AiCorrectiveMeasureStatus;
  dueAt: string | null;
  completedAt: string | null;
}

export interface AiDeployerContact {
  name: string;
  organization: string;
  role: string;
  email: string | null;
  phone: string | null;
}

export interface AiAuthorityCase {
  reference: string | null;
  authority: string | null;
  state: AiAuthorityCaseState;
  openedAt: string | null;
  filedAt: string | null;
  receiptRef: string | null;
  receiptDigest: string | null;
  note: string | null;
}

export interface AiIncidentCaseRef {
  incidentId: string;
  caseDigest: string;
}

export interface AiLogRef {
  id: string;
  digest: string;
  ref?: string;
  description?: string;
}

export interface AiIncidentSeverityDecision {
  severity: AiIncidentSeverity;
  rationale: string | null;
  classifiedBy: string | null;
  classifiedAt: string | null;
}

export interface AiIncidentRecord {
  schema: typeof AI_INCIDENT_SCHEMA;
  incidentId: string;
  createdAt: string;
  recordedAt: string;
  title: string;
  summary: string | null;
  role: AiRoleClassification;
  release: AiReleaseBinding;
  model: AiModelBinding;
  policy: AiPolicyBinding;
  trigger: IncidentTrigger;
  severity: AiIncidentSeverityDecision;
  severityHistory: AiIncidentSeverityDecision[];
  affectedPersons: AiAffectedPersons;
  reporter: AiIncidentReporter;
  correctiveMeasures: AiCorrectiveMeasure[];
  deployerContact: AiDeployerContact;
  authorityCase: AiAuthorityCase;
  caseRef: AiIncidentCaseRef | null;
  logRefs: AiLogRef[];
  unknowns: IncidentUnknown[];
  signature: ReleaseSignature | null;
}

export interface AiIncidentInput {
  incidentId: string;
  createdAt?: string;
  recordedAt?: string;
  title: string;
  summary?: string | null;
  role: AiRoleClassification;
  release: AiReleaseBindingInput;
  model: AiModelBindingInput;
  policy: AiPolicyBindingInput;
  trigger: IncidentTrigger;
  severity?: AiIncidentSeverityDecision;
  severityHistory?: AiIncidentSeverityDecision[];
  affectedPersons?: Partial<AiAffectedPersons>;
  reporter: {
    identity: string;
    role: string;
    organization: string;
    email?: string | null;
    phone?: string | null;
    keyId?: string | null;
  };
  correctiveMeasures?: AiCorrectiveMeasure[];
  deployerContact: {
    name: string;
    organization: string;
    role: string;
    email?: string | null;
    phone?: string | null;
  };
  authorityCase: {
    reference?: string | null;
    authority?: string | null;
    state: AiAuthorityCaseState;
    openedAt?: string | null;
    filedAt?: string | null;
    receiptRef?: string | null;
    receiptDigest?: string | null;
    note?: string | null;
  };
  caseRef?: AiIncidentCaseRef | null;
  logRefs?: AiLogRef[];
  unknowns?: IncidentUnknown[];
}

function normalizeReleaseBinding(value: unknown, locator: string): AiReleaseBinding {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["releaseId", "releaseDigest", "deploymentId", "environment", "instanceId", "region"],
    [],
    locator,
  );
  return {
    releaseId: checkString(obj.releaseId, `${locator}.releaseId`),
    releaseDigest: checkDigest(obj.releaseDigest, `${locator}.releaseDigest`),
    deploymentId: checkNullableString(obj.deploymentId, `${locator}.deploymentId`),
    environment: checkString(obj.environment, `${locator}.environment`),
    instanceId: checkNullableString(obj.instanceId, `${locator}.instanceId`),
    region: checkNullableString(obj.region, `${locator}.region`),
  };
}

function releaseBindingFromInput(input: AiReleaseBindingInput): Record<string, unknown> {
  if (!isRecord(input)) throw new ReleaseInputError("release binding must be an object");
  return {
    releaseId: input.releaseId,
    releaseDigest: input.releaseDigest,
    deploymentId: input.deploymentId ?? null,
    environment: input.environment,
    instanceId: input.instanceId ?? null,
    region: input.region ?? null,
  };
}

function normalizeModelBinding(value: unknown, locator: string): AiModelBinding {
  const obj = checkObject(value, locator);
  checkFields(obj, ["modelId", "version", "digest"], [], locator);
  return {
    modelId: checkString(obj.modelId, `${locator}.modelId`),
    version: checkString(obj.version, `${locator}.version`),
    digest: checkNullableDigest(obj.digest, `${locator}.digest`),
  };
}

function modelBindingFromInput(input: AiModelBindingInput): Record<string, unknown> {
  if (!isRecord(input)) throw new ReleaseInputError("model binding must be an object");
  return { modelId: input.modelId, version: input.version, digest: input.digest ?? null };
}

function normalizePolicyBinding(value: unknown, locator: string): AiPolicyBinding {
  const obj = checkObject(value, locator);
  checkFields(obj, ["policyId", "version", "digest"], [], locator);
  return {
    policyId: checkString(obj.policyId, `${locator}.policyId`),
    version: checkString(obj.version, `${locator}.version`),
    digest: checkNullableDigest(obj.digest, `${locator}.digest`),
  };
}

function policyBindingFromInput(input: AiPolicyBindingInput): Record<string, unknown> {
  if (!isRecord(input)) throw new ReleaseInputError("policy binding must be an object");
  return { policyId: input.policyId, version: input.version, digest: input.digest ?? null };
}

function normalizeAffectedPersons(value: unknown, locator: string): AiAffectedPersons {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["count", "categories", "description", "vulnerableGroups", "memberStates"],
    [],
    locator,
  );
  return {
    count: checkNullableNonNegativeInteger(obj.count, `${locator}.count`),
    categories: checkNullableStringArray(obj.categories, `${locator}.categories`),
    description: checkNullableString(obj.description, `${locator}.description`),
    vulnerableGroups: checkNullableStringArray(obj.vulnerableGroups, `${locator}.vulnerableGroups`),
    memberStates: checkNullableStringArray(obj.memberStates, `${locator}.memberStates`),
  };
}

function normalizeReporter(value: unknown, locator: string): AiIncidentReporter {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["identity", "role", "organization", "email", "phone", "keyId"],
    [],
    locator,
  );
  return {
    identity: checkString(obj.identity, `${locator}.identity`),
    role: checkString(obj.role, `${locator}.role`),
    organization: checkString(obj.organization, `${locator}.organization`),
    email: checkNullableString(obj.email, `${locator}.email`),
    phone: checkNullableString(obj.phone, `${locator}.phone`),
    keyId: checkNullableString(obj.keyId, `${locator}.keyId`),
  };
}

function normalizeCorrectiveMeasures(value: unknown, locator: string): AiCorrectiveMeasure[] {
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const itemLocator = `${locator}[${index}]`;
    const obj = checkObject(entry, itemLocator);
    checkFields(
      obj,
      ["id", "type", "description", "owner", "status", "dueAt", "completedAt"],
      [],
      itemLocator,
    );
    const id = checkString(obj.id, `${itemLocator}.id`);
    if (seen.has(id)) throw new ReleaseInputError(`duplicate corrective measure id: ${id}`);
    seen.add(id);
    return {
      id,
      type: checkEnum(obj.type, AI_CORRECTIVE_MEASURE_TYPES, `${itemLocator}.type`),
      description: checkString(obj.description, `${itemLocator}.description`),
      owner: checkString(obj.owner, `${itemLocator}.owner`),
      status: checkEnum(obj.status, AI_CORRECTIVE_MEASURE_STATUSES, `${itemLocator}.status`),
      dueAt: checkNullableTimestamp(obj.dueAt, `${itemLocator}.dueAt`),
      completedAt: checkNullableTimestamp(obj.completedAt, `${itemLocator}.completedAt`),
    };
  });
}

function normalizeDeployerContact(value: unknown, locator: string): AiDeployerContact {
  const obj = checkObject(value, locator);
  checkFields(obj, ["name", "organization", "role", "email", "phone"], [], locator);
  return {
    name: checkString(obj.name, `${locator}.name`),
    organization: checkString(obj.organization, `${locator}.organization`),
    role: checkString(obj.role, `${locator}.role`),
    email: checkNullableString(obj.email, `${locator}.email`),
    phone: checkNullableString(obj.phone, `${locator}.phone`),
  };
}

function normalizeAuthorityCase(value: unknown, locator: string): AiAuthorityCase {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    [
      "reference",
      "authority",
      "state",
      "openedAt",
      "filedAt",
      "receiptRef",
      "receiptDigest",
      "note",
    ],
    [],
    locator,
  );
  return {
    reference: checkNullableString(obj.reference, `${locator}.reference`),
    authority: checkNullableString(obj.authority, `${locator}.authority`),
    state: checkEnum(obj.state, AI_AUTHORITY_CASE_STATES, `${locator}.state`),
    openedAt: checkNullableTimestamp(obj.openedAt, `${locator}.openedAt`),
    filedAt: checkNullableTimestamp(obj.filedAt, `${locator}.filedAt`),
    receiptRef: checkNullableSafePath(obj.receiptRef, `${locator}.receiptRef`),
    receiptDigest: checkNullableDigest(obj.receiptDigest, `${locator}.receiptDigest`),
    note: checkNullableString(obj.note, `${locator}.note`),
  };
}

function normalizeCaseRef(value: unknown, locator: string): AiIncidentCaseRef | null {
  if (value === null) return null;
  const obj = checkObject(value, locator);
  checkFields(obj, ["incidentId", "caseDigest"], [], locator);
  return {
    incidentId: checkString(obj.incidentId, `${locator}.incidentId`),
    caseDigest: checkDigest(obj.caseDigest, `${locator}.caseDigest`),
  };
}

function normalizeLogRefs(value: unknown, locator: string): AiLogRef[] {
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const itemLocator = `${locator}[${index}]`;
    const obj = checkObject(entry, itemLocator);
    checkFields(obj, ["id", "digest"], ["ref", "description"], itemLocator);
    const id = checkString(obj.id, `${itemLocator}.id`);
    if (seen.has(id)) throw new ReleaseInputError(`duplicate log ref id: ${id}`);
    seen.add(id);
    const ref: AiLogRef = {
      id,
      digest: checkDigest(obj.digest, `${itemLocator}.digest`),
    };
    if ("ref" in obj && obj.ref !== undefined) {
      if (!isSafeReleasePath(obj.ref)) {
        throw new ReleaseInputError(`${itemLocator}.ref must be a safe relative path`);
      }
      ref.ref = obj.ref;
    }
    if ("description" in obj && obj.description !== undefined) {
      ref.description = checkString(obj.description, `${itemLocator}.description`);
    }
    return ref;
  });
}

function normalizeSeverityDecision(
  value: unknown,
  locator: string,
): AiIncidentSeverityDecision {
  const obj = checkObject(value, locator);
  checkFields(obj, ["severity", "rationale", "classifiedBy", "classifiedAt"], [], locator);
  const severity = checkEnum(obj.severity, AI_INCIDENT_SEVERITIES, `${locator}.severity`);
  const rationale = checkNullableString(obj.rationale, `${locator}.rationale`);
  const classifiedBy = checkNullableString(obj.classifiedBy, `${locator}.classifiedBy`);
  const classifiedAt = checkNullableTimestamp(obj.classifiedAt, `${locator}.classifiedAt`);
  if (severity === "UNCLASSIFIED") {
    if (rationale !== null || classifiedBy !== null || classifiedAt !== null) {
      throw new ReleaseInputError(
        `${locator}: UNCLASSIFIED severity must have null rationale, classifiedBy and classifiedAt`,
      );
    }
  } else if (rationale === null || classifiedBy === null || classifiedAt === null) {
    throw new ReleaseInputError(
      `${locator}: rationale, classifiedBy and classifiedAt are required for ${severity}`,
    );
  }
  return { severity, rationale, classifiedBy, classifiedAt };
}

/** Validate and normalize an `evidence.ai-incident/1` record. */
export function parseAiIncident(data: unknown): AiIncidentRecord {
  const obj = checkObject(data, "ai incident");
  checkFields(
    obj,
    [
      "schema",
      "incidentId",
      "createdAt",
      "recordedAt",
      "title",
      "role",
      "release",
      "model",
      "policy",
      "trigger",
      "severity",
      "severityHistory",
      "affectedPersons",
      "reporter",
      "correctiveMeasures",
      "deployerContact",
      "authorityCase",
      "caseRef",
      "logRefs",
      "unknowns",
      "signature",
    ],
    ["summary"],
    "ai incident",
  );
  if (obj.schema !== AI_INCIDENT_SCHEMA) {
    throw new ReleaseInputError(`unsupported AI incident schema: ${String(obj.schema)}`);
  }
  if (!Array.isArray(obj.severityHistory)) {
    throw new ReleaseInputError("ai incident.severityHistory must be an array");
  }
  return {
    schema: AI_INCIDENT_SCHEMA,
    incidentId: checkString(obj.incidentId, "ai incident.incidentId"),
    createdAt: checkTimestamp(obj.createdAt, "ai incident.createdAt"),
    recordedAt: checkTimestamp(obj.recordedAt, "ai incident.recordedAt"),
    title: checkString(obj.title, "ai incident.title"),
    summary: checkNullableString(nullable(obj, "summary"), "ai incident.summary"),
    role: parseAiRoleClassification(obj.role, "ai incident.role"),
    release: normalizeReleaseBinding(obj.release, "ai incident.release"),
    model: normalizeModelBinding(obj.model, "ai incident.model"),
    policy: normalizePolicyBinding(obj.policy, "ai incident.policy"),
    trigger: normalizeTrigger(obj.trigger, "ai incident.trigger"),
    severity: normalizeSeverityDecision(obj.severity, "ai incident.severity"),
    severityHistory: obj.severityHistory.map((entry, index) =>
      normalizeSeverityDecision(entry, `ai incident.severityHistory[${index}]`),
    ),
    affectedPersons: normalizeAffectedPersons(obj.affectedPersons, "ai incident.affectedPersons"),
    reporter: normalizeReporter(obj.reporter, "ai incident.reporter"),
    correctiveMeasures: normalizeCorrectiveMeasures(
      obj.correctiveMeasures,
      "ai incident.correctiveMeasures",
    ),
    deployerContact: normalizeDeployerContact(obj.deployerContact, "ai incident.deployerContact"),
    authorityCase: normalizeAuthorityCase(obj.authorityCase, "ai incident.authorityCase"),
    caseRef: normalizeCaseRef(obj.caseRef, "ai incident.caseRef"),
    logRefs: normalizeLogRefs(obj.logRefs, "ai incident.logRefs"),
    unknowns: normalizeUnknowns(obj.unknowns, "ai incident.unknowns"),
    signature: checkSignature(obj.signature, "ai incident.signature"),
  };
}

/** Build an unsigned `evidence.ai-incident/1` record with normalized defaults. */
export function createAiIncident(input: AiIncidentInput): AiIncidentRecord {
  if (!isRecord(input)) throw new ReleaseInputError("AI incident input must be an object");
  const createdAt = input.createdAt ?? new Date().toISOString();
  const recordedAt = input.recordedAt ?? createdAt;
  const severity: AiIncidentSeverityDecision = input.severity ?? {
    severity: "UNCLASSIFIED",
    rationale: null,
    classifiedBy: null,
    classifiedAt: null,
  };
  const affected = input.affectedPersons ?? {};
  const recordObject: Record<string, unknown> = {
    schema: AI_INCIDENT_SCHEMA,
    incidentId: input.incidentId,
    createdAt,
    recordedAt,
    title: input.title,
    summary: input.summary ?? null,
    role: input.role,
    release: releaseBindingFromInput(input.release),
    model: modelBindingFromInput(input.model),
    policy: policyBindingFromInput(input.policy),
    trigger: input.trigger,
    severity,
    severityHistory: input.severityHistory ?? [severity],
    affectedPersons: {
      count: affected.count ?? null,
      categories: affected.categories ?? null,
      description: affected.description ?? null,
      vulnerableGroups: affected.vulnerableGroups ?? null,
      memberStates: affected.memberStates ?? null,
    },
    reporter: {
      identity: input.reporter.identity,
      role: input.reporter.role,
      organization: input.reporter.organization,
      email: input.reporter.email ?? null,
      phone: input.reporter.phone ?? null,
      keyId: input.reporter.keyId ?? null,
    },
    correctiveMeasures: input.correctiveMeasures ?? [],
    deployerContact: {
      name: input.deployerContact.name,
      organization: input.deployerContact.organization,
      role: input.deployerContact.role,
      email: input.deployerContact.email ?? null,
      phone: input.deployerContact.phone ?? null,
    },
    authorityCase: {
      reference: input.authorityCase.reference ?? null,
      authority: input.authorityCase.authority ?? null,
      state: input.authorityCase.state,
      openedAt: input.authorityCase.openedAt ?? null,
      filedAt: input.authorityCase.filedAt ?? null,
      receiptRef: input.authorityCase.receiptRef ?? null,
      receiptDigest: input.authorityCase.receiptDigest ?? null,
      note: input.authorityCase.note ?? null,
    },
    caseRef: input.caseRef ?? null,
    logRefs: input.logRefs ?? [],
    unknowns: input.unknowns ?? [],
    signature: null,
  };
  return parseAiIncident(recordObject);
}

/** `sha256:<hex>` over the canonical AI incident record without `signature`. */
export function aiIncidentDigest(record: AiIncidentRecord | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical AI incident payload (everything except `signature`). */
export function signAiIncident(
  record: AiIncidentRecord,
  privateKey: string | KeyObject,
  keyId: string,
): AiIncidentRecord {
  const parsed = parseAiIncident(record);
  const { signature: _signature, ...payload } = parsed;
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...parsed, signature: { alg: "Ed25519", kid: keyId, value } };
}

/**
 * Apply one severity decision (append-only history) and return a new unsigned
 * record. Reclassifying appends a decision; prior decisions remain in
 * `severityHistory`.
 */
export function classifyAiIncidentSeverity(
  recordInput: AiIncidentRecord,
  decisionInput: AiIncidentSeverityDecision,
): AiIncidentRecord {
  const record = parseAiIncident(recordInput);
  const decision = normalizeSeverityDecision(decisionInput, "severity decision");
  return parseAiIncident({
    ...record,
    severity: decision,
    severityHistory: [...record.severityHistory, decision],
    signature: null,
  });
}

/** True when the severity is one of the AI Act Art. 73 serious-incident categories. */
export function isSeriousAiIncidentSeverity(
  severity: AiIncidentSeverity,
): severity is AiIncidentSeriousSeverity {
  return (AI_INCIDENT_SERIOUS_SEVERITIES as readonly string[]).includes(severity);
}

// ---------------------------------------------------------------------------
// Required fields and missing-field computation
// ---------------------------------------------------------------------------

interface AiIncidentRequiredFieldSpec {
  path: string;
  label: string;
  get: (record: AiIncidentRecord) => unknown;
  requiredWhen?: (record: AiIncidentRecord) => boolean;
}

function isPresent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

const AI_INCIDENT_REQUIRED_FIELDS: readonly AiIncidentRequiredFieldSpec[] = [
  { path: "incidentId", label: "Incident identifier", get: (r) => r.incidentId },
  { path: "recordedAt", label: "Record time", get: (r) => r.recordedAt },
  { path: "trigger.kind", label: "Trigger kind", get: (r) => r.trigger.kind },
  { path: "trigger.source", label: "Trigger source", get: (r) => r.trigger.source },
  { path: "trigger.detectedAt", label: "Detection time", get: (r) => r.trigger.detectedAt },
  { path: "trigger.awarenessAt", label: "Awareness time", get: (r) => r.trigger.awarenessAt },
  {
    path: "severity.severity",
    label: "Severity classification",
    get: (r) => (r.severity.severity === "UNCLASSIFIED" ? null : r.severity.severity),
  },
  {
    path: "severity.rationale",
    label: "Severity rationale",
    get: (r) => (r.severity.severity === "UNCLASSIFIED" ? null : r.severity.rationale),
  },
  {
    path: "affectedPersons.count",
    label: "Affected persons count",
    get: (r) => r.affectedPersons.count,
  },
  {
    path: "affectedPersons.description",
    label: "Affected persons description",
    get: (r) => r.affectedPersons.description,
  },
  { path: "reporter.identity", label: "Reporter identity", get: (r) => r.reporter.identity },
  { path: "reporter.role", label: "Reporter role", get: (r) => r.reporter.role },
  {
    path: "reporter.organization",
    label: "Reporter organization",
    get: (r) => r.reporter.organization,
  },
  {
    path: "correctiveMeasures",
    label: "Corrective measure",
    get: (r) => r.correctiveMeasures.map((measure) => measure.description),
  },
  {
    path: "deployerContact.name",
    label: "Deployer contact name",
    get: (r) => r.deployerContact.name,
  },
  {
    path: "deployerContact.organization",
    label: "Deployer contact organization",
    get: (r) => r.deployerContact.organization,
  },
  {
    path: "deployerContact.contact",
    label: "Deployer contact channel (email or phone)",
    get: (r) => r.deployerContact.email ?? r.deployerContact.phone,
  },
  {
    path: "authorityCase.reference",
    label: "Authority-case reference",
    get: (r) => r.authorityCase.reference,
    requiredWhen: (r) => isSeriousAiIncidentSeverity(r.severity.severity),
  },
  {
    path: "authorityCase.authority",
    label: "Authority",
    get: (r) => r.authorityCase.authority,
    requiredWhen: (r) => isSeriousAiIncidentSeverity(r.severity.severity),
  },
  {
    path: "authorityCase.state",
    label: "Authority-case state",
    get: (r) => (r.authorityCase.state === "UNKNOWN" ? null : r.authorityCase.state),
    requiredWhen: (r) => isSeriousAiIncidentSeverity(r.severity.severity),
  },
  { path: "release.releaseId", label: "Release id", get: (r) => r.release.releaseId },
  {
    path: "release.releaseDigest",
    label: "Release digest",
    get: (r) => r.release.releaseDigest,
  },
  { path: "model.modelId", label: "Model id", get: (r) => r.model.modelId },
  { path: "model.version", label: "Model version", get: (r) => r.model.version },
  { path: "policy.policyId", label: "Policy id", get: (r) => r.policy.policyId },
  { path: "policy.version", label: "Policy version", get: (r) => r.policy.version },
  { path: "role.role", label: "AI Act role", get: (r) => r.role.role },
  {
    path: "role.intendedPurpose",
    label: "Intended purpose",
    get: (r) => r.role.intendedPurpose,
  },
  { path: "role.highRisk", label: "High-risk classification", get: (r) => r.role.highRisk },
];

/** Required field paths that are missing or explicitly unknown. */
export function computeAiIncidentMissingFields(recordInput: unknown): string[] {
  const record = parseAiIncident(recordInput);
  const unknownFields = new Set(record.unknowns.map((unknown) => unknown.field));
  const missing: string[] = [];
  for (const spec of AI_INCIDENT_REQUIRED_FIELDS) {
    if (spec.requiredWhen && !spec.requiredWhen(record)) continue;
    if (!isPresent(spec.get(record)) || unknownFields.has(spec.path)) {
      missing.push(spec.path);
    }
  }
  return missing;
}

// ---------------------------------------------------------------------------
// Deadline reuse (G4 engine)
// ---------------------------------------------------------------------------

/**
 * Compute AI Act Art. 73 deadlines for an AI incident record by deriving an
 * `evidence.incident/1` case and delegating to the G4 deadline engine.
 * Returns no deadlines while the severity is UNCLASSIFIED, a single
 * NOT_APPLICABLE entry for NOT_SERIOUS, and the Art. 73(2)–(4) clock
 * (15 days normally, 2 days widespread/critical infrastructure, 10 days
 * death) from awareness for serious categories.
 */
export function computeAiIncidentDeadlines(
  recordInput: unknown,
  options: Pick<IncidentDeadlineOptions, "now"> = {},
): IncidentDeadline[] {
  const record = parseAiIncident(recordInput);
  const caseInput: IncidentCaseInput = {
    incidentId: record.incidentId,
    createdAt: record.createdAt,
    title: record.title,
    summary: record.summary,
    release: {
      releaseId: record.release.releaseId,
      releaseDigest: record.release.releaseDigest,
    },
    model: {
      modelId: record.model.modelId,
      version: record.model.version,
      ...(record.model.digest ? { digest: record.model.digest } : {}),
    },
    environment: {
      name: record.release.environment,
      ...(record.release.instanceId ? { instanceId: record.release.instanceId } : {}),
      ...(record.release.region ? { region: record.release.region } : {}),
    },
    trigger: record.trigger,
    owner: {
      identity: record.reporter.identity,
      role: record.reporter.role,
    },
    notifications: record.authorityCase.filedAt
      ? [
          {
            id: "authority-case-filing",
            regime: "AI_ACT",
            stage: "serious_incident_notification",
            submittedAt: record.authorityCase.filedAt,
            ...(record.authorityCase.authority
              ? { recipient: record.authorityCase.authority }
              : {}),
            ...(record.authorityCase.reference
              ? { note: `authority case ${record.authorityCase.reference}` }
              : {}),
          },
        ]
      : [],
  };
  let incident = createIncidentCase(caseInput);
  if (record.severity.severity === "UNCLASSIFIED") {
    return computeIncidentDeadlines(incident, { now: options.now });
  }
  const decision: IncidentClassificationDecision =
    record.severity.severity === "NOT_SERIOUS"
      ? {
          regime: "AI_ACT",
          applicable: false,
          status: "NOT_APPLICABLE",
          rationale: record.severity.rationale ?? "not a serious incident",
          classifiedBy: record.severity.classifiedBy ?? record.reporter.identity,
          classifiedAt: record.severity.classifiedAt ?? record.createdAt,
        }
      : {
          regime: "AI_ACT",
          applicable: true,
          status: "CLASSIFIED",
          severity: "MAJOR",
          aiActCategory: record.severity.severity,
          rationale: record.severity.rationale ?? "serious incident",
          classifiedBy: record.severity.classifiedBy ?? record.reporter.identity,
          classifiedAt: record.severity.classifiedAt ?? record.createdAt,
        };
  incident = classifyIncident(incident, decision);
  return computeIncidentDeadlines(incident, { now: options.now });
}

// ---------------------------------------------------------------------------
// AI Act serious-incident notification draft
// ---------------------------------------------------------------------------

export interface AiIncidentDraftField {
  id: string;
  label: string;
  path: string;
  value: string | number | boolean | string[] | null;
  required: boolean;
  unknownReason?: string;
}

export interface AiIncidentDraft {
  schema: typeof AI_INCIDENT_DRAFT_SCHEMA;
  incidentId: string;
  generatedAt: string;
  status: "DRAFT";
  externalFiling: false;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  deadline: IncidentDeadline | null;
  fields: AiIncidentDraftField[];
  unknowns: IncidentUnknown[];
  missingFields: string[];
  complete: boolean;
  draftText: string;
  draftHtml: string;
  signature: ReleaseSignature | null;
}

export interface AiIncidentDraftOptions {
  now?: string | Date;
  generatedAt?: string;
}

function draftField(
  id: string,
  label: string,
  path: string,
  value: AiIncidentDraftField["value"],
  required: boolean,
): AiIncidentDraftField {
  return { id, label, path, value, required };
}

/** Derive the AI Act serious-incident notification draft fields. */
export function deriveAiIncidentDraftFields(
  recordInput: unknown,
  deadline: IncidentDeadline | null,
): AiIncidentDraftField[] {
  const record = parseAiIncident(recordInput);
  const serious = isSeriousAiIncidentSeverity(record.severity.severity);
  const fields: AiIncidentDraftField[] = [
    draftField("incident.id", "Incident identifier", "incidentId", record.incidentId, true),
    draftField("incident.recordedAt", "Record time", "recordedAt", record.recordedAt, true),
    draftField("incident.summary", "Summary", "summary", record.summary, false),
    draftField("trigger.kind", "Trigger kind", "trigger.kind", record.trigger.kind, true),
    draftField("trigger.source", "Trigger source", "trigger.source", record.trigger.source, true),
    draftField(
      "trigger.occurredAt",
      "Occurrence time",
      "trigger.occurredAt",
      record.trigger.occurredAt,
      false,
    ),
    draftField(
      "trigger.detectedAt",
      "Detection time",
      "trigger.detectedAt",
      record.trigger.detectedAt,
      true,
    ),
    draftField(
      "trigger.awarenessAt",
      "Awareness time",
      "trigger.awarenessAt",
      record.trigger.awarenessAt,
      true,
    ),
    draftField(
      "trigger.description",
      "Trigger description",
      "trigger.description",
      record.trigger.description ?? null,
      false,
    ),
    draftField(
      "severity.severity",
      "AI Act severity",
      "severity.severity",
      record.severity.severity === "UNCLASSIFIED" ? null : record.severity.severity,
      true,
    ),
    draftField(
      "severity.rationale",
      "Severity rationale",
      "severity.rationale",
      record.severity.severity === "UNCLASSIFIED" ? null : record.severity.rationale,
      true,
    ),
    draftField(
      "affectedPersons.count",
      "Affected persons count",
      "affectedPersons.count",
      record.affectedPersons.count,
      true,
    ),
    draftField(
      "affectedPersons.description",
      "Affected persons description",
      "affectedPersons.description",
      record.affectedPersons.description,
      true,
    ),
    draftField(
      "affectedPersons.categories",
      "Affected person categories",
      "affectedPersons.categories",
      record.affectedPersons.categories,
      false,
    ),
    draftField(
      "affectedPersons.vulnerableGroups",
      "Vulnerable groups",
      "affectedPersons.vulnerableGroups",
      record.affectedPersons.vulnerableGroups,
      false,
    ),
    draftField(
      "affectedPersons.memberStates",
      "Member states affected",
      "affectedPersons.memberStates",
      record.affectedPersons.memberStates,
      false,
    ),
    draftField(
      "reporter.identity",
      "Reporter identity",
      "reporter.identity",
      record.reporter.identity,
      true,
    ),
    draftField("reporter.role", "Reporter role", "reporter.role", record.reporter.role, true),
    draftField(
      "reporter.organization",
      "Reporter organization",
      "reporter.organization",
      record.reporter.organization,
      true,
    ),
    draftField("reporter.email", "Reporter email", "reporter.email", record.reporter.email, false),
    draftField("reporter.phone", "Reporter phone", "reporter.phone", record.reporter.phone, false),
    draftField(
      "correctiveMeasures",
      "Corrective measures",
      "correctiveMeasures",
      record.correctiveMeasures.length === 0
        ? null
        : record.correctiveMeasures.map(
            (measure) => `${measure.id} [${measure.status}] ${measure.description}`,
          ),
      true,
    ),
    draftField(
      "deployerContact.name",
      "Deployer contact name",
      "deployerContact.name",
      record.deployerContact.name,
      true,
    ),
    draftField(
      "deployerContact.organization",
      "Deployer contact organization",
      "deployerContact.organization",
      record.deployerContact.organization,
      true,
    ),
    draftField(
      "deployerContact.role",
      "Deployer contact role",
      "deployerContact.role",
      record.deployerContact.role,
      false,
    ),
    draftField(
      "deployerContact.contact",
      "Deployer contact channel",
      "deployerContact.contact",
      record.deployerContact.email ?? record.deployerContact.phone,
      true,
    ),
    draftField(
      "deployerContact.phone",
      "Deployer contact phone",
      "deployerContact.phone",
      record.deployerContact.phone,
      false,
    ),
    draftField(
      "authorityCase.reference",
      "Authority-case reference",
      "authorityCase.reference",
      record.authorityCase.reference,
      serious,
    ),
    draftField(
      "authorityCase.authority",
      "Authority",
      "authorityCase.authority",
      record.authorityCase.authority,
      serious,
    ),
    draftField(
      "authorityCase.state",
      "Authority-case state",
      "authorityCase.state",
      record.authorityCase.state === "UNKNOWN" ? null : record.authorityCase.state,
      serious,
    ),
    draftField(
      "authorityCase.openedAt",
      "Authority case opened at",
      "authorityCase.openedAt",
      record.authorityCase.openedAt,
      false,
    ),
    draftField(
      "authorityCase.filedAt",
      "Authority case filed at",
      "authorityCase.filedAt",
      record.authorityCase.filedAt,
      false,
    ),
    draftField(
      "authorityCase.receiptRef",
      "Authority receipt ref",
      "authorityCase.receiptRef",
      record.authorityCase.receiptRef,
      false,
    ),
    draftField(
      "authorityCase.receiptDigest",
      "Authority receipt digest",
      "authorityCase.receiptDigest",
      record.authorityCase.receiptDigest,
      false,
    ),
    draftField(
      "authorityCase.note",
      "Authority case note",
      "authorityCase.note",
      record.authorityCase.note,
      false,
    ),
    draftField(
      "release.releaseId",
      "Release id",
      "release.releaseId",
      record.release.releaseId,
      true,
    ),
    draftField(
      "release.releaseDigest",
      "Release digest",
      "release.releaseDigest",
      record.release.releaseDigest,
      true,
    ),
    draftField(
      "release.deploymentId",
      "Deployment id",
      "release.deploymentId",
      record.release.deploymentId,
      false,
    ),
    draftField(
      "release.environment",
      "Environment",
      "release.environment",
      record.release.environment,
      false,
    ),
    draftField(
      "release.instanceId",
      "Instance id",
      "release.instanceId",
      record.release.instanceId,
      false,
    ),
    draftField("release.region", "Region", "release.region", record.release.region, false),
    draftField("model.modelId", "Model id", "model.modelId", record.model.modelId, true),
    draftField("model.version", "Model version", "model.version", record.model.version, true),
    draftField("model.digest", "Model digest", "model.digest", record.model.digest, false),
    draftField("policy.policyId", "Policy id", "policy.policyId", record.policy.policyId, true),
    draftField(
      "policy.version",
      "Policy version",
      "policy.version",
      record.policy.version,
      true,
    ),
    draftField("policy.digest", "Policy digest", "policy.digest", record.policy.digest, false),
    draftField("role.role", "AI Act role", "role.role", record.role.role, true),
    draftField(
      "role.intendedPurpose",
      "Intended purpose",
      "role.intendedPurpose",
      record.role.intendedPurpose,
      true,
    ),
    draftField("role.highRisk", "High-risk classification", "role.highRisk", record.role.highRisk, true),
    draftField(
      "role.highRiskBasis",
      "High-risk basis",
      "role.highRiskBasis",
      record.role.highRiskBasis,
      false,
    ),
    draftField(
      "role.annexIIIArea",
      "Annex III area",
      "role.annexIIIArea",
      record.role.annexIIIArea,
      false,
    ),
    draftField(
      "role.applicabilityDate",
      "Applicability date",
      "role.applicabilityDate",
      record.role.applicabilityDate,
      false,
    ),
    draftField(
      "caseRef.incidentId",
      "Linked G4 incident case id",
      "caseRef.incidentId",
      record.caseRef?.incidentId ?? null,
      false,
    ),
    draftField(
      "caseRef.caseDigest",
      "Linked G4 incident case digest",
      "caseRef.caseDigest",
      record.caseRef?.caseDigest ?? null,
      false,
    ),
    draftField(
      "logRefs",
      "Log export refs",
      "logRefs",
      record.logRefs.length === 0
        ? null
        : record.logRefs.map((ref) => `${ref.id}:${ref.digest}`),
      false,
    ),
    draftField(
      "deadline.status",
      "AI Act Art. 73 deadline status",
      "deadline.status",
      deadline?.status ?? null,
      true,
    ),
    draftField(
      "deadline.dueAt",
      "AI Act Art. 73 deadline",
      "deadline.dueAt",
      deadline?.dueAt ?? null,
      serious || record.severity.severity === "UNCLASSIFIED",
    ),
  ];
  return fields.map((field) => {
    const unknown = record.unknowns.find(
      (item) => item.field === field.id || item.field === field.path,
    );
    return unknown ? { ...field, unknownReason: unknown.reason } : field;
  });
}

/** Required field ids that are missing or explicitly unknown. */
export function computeMissingAiIncidentDraftFields(
  fields: readonly AiIncidentDraftField[],
): string[] {
  const missing: string[] = [];
  for (const field of fields) {
    if (!field.required) continue;
    if (!isPresent(field.value) || field.unknownReason !== undefined) {
      missing.push(field.id);
    }
  }
  return missing;
}

function formatDraftFieldValue(field: AiIncidentDraftField): string {
  const e = escapeIncidentReportText;
  if (field.value === null) return "(unknown)";
  if (Array.isArray(field.value)) {
    return field.value.length === 0 ? "(none)" : field.value.map((entry) => e(entry)).join("; ");
  }
  if (typeof field.value === "boolean") return field.value ? "true" : "false";
  if (typeof field.value === "number") return String(field.value);
  return e(field.value);
}

function formatDraftDeadlineLine(deadline: IncidentDeadline | null): string {
  if (deadline === null) return "(no deadline computed)";
  const e = escapeIncidentReportText;
  const due = deadline.dueAt ? e(deadline.dueAt) : "unknown";
  const extended = deadline.extendedDueAt ? ` (extended: ${e(deadline.extendedDueAt)})` : "";
  return `${e(deadline.label)} — due ${due}${extended} (${deadline.status}; ${e(deadline.citation)})`;
}

/** Render the escaped plain-text AI Act notification draft. */
export function renderAiIncidentDraftText(draft: AiIncidentDraft): string {
  const e = escapeIncidentReportText;
  const lines = [
    "DRAFT — NOT FILED — legal_conformance: NOT_ASSESSED",
    "AI Act serious-incident notification draft",
    `Incident: ${e(draft.incidentId)}`,
    `Status: ${draft.status}`,
    `External filing: ${draft.externalFiling ? "true" : "false"} (no automatic filing; the accountable owner files manually through the competent authority's channel)`,
    `Generated at: ${e(draft.generatedAt)}`,
    `Deadline: ${formatDraftDeadlineLine(draft.deadline)}`,
    `Complete: ${draft.complete ? "true" : "false"}`,
    `Missing required fields: ${draft.missingFields.length === 0 ? "(none)" : draft.missingFields.map(e).join(", ")}`,
    "",
    "Fields:",
    ...draft.fields.map(
      (field) =>
        `  [${e(field.id)}] ${e(field.label)}: ${formatDraftFieldValue(field)}`,
    ),
    "",
    "Unknowns:",
    ...(draft.unknowns.length === 0
      ? ["  (none)"]
      : draft.unknowns.map(
          (unknown) =>
            `  - ${e(unknown.field)}: ${e(unknown.reason)}${unknown.owner ? ` (owner: ${e(unknown.owner)})` : ""}${unknown.dueAt ? ` (due: ${e(unknown.dueAt)})` : ""}`,
        )),
    "",
    "Limitations:",
    "  - Draft content only; no external filing, no legal conformance or certification claim.",
    "  - Unknown fields are preserved and prevent complete=true until supplied.",
    "  - Deadlines are computed from the recorded awareness time and severity category; the accountable owner remains responsible for the classification and filing.",
  ];
  return `${lines.join("\n")}\n`;
}

/** Render the escaped HTML AI Act notification draft. */
export function renderAiIncidentDraftHtml(draft: AiIncidentDraft): string {
  const e = escapeIncidentReportText;
  const rows = draft.fields
    .map(
      (field) =>
        `<tr><td>${e(field.id)}</td><td>${e(field.label)}</td><td>${formatDraftFieldValue(field)}</td><td>${field.required ? "required" : "optional"}</td></tr>`,
    )
    .join("\n");
  const unknowns =
    draft.unknowns.length === 0
      ? "<li>(none)</li>"
      : draft.unknowns
          .map(
            (unknown) =>
              `<li>${e(unknown.field)}: ${e(unknown.reason)}${unknown.owner ? ` (owner: ${e(unknown.owner)})` : ""}${unknown.dueAt ? ` (due: ${e(unknown.dueAt)})` : ""}</li>`,
          )
          .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>DRAFT — AI Act serious-incident notification — ${e(draft.incidentId)}</title>
</head>
<body>
<h1>DRAFT — AI Act serious-incident notification</h1>
<p><strong>Status:</strong> ${e(draft.status)} — not filed. External filing: ${draft.externalFiling ? "true" : "false"}. Legal conformance: ${e(draft.legal_conformance)}.</p>
<p><strong>Incident:</strong> ${e(draft.incidentId)} · <strong>Generated at:</strong> ${e(draft.generatedAt)}</p>
<p><strong>Deadline:</strong> ${formatDraftDeadlineLine(draft.deadline)}</p>
<p><strong>Complete:</strong> ${draft.complete ? "true" : "false"} · <strong>Missing required fields:</strong> ${draft.missingFields.length === 0 ? "(none)" : draft.missingFields.map(e).join(", ")}</p>
<table>
<thead><tr><th>Field</th><th>Label</th><th>Value</th><th>Requirement</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<h2>Unknowns</h2>
<ul>
${unknowns}
</ul>
<p>Draft content only; no external filing, no legal conformance or certification claim.</p>
</body>
</html>
`;
}

/** Build an unsigned `evidence.ai-incident-draft/1` notification draft. */
export function buildAiIncidentDraft(
  recordInput: unknown,
  options: AiIncidentDraftOptions = {},
): AiIncidentDraft {
  const record = parseAiIncident(recordInput);
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new ReleaseInputError("draft options must be an object");
  }
  const nowMs = resolveVerificationNow(options.now);
  const generatedAt = options.generatedAt ?? formatIncidentInstant(nowMs);
  const deadlines = computeAiIncidentDeadlines(record, { now: new Date(nowMs) });
  const deadline = deadlines.find((entry) => entry.regime === "AI_ACT") ?? null;
  const fields = deriveAiIncidentDraftFields(record, deadline);
  const missingFields = computeMissingAiIncidentDraftFields(fields);
  const draft: AiIncidentDraft = {
    schema: AI_INCIDENT_DRAFT_SCHEMA,
    incidentId: record.incidentId,
    generatedAt,
    status: "DRAFT",
    externalFiling: false,
    legal_conformance: LEGAL_CONFORMANCE,
    deadline,
    fields,
    unknowns: record.unknowns,
    missingFields,
    complete: missingFields.length === 0,
    draftText: "",
    draftHtml: "",
    signature: null,
  };
  draft.draftText = renderAiIncidentDraftText(draft);
  draft.draftHtml = renderAiIncidentDraftHtml(draft);
  return parseAiIncidentDraft(draft);
}

function parseDraftField(value: unknown, locator: string): AiIncidentDraftField {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["id", "label", "path", "value", "required"],
    ["unknownReason"],
    locator,
  );
  const rawValue = obj.value;
  let parsedValue: AiIncidentDraftField["value"];
  if (rawValue === null) parsedValue = null;
  else if (typeof rawValue === "string" || typeof rawValue === "boolean") parsedValue = rawValue;
  else if (typeof rawValue === "number" && Number.isFinite(rawValue)) parsedValue = rawValue;
  else if (Array.isArray(rawValue)) parsedValue = checkStringArray(rawValue, `${locator}.value`);
  else throw new ReleaseInputError(`${locator}.value has an unsupported type`);
  const field: AiIncidentDraftField = {
    id: checkString(obj.id, `${locator}.id`),
    label: checkString(obj.label, `${locator}.label`),
    path: checkString(obj.path, `${locator}.path`),
    value: parsedValue,
    required: checkBoolean(obj.required, `${locator}.required`),
  };
  if ("unknownReason" in obj && obj.unknownReason !== undefined) {
    field.unknownReason = checkString(obj.unknownReason, `${locator}.unknownReason`);
  }
  return field;
}

function parseDeadline(value: unknown, locator: string): IncidentDeadline {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    [
      "id",
      "regime",
      "stage",
      "label",
      "citation",
      "rule",
      "anchor",
      "anchorAt",
      "dueAt",
      "extendedDueAt",
      "warningAt",
      "submittedAt",
      "status",
      "remainingMs",
    ],
    ["note"],
    locator,
  );
  const deadline: IncidentDeadline = {
    id: checkString(obj.id, `${locator}.id`),
    regime: checkEnum(obj.regime, ["DORA", "GDPR", "NIS2_BSIG", "CRA", "AI_ACT"] as const, `${locator}.regime`),
    stage: checkString(obj.stage, `${locator}.stage`),
    label: checkString(obj.label, `${locator}.label`),
    citation: checkString(obj.citation, `${locator}.citation`),
    rule: checkString(obj.rule, `${locator}.rule`),
    anchor: checkString(obj.anchor, `${locator}.anchor`),
    anchorAt: checkNullableTimestamp(obj.anchorAt, `${locator}.anchorAt`),
    dueAt: checkNullableTimestamp(obj.dueAt, `${locator}.dueAt`),
    extendedDueAt: checkNullableTimestamp(obj.extendedDueAt, `${locator}.extendedDueAt`),
    warningAt: checkNullableTimestamp(obj.warningAt, `${locator}.warningAt`),
    submittedAt: checkNullableTimestamp(obj.submittedAt, `${locator}.submittedAt`),
    status: checkEnum(
      obj.status,
      [
        "NOT_APPLICABLE",
        "UNKNOWN",
        "AWAITING_TRIGGER",
        "PENDING",
        "DUE",
        "OVERDUE",
        "MET",
        "LATE",
      ] as const,
      `${locator}.status`,
    ),
    remainingMs:
      obj.remainingMs === null
        ? null
        : typeof obj.remainingMs === "number" && Number.isFinite(obj.remainingMs)
          ? obj.remainingMs
          : (() => {
              throw new ReleaseInputError(`${locator}.remainingMs must be a finite number or null`);
            })(),
  };
  if ("note" in obj && obj.note !== undefined) {
    deadline.note = checkString(obj.note, `${locator}.note`);
  }
  return deadline;
}

/** Validate and normalize an `evidence.ai-incident-draft/1` draft. */
export function parseAiIncidentDraft(data: unknown): AiIncidentDraft {
  const obj = checkObject(data, "ai incident draft");
  checkFields(
    obj,
    [
      "schema",
      "incidentId",
      "generatedAt",
      "status",
      "externalFiling",
      "legal_conformance",
      "deadline",
      "fields",
      "unknowns",
      "missingFields",
      "complete",
      "draftText",
      "draftHtml",
      "signature",
    ],
    [],
    "ai incident draft",
  );
  if (obj.schema !== AI_INCIDENT_DRAFT_SCHEMA) {
    throw new ReleaseInputError(`unsupported AI incident draft schema: ${String(obj.schema)}`);
  }
  if (obj.status !== "DRAFT") {
    throw new ReleaseInputError("AI incident draft status must be DRAFT");
  }
  if (obj.externalFiling !== false) {
    throw new ReleaseInputError("AI incident draft externalFiling must be false");
  }
  if (obj.legal_conformance !== LEGAL_CONFORMANCE) {
    throw new ReleaseInputError(
      `AI incident draft legal_conformance must be ${LEGAL_CONFORMANCE}`,
    );
  }
  if (!Array.isArray(obj.fields)) {
    throw new ReleaseInputError("AI incident draft.fields must be an array");
  }
  return {
    schema: AI_INCIDENT_DRAFT_SCHEMA,
    incidentId: checkString(obj.incidentId, "ai incident draft.incidentId"),
    generatedAt: checkTimestamp(obj.generatedAt, "ai incident draft.generatedAt"),
    status: "DRAFT",
    externalFiling: false,
    legal_conformance: LEGAL_CONFORMANCE,
    deadline: obj.deadline === null ? null : parseDeadline(obj.deadline, "ai incident draft.deadline"),
    fields: obj.fields.map((entry, index) =>
      parseDraftField(entry, `ai incident draft.fields[${index}]`),
    ),
    unknowns: normalizeUnknowns(obj.unknowns, "ai incident draft.unknowns"),
    missingFields: checkStringArray(obj.missingFields, "ai incident draft.missingFields"),
    complete: checkBoolean(obj.complete, "ai incident draft.complete"),
    draftText: checkString(obj.draftText, "ai incident draft.draftText"),
    draftHtml: checkString(obj.draftHtml, "ai incident draft.draftHtml"),
    signature: checkSignature(obj.signature, "ai incident draft.signature"),
  };
}

/** `sha256:<hex>` over the canonical draft without `signature`. */
export function aiIncidentDraftDigest(draft: AiIncidentDraft | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = draft as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical AI incident draft payload (everything except `signature`). */
export function signAiIncidentDraft(
  draft: AiIncidentDraft,
  privateKey: string | KeyObject,
  keyId: string,
): AiIncidentDraft {
  const parsed = parseAiIncidentDraft(draft);
  const { signature: _signature, ...payload } = parsed;
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...parsed, signature: { alg: "Ed25519", kid: keyId, value } };
}

// ---------------------------------------------------------------------------
// Logging/records adapter
// ---------------------------------------------------------------------------

export interface AiLogModelBinding {
  modelId: string | null;
  version: string | null;
  digest: string | null;
}

export interface AiLogPolicyBinding {
  policyId: string | null;
  version: string | null;
  digest: string | null;
}

export interface AiLogReleaseBinding {
  releaseId: string | null;
  releaseDigest: string | null;
  deploymentId: string | null;
  environment: string | null;
  instanceId: string | null;
  region: string | null;
}

export interface AiLogActor {
  identity: string | null;
  role: string | null;
  keyId: string | null;
}

export interface AiLogAction {
  id: string | null;
  digest: string | null;
  outcome: string | null;
}

export interface AiLogSource {
  format: AiLogSourceFormat;
  version: string;
  kind: string;
  digest: string;
  record: Record<string, unknown>;
  nativeVerification: "NOT_PERFORMED";
}

export interface AiLogRetention {
  policy: AiLogRetentionPolicy;
  minimumMonths: number;
  retainUntil: string;
  legalHold: boolean;
  basis: string;
}

export interface AiLogRetentionInput {
  policy: AiLogRetentionPolicy;
  minimumMonths?: number;
  retainUntil?: string;
  legalHold?: boolean;
  basis?: string;
}

export interface AiLogBinding {
  model?: AiModelBindingInput | null;
  policy?: AiPolicyBindingInput | null;
  release?: AiReleaseBindingInput | null;
  actor?: Partial<IncidentActor> | null;
}

export interface AiLogRecord {
  schema: typeof AI_LOG_RECORD_SCHEMA;
  recordId: string;
  logicalId: string;
  revision: number;
  supersedes: string | null;
  reissuedAt: string | null;
  reissueReason: string | null;
  occurredAt: string | null;
  recordedAt: string;
  kind: AiLogKind;
  source: AiLogSource;
  model: AiLogModelBinding | null;
  policy: AiLogPolicyBinding | null;
  release: AiLogReleaseBinding | null;
  actor: AiLogActor | null;
  action: AiLogAction | null;
  preservedFields: Record<AiLogRequiredField, string | null>;
  fieldSources: Record<AiLogRequiredField, AiLogFieldSource>;
  missingFields: string[];
  retention: AiLogRetention;
  unknowns: IncidentUnknown[];
  previousRecordHash: string | null;
  recordHash: string;
}

export interface AiLogAdaptOptions {
  format: AiLogSourceFormat;
  logicalId?: string;
  recordId?: string;
  occurredAt?: string;
  kind?: AiLogKind;
  recordedAt?: string;
  binding?: AiLogBinding;
  retention: AiLogRetentionInput;
  supersedes?: AiLogRecord | null;
  reissuedAt?: string;
  reissueReason?: string;
  unknowns?: IncidentUnknown[];
  now?: string | Date;
}

interface ExtractedAiLogFields {
  recordId: string | null;
  occurredAt: string | null;
  kind: AiLogKind | null;
  model: Partial<AiLogModelBinding> | null;
  policy: Partial<AiLogPolicyBinding> | null;
  release: Partial<AiLogReleaseBinding> | null;
  actor: Partial<AiLogActor> | null;
  action: AiLogAction | null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function pickString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = asNonEmptyString(obj[key]);
    if (value !== null) return value;
  }
  return null;
}

function pickTimestamp(
  obj: Record<string, unknown>,
  keys: readonly string[],
  locator: string,
): string | null {
  for (const key of keys) {
    if (!(key in obj) || obj[key] === undefined || obj[key] === null) continue;
    return checkTimestamp(obj[key], `${locator}.${key}`);
  }
  return null;
}

function pickDigest(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    if (!(key in obj) || obj[key] === undefined || obj[key] === null) continue;
    return checkDigest(obj[key], `source.${key}`);
  }
  return null;
}

function extractModelFrom(
  obj: Record<string, unknown>,
  _locator: string,
): Partial<AiLogModelBinding> | null {
  const nested = isRecord(obj.model) ? obj.model : null;
  const modelId = nested
    ? pickString(nested, ["modelId", "model_id", "id"])
    : pickString(obj, ["modelId", "model_id"]);
  const version = nested
    ? pickString(nested, ["version", "modelVersion", "model_version"])
    : pickString(obj, ["modelVersion", "model_version"]);
  const digest = nested
    ? pickDigest(nested, ["digest"])
    : pickDigest(obj, ["modelDigest", "model_digest"]);
  if (modelId === null && version === null && digest === null) return null;
  return { modelId, version, digest };
}

function extractPolicyFrom(
  obj: Record<string, unknown>,
  _locator: string,
): Partial<AiLogPolicyBinding> | null {
  const nested = isRecord(obj.policy) ? obj.policy : null;
  const policyId = nested
    ? pickString(nested, ["policyId", "policy_id", "id"])
    : pickString(obj, ["policyId", "policy_id"]);
  const version = nested
    ? pickString(nested, ["version", "policyVersion", "policy_version"])
    : pickString(obj, ["policyVersion", "policy_version"]);
  const digest = nested
    ? pickDigest(nested, ["digest"])
    : pickDigest(obj, ["policyDigest", "policy_digest"]);
  if (policyId === null && version === null && digest === null) return null;
  return { policyId, version, digest };
}

function extractReleaseFrom(
  obj: Record<string, unknown>,
  _locator: string,
): Partial<AiLogReleaseBinding> | null {
  const nested = isRecord(obj.release) ? obj.release : null;
  const releaseId = nested
    ? pickString(nested, ["releaseId", "release_id"])
    : pickString(obj, ["releaseId", "release_id"]);
  const releaseDigest = nested
    ? pickDigest(nested, ["releaseDigest", "release_digest"])
    : pickDigest(obj, ["releaseDigest", "release_digest"]);
  const deploymentId = nested
    ? pickString(nested, ["deploymentId", "deployment_id"])
    : pickString(obj, ["deploymentId", "deployment_id"]);
  const environment = nested
    ? pickString(nested, ["environment"])
    : pickString(obj, ["environment"]);
  const instanceId = nested
    ? pickString(nested, ["instanceId", "instance_id"])
    : pickString(obj, ["instanceId", "instance_id"]);
  const region = nested ? pickString(nested, ["region"]) : pickString(obj, ["region"]);
  if (
    releaseId === null &&
    releaseDigest === null &&
    deploymentId === null &&
    environment === null &&
    instanceId === null &&
    region === null
  ) {
    return null;
  }
  return { releaseId, releaseDigest, deploymentId, environment, instanceId, region };
}

function extractActorFrom(obj: Record<string, unknown>): Partial<AiLogActor> | null {
  const nested = isRecord(obj.actor) ? obj.actor : null;
  const identity = nested
    ? pickString(nested, ["identity", "id", "subject"])
    : pickString(obj, ["actor", "identity", "operator", "subject"]);
  const role = nested ? pickString(nested, ["role"]) : pickString(obj, ["actorRole", "actor_role"]);
  const keyId = nested ? pickString(nested, ["keyId", "key_id"]) : null;
  if (identity === null && role === null && keyId === null) return null;
  return { identity, role, keyId };
}

function extractActionFrom(obj: Record<string, unknown>): AiLogAction | null {
  const nested = isRecord(obj.action) ? obj.action : null;
  const id = nested
    ? pickString(nested, ["id", "actionId", "action_id"])
    : pickString(obj, ["actionId", "action_id"]);
  const digest = nested
    ? pickDigest(nested, ["digest", "actionDigest", "action_digest"])
    : pickDigest(obj, ["actionDigest", "action_digest"]);
  const outcome = nested
    ? pickString(nested, ["outcome", "decision", "status"])
    : pickString(obj, ["outcome", "decision"]);
  if (id === null && digest === null && outcome === null) return null;
  return { id, digest, outcome };
}

function mapSavvyKind(kind: string): AiLogKind {
  switch (kind) {
    case "action":
      return "action.outcome";
    case "decision":
    case "policy":
      return "policy.decision";
    case "approval":
      return "human.approval";
    case "access":
      return "access";
    case "incident":
      return "incident";
    case "model":
    case "model.change":
    case "model_change":
      return "model.change";
    case "policy.change":
    case "policy_change":
      return "policy.change";
    case "system":
    case "system.event":
      return "system.event";
    default:
      return "other";
  }
}

function validateSavvyRecord(
  record: Record<string, unknown>,
  signed: boolean,
  locator: string,
): void {
  const fields = signed ? SAVVY_SIGNED_FIELDS : SAVVY_LEGACY_FIELDS;
  checkFields(record, fields, [], locator);
  if (signed && record.v !== 1) {
    throw new ReleaseInputError(`${locator}.v must be 1 for savvy.signed-v1`);
  }
  checkNonNegativeInteger(record.seq, `${locator}.seq`);
  checkString(record.prev, `${locator}.prev`);
  checkString(record.kind, `${locator}.kind`);
  checkObject(record.payload, `${locator}.payload`);
  if (typeof record.hash !== "string" || !HEX64_RE.test(record.hash)) {
    throw new ReleaseInputError(`${locator}.hash must be 64 lowercase hex characters`);
  }
  if (signed) {
    const sig = checkObject(record.sig, `${locator}.sig`);
    checkFields(sig, ["alg", "key_id", "value"], [], `${locator}.sig`);
    checkString(sig.alg, `${locator}.sig.alg`);
    checkString(sig.key_id, `${locator}.sig.key_id`);
    checkString(sig.value, `${locator}.sig.value`);
  }
}

/** Extract adapter-recognized fields from a source record (used by the adapter and verifier). */
export function extractAiLogSourceFields(
  format: AiLogSourceFormat,
  record: Record<string, unknown>,
): ExtractedAiLogFields {
  const empty: ExtractedAiLogFields = {
    recordId: null,
    occurredAt: null,
    kind: null,
    model: null,
    policy: null,
    release: null,
    actor: null,
    action: null,
  };
  if (format === "savvy.signed-v1" || format === "savvy.legacy-hash-chain") {
    const signed = format === "savvy.signed-v1";
    validateSavvyRecord(record, signed, "source.record");
    const payload = record.payload as Record<string, unknown>;
    const sourceKind = record.kind as string;
    const seq = record.seq as number;
    const hash = record.hash as string;
    const explicitKind = pickString(payload, ["log_kind", "logKind"]);
    const kind =
      explicitKind !== null && (AI_LOG_KINDS as readonly string[]).includes(explicitKind)
        ? (explicitKind as AiLogKind)
        : mapSavvyKind(sourceKind);
    return {
      recordId:
        pickString(payload, ["record_id", "recordId", "event_id", "eventId", "id"]) ??
        `savvy:${sourceKind}:${seq}:${hash.slice(0, 16)}`,
      occurredAt: pickTimestamp(
        payload,
        ["occurredAt", "occurred_at", "timestamp", "ts", "at", "time"],
        "source.record.payload",
      ),
      kind,
      model: extractModelFrom(payload, "source.record.payload"),
      policy: extractPolicyFrom(payload, "source.record.payload"),
      release: extractReleaseFrom(payload, "source.record.payload"),
      actor: extractActorFrom(payload),
      action: extractActionFrom(payload),
    };
  }
  if (format === "dirgha.decision-receipt") {
    if (record.schema !== "dirgha.decision-receipt/1") {
      throw new ReleaseInputError(
        `source.record.schema must be dirgha.decision-receipt/1 for dirgha.decision-receipt`,
      );
    }
    for (const key of [
      "actionId",
      "actionDigest",
      "decision",
      "reasonCode",
      "policy",
      "approvals",
      "obligations",
      "evidenceRefs",
      "outcomeRef",
      "issuedAt",
      "issuer",
      "signature",
    ]) {
      if (!(key in record)) {
        throw new ReleaseInputError(`source.record.${key} is required`);
      }
    }
    const actionId = checkString(record.actionId, "source.record.actionId");
    const actionDigest = checkString(record.actionDigest, "source.record.actionDigest");
    const decision = checkEnum(record.decision, DECISION_VALUES, "source.record.decision");
    const issuedAt = checkTimestamp(record.issuedAt, "source.record.issuedAt");
    checkObject(record.policy, "source.record.policy");
    if (record.issuer !== null) checkString(record.issuer, "source.record.issuer");
    if (record.signature !== null) {
      const sig = checkObject(record.signature, "source.record.signature");
      checkFields(sig, ["alg", "kid", "value"], [], "source.record.signature");
    }
    const receiptId = pickString(record, ["receiptId"]);
    return {
      recordId: receiptId ?? `decision:${actionId}:${issuedAt}`,
      occurredAt: issuedAt,
      kind: "policy.decision",
      model: extractModelFrom(record, "source.record"),
      policy: extractPolicyFrom(record, "source.record"),
      release: extractReleaseFrom(record, "source.record"),
      actor: record.issuer === null ? null : { identity: record.issuer as string },
      action: { id: actionId, digest: actionDigest, outcome: decision },
    };
  }
  if (format === "model-version-record") {
    const modelId = checkString(record.modelId, "source.record.modelId");
    const version = checkString(record.version, "source.record.version");
    const releasedAt = checkTimestamp(record.releasedAt, "source.record.releasedAt");
    const digest = pickDigest(record, ["digest"]);
    const releasedBy = pickString(record, ["releasedBy", "released_by"]);
    return {
      recordId:
        pickString(record, ["recordId", "record_id"]) ??
        `model:${modelId}:${version}:${releasedAt}`,
      occurredAt: releasedAt,
      kind: "model.change",
      model: { modelId, version, digest },
      policy: null,
      release: extractReleaseFrom(record, "source.record"),
      actor: releasedBy === null ? null : { identity: releasedBy },
      action: null,
    };
  }
  if (format === "policy-version-record") {
    const policyId = checkString(record.policyId, "source.record.policyId");
    const version = checkString(record.version, "source.record.version");
    const effectiveAt = checkTimestamp(record.effectiveAt, "source.record.effectiveAt");
    const digest = pickDigest(record, ["digest"]);
    const publishedBy = pickString(record, ["publishedBy", "published_by"]);
    return {
      recordId:
        pickString(record, ["recordId", "record_id"]) ??
        `policy:${policyId}:${version}:${effectiveAt}`,
      occurredAt: effectiveAt,
      kind: "policy.change",
      model: null,
      policy: { policyId, version, digest },
      release: extractReleaseFrom(record, "source.record"),
      actor: publishedBy === null ? null : { identity: publishedBy },
      action: null,
    };
  }
  return empty;
}

function mergeLogField<T>(
  sourceValue: T | null | undefined,
  overrideValue: T | null | undefined,
  bindingValue: T | null | undefined,
): { value: T | null; source: AiLogFieldSource } {
  if (sourceValue !== null && sourceValue !== undefined) {
    return { value: sourceValue, source: "source" };
  }
  if (overrideValue !== null && overrideValue !== undefined) {
    return { value: overrideValue, source: "override" };
  }
  if (bindingValue !== null && bindingValue !== undefined) {
    return { value: bindingValue, source: "binding" };
  }
  return { value: null, source: "missing" };
}

function normalizeRetention(
  input: AiLogRetentionInput,
  anchorAt: string,
  locator: string,
): AiLogRetention {
  if (!isRecord(input)) throw new ReleaseInputError(`${locator} must be an object`);
  const policy = checkEnum(input.policy, AI_LOG_RETENTION_POLICIES, `${locator}.policy`);
  const defaultMonths = AI_LOG_MINIMUM_RETENTION_MONTHS;
  const minimumMonths =
    input.minimumMonths === undefined
      ? defaultMonths
      : checkNonNegativeInteger(input.minimumMonths, `${locator}.minimumMonths`);
  if (
    (policy === "ART_19_PROVIDER" || policy === "ART_26_DEPLOYER") &&
    minimumMonths < AI_LOG_MINIMUM_RETENTION_MONTHS
  ) {
    throw new ReleaseInputError(
      `${locator}.minimumMonths must be at least ${AI_LOG_MINIMUM_RETENTION_MONTHS} for ${policy}`,
    );
  }
  const legalHold = input.legalHold === undefined ? false : checkBoolean(input.legalHold, `${locator}.legalHold`);
  const defaultBasis =
    policy === "ART_19_PROVIDER"
      ? "AI Act Art. 19(1): provider logs kept for at least six months unless Union or national law provides otherwise"
      : policy === "ART_26_DEPLOYER"
        ? "AI Act Art. 26(6): deployer logs kept for at least six months unless Union or national law provides otherwise"
        : "Customer-defined retention basis";
  const basis =
    input.basis === undefined
      ? defaultBasis
      : checkString(input.basis, `${locator}.basis`);
  const minimumUntil = addMonthsUtc(anchorAt, minimumMonths);
  const retainUntil =
    input.retainUntil === undefined
      ? minimumUntil
      : checkTimestamp(input.retainUntil, `${locator}.retainUntil`);
  if (timestampMs(retainUntil) < timestampMs(minimumUntil)) {
    throw new ReleaseInputError(
      `${locator}.retainUntil must be at or after ${minimumUntil} (${minimumMonths} months from ${anchorAt})`,
    );
  }
  return { policy, minimumMonths, retainUntil, legalHold, basis };
}

function normalizeLogRetention(value: unknown, locator: string): AiLogRetention {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["policy", "minimumMonths", "retainUntil", "legalHold", "basis"],
    [],
    locator,
  );
  return {
    policy: checkEnum(obj.policy, AI_LOG_RETENTION_POLICIES, `${locator}.policy`),
    minimumMonths: checkNonNegativeInteger(obj.minimumMonths, `${locator}.minimumMonths`),
    retainUntil: checkTimestamp(obj.retainUntil, `${locator}.retainUntil`),
    legalHold: checkBoolean(obj.legalHold, `${locator}.legalHold`),
    basis: checkString(obj.basis, `${locator}.basis`),
  };
}

function normalizeNullableLogModel(value: unknown, locator: string): AiLogModelBinding | null {
  if (value === null) return null;
  const obj = checkObject(value, locator);
  checkFields(obj, ["modelId", "version", "digest"], [], locator);
  return {
    modelId: checkNullableString(obj.modelId, `${locator}.modelId`),
    version: checkNullableString(obj.version, `${locator}.version`),
    digest: checkNullableDigest(obj.digest, `${locator}.digest`),
  };
}

function normalizeNullableLogPolicy(value: unknown, locator: string): AiLogPolicyBinding | null {
  if (value === null) return null;
  const obj = checkObject(value, locator);
  checkFields(obj, ["policyId", "version", "digest"], [], locator);
  return {
    policyId: checkNullableString(obj.policyId, `${locator}.policyId`),
    version: checkNullableString(obj.version, `${locator}.version`),
    digest: checkNullableDigest(obj.digest, `${locator}.digest`),
  };
}

function normalizeNullableLogRelease(value: unknown, locator: string): AiLogReleaseBinding | null {
  if (value === null) return null;
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["releaseId", "releaseDigest", "deploymentId", "environment", "instanceId", "region"],
    [],
    locator,
  );
  return {
    releaseId: checkNullableString(obj.releaseId, `${locator}.releaseId`),
    releaseDigest: checkNullableDigest(obj.releaseDigest, `${locator}.releaseDigest`),
    deploymentId: checkNullableString(obj.deploymentId, `${locator}.deploymentId`),
    environment: checkNullableString(obj.environment, `${locator}.environment`),
    instanceId: checkNullableString(obj.instanceId, `${locator}.instanceId`),
    region: checkNullableString(obj.region, `${locator}.region`),
  };
}

function normalizeNullableLogActor(value: unknown, locator: string): AiLogActor | null {
  if (value === null) return null;
  const obj = checkObject(value, locator);
  checkFields(obj, ["identity", "role", "keyId"], [], locator);
  return {
    identity: checkNullableString(obj.identity, `${locator}.identity`),
    role: checkNullableString(obj.role, `${locator}.role`),
    keyId: checkNullableString(obj.keyId, `${locator}.keyId`),
  };
}

function normalizeNullableLogAction(value: unknown, locator: string): AiLogAction | null {
  if (value === null) return null;
  const obj = checkObject(value, locator);
  checkFields(obj, ["id", "digest", "outcome"], [], locator);
  return {
    id: checkNullableString(obj.id, `${locator}.id`),
    digest: checkNullableString(obj.digest, `${locator}.digest`),
    outcome: checkNullableString(obj.outcome, `${locator}.outcome`),
  };
}

function normalizePreservedFields(
  value: unknown,
  locator: string,
): Record<AiLogRequiredField, string | null> {
  const obj = checkObject(value, locator);
  checkFields(obj, AI_LOG_REQUIRED_FIELDS, [], locator);
  const result = {} as Record<AiLogRequiredField, string | null>;
  for (const field of AI_LOG_REQUIRED_FIELDS) {
    result[field] = checkNullableString(obj[field], `${locator}.${field}`);
  }
  return result;
}

function normalizeFieldSources(
  value: unknown,
  locator: string,
): Record<AiLogRequiredField, AiLogFieldSource> {
  const obj = checkObject(value, locator);
  checkFields(obj, AI_LOG_REQUIRED_FIELDS, [], locator);
  const result = {} as Record<AiLogRequiredField, AiLogFieldSource>;
  for (const field of AI_LOG_REQUIRED_FIELDS) {
    result[field] = checkEnum(obj[field], AI_LOG_FIELD_SOURCES, `${locator}.${field}`);
  }
  return result;
}

function normalizeLogSource(value: unknown, locator: string): AiLogSource {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["format", "version", "kind", "digest", "record", "nativeVerification"],
    [],
    locator,
  );
  if (obj.nativeVerification !== "NOT_PERFORMED") {
    throw new ReleaseInputError(`${locator}.nativeVerification must be NOT_PERFORMED`);
  }
  return {
    format: checkEnum(obj.format, AI_LOG_SOURCE_FORMATS, `${locator}.format`),
    version: checkString(obj.version, `${locator}.version`),
    kind: checkString(obj.kind, `${locator}.kind`),
    digest: checkDigest(obj.digest, `${locator}.digest`),
    record: checkObject(obj.record, `${locator}.record`),
    nativeVerification: "NOT_PERFORMED",
  };
}

/** Validate and normalize an `evidence.ai-log-record/1` record. */
export function parseAiLogRecord(data: unknown, locator = "ai log record"): AiLogRecord {
  const obj = checkObject(data, locator);
  checkFields(
    obj,
    [
      "schema",
      "recordId",
      "logicalId",
      "revision",
      "supersedes",
      "reissuedAt",
      "reissueReason",
      "occurredAt",
      "recordedAt",
      "kind",
      "source",
      "model",
      "policy",
      "release",
      "actor",
      "action",
      "preservedFields",
      "fieldSources",
      "missingFields",
      "retention",
      "unknowns",
      "previousRecordHash",
      "recordHash",
    ],
    [],
    locator,
  );
  if (obj.schema !== AI_LOG_RECORD_SCHEMA) {
    throw new ReleaseInputError(`unsupported AI log record schema: ${String(obj.schema)}`);
  }
  const revision = checkNonNegativeInteger(obj.revision, `${locator}.revision`);
  if (revision < 1) throw new ReleaseInputError(`${locator}.revision must be at least 1`);
  const supersedes = obj.supersedes === null ? null : checkDigest(obj.supersedes, `${locator}.supersedes`);
  const reissuedAt = checkNullableTimestamp(obj.reissuedAt, `${locator}.reissuedAt`);
  const reissueReason = checkNullableString(obj.reissueReason, `${locator}.reissueReason`);
  if (revision === 1) {
    if (supersedes !== null || reissuedAt !== null || reissueReason !== null) {
      throw new ReleaseInputError(
        `${locator}: revision 1 must have null supersedes, reissuedAt and reissueReason`,
      );
    }
  } else if (supersedes === null || reissuedAt === null || reissueReason === null) {
    throw new ReleaseInputError(
      `${locator}: revision ${revision} requires supersedes, reissuedAt and reissueReason`,
    );
  }
  const missingFields = checkStringArray(obj.missingFields, `${locator}.missingFields`);
  for (const field of missingFields) {
    if (!(AI_LOG_REQUIRED_FIELDS as readonly string[]).includes(field)) {
      throw new ReleaseInputError(`${locator}.missingFields contains unknown field: ${field}`);
    }
  }
  return {
    schema: AI_LOG_RECORD_SCHEMA,
    recordId: checkString(obj.recordId, `${locator}.recordId`),
    logicalId: checkString(obj.logicalId, `${locator}.logicalId`),
    revision,
    supersedes,
    reissuedAt,
    reissueReason,
    occurredAt: checkNullableTimestamp(obj.occurredAt, `${locator}.occurredAt`),
    recordedAt: checkTimestamp(obj.recordedAt, `${locator}.recordedAt`),
    kind: checkEnum(obj.kind, AI_LOG_KINDS, `${locator}.kind`),
    source: normalizeLogSource(obj.source, `${locator}.source`),
    model: normalizeNullableLogModel(obj.model, `${locator}.model`),
    policy: normalizeNullableLogPolicy(obj.policy, `${locator}.policy`),
    release: normalizeNullableLogRelease(obj.release, `${locator}.release`),
    actor: normalizeNullableLogActor(obj.actor, `${locator}.actor`),
    action: normalizeNullableLogAction(obj.action, `${locator}.action`),
    preservedFields: normalizePreservedFields(obj.preservedFields, `${locator}.preservedFields`),
    fieldSources: normalizeFieldSources(obj.fieldSources, `${locator}.fieldSources`),
    missingFields,
    retention: normalizeLogRetention(obj.retention, `${locator}.retention`),
    unknowns: normalizeUnknowns(obj.unknowns, `${locator}.unknowns`),
    previousRecordHash:
      obj.previousRecordHash === null
        ? null
        : checkDigest(obj.previousRecordHash, `${locator}.previousRecordHash`),
    recordHash: checkDigest(obj.recordHash, `${locator}.recordHash`),
  };
}

/** Content digest of a log record, independent of its export chain position. */
export function aiLogRecordDigest(record: AiLogRecord | Record<string, unknown>): string {
  const { recordHash: _recordHash, previousRecordHash: _previousRecordHash, ...payload } =
    record as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Chain hash of a log record: `sha256:<hex>` over the record without `recordHash`. */
export function computeAiLogRecordHash(record: AiLogRecord | Record<string, unknown>): string {
  const { recordHash: _recordHash, ...payload } = record as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

function aiLogRecordHash(record: Record<string, unknown>): string {
  return computeAiLogRecordHash(record);
}

/**
 * Adapt one source log record into an `evidence.ai-log-record/1` record.
 * Required fields are preserved from the source where present (source values
 * take precedence over caller-supplied `recordId`/`occurredAt`/`kind`
 * overrides), filled from explicit caller overrides where the source does not
 * supply them, then from the explicit binding where absent (recorded as
 * `binding` provenance), and listed in `missingFields` when still absent. The
 * lossless source record is kept in `source.record` with a canonical SHA-256
 * digest.
 */
export function adaptAiLogRecord(
  sourceInput: unknown,
  options: AiLogAdaptOptions,
): AiLogRecord {
  if (!isRecord(options)) throw new ReleaseInputError("log adapt options must be an object");
  const format = checkEnum(options.format, AI_LOG_SOURCE_FORMATS, "options.format");
  const sourceRecord = checkObject(sourceInput, "source record");
  const extracted = extractAiLogSourceFields(format, sourceRecord);
  const nowMs = resolveVerificationNow(options.now);
  const recordedAt =
    options.recordedAt === undefined
      ? formatIncidentInstant(nowMs)
      : checkTimestamp(options.recordedAt, "options.recordedAt");

  let previous: AiLogRecord | null = null;
  if (options.supersedes !== undefined && options.supersedes !== null) {
    previous = parseAiLogRecord(options.supersedes, "options.supersedes");
  }
  const revision = previous ? previous.revision + 1 : 1;
  const logicalId = previous
    ? previous.logicalId
    : checkString(options.logicalId ?? extracted.recordId, "options.logicalId");
  if (previous && options.logicalId !== undefined && options.logicalId !== logicalId) {
    throw new ReleaseInputError(
      `options.logicalId ${options.logicalId} does not match superseded record logicalId ${logicalId}`,
    );
  }
  let reissuedAt: string | null = null;
  let reissueReason: string | null = null;
  let supersedes: string | null = null;
  if (previous) {
    supersedes = aiLogRecordDigest(previous);
    reissuedAt =
      options.reissuedAt === undefined
        ? recordedAt
        : checkTimestamp(options.reissuedAt, "options.reissuedAt");
    reissueReason = checkString(options.reissueReason, "options.reissueReason");
  }
  const recordId =
    options.recordId !== undefined
      ? checkString(options.recordId, "options.recordId")
      : previous
        ? `${logicalId}:r${revision}`
        : (extracted.recordId ?? logicalId);

  const binding = options.binding ?? {};
  const modelBinding = binding.model ?? null;
  const policyBinding = binding.policy ?? null;
  const releaseBinding = binding.release ?? null;
  const actorBinding = binding.actor ?? null;

  const recordIdField = previous
    ? mergeLogField(null, recordId, null)
    : mergeLogField(extracted.recordId, options.recordId, null);
  const occurredAtField = mergeLogField(
    extracted.occurredAt,
    options.occurredAt === undefined ? null : checkTimestamp(options.occurredAt, "options.occurredAt"),
    null,
  );
  const kindField = mergeLogField(
    extracted.kind,
    options.kind === undefined ? null : checkEnum(options.kind, AI_LOG_KINDS, "options.kind"),
    null,
  );
  const modelIdField = mergeLogField(extracted.model?.modelId, null, modelBinding?.modelId);
  const modelVersionField = mergeLogField(extracted.model?.version, null, modelBinding?.version);
  const modelDigest = extracted.model?.digest ?? modelBinding?.digest ?? null;
  const policyIdField = mergeLogField(extracted.policy?.policyId, null, policyBinding?.policyId);
  const policyVersionField = mergeLogField(extracted.policy?.version, null, policyBinding?.version);
  const policyDigest = extracted.policy?.digest ?? policyBinding?.digest ?? null;
  const releaseIdField = mergeLogField(
    extracted.release?.releaseId,
    null,
    releaseBinding?.releaseId,
  );
  const releaseDigestField = mergeLogField(
    extracted.release?.releaseDigest,
    null,
    releaseBinding?.releaseDigest,
  );
  const actorIdentityField = mergeLogField(
    extracted.actor?.identity,
    null,
    actorBinding?.identity,
  );

  const resolvedRecordId = recordIdField.value ?? recordId;
  const resolvedKind = kindField.value ?? "other";
  const fieldSources: Record<AiLogRequiredField, AiLogFieldSource> = {
    recordId: recordIdField.value === null ? "override" : recordIdField.source,
    occurredAt: occurredAtField.source,
    kind: kindField.value === null ? "override" : kindField.source,
    "model.modelId": modelIdField.source,
    "model.version": modelVersionField.source,
    "policy.policyId": policyIdField.source,
    "policy.version": policyVersionField.source,
    "release.releaseId": releaseIdField.source,
    "release.releaseDigest": releaseDigestField.source,
    "actor.identity": actorIdentityField.source,
  };
  const preservedFields: Record<AiLogRequiredField, string | null> = {
    recordId: resolvedRecordId,
    occurredAt: occurredAtField.value,
    kind: resolvedKind,
    "model.modelId": modelIdField.value,
    "model.version": modelVersionField.value,
    "policy.policyId": policyIdField.value,
    "policy.version": policyVersionField.value,
    "release.releaseId": releaseIdField.value,
    "release.releaseDigest": releaseDigestField.value,
    "actor.identity": actorIdentityField.value,
  };
  const missingFields = AI_LOG_REQUIRED_FIELDS.filter((field) => !isPresent(preservedFields[field]));

  const model: AiLogModelBinding | null =
    modelIdField.value === null && modelVersionField.value === null && modelDigest === null
      ? null
      : { modelId: modelIdField.value, version: modelVersionField.value, digest: modelDigest };
  const policy: AiLogPolicyBinding | null =
    policyIdField.value === null && policyVersionField.value === null && policyDigest === null
      ? null
      : {
          policyId: policyIdField.value,
          version: policyVersionField.value,
          digest: policyDigest,
        };
  const release: AiLogReleaseBinding | null =
    releaseIdField.value === null &&
    releaseDigestField.value === null &&
    (extracted.release?.deploymentId ?? releaseBinding?.deploymentId ?? null) === null &&
    (extracted.release?.environment ?? releaseBinding?.environment ?? null) === null &&
    (extracted.release?.instanceId ?? releaseBinding?.instanceId ?? null) === null &&
    (extracted.release?.region ?? releaseBinding?.region ?? null) === null
      ? null
      : {
          releaseId: releaseIdField.value,
          releaseDigest: releaseDigestField.value,
          deploymentId: extracted.release?.deploymentId ?? releaseBinding?.deploymentId ?? null,
          environment: extracted.release?.environment ?? releaseBinding?.environment ?? null,
          instanceId: extracted.release?.instanceId ?? releaseBinding?.instanceId ?? null,
          region: extracted.release?.region ?? releaseBinding?.region ?? null,
        };
  const actor: AiLogActor | null =
    actorIdentityField.value === null &&
    (extracted.actor?.role ?? actorBinding?.role ?? null) === null &&
    (extracted.actor?.keyId ?? actorBinding?.keyId ?? null) === null
      ? null
      : {
          identity: actorIdentityField.value,
          role: extracted.actor?.role ?? actorBinding?.role ?? null,
          keyId: extracted.actor?.keyId ?? actorBinding?.keyId ?? null,
        };

  const sourceDigest = `sha256:${sha256Hex(canonicalizeJcs(sourceRecord))}`;
  const sourceKind =
    format === "savvy.signed-v1" || format === "savvy.legacy-hash-chain"
      ? (sourceRecord.kind as string)
      : format === "dirgha.decision-receipt"
        ? "decision"
        : format === "model-version-record"
          ? "model-version"
          : format === "policy-version-record"
            ? "policy-version"
            : asNonEmptyString(sourceRecord.kind) ?? "other";
  const sourceVersion =
    format === "savvy.signed-v1"
      ? "1"
      : format === "savvy.legacy-hash-chain"
        ? "1"
        : "1";
  const retention = normalizeRetention(
    options.retention,
    occurredAtField.value ?? recordedAt,
    "options.retention",
  );
  const record: Record<string, unknown> = {
    schema: AI_LOG_RECORD_SCHEMA,
    recordId: resolvedRecordId,
    logicalId,
    revision,
    supersedes,
    reissuedAt,
    reissueReason,
    occurredAt: occurredAtField.value,
    recordedAt,
    kind: resolvedKind,
    source: {
      format,
      version: sourceVersion,
      kind: sourceKind,
      digest: sourceDigest,
      record: sourceRecord,
      nativeVerification: "NOT_PERFORMED",
    },
    model,
    policy,
    release,
    actor,
    action: extracted.action,
    preservedFields,
    fieldSources,
    missingFields,
    retention,
    unknowns: options.unknowns ?? [],
    previousRecordHash: null,
    recordHash: "",
  };
  record.recordHash = aiLogRecordHash(record);
  return parseAiLogRecord(record);
}

/** Reissue a prior log record from a new source record, preserving the prior revision. */
export function reissueAiLogRecord(
  previousInput: AiLogRecord,
  sourceInput: unknown,
  options: Omit<AiLogAdaptOptions, "supersedes" | "logicalId"> & { reissueReason: string },
): AiLogRecord {
  const previous = parseAiLogRecord(previousInput);
  return adaptAiLogRecord(sourceInput, {
    ...options,
    logicalId: previous.logicalId,
    supersedes: previous,
  });
}

/** Retention status of a log record at a given clock. */
export interface AiLogRetentionStatus {
  retained: boolean;
  legalHold: boolean;
  retainUntil: string;
  remainingMs: number;
  disposalEligible: boolean;
}

export function aiLogRetentionStatus(
  recordInput: unknown,
  now: string | Date = new Date(),
): AiLogRetentionStatus {
  const record = parseAiLogRecord(recordInput);
  const nowMs = resolveVerificationNow(now);
  const retainUntilMs = timestampMs(record.retention.retainUntil);
  const remainingMs = retainUntilMs - nowMs;
  const disposalEligible = !record.retention.legalHold && nowMs >= retainUntilMs;
  return {
    retained: record.retention.legalHold || nowMs < retainUntilMs,
    legalHold: record.retention.legalHold,
    retainUntil: record.retention.retainUntil,
    remainingMs,
    disposalEligible,
  };
}

/** True only when the minimum retention has elapsed and no legal hold applies. */
export function canDisposeAiLogRecord(
  recordInput: unknown,
  now: string | Date = new Date(),
): boolean {
  return aiLogRetentionStatus(recordInput, now).disposalEligible;
}

/** Reissue persistence errors for a set of log records (empty when valid). */
export function checkAiLogReissues(records: readonly AiLogRecord[]): string[] {
  const errors: string[] = [];
  const seenRecordIds = new Set<string>();
  const byLogical = new Map<string, AiLogRecord[]>();
  for (const record of records) {
    if (seenRecordIds.has(record.recordId)) {
      errors.push(`duplicate recordId: ${record.recordId}`);
    }
    seenRecordIds.add(record.recordId);
    const list = byLogical.get(record.logicalId) ?? [];
    list.push(record);
    byLogical.set(record.logicalId, list);
  }
  for (const [logicalId, list] of byLogical) {
    const sorted = [...list].sort((a, b) => a.revision - b.revision);
    for (let index = 0; index < sorted.length; index += 1) {
      const record = sorted[index]!;
      const expectedRevision = index + 1;
      if (record.revision !== expectedRevision) {
        errors.push(
          `${logicalId}: revision ${record.revision} found where revision ${expectedRevision} expected (prior revision missing or duplicate)`,
        );
      }
      if (record.revision === 1) {
        if (record.supersedes !== null) {
          errors.push(`${logicalId}: revision 1 must not supersede a prior record`);
        }
      } else {
        const previous = sorted[index - 1];
        if (!previous) {
          errors.push(`${logicalId}: revision ${record.revision} present without prior revision`);
        } else if (record.supersedes !== aiLogRecordDigest(previous)) {
          errors.push(
            `${logicalId}: revision ${record.revision} supersedes digest does not match revision ${previous.revision}`,
          );
        }
      }
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Controlled log export
// ---------------------------------------------------------------------------

export interface AiLogChainHead {
  count: number;
  headDigest: string;
  chainDigest: string;
}

export interface AiLogExport {
  schema: typeof AI_LOG_EXPORT_SCHEMA;
  exportId: string;
  generatedAt: string;
  incidentId: string | null;
  release: AiReleaseBinding | null;
  model: AiModelBinding | null;
  policy: AiPolicyBinding | null;
  records: AiLogRecord[];
  chain: AiLogChainHead;
  unknowns: IncidentUnknown[];
  missingFields: string[];
  complete: boolean;
  signature: ReleaseSignature | null;
}

export interface AiLogExportInput {
  exportId: string;
  generatedAt?: string;
  incidentId?: string | null;
  release?: AiReleaseBindingInput | null;
  model?: AiModelBindingInput | null;
  policy?: AiPolicyBindingInput | null;
  records: readonly AiLogRecord[];
  unknowns?: IncidentUnknown[];
  now?: string | Date;
}

function normalizeNullableReleaseBinding(value: unknown, locator: string): AiReleaseBinding | null {
  if (value === null) return null;
  return normalizeReleaseBinding(value, locator);
}

function normalizeNullableModelBinding(value: unknown, locator: string): AiModelBinding | null {
  if (value === null) return null;
  return normalizeModelBinding(value, locator);
}

function normalizeNullablePolicyBinding(value: unknown, locator: string): AiPolicyBinding | null {
  if (value === null) return null;
  return normalizePolicyBinding(value, locator);
}

function normalizeLogChainHead(value: unknown, locator: string): AiLogChainHead {
  const obj = checkObject(value, locator);
  checkFields(obj, ["count", "headDigest", "chainDigest"], [], locator);
  return {
    count: checkNonNegativeInteger(obj.count, `${locator}.count`),
    headDigest: checkDigest(obj.headDigest, `${locator}.headDigest`),
    chainDigest: checkDigest(obj.chainDigest, `${locator}.chainDigest`),
  };
}

/** Validate and normalize an `evidence.ai-log-export/1` export. */
export function parseAiLogExport(data: unknown): AiLogExport {
  const obj = checkObject(data, "ai log export");
  checkFields(
    obj,
    [
      "schema",
      "exportId",
      "generatedAt",
      "incidentId",
      "release",
      "model",
      "policy",
      "records",
      "chain",
      "unknowns",
      "missingFields",
      "complete",
      "signature",
    ],
    [],
    "ai log export",
  );
  if (obj.schema !== AI_LOG_EXPORT_SCHEMA) {
    throw new ReleaseInputError(`unsupported AI log export schema: ${String(obj.schema)}`);
  }
  if (!Array.isArray(obj.records)) {
    throw new ReleaseInputError("ai log export.records must be an array");
  }
  return {
    schema: AI_LOG_EXPORT_SCHEMA,
    exportId: checkString(obj.exportId, "ai log export.exportId"),
    generatedAt: checkTimestamp(obj.generatedAt, "ai log export.generatedAt"),
    incidentId: checkNullableString(obj.incidentId, "ai log export.incidentId"),
    release: normalizeNullableReleaseBinding(obj.release, "ai log export.release"),
    model: normalizeNullableModelBinding(obj.model, "ai log export.model"),
    policy: normalizeNullablePolicyBinding(obj.policy, "ai log export.policy"),
    records: obj.records.map((entry, index) =>
      parseAiLogRecord(entry, `ai log export.records[${index}]`),
    ),
    chain: normalizeLogChainHead(obj.chain, "ai log export.chain"),
    unknowns: normalizeUnknowns(obj.unknowns, "ai log export.unknowns"),
    missingFields: checkStringArray(obj.missingFields, "ai log export.missingFields"),
    complete: checkBoolean(obj.complete, "ai log export.complete"),
    signature: checkSignature(obj.signature, "ai log export.signature"),
  };
}

/** Compute the export-level missing fields from the export members and records. */
export function computeAiLogExportMissingFields(exportInput: {
  incidentId: string | null;
  release: unknown;
  model: unknown;
  policy: unknown;
  records: readonly AiLogRecord[];
}): string[] {
  const missing: string[] = [];
  if (!isPresent(exportInput.incidentId)) missing.push("incidentId");
  if (exportInput.release === null) missing.push("release");
  if (exportInput.model === null) missing.push("model");
  if (exportInput.policy === null) missing.push("policy");
  if (exportInput.records.length === 0) missing.push("records");
  exportInput.records.forEach((record, index) => {
    for (const field of record.missingFields) {
      missing.push(`records[${index}].${field}`);
    }
  });
  return missing;
}

/** Build an unsigned `evidence.ai-log-export/1` export with a hash chain. */
export function createAiLogExport(input: AiLogExportInput): AiLogExport {
  if (!isRecord(input)) throw new ReleaseInputError("AI log export input must be an object");
  if (!Array.isArray(input.records)) {
    throw new ReleaseInputError("AI log export input.records must be an array");
  }
  const nowMs = resolveVerificationNow(input.now);
  const generatedAt =
    input.generatedAt === undefined
      ? formatIncidentInstant(nowMs)
      : checkTimestamp(input.generatedAt, "input.generatedAt");
  const parsedRecords = input.records.map((entry, index) =>
    parseAiLogRecord(entry, `input.records[${index}]`),
  );
  const chained: AiLogRecord[] = [];
  for (const record of parsedRecords) {
    const previousRecordHash = chained.length === 0 ? null : chained[chained.length - 1]!.recordHash;
    const candidate: Record<string, unknown> = { ...record, previousRecordHash, recordHash: "" };
    candidate.recordHash = aiLogRecordHash(candidate);
    chained.push(parseAiLogRecord(candidate));
  }
  const release =
    input.release === undefined || input.release === null
      ? null
      : normalizeReleaseBinding(releaseBindingFromInput(input.release), "input.release");
  const model =
    input.model === undefined || input.model === null
      ? null
      : normalizeModelBinding(modelBindingFromInput(input.model), "input.model");
  const policy =
    input.policy === undefined || input.policy === null
      ? null
      : normalizePolicyBinding(policyBindingFromInput(input.policy), "input.policy");
  const incidentId =
    input.incidentId === undefined || input.incidentId === null
      ? null
      : checkString(input.incidentId, "input.incidentId");
  const missingFields = computeAiLogExportMissingFields({
    incidentId,
    release,
    model,
    policy,
    records: chained,
  });
  const reissueErrors = checkAiLogReissues(chained);
  const exportObject: AiLogExport = {
    schema: AI_LOG_EXPORT_SCHEMA,
    exportId: checkString(input.exportId, "input.exportId"),
    generatedAt,
    incidentId,
    release,
    model,
    policy,
    records: chained,
    chain: {
      count: chained.length,
      headDigest: checkpointHeadDigest(chained),
      chainDigest: checkpointChainDigest(chained),
    },
    unknowns: normalizeUnknowns(input.unknowns ?? [], "input.unknowns"),
    missingFields,
    complete: missingFields.length === 0 && reissueErrors.length === 0,
    signature: null,
  };
  return parseAiLogExport(exportObject);
}

/** `sha256:<hex>` over the canonical log export without `signature`. */
export function aiLogExportDigest(exported: AiLogExport | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = exported as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical log export payload (everything except `signature`). */
export function signAiLogExport(
  exported: AiLogExport,
  privateKey: string | KeyObject,
  keyId: string,
): AiLogExport {
  const parsed = parseAiLogExport(exported);
  const { signature: _signature, ...payload } = parsed;
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...parsed, signature: { alg: "Ed25519", kid: keyId, value } };
}

/** Export-level binding derived from an AI incident record. */
export function aiLogBindingFromIncident(recordInput: unknown): {
  incidentId: string;
  release: AiReleaseBindingInput;
  model: AiModelBindingInput;
  policy: AiPolicyBindingInput;
} {
  const record = parseAiIncident(recordInput);
  return {
    incidentId: record.incidentId,
    release: {
      releaseId: record.release.releaseId,
      releaseDigest: record.release.releaseDigest,
      deploymentId: record.release.deploymentId,
      environment: record.release.environment,
      instanceId: record.release.instanceId,
      region: record.release.region,
    },
    model: {
      modelId: record.model.modelId,
      version: record.model.version,
      digest: record.model.digest,
    },
    policy: {
      policyId: record.policy.policyId,
      version: record.policy.version,
      digest: record.policy.digest,
    },
  };
}
