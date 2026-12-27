/**
 * Trace-Safety G9 — AI system, GPAI model and deployment governance pack.
 *
 * This module defines the signed records that make up an AI governance pack
 * for one real deployment:
 *
 * - `evidence.ai-system/1` — system identity and version, provider/deployer
 *   role, intended purpose, per-deployment Annex III classification decision
 *   with date and rationale (or a `NOT_HIGH_RISK` decision with an Art. 6(3)
 *   exemption basis), model identity/version, data governance summary, human
 *   oversight assignment and event links, instructions-for-use reference,
 *   risk/performance/quality/bias test references and explicit unknowns.
 * - `evidence.gpai-model/1` — GPAI model provider role, model version,
 *   Annex XI/XII documentation references, copyright policy and
 *   training-content summary references, Art. 51 systemic-risk classification
 *   and evaluation/adversarial test references.
 * - `evidence.oversight-event/1` — a named operator's block, review or
 *   interrupt event linked into the AI system record; a block/interrupt event
 *   records that the side effect was prevented before it occurred.
 * - `evidence.ai-change/1` — a model, data, instructions or oversight change
 *   that supersedes a prior AI system record; a new version requires a new
 *   record and prior evidence cannot be reused.
 * - `evidence.ai-governance-pack/1` — the container binding one deployment
 *   profile to its AI system record, optional GPAI model record, oversight
 *   events and change records.
 *
 * Classification is decided once per real deployment (`deploymentId`), never
 * by target sector. The `gpai-only` and `annex-iii-hiring` profiles carry
 * disjoint obligation sets and cannot cross-inherit obligations. Applicability
 * dates follow Regulation (EU) 2024/1689 as amended by Regulation (EU)
 * 2026/1744: GPAI obligations from 2 August 2025, Art. 50 transparency from
 * 2 August 2026 and Annex III high-risk obligations from 2 December 2027.
 *
 * A valid signature proves integrity and key possession only. It does not
 * prove legal conformance, certification, factual truth or that a
 * classification is legally correct; `legal_conformance` is always
 * `NOT_ASSESSED`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPrivateKey, sign as cryptoSign, type KeyObject } from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "./canonical.js";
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
import { timestampMs } from "./verify-common.js";

export const AI_SYSTEM_SCHEMA = "evidence.ai-system/1" as const;
export const GPAI_MODEL_SCHEMA = "evidence.gpai-model/1" as const;
export const OVERSIGHT_EVENT_SCHEMA = "evidence.oversight-event/1" as const;
export const AI_CHANGE_SCHEMA = "evidence.ai-change/1" as const;
export const AI_GOVERNANCE_PACK_SCHEMA = "evidence.ai-governance-pack/1" as const;
export const AI_GOVERNANCE_VERIFICATION_SCHEMA = "evidence.ai-governance-verification/1" as const;

export const AI_DEPLOYMENT_PROFILES = [
  "gpai-only",
  "annex-iii-hiring",
  "annex-iii-exempt",
  "transparency-only",
] as const;
export type AiDeploymentProfile = (typeof AI_DEPLOYMENT_PROFILES)[number];

export const AI_CLASSIFICATION_DECISIONS = [
  "HIGH_RISK_ANNEX_III",
  "NOT_HIGH_RISK",
  "GPAI_ONLY",
] as const;
export type AiClassificationDecision = (typeof AI_CLASSIFICATION_DECISIONS)[number];

export const ART_6_3_EXEMPTION_BASES = [
  "NARROW_PROCEDURAL_TASK",
  "IMPROVE_PREVIOUS_HUMAN_ACTIVITY",
  "DETECT_PATTERNS_WITHOUT_REPLACING_HUMAN_ASSESSMENT",
  "PREPARATORY_TASK",
  "NO_SIGNIFICANT_RISK_OTHER",
] as const;
export type Art63ExemptionBasis = (typeof ART_6_3_EXEMPTION_BASES)[number];

export const AI_EXEMPTION_BASES = [...ART_6_3_EXEMPTION_BASES, "NOT_ANNEX_III"] as const;
export type AiExemptionBasis = (typeof AI_EXEMPTION_BASES)[number];

export const AI_ACT_APPLICABILITY_DATES = {
  GPAI: "2025-08-02",
  TRANSPARENCY_ART_50: "2026-08-02",
  ANNEX_III_HIGH_RISK: "2027-12-02",
} as const;

export const GPAI_OBLIGATIONS = [
  "GPAI_ART_51",
  "GPAI_ART_53",
  "GPAI_ART_54",
  "GPAI_ART_55",
] as const;

export const TRANSPARENCY_OBLIGATIONS = ["ART_50_TRANSPARENCY"] as const;

export const ANNEX_III_OBLIGATIONS = [
  "ANNEX_III_ART_6",
  "ANNEX_III_ART_9",
  "ANNEX_III_ART_10",
  "ANNEX_III_ART_11",
  "ANNEX_III_ART_12",
  "ANNEX_III_ART_13",
  "ANNEX_III_ART_14",
  "ANNEX_III_ART_15",
  "ANNEX_III_ART_17",
  "ANNEX_III_ART_18",
  "ANNEX_III_ART_19",
  "ANNEX_III_ART_26",
  "ANNEX_III_ART_27",
  "ANNEX_III_ART_43",
  "ANNEX_III_ART_47",
  "ANNEX_III_ART_48",
  "ANNEX_III_ART_49",
  "ANNEX_III_ART_72",
  "ANNEX_III_ART_73",
] as const;

export const AI_ACT_OBLIGATION_CITATIONS: Record<string, string> = {
  GPAI_ART_51: "AI Act Art. 51 (classification of general-purpose AI models with systemic risk)",
  GPAI_ART_53: "AI Act Art. 53 (obligations for providers of general-purpose AI models)",
  GPAI_ART_54: "AI Act Art. 54 (authorised representatives of providers of general-purpose AI models)",
  GPAI_ART_55: "AI Act Art. 55 (obligations for providers of general-purpose AI models with systemic risk)",
  ART_50_TRANSPARENCY: "AI Act Art. 50 (transparency obligations for certain AI systems)",
  ANNEX_III_ART_6: "AI Act Art. 6 (classification rules for high-risk AI systems)",
  ANNEX_III_ART_9: "AI Act Art. 9 (risk management system)",
  ANNEX_III_ART_10: "AI Act Art. 10 (data and data governance)",
  ANNEX_III_ART_11: "AI Act Art. 11 (technical documentation)",
  ANNEX_III_ART_12: "AI Act Art. 12 (record-keeping)",
  ANNEX_III_ART_13: "AI Act Art. 13 (transparency and provision of information to deployers)",
  ANNEX_III_ART_14: "AI Act Art. 14 (human oversight)",
  ANNEX_III_ART_15: "AI Act Art. 15 (accuracy, robustness and cybersecurity)",
  ANNEX_III_ART_17: "AI Act Art. 17 (quality management system)",
  ANNEX_III_ART_18: "AI Act Art. 18 (documentation keeping)",
  ANNEX_III_ART_19: "AI Act Art. 19 (automatically generated logs)",
  ANNEX_III_ART_26: "AI Act Art. 26 (obligations of deployers of high-risk AI systems)",
  ANNEX_III_ART_27: "AI Act Art. 27 (fundamental rights impact assessment)",
  ANNEX_III_ART_43: "AI Act Art. 43 (conformity assessment)",
  ANNEX_III_ART_47: "AI Act Art. 47 (EU declaration of conformity)",
  ANNEX_III_ART_48: "AI Act Art. 48 (CE marking)",
  ANNEX_III_ART_49: "AI Act Art. 49 (registration)",
  ANNEX_III_ART_72: "AI Act Art. 72 (post-market monitoring)",
  ANNEX_III_ART_73: "AI Act Art. 73 (reporting of serious incidents)",
};

export const AI_PROFILE_OBLIGATIONS: Record<AiDeploymentProfile, readonly string[]> = {
  "gpai-only": [...GPAI_OBLIGATIONS, ...TRANSPARENCY_OBLIGATIONS],
  "annex-iii-hiring": [...ANNEX_III_OBLIGATIONS],
  "annex-iii-exempt": [...TRANSPARENCY_OBLIGATIONS],
  "transparency-only": [...TRANSPARENCY_OBLIGATIONS],
};

export const AI_PROFILE_APPLICABILITY: Record<AiDeploymentProfile, string> = {
  "gpai-only": AI_ACT_APPLICABILITY_DATES.GPAI,
  "annex-iii-hiring": AI_ACT_APPLICABILITY_DATES.ANNEX_III_HIGH_RISK,
  "annex-iii-exempt": AI_ACT_APPLICABILITY_DATES.TRANSPARENCY_ART_50,
  "transparency-only": AI_ACT_APPLICABILITY_DATES.TRANSPARENCY_ART_50,
};

export const AI_PROFILE_EXPECTED_DECISION: Record<AiDeploymentProfile, AiClassificationDecision> = {
  "gpai-only": "GPAI_ONLY",
  "annex-iii-hiring": "HIGH_RISK_ANNEX_III",
  "annex-iii-exempt": "NOT_HIGH_RISK",
  "transparency-only": "NOT_HIGH_RISK",
};

export const AI_SYSTEM_ROLES = ["provider", "deployer", "both"] as const;
export type AiSystemRole = (typeof AI_SYSTEM_ROLES)[number];

export const GPAI_PROVIDER_ROLES = ["GPAI_PROVIDER", "DOWNSTREAM_PROVIDER"] as const;
export type GpaiProviderRoleKind = (typeof GPAI_PROVIDER_ROLES)[number];

export const GPAI_SYSTEMIC_RISK_CLASSIFICATIONS = [
  "SYSTEMIC_RISK",
  "NOT_SYSTEMIC_RISK",
  "UNKNOWN",
] as const;
export type GpaiSystemicRiskClassification = (typeof GPAI_SYSTEMIC_RISK_CLASSIFICATIONS)[number];

export const GPAI_SYSTEMIC_RISK_BASES = [
  "COMPUTE_GT_1E25_FLOP",
  "COMMISSION_DESIGNATION",
  "BELOW_THRESHOLD",
  "OTHER",
] as const;
export type GpaiSystemicRiskBasis = (typeof GPAI_SYSTEMIC_RISK_BASES)[number];

export const OVERSIGHT_EVENT_KINDS = ["block", "review", "interrupt"] as const;
export type AiOversightEventKind = (typeof OVERSIGHT_EVENT_KINDS)[number];

export const OVERSIGHT_DECISIONS = ["BLOCK", "ALLOW", "ESCALATE", "INTERRUPT"] as const;
export type AiOversightDecision = (typeof OVERSIGHT_DECISIONS)[number];

export const AI_CHANGE_KINDS = ["model", "data", "instructions", "oversight", "other"] as const;
export type AiChangeKind = (typeof AI_CHANGE_KINDS)[number];

export interface AiEvidenceRef {
  id: string;
  /** Safe relative path of the referenced document or test artifact. */
  ref: string;
  /** `sha256:<64 lowercase hex>` over the referenced content. */
  digest: string;
  version?: string;
  mediaType?: string;
  description?: string;
}

export interface AiModelIdentity {
  modelId: string;
  version: string;
  digest?: string;
  provider?: string;
}

export interface AiUnknown {
  field: string;
  reason: string;
  owner?: string;
  dueAt?: string;
}

export interface AiSystemRoles {
  role: AiSystemRole;
  providerIdentity?: string;
  deployerIdentity?: string;
}

export interface AiIntendedPurpose {
  summary: string;
  useCases: string[];
  outOfScopeUses?: string[];
  targetUsers?: string[];
}

export interface AiAnnexIIIClassification {
  /** Annex III point (1–8); point 4 is employment, workers management and access to self-employment. */
  point: number;
  area: string;
  item?: string;
}

export interface AiSystemClassification {
  decision: AiClassificationDecision;
  profile: AiDeploymentProfile;
  deploymentId: string;
  /** Always `deployment`: classification is per real deployment, never by target sector. */
  basis: "deployment";
  decidedAt: string;
  decidedBy: string;
  rationale: string;
  applicabilityDate: string;
  obligations: string[];
  annexIII?: AiAnnexIIIClassification;
  exemptionBasis?: AiExemptionBasis;
  profiling?: boolean;
  sectorContext?: string;
}

export interface AiDataGovernance {
  summary: string;
  /** `sha256:<64 hex>` binding the data governance record; a data change updates it. */
  digest: string;
  trainingDataRefs?: AiEvidenceRef[];
  personalData?: boolean;
  specialCategoryData?: boolean;
  dataQualityMeasures?: string[];
  biasMitigation?: string[];
}

export interface AiOversightAssignment {
  assignmentId: string;
  operatorId: string;
  operatorName: string;
  role: string;
  assignedAt: string;
  assignedBy: string;
  authorityRef?: string;
}

export interface AiOversightEventLink {
  eventId: string;
  eventDigest: string;
  kind: AiOversightEventKind;
  decision: AiOversightDecision;
  occurredAt: string;
  interruptedBeforeSideEffect: boolean;
}

export interface AiHumanOversight {
  assignment: AiOversightAssignment;
  eventLinks: AiOversightEventLink[];
}

export interface AiTestRefs {
  risk: AiEvidenceRef[];
  performance: AiEvidenceRef[];
  quality: AiEvidenceRef[];
  bias: AiEvidenceRef[];
}

export interface AiSystemRecord {
  schema: typeof AI_SYSTEM_SCHEMA;
  recordId: string;
  systemId: string;
  name: string;
  version: string;
  createdAt: string;
  deployment: { deploymentId: string; profile: AiDeploymentProfile; environment?: string };
  roles: AiSystemRoles;
  intendedPurpose: AiIntendedPurpose;
  classification: AiSystemClassification;
  model: AiModelIdentity;
  dataGovernance: AiDataGovernance;
  humanOversight: AiHumanOversight;
  instructionsForUse: AiEvidenceRef;
  testRefs: AiTestRefs;
  unknowns: AiUnknown[];
  supersedes?: string;
  signature: ReleaseSignature | null;
}

export interface AiSystemRecordInput {
  recordId: string;
  systemId: string;
  name: string;
  version: string;
  createdAt?: string;
  deployment: { deploymentId: string; profile: AiDeploymentProfile; environment?: string };
  roles: AiSystemRoles;
  intendedPurpose: AiIntendedPurpose;
  classification: AiSystemClassification;
  model: AiModelIdentity;
  dataGovernance: AiDataGovernance;
  humanOversight: AiHumanOversight;
  instructionsForUse: AiEvidenceRef;
  testRefs: AiTestRefs;
  unknowns?: AiUnknown[];
  supersedes?: string;
}

export interface GpaiProviderRole {
  role: GpaiProviderRoleKind;
  identity: string;
}

export interface GpaiSystemicRisk {
  classification: GpaiSystemicRiskClassification;
  decidedAt: string;
  decidedBy: string;
  rationale: string;
  thresholdBasis?: GpaiSystemicRiskBasis;
}

export interface GpaiModelRecord {
  schema: typeof GPAI_MODEL_SCHEMA;
  recordId: string;
  createdAt: string;
  model: AiModelIdentity;
  providerRole: GpaiProviderRole;
  annexXiRefs: AiEvidenceRef[];
  annexXiiRefs: AiEvidenceRef[];
  copyrightPolicyRef: AiEvidenceRef;
  trainingContentSummaryRef: AiEvidenceRef;
  systemicRisk: GpaiSystemicRisk;
  evaluationRefs: AiEvidenceRef[];
  unknowns: AiUnknown[];
  supersedes?: string;
  signature: ReleaseSignature | null;
}

export interface GpaiModelRecordInput {
  recordId: string;
  createdAt?: string;
  model: AiModelIdentity;
  providerRole: GpaiProviderRole;
  annexXiRefs: AiEvidenceRef[];
  annexXiiRefs: AiEvidenceRef[];
  copyrightPolicyRef: AiEvidenceRef;
  trainingContentSummaryRef: AiEvidenceRef;
  systemicRisk: GpaiSystemicRisk;
  evaluationRefs: AiEvidenceRef[];
  unknowns?: AiUnknown[];
  supersedes?: string;
}

export interface OversightEventRecord {
  schema: typeof OVERSIGHT_EVENT_SCHEMA;
  eventId: string;
  systemId: string;
  deploymentId: string;
  assignmentId: string;
  operator: { operatorId: string; operatorName: string; role: string };
  kind: AiOversightEventKind;
  decision: AiOversightDecision;
  occurredAt: string;
  action: { actionId: string; actionDigest: string; description?: string };
  interruptedBeforeSideEffect: boolean;
  sideEffectObserved: boolean;
  decisionReceiptId?: string;
  note?: string;
  signature: ReleaseSignature | null;
}

export interface OversightEventInput {
  eventId: string;
  kind: AiOversightEventKind;
  decision: AiOversightDecision;
  occurredAt: string;
  action: { actionId: string; actionDigest: string; description?: string };
  interruptedBeforeSideEffect: boolean;
  sideEffectObserved: boolean;
  decisionReceiptId?: string;
  note?: string;
}

export interface AiChangeSnapshot {
  recordDigest: string;
  recordVersion: string;
  model: AiModelIdentity;
  dataDigest: string;
}

export interface AiChangeNext {
  recordVersion: string;
  model: AiModelIdentity;
  dataDigest: string;
  recordDigest?: string;
}

export interface AiChangeRecord {
  schema: typeof AI_CHANGE_SCHEMA;
  changeId: string;
  systemId: string;
  deploymentId: string;
  kind: AiChangeKind;
  changedAt: string;
  changedBy: string;
  reason: string;
  previous: AiChangeSnapshot;
  next: AiChangeNext;
  signature: ReleaseSignature | null;
}

export interface AiChangeRecordInput {
  changeId: string;
  kind: AiChangeKind;
  changedAt: string;
  changedBy: string;
  reason: string;
  next: AiChangeNext;
}

export interface AiSystemSupersessionUpdates {
  recordId: string;
  version: string;
  createdAt: string;
  model: AiModelIdentity;
  dataGovernance: AiDataGovernance;
  instructionsForUse: AiEvidenceRef;
  testRefs: AiTestRefs;
  humanOversight?: AiHumanOversight;
  unknowns?: AiUnknown[];
}

export interface AiGovernancePack {
  schema: typeof AI_GOVERNANCE_PACK_SCHEMA;
  packId: string;
  createdAt: string;
  deployment: { deploymentId: string; profile: AiDeploymentProfile };
  aiSystem: AiSystemRecord;
  gpaiModel?: GpaiModelRecord;
  oversightEvents?: OversightEventRecord[];
  changes?: AiChangeRecord[];
}

export interface AiGovernancePackInput {
  packId: string;
  createdAt?: string;
  deployment: { deploymentId: string; profile: AiDeploymentProfile };
  aiSystem: AiSystemRecord;
  gpaiModel?: GpaiModelRecord;
  oversightEvents?: OversightEventRecord[];
  changes?: AiChangeRecord[];
}

export interface AiDeploymentClassificationInput {
  deploymentId: string;
  profile: AiDeploymentProfile;
  intendedPurpose: string;
  sector?: string;
  annexIII?: AiAnnexIIIClassification;
  exemptionBasis?: AiExemptionBasis;
  profiling?: boolean;
  decidedAt: string;
  decidedBy: string;
  rationale: string;
}

export interface AiActObligationApplicability {
  id: string;
  citation: string;
  appliesFrom: string;
  inForce: boolean;
}

export interface AiActApplicability {
  profile: AiDeploymentProfile;
  at: string;
  obligations: AiActObligationApplicability[];
  inForce: string[];
  notYetInForce: string[];
  legalConformance: typeof LEGAL_CONFORMANCE;
}

export interface AiClassificationIssue {
  id: string;
  message: string;
}

function toPrivateKey(privateKey: string | KeyObject): KeyObject {
  return typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
}

function signPayload(payload: unknown, privateKey: string | KeyObject, keyId: string): ReleaseSignature {
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    toPrivateKey(privateKey),
  ).toString("base64url");
  return { alg: "Ed25519", kid: keyId, value };
}

function checkSignature(value: unknown, locator: string): void {
  if (value === null) return;
  const signature = checkObject(value, locator);
  checkFields(signature, ["alg", "kid", "value"], [], locator);
  if (signature.alg !== "Ed25519") throw new ReleaseInputError(`${locator}.alg must be Ed25519`);
  checkString(signature.kid, `${locator}.kid`);
  checkString(signature.value, `${locator}.value`);
}

function checkRef(value: unknown, locator: string): AiEvidenceRef {
  const obj = checkObject(value, locator);
  checkFields(obj, ["id", "ref", "digest"], ["version", "mediaType", "description"], locator);
  checkString(obj.id, `${locator}.id`);
  if (!isSafeReleasePath(obj.ref)) {
    throw new ReleaseInputError(`${locator}.ref must be a safe relative path`);
  }
  checkDigest(obj.digest, `${locator}.digest`);
  if ("version" in obj) checkString(obj.version, `${locator}.version`);
  if ("mediaType" in obj) checkString(obj.mediaType, `${locator}.mediaType`);
  if ("description" in obj) checkString(obj.description, `${locator}.description`);
  return obj as unknown as AiEvidenceRef;
}

function checkRefArray(value: unknown, locator: string, requireNonEmpty = true): AiEvidenceRef[] {
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  if (requireNonEmpty && value.length === 0) {
    throw new ReleaseInputError(`${locator} must contain at least one reference`);
  }
  const ids = new Set<string>();
  value.forEach((item, index) => {
    const ref = checkRef(item, `${locator}[${index}]`);
    if (ids.has(ref.id)) throw new ReleaseInputError(`${locator} contains duplicate ref id: ${ref.id}`);
    ids.add(ref.id);
  });
  return value as AiEvidenceRef[];
}

function checkModelIdentity(value: unknown, locator: string): AiModelIdentity {
  const obj = checkObject(value, locator);
  checkFields(obj, ["modelId", "version"], ["digest", "provider"], locator);
  checkString(obj.modelId, `${locator}.modelId`);
  checkString(obj.version, `${locator}.version`);
  if ("digest" in obj) checkDigest(obj.digest, `${locator}.digest`);
  if ("provider" in obj) checkString(obj.provider, `${locator}.provider`);
  return obj as unknown as AiModelIdentity;
}

function checkUnknowns(value: unknown, locator: string): AiUnknown[] {
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  value.forEach((item, index) => {
    const loc = `${locator}[${index}]`;
    const obj = checkObject(item, loc);
    checkFields(obj, ["field", "reason"], ["owner", "dueAt"], loc);
    checkString(obj.field, `${loc}.field`);
    checkString(obj.reason, `${loc}.reason`);
    if ("owner" in obj) checkString(obj.owner, `${loc}.owner`);
    if ("dueAt" in obj) checkTimestamp(obj.dueAt, `${loc}.dueAt`);
  });
  return value as AiUnknown[];
}

function checkAnnexIII(value: unknown, locator: string): AiAnnexIIIClassification {
  const obj = checkObject(value, locator);
  checkFields(obj, ["point", "area"], ["item"], locator);
  if (typeof obj.point !== "number" || !Number.isInteger(obj.point) || obj.point < 1 || obj.point > 8) {
    throw new ReleaseInputError(`${locator}.point must be an integer from 1 to 8`);
  }
  checkString(obj.area, `${locator}.area`);
  if ("item" in obj) checkString(obj.item, `${locator}.item`);
  return obj as unknown as AiAnnexIIIClassification;
}

function checkStringList(value: unknown, locator: string, requireNonEmpty = false): string[] {
  const list = checkStringArray(value, locator);
  if (requireNonEmpty && list.length === 0) {
    throw new ReleaseInputError(`${locator} must contain at least one entry`);
  }
  return list;
}

/**
 * Consistency issues between a classification object and its deployment
 * profile. Shared by the strict parser and the offline verifier so both apply
 * the same per-deployment, non-cross-inheriting rules.
 */
export function aiClassificationIssues(
  classification: Record<string, unknown>,
  deployment: Record<string, unknown>,
): AiClassificationIssue[] {
  const issues: AiClassificationIssue[] = [];
  const profile = classification.profile;
  if (
    typeof profile !== "string" ||
    !(AI_DEPLOYMENT_PROFILES as readonly string[]).includes(profile)
  ) {
    issues.push({
      id: "classification.profile",
      message: `unsupported deployment profile: ${String(profile)}`,
    });
    return issues;
  }
  const typedProfile = profile as AiDeploymentProfile;
  if (deployment.profile !== undefined && profile !== deployment.profile) {
    issues.push({
      id: "classification.profile",
      message: `classification profile ${profile} does not match deployment profile ${String(deployment.profile)}`,
    });
  }
  if (
    typeof deployment.deploymentId === "string" &&
    classification.deploymentId !== deployment.deploymentId
  ) {
    issues.push({
      id: "classification.deployment",
      message: `classification deploymentId ${String(classification.deploymentId)} does not match deployment ${deployment.deploymentId}`,
    });
  }
  if (classification.basis !== "deployment") {
    issues.push({
      id: "classification.basis",
      message:
        "classification must be decided once per real deployment (basis: deployment), not by target sector",
    });
  }
  const expectedDecision = AI_PROFILE_EXPECTED_DECISION[typedProfile];
  if (classification.decision !== expectedDecision) {
    issues.push({
      id: "classification.decision",
      message: `profile ${profile} requires classification decision ${expectedDecision}, got ${String(classification.decision)}`,
    });
  }
  const expectedObligations = AI_PROFILE_OBLIGATIONS[typedProfile];
  const obligations = Array.isArray(classification.obligations)
    ? classification.obligations.filter((entry): entry is string => typeof entry === "string")
    : [];
  const expectedSet = new Set(expectedObligations);
  const foreign = obligations.filter((entry) => !expectedSet.has(entry));
  if (foreign.length > 0) {
    const foreignAnnex = foreign.filter((entry) =>
      (ANNEX_III_OBLIGATIONS as readonly string[]).includes(entry),
    );
    const foreignGpai = foreign.filter((entry) =>
      (GPAI_OBLIGATIONS as readonly string[]).includes(entry),
    );
    if (foreignAnnex.length > 0 || foreignGpai.length > 0) {
      issues.push({
        id: "classification.cross_inheritance",
        message: `profile ${profile} must not inherit obligations from another profile: ${foreign.join(", ")}`,
      });
    } else {
      issues.push({
        id: "classification.obligations",
        message: `profile ${profile} has unknown obligations: ${foreign.join(", ")}`,
      });
    }
  }
  const missing = expectedObligations.filter((entry) => !obligations.includes(entry));
  if (missing.length > 0) {
    issues.push({
      id: "classification.obligations",
      message: `profile ${profile} is missing obligations: ${missing.join(", ")}`,
    });
  }
  const expectedDate = AI_PROFILE_APPLICABILITY[typedProfile];
  if (classification.applicabilityDate !== expectedDate) {
    issues.push({
      id: "classification.applicability_date",
      message: `profile ${profile} applicability date must be ${expectedDate}, got ${String(classification.applicabilityDate)}`,
    });
  }
  const annexIII = isRecord(classification.annexIII) ? classification.annexIII : null;
  const exemptionBasis = classification.exemptionBasis;
  switch (typedProfile) {
    case "gpai-only":
      if (annexIII !== null || exemptionBasis !== undefined) {
        issues.push({
          id: "classification.cross_inheritance",
          message: "gpai-only profile must not carry an Annex III classification or Art. 6(3) exemption",
        });
      }
      break;
    case "annex-iii-hiring":
      if (!annexIII || annexIII.point !== 4 || annexIII.area !== "employment") {
        issues.push({
          id: "classification.annex_iii",
          message: "annex-iii-hiring profile requires Annex III point 4 (employment)",
        });
      }
      if (exemptionBasis !== undefined) {
        issues.push({
          id: "classification.exemption",
          message: "annex-iii-hiring profile is high-risk and cannot claim an Art. 6(3) exemption",
        });
      }
      break;
    case "annex-iii-exempt":
      if (!annexIII) {
        issues.push({
          id: "classification.annex_iii",
          message: "annex-iii-exempt profile requires the Annex III area considered",
        });
      }
      if (
        typeof exemptionBasis !== "string" ||
        !(ART_6_3_EXEMPTION_BASES as readonly string[]).includes(exemptionBasis)
      ) {
        issues.push({
          id: "classification.exemption",
          message: "annex-iii-exempt profile requires an Art. 6(3) exemption basis",
        });
      }
      if (classification.profiling === true) {
        issues.push({
          id: "classification.exemption",
          message:
            "Art. 6(3) exemption is unavailable for profiling of natural persons; the system is high-risk",
        });
      }
      break;
    case "transparency-only":
      if (exemptionBasis !== "NOT_ANNEX_III") {
        issues.push({
          id: "classification.exemption",
          message: "transparency-only profile requires exemptionBasis NOT_ANNEX_III",
        });
      }
      if (annexIII !== null) {
        issues.push({
          id: "classification.annex_iii",
          message: "transparency-only profile must not carry an Annex III classification",
        });
      }
      break;
  }
  return issues;
}

function checkClassification(
  value: unknown,
  deployment: { deploymentId: string; profile: AiDeploymentProfile },
  locator: string,
): AiSystemClassification {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    [
      "decision",
      "profile",
      "deploymentId",
      "basis",
      "decidedAt",
      "decidedBy",
      "rationale",
      "applicabilityDate",
      "obligations",
    ],
    ["annexIII", "exemptionBasis", "profiling", "sectorContext"],
    locator,
  );
  checkEnum(obj.decision, AI_CLASSIFICATION_DECISIONS, `${locator}.decision`);
  checkEnum(obj.profile, AI_DEPLOYMENT_PROFILES, `${locator}.profile`);
  checkString(obj.deploymentId, `${locator}.deploymentId`);
  if (obj.basis !== "deployment") {
    throw new ReleaseInputError(`${locator}.basis must be deployment`);
  }
  checkTimestamp(obj.decidedAt, `${locator}.decidedAt`);
  checkString(obj.decidedBy, `${locator}.decidedBy`);
  checkString(obj.rationale, `${locator}.rationale`);
  if (typeof obj.applicabilityDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(obj.applicabilityDate)) {
    throw new ReleaseInputError(`${locator}.applicabilityDate must be YYYY-MM-DD`);
  }
  checkStringList(obj.obligations, `${locator}.obligations`, true);
  if ("annexIII" in obj) checkAnnexIII(obj.annexIII, `${locator}.annexIII`);
  if ("exemptionBasis" in obj) checkEnum(obj.exemptionBasis, AI_EXEMPTION_BASES, `${locator}.exemptionBasis`);
  if ("profiling" in obj && typeof obj.profiling !== "boolean") {
    throw new ReleaseInputError(`${locator}.profiling must be a boolean`);
  }
  if ("sectorContext" in obj) checkString(obj.sectorContext, `${locator}.sectorContext`);
  const issues = aiClassificationIssues(obj, deployment);
  if (issues.length > 0) throw new ReleaseInputError(issues[0]!.message);
  return obj as unknown as AiSystemClassification;
}

/** Applicability date for one AI Act obligation id. */
export function obligationAppliesFrom(obligation: string): string {
  if (obligation.startsWith("GPAI_")) return AI_ACT_APPLICABILITY_DATES.GPAI;
  if (obligation === "ART_50_TRANSPARENCY") return AI_ACT_APPLICABILITY_DATES.TRANSPARENCY_ART_50;
  if (obligation.startsWith("ANNEX_III_")) return AI_ACT_APPLICABILITY_DATES.ANNEX_III_HIGH_RISK;
  throw new ReleaseInputError(`unknown AI Act obligation: ${obligation}`);
}

/**
 * Applicability of the profile's obligations at a given instant. Dates follow
 * Regulation (EU) 2024/1689 as amended by Regulation (EU) 2026/1744: GPAI
 * 2 August 2025, Art. 50 transparency 2 August 2026, Annex III high-risk
 * 2 December 2027. `at` is caller-supplied and is not trusted time.
 */
export function aiActApplicability(profile: AiDeploymentProfile, at: string): AiActApplicability {
  const typedProfile = checkEnum(profile, AI_DEPLOYMENT_PROFILES, "profile");
  checkTimestamp(at, "at");
  const atDate = new Date(timestampMs(at)).toISOString().slice(0, 10);
  const obligations = AI_PROFILE_OBLIGATIONS[typedProfile].map((id) => {
    const appliesFrom = obligationAppliesFrom(id);
    return {
      id,
      citation: AI_ACT_OBLIGATION_CITATIONS[id] ?? id,
      appliesFrom,
      inForce: atDate >= appliesFrom,
    };
  });
  return {
    profile: typedProfile,
    at,
    obligations,
    inForce: obligations.filter((entry) => entry.inForce).map((entry) => entry.id),
    notYetInForce: obligations.filter((entry) => !entry.inForce).map((entry) => entry.id),
    legalConformance: LEGAL_CONFORMANCE,
  };
}

/**
 * Classify one real deployment. A `deploymentId` and `intendedPurpose` are
 * required; `sector` is recorded as context only and never used as the
 * classification basis. The returned decision carries the profile's exact
 * obligation set and applicability date.
 */
export function classifyAiDeployment(input: AiDeploymentClassificationInput): AiSystemClassification {
  const obj = checkObject(input, "classification input");
  if (typeof obj.deploymentId !== "string" || obj.deploymentId.trim().length === 0) {
    throw new ReleaseInputError(
      "classification requires a real deploymentId; a target sector is not a classification basis",
    );
  }
  checkFields(
    obj,
    ["deploymentId", "profile", "intendedPurpose", "decidedAt", "decidedBy", "rationale"],
    ["sector", "annexIII", "exemptionBasis", "profiling"],
    "classification input",
  );
  const deploymentId = checkString(obj.deploymentId, "classification input.deploymentId");
  const profile = checkEnum(obj.profile, AI_DEPLOYMENT_PROFILES, "classification input.profile");
  checkString(obj.intendedPurpose, "classification input.intendedPurpose");
  checkTimestamp(obj.decidedAt, "classification input.decidedAt");
  checkString(obj.decidedBy, "classification input.decidedBy");
  checkString(obj.rationale, "classification input.rationale");
  if ("sector" in obj) checkString(obj.sector, "classification input.sector");
  if ("profiling" in obj && typeof obj.profiling !== "boolean") {
    throw new ReleaseInputError("classification input.profiling must be a boolean");
  }
  const profiling = "profiling" in obj ? (obj.profiling as boolean) : undefined;
  let annexIII: AiAnnexIIIClassification | undefined =
    "annexIII" in obj ? checkAnnexIII(obj.annexIII, "classification input.annexIII") : undefined;
  let exemptionBasis: AiExemptionBasis | undefined =
    "exemptionBasis" in obj
      ? checkEnum(obj.exemptionBasis, AI_EXEMPTION_BASES, "classification input.exemptionBasis")
      : undefined;

  switch (profile) {
    case "gpai-only":
      if (annexIII !== undefined || exemptionBasis !== undefined) {
        throw new ReleaseInputError(
          "gpai-only profile must not carry an Annex III classification or Art. 6(3) exemption",
        );
      }
      break;
    case "annex-iii-hiring":
      if (annexIII === undefined) {
        annexIII = { point: 4, area: "employment", item: "recruitment_or_selection" };
      }
      if (annexIII.point !== 4 || annexIII.area !== "employment") {
        throw new ReleaseInputError(
          "annex-iii-hiring profile requires Annex III point 4 (employment)",
        );
      }
      if (exemptionBasis !== undefined) {
        throw new ReleaseInputError(
          "annex-iii-hiring profile is high-risk; an Art. 6(3) exemption requires the annex-iii-exempt profile",
        );
      }
      break;
    case "annex-iii-exempt":
      if (annexIII === undefined) {
        throw new ReleaseInputError("annex-iii-exempt profile requires the Annex III area considered");
      }
      if (
        exemptionBasis === undefined ||
        !(ART_6_3_EXEMPTION_BASES as readonly string[]).includes(exemptionBasis)
      ) {
        throw new ReleaseInputError("annex-iii-exempt profile requires an Art. 6(3) exemption basis");
      }
      if (profiling === true) {
        throw new ReleaseInputError(
          "Art. 6(3) exemption is unavailable for profiling of natural persons; the system is high-risk",
        );
      }
      break;
    case "transparency-only":
      if (exemptionBasis === undefined) exemptionBasis = "NOT_ANNEX_III";
      if (exemptionBasis !== "NOT_ANNEX_III") {
        throw new ReleaseInputError("transparency-only profile requires exemptionBasis NOT_ANNEX_III");
      }
      if (annexIII !== undefined) {
        throw new ReleaseInputError(
          "transparency-only profile must not carry an Annex III classification",
        );
      }
      break;
  }

  const classification: AiSystemClassification = {
    decision: AI_PROFILE_EXPECTED_DECISION[profile],
    profile,
    deploymentId,
    basis: "deployment",
    decidedAt: obj.decidedAt as string,
    decidedBy: obj.decidedBy as string,
    rationale: obj.rationale as string,
    applicabilityDate: AI_PROFILE_APPLICABILITY[profile],
    obligations: [...AI_PROFILE_OBLIGATIONS[profile]],
    ...(annexIII !== undefined ? { annexIII } : {}),
    ...(exemptionBasis !== undefined ? { exemptionBasis } : {}),
    ...(profiling !== undefined ? { profiling } : {}),
    ...("sector" in obj ? { sectorContext: obj.sector as string } : {}),
  };
  const issues = aiClassificationIssues(classification as unknown as Record<string, unknown>, {
    deploymentId,
    profile,
  });
  if (issues.length > 0) throw new ReleaseInputError(issues[0]!.message);
  return classification;
}

/** `sha256:<hex>` over the canonical JSON of a record without `signature`. */
export function aiSystemRecordDigest(record: AiSystemRecord | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

export function gpaiModelRecordDigest(record: GpaiModelRecord | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

export function oversightEventDigest(
  record: OversightEventRecord | Record<string, unknown>,
): string {
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

export function aiChangeRecordDigest(record: AiChangeRecord | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Strict validation of an `evidence.ai-system/1` record. Throws `ReleaseInputError`. */
export function parseAiSystemRecord(data: unknown): AiSystemRecord {
  const record = checkObject(data, "AI system record");
  checkFields(
    record,
    [
      "schema",
      "recordId",
      "systemId",
      "name",
      "version",
      "createdAt",
      "deployment",
      "roles",
      "intendedPurpose",
      "classification",
      "model",
      "dataGovernance",
      "humanOversight",
      "instructionsForUse",
      "testRefs",
      "unknowns",
      "signature",
    ],
    ["supersedes"],
    "AI system record",
  );
  if (record.schema !== AI_SYSTEM_SCHEMA) {
    throw new ReleaseInputError(`unsupported AI system record schema: ${String(record.schema)}`);
  }
  checkString(record.recordId, "AI system record.recordId");
  checkString(record.systemId, "AI system record.systemId");
  checkString(record.name, "AI system record.name");
  checkString(record.version, "AI system record.version");
  checkTimestamp(record.createdAt, "AI system record.createdAt");

  const deployment = checkObject(record.deployment, "AI system record.deployment");
  checkFields(deployment, ["deploymentId", "profile"], ["environment"], "AI system record.deployment");
  checkString(deployment.deploymentId, "AI system record.deployment.deploymentId");
  checkEnum(deployment.profile, AI_DEPLOYMENT_PROFILES, "AI system record.deployment.profile");
  if ("environment" in deployment) {
    checkString(deployment.environment, "AI system record.deployment.environment");
  }

  const roles = checkObject(record.roles, "AI system record.roles");
  checkFields(roles, ["role"], ["providerIdentity", "deployerIdentity"], "AI system record.roles");
  const role = checkEnum(roles.role, AI_SYSTEM_ROLES, "AI system record.roles.role");
  if (role === "provider" || role === "both") {
    checkString(roles.providerIdentity, "AI system record.roles.providerIdentity");
  }
  if (role === "deployer" || role === "both") {
    checkString(roles.deployerIdentity, "AI system record.roles.deployerIdentity");
  }
  if ("providerIdentity" in roles) {
    checkString(roles.providerIdentity, "AI system record.roles.providerIdentity");
  }
  if ("deployerIdentity" in roles) {
    checkString(roles.deployerIdentity, "AI system record.roles.deployerIdentity");
  }

  const purpose = checkObject(record.intendedPurpose, "AI system record.intendedPurpose");
  checkFields(
    purpose,
    ["summary", "useCases"],
    ["outOfScopeUses", "targetUsers"],
    "AI system record.intendedPurpose",
  );
  checkString(purpose.summary, "AI system record.intendedPurpose.summary");
  checkStringList(purpose.useCases, "AI system record.intendedPurpose.useCases", true);
  if ("outOfScopeUses" in purpose) {
    checkStringList(purpose.outOfScopeUses, "AI system record.intendedPurpose.outOfScopeUses");
  }
  if ("targetUsers" in purpose) {
    checkStringList(purpose.targetUsers, "AI system record.intendedPurpose.targetUsers");
  }

  checkClassification(
    record.classification,
    {
      deploymentId: deployment.deploymentId as string,
      profile: deployment.profile as AiDeploymentProfile,
    },
    "AI system record.classification",
  );
  checkModelIdentity(record.model, "AI system record.model");

  const dataGovernance = checkObject(record.dataGovernance, "AI system record.dataGovernance");
  checkFields(
    dataGovernance,
    ["summary", "digest"],
    [
      "trainingDataRefs",
      "personalData",
      "specialCategoryData",
      "dataQualityMeasures",
      "biasMitigation",
    ],
    "AI system record.dataGovernance",
  );
  checkString(dataGovernance.summary, "AI system record.dataGovernance.summary");
  checkDigest(dataGovernance.digest, "AI system record.dataGovernance.digest");
  if ("trainingDataRefs" in dataGovernance) {
    checkRefArray(dataGovernance.trainingDataRefs, "AI system record.dataGovernance.trainingDataRefs");
  }
  if ("personalData" in dataGovernance && typeof dataGovernance.personalData !== "boolean") {
    throw new ReleaseInputError("AI system record.dataGovernance.personalData must be a boolean");
  }
  if (
    "specialCategoryData" in dataGovernance &&
    typeof dataGovernance.specialCategoryData !== "boolean"
  ) {
    throw new ReleaseInputError(
      "AI system record.dataGovernance.specialCategoryData must be a boolean",
    );
  }
  if ("dataQualityMeasures" in dataGovernance) {
    checkStringList(
      dataGovernance.dataQualityMeasures,
      "AI system record.dataGovernance.dataQualityMeasures",
    );
  }
  if ("biasMitigation" in dataGovernance) {
    checkStringList(dataGovernance.biasMitigation, "AI system record.dataGovernance.biasMitigation");
  }

  const oversight = checkObject(record.humanOversight, "AI system record.humanOversight");
  checkFields(oversight, ["assignment", "eventLinks"], [], "AI system record.humanOversight");
  const assignment = checkObject(
    oversight.assignment,
    "AI system record.humanOversight.assignment",
  );
  checkFields(
    assignment,
    ["assignmentId", "operatorId", "operatorName", "role", "assignedAt", "assignedBy"],
    ["authorityRef"],
    "AI system record.humanOversight.assignment",
  );
  checkString(assignment.assignmentId, "AI system record.humanOversight.assignment.assignmentId");
  checkString(assignment.operatorId, "AI system record.humanOversight.assignment.operatorId");
  checkString(assignment.operatorName, "AI system record.humanOversight.assignment.operatorName");
  checkString(assignment.role, "AI system record.humanOversight.assignment.role");
  checkTimestamp(assignment.assignedAt, "AI system record.humanOversight.assignment.assignedAt");
  checkString(assignment.assignedBy, "AI system record.humanOversight.assignment.assignedBy");
  if ("authorityRef" in assignment) {
    checkString(assignment.authorityRef, "AI system record.humanOversight.assignment.authorityRef");
  }
  if (!Array.isArray(oversight.eventLinks)) {
    throw new ReleaseInputError("AI system record.humanOversight.eventLinks must be an array");
  }
  oversight.eventLinks.forEach((entry, index) => {
    const loc = `AI system record.humanOversight.eventLinks[${index}]`;
    const link = checkObject(entry, loc);
    checkFields(
      link,
      ["eventId", "eventDigest", "kind", "decision", "occurredAt", "interruptedBeforeSideEffect"],
      [],
      loc,
    );
    checkString(link.eventId, `${loc}.eventId`);
    checkDigest(link.eventDigest, `${loc}.eventDigest`);
    checkEnum(link.kind, OVERSIGHT_EVENT_KINDS, `${loc}.kind`);
    checkEnum(link.decision, OVERSIGHT_DECISIONS, `${loc}.decision`);
    checkTimestamp(link.occurredAt, `${loc}.occurredAt`);
    if (typeof link.interruptedBeforeSideEffect !== "boolean") {
      throw new ReleaseInputError(`${loc}.interruptedBeforeSideEffect must be a boolean`);
    }
  });

  checkRef(record.instructionsForUse, "AI system record.instructionsForUse");

  const testRefs = checkObject(record.testRefs, "AI system record.testRefs");
  checkFields(testRefs, ["risk", "performance", "quality", "bias"], [], "AI system record.testRefs");
  for (const key of ["risk", "performance", "quality", "bias"] as const) {
    checkRefArray(testRefs[key], `AI system record.testRefs.${key}`);
  }

  checkUnknowns(record.unknowns, "AI system record.unknowns");
  if ("supersedes" in record) checkDigest(record.supersedes, "AI system record.supersedes");
  checkSignature(record.signature, "AI system record.signature");
  return record as unknown as AiSystemRecord;
}

/** Build and validate an unsigned `evidence.ai-system/1` record. */
export function createAiSystemRecord(input: AiSystemRecordInput): AiSystemRecord {
  if (!isRecord(input)) throw new ReleaseInputError("AI system record input must be an object");
  const record = {
    schema: AI_SYSTEM_SCHEMA,
    recordId: input.recordId,
    systemId: input.systemId,
    name: input.name,
    version: input.version,
    createdAt: input.createdAt ?? new Date().toISOString(),
    deployment: input.deployment,
    roles: input.roles,
    intendedPurpose: input.intendedPurpose,
    classification: input.classification,
    model: input.model,
    dataGovernance: input.dataGovernance,
    humanOversight: input.humanOversight,
    instructionsForUse: input.instructionsForUse,
    testRefs: input.testRefs,
    unknowns: input.unknowns ?? [],
    ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
    signature: null,
  };
  return parseAiSystemRecord(record);
}

/** Sign an AI system record over RFC 8785 canonical JSON (everything except `signature`). */
export function signAiSystemRecord<T extends object>(
  record: T,
  privateKey: string | KeyObject,
  keyId: string,
): T & { signature: ReleaseSignature } {
  if (!isRecord(record)) throw new ReleaseInputError("AI system record must be an object");
  if (record.schema !== AI_SYSTEM_SCHEMA) {
    throw new ReleaseInputError(`AI system record schema must be ${AI_SYSTEM_SCHEMA}`);
  }
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return { ...record, signature: signPayload(payload, privateKey, keyId) };
}

/** Strict validation of an `evidence.gpai-model/1` record. Throws `ReleaseInputError`. */
export function parseGpaiModelRecord(data: unknown): GpaiModelRecord {
  const record = checkObject(data, "GPAI model record");
  checkFields(
    record,
    [
      "schema",
      "recordId",
      "createdAt",
      "model",
      "providerRole",
      "annexXiRefs",
      "annexXiiRefs",
      "copyrightPolicyRef",
      "trainingContentSummaryRef",
      "systemicRisk",
      "evaluationRefs",
      "unknowns",
      "signature",
    ],
    ["supersedes"],
    "GPAI model record",
  );
  if (record.schema !== GPAI_MODEL_SCHEMA) {
    throw new ReleaseInputError(`unsupported GPAI model record schema: ${String(record.schema)}`);
  }
  checkString(record.recordId, "GPAI model record.recordId");
  checkTimestamp(record.createdAt, "GPAI model record.createdAt");
  checkModelIdentity(record.model, "GPAI model record.model");

  const providerRole = checkObject(record.providerRole, "GPAI model record.providerRole");
  checkFields(providerRole, ["role", "identity"], [], "GPAI model record.providerRole");
  checkEnum(providerRole.role, GPAI_PROVIDER_ROLES, "GPAI model record.providerRole.role");
  checkString(providerRole.identity, "GPAI model record.providerRole.identity");

  checkRefArray(record.annexXiRefs, "GPAI model record.annexXiRefs");
  checkRefArray(record.annexXiiRefs, "GPAI model record.annexXiiRefs");
  checkRef(record.copyrightPolicyRef, "GPAI model record.copyrightPolicyRef");
  checkRef(record.trainingContentSummaryRef, "GPAI model record.trainingContentSummaryRef");

  const systemicRisk = checkObject(record.systemicRisk, "GPAI model record.systemicRisk");
  checkFields(
    systemicRisk,
    ["classification", "decidedAt", "decidedBy", "rationale"],
    ["thresholdBasis"],
    "GPAI model record.systemicRisk",
  );
  const riskClass = checkEnum(
    systemicRisk.classification,
    GPAI_SYSTEMIC_RISK_CLASSIFICATIONS,
    "GPAI model record.systemicRisk.classification",
  );
  checkTimestamp(systemicRisk.decidedAt, "GPAI model record.systemicRisk.decidedAt");
  checkString(systemicRisk.decidedBy, "GPAI model record.systemicRisk.decidedBy");
  checkString(systemicRisk.rationale, "GPAI model record.systemicRisk.rationale");
  if ("thresholdBasis" in systemicRisk) {
    checkEnum(
      systemicRisk.thresholdBasis,
      GPAI_SYSTEMIC_RISK_BASES,
      "GPAI model record.systemicRisk.thresholdBasis",
    );
  }
  if (riskClass === "SYSTEMIC_RISK") {
    if (
      systemicRisk.thresholdBasis !== "COMPUTE_GT_1E25_FLOP" &&
      systemicRisk.thresholdBasis !== "COMMISSION_DESIGNATION"
    ) {
      throw new ReleaseInputError(
        "GPAI model record.systemicRisk.thresholdBasis must be COMPUTE_GT_1E25_FLOP or COMMISSION_DESIGNATION for SYSTEMIC_RISK",
      );
    }
  }
  if (riskClass === "NOT_SYSTEMIC_RISK") {
    if (
      systemicRisk.thresholdBasis !== "BELOW_THRESHOLD" &&
      systemicRisk.thresholdBasis !== "OTHER"
    ) {
      throw new ReleaseInputError(
        "GPAI model record.systemicRisk.thresholdBasis must be BELOW_THRESHOLD or OTHER for NOT_SYSTEMIC_RISK",
      );
    }
  }

  checkRefArray(record.evaluationRefs, "GPAI model record.evaluationRefs");
  checkUnknowns(record.unknowns, "GPAI model record.unknowns");
  if ("supersedes" in record) checkDigest(record.supersedes, "GPAI model record.supersedes");
  checkSignature(record.signature, "GPAI model record.signature");
  return record as unknown as GpaiModelRecord;
}

/** Build and validate an unsigned `evidence.gpai-model/1` record. */
export function createGpaiModelRecord(input: GpaiModelRecordInput): GpaiModelRecord {
  if (!isRecord(input)) throw new ReleaseInputError("GPAI model record input must be an object");
  const record = {
    schema: GPAI_MODEL_SCHEMA,
    recordId: input.recordId,
    createdAt: input.createdAt ?? new Date().toISOString(),
    model: input.model,
    providerRole: input.providerRole,
    annexXiRefs: input.annexXiRefs,
    annexXiiRefs: input.annexXiiRefs,
    copyrightPolicyRef: input.copyrightPolicyRef,
    trainingContentSummaryRef: input.trainingContentSummaryRef,
    systemicRisk: input.systemicRisk,
    evaluationRefs: input.evaluationRefs,
    unknowns: input.unknowns ?? [],
    ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
    signature: null,
  };
  return parseGpaiModelRecord(record);
}

/** Sign a GPAI model record over RFC 8785 canonical JSON (everything except `signature`). */
export function signGpaiModelRecord<T extends object>(
  record: T,
  privateKey: string | KeyObject,
  keyId: string,
): T & { signature: ReleaseSignature } {
  if (!isRecord(record)) throw new ReleaseInputError("GPAI model record must be an object");
  if (record.schema !== GPAI_MODEL_SCHEMA) {
    throw new ReleaseInputError(`GPAI model record schema must be ${GPAI_MODEL_SCHEMA}`);
  }
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return { ...record, signature: signPayload(payload, privateKey, keyId) };
}

/** Invariant issues for an oversight event (kind/decision and interruption semantics). */
export function oversightEventIssues(event: Record<string, unknown>): AiClassificationIssue[] {
  const issues: AiClassificationIssue[] = [];
  const kind = event.kind;
  const decision = event.decision;
  if (kind === "block" && decision !== "BLOCK") {
    issues.push({ id: "oversight.kind_decision", message: "block event requires decision BLOCK" });
  }
  if (kind === "interrupt" && decision !== "INTERRUPT") {
    issues.push({
      id: "oversight.kind_decision",
      message: "interrupt event requires decision INTERRUPT",
    });
  }
  if (kind === "review" && decision !== "ALLOW" && decision !== "BLOCK" && decision !== "ESCALATE") {
    issues.push({
      id: "oversight.kind_decision",
      message: "review event requires decision ALLOW, BLOCK or ESCALATE",
    });
  }
  if (decision === "BLOCK" || decision === "INTERRUPT" || decision === "ESCALATE") {
    if (event.interruptedBeforeSideEffect !== true) {
      issues.push({
        id: "oversight.interruption",
        message: `${String(decision)} event must record interruptedBeforeSideEffect: true`,
      });
    }
    if (event.sideEffectObserved !== false) {
      issues.push({
        id: "oversight.interruption",
        message: `${String(decision)} event must record sideEffectObserved: false`,
      });
    }
  }
  if (decision === "ALLOW" && event.interruptedBeforeSideEffect !== false) {
    issues.push({
      id: "oversight.interruption",
      message: "ALLOW event must record interruptedBeforeSideEffect: false",
    });
  }
  return issues;
}

/** Strict validation of an `evidence.oversight-event/1` record. Throws `ReleaseInputError`. */
export function parseOversightEvent(data: unknown): OversightEventRecord {
  const record = checkObject(data, "oversight event");
  checkFields(
    record,
    [
      "schema",
      "eventId",
      "systemId",
      "deploymentId",
      "assignmentId",
      "operator",
      "kind",
      "decision",
      "occurredAt",
      "action",
      "interruptedBeforeSideEffect",
      "sideEffectObserved",
      "signature",
    ],
    ["decisionReceiptId", "note"],
    "oversight event",
  );
  if (record.schema !== OVERSIGHT_EVENT_SCHEMA) {
    throw new ReleaseInputError(`unsupported oversight event schema: ${String(record.schema)}`);
  }
  checkString(record.eventId, "oversight event.eventId");
  checkString(record.systemId, "oversight event.systemId");
  checkString(record.deploymentId, "oversight event.deploymentId");
  checkString(record.assignmentId, "oversight event.assignmentId");
  const operator = checkObject(record.operator, "oversight event.operator");
  checkFields(operator, ["operatorId", "operatorName", "role"], [], "oversight event.operator");
  checkString(operator.operatorId, "oversight event.operator.operatorId");
  checkString(operator.operatorName, "oversight event.operator.operatorName");
  checkString(operator.role, "oversight event.operator.role");
  checkEnum(record.kind, OVERSIGHT_EVENT_KINDS, "oversight event.kind");
  checkEnum(record.decision, OVERSIGHT_DECISIONS, "oversight event.decision");
  checkTimestamp(record.occurredAt, "oversight event.occurredAt");
  const action = checkObject(record.action, "oversight event.action");
  checkFields(action, ["actionId", "actionDigest"], ["description"], "oversight event.action");
  checkString(action.actionId, "oversight event.action.actionId");
  checkDigest(action.actionDigest, "oversight event.action.actionDigest");
  if ("description" in action) checkString(action.description, "oversight event.action.description");
  if (typeof record.interruptedBeforeSideEffect !== "boolean") {
    throw new ReleaseInputError("oversight event.interruptedBeforeSideEffect must be a boolean");
  }
  if (typeof record.sideEffectObserved !== "boolean") {
    throw new ReleaseInputError("oversight event.sideEffectObserved must be a boolean");
  }
  if ("decisionReceiptId" in record) {
    checkString(record.decisionReceiptId, "oversight event.decisionReceiptId");
  }
  if ("note" in record) checkString(record.note, "oversight event.note");
  const issues = oversightEventIssues(record);
  if (issues.length > 0) throw new ReleaseInputError(issues[0]!.message);
  checkSignature(record.signature, "oversight event.signature");
  return record as unknown as OversightEventRecord;
}

/**
 * Create and sign an oversight event for the operator named in the record's
 * oversight assignment. The event binds the action and records whether the
 * side effect was interrupted before it occurred.
 */
export function createOversightEvent(
  record: AiSystemRecord,
  input: OversightEventInput,
  privateKey: string | KeyObject,
  keyId: string,
): OversightEventRecord {
  const parsedRecord = parseAiSystemRecord(record);
  if (!isRecord(input)) throw new ReleaseInputError("oversight event input must be an object");
  const assignment = parsedRecord.humanOversight.assignment;
  const event = {
    schema: OVERSIGHT_EVENT_SCHEMA,
    eventId: input.eventId,
    systemId: parsedRecord.systemId,
    deploymentId: parsedRecord.deployment.deploymentId,
    assignmentId: assignment.assignmentId,
    operator: {
      operatorId: assignment.operatorId,
      operatorName: assignment.operatorName,
      role: assignment.role,
    },
    kind: input.kind,
    decision: input.decision,
    occurredAt: input.occurredAt,
    action: input.action,
    interruptedBeforeSideEffect: input.interruptedBeforeSideEffect,
    sideEffectObserved: input.sideEffectObserved,
    ...(input.decisionReceiptId !== undefined ? { decisionReceiptId: input.decisionReceiptId } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    signature: null,
  };
  const parsed = parseOversightEvent(event);
  if (timestampMs(parsed.occurredAt) < timestampMs(assignment.assignedAt)) {
    throw new ReleaseInputError("oversight event cannot precede the operator assignment");
  }
  return signOversightEvent(parsed, privateKey, keyId);
}

/** Sign an oversight event over RFC 8785 canonical JSON (everything except `signature`). */
export function signOversightEvent<T extends object>(
  record: T,
  privateKey: string | KeyObject,
  keyId: string,
): T & { signature: ReleaseSignature } {
  if (!isRecord(record)) throw new ReleaseInputError("oversight event must be an object");
  if (record.schema !== OVERSIGHT_EVENT_SCHEMA) {
    throw new ReleaseInputError(`oversight event schema must be ${OVERSIGHT_EVENT_SCHEMA}`);
  }
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return { ...record, signature: signPayload(payload, privateKey, keyId) };
}

/**
 * Append a signed oversight event to the record's `eventLinks` and re-sign the
 * record. The event must bind the same system, deployment, assignment and
 * named operator.
 */
export function linkOversightEvent(
  record: AiSystemRecord,
  event: OversightEventRecord,
  privateKey: string | KeyObject,
  keyId: string,
): AiSystemRecord {
  const parsedRecord = parseAiSystemRecord(record);
  const parsedEvent = parseOversightEvent(event);
  const assignment = parsedRecord.humanOversight.assignment;
  if (parsedEvent.systemId !== parsedRecord.systemId) {
    throw new ReleaseInputError("oversight event systemId does not match the AI system record");
  }
  if (parsedEvent.deploymentId !== parsedRecord.deployment.deploymentId) {
    throw new ReleaseInputError("oversight event deploymentId does not match the AI system record");
  }
  if (parsedEvent.assignmentId !== assignment.assignmentId) {
    throw new ReleaseInputError("oversight event assignmentId does not match the oversight assignment");
  }
  if (
    parsedEvent.operator.operatorId !== assignment.operatorId ||
    parsedEvent.operator.operatorName !== assignment.operatorName ||
    parsedEvent.operator.role !== assignment.role
  ) {
    throw new ReleaseInputError("oversight event operator does not match the assigned operator");
  }
  if (parsedRecord.humanOversight.eventLinks.some((link) => link.eventId === parsedEvent.eventId)) {
    throw new ReleaseInputError(`oversight event already linked: ${parsedEvent.eventId}`);
  }
  const link: AiOversightEventLink = {
    eventId: parsedEvent.eventId,
    eventDigest: oversightEventDigest(parsedEvent),
    kind: parsedEvent.kind,
    decision: parsedEvent.decision,
    occurredAt: parsedEvent.occurredAt,
    interruptedBeforeSideEffect: parsedEvent.interruptedBeforeSideEffect,
  };
  const unsigned = {
    ...parsedRecord,
    humanOversight: {
      assignment,
      eventLinks: [...parsedRecord.humanOversight.eventLinks, link],
    },
    signature: null,
  };
  const parsed = parseAiSystemRecord(unsigned);
  return signAiSystemRecord(parsed, privateKey, keyId);
}

/**
 * Create a signed oversight event for the assigned operator and link it into
 * the AI system record (which is re-signed with `recordKey`).
 */
export function recordOversightEvent(
  record: AiSystemRecord,
  input: OversightEventInput,
  operatorKey: string | KeyObject,
  operatorKeyId: string,
  recordKey: string | KeyObject,
  recordKeyId: string,
): { event: OversightEventRecord; record: AiSystemRecord } {
  const event = createOversightEvent(record, input, operatorKey, operatorKeyId);
  const updated = linkOversightEvent(record, event, recordKey, recordKeyId);
  return { event, record: updated };
}

/** Invariant issues for an AI change record (new version and actual change). */
export function aiChangeIssues(change: Record<string, unknown>): AiClassificationIssue[] {
  const issues: AiClassificationIssue[] = [];
  const previous = isRecord(change.previous) ? change.previous : null;
  const next = isRecord(change.next) ? change.next : null;
  if (!previous || !next) return issues;
  if (next.recordVersion === previous.recordVersion) {
    issues.push({
      id: "change.version",
      message: "a change requires a new record version; prior evidence cannot be reused",
    });
  }
  if (change.kind === "model") {
    const prevModel = isRecord(previous.model) ? previous.model : {};
    const nextModel = isRecord(next.model) ? next.model : {};
    const same =
      prevModel.modelId === nextModel.modelId &&
      prevModel.version === nextModel.version &&
      (prevModel.digest ?? null) === (nextModel.digest ?? null);
    if (same) {
      issues.push({
        id: "change.effect",
        message: "model change does not change the model identity, version or digest",
      });
    }
  }
  if (change.kind === "data" && next.dataDigest === previous.dataDigest) {
    issues.push({
      id: "change.effect",
      message: "data change does not change the data governance digest",
    });
  }
  return issues;
}

/** Strict validation of an `evidence.ai-change/1` record. Throws `ReleaseInputError`. */
export function parseAiChangeRecord(data: unknown): AiChangeRecord {
  const record = checkObject(data, "AI change record");
  checkFields(
    record,
    [
      "schema",
      "changeId",
      "systemId",
      "deploymentId",
      "kind",
      "changedAt",
      "changedBy",
      "reason",
      "previous",
      "next",
      "signature",
    ],
    [],
    "AI change record",
  );
  if (record.schema !== AI_CHANGE_SCHEMA) {
    throw new ReleaseInputError(`unsupported AI change record schema: ${String(record.schema)}`);
  }
  checkString(record.changeId, "AI change record.changeId");
  checkString(record.systemId, "AI change record.systemId");
  checkString(record.deploymentId, "AI change record.deploymentId");
  checkEnum(record.kind, AI_CHANGE_KINDS, "AI change record.kind");
  checkTimestamp(record.changedAt, "AI change record.changedAt");
  checkString(record.changedBy, "AI change record.changedBy");
  checkString(record.reason, "AI change record.reason");
  const previous = checkObject(record.previous, "AI change record.previous");
  checkFields(
    previous,
    ["recordDigest", "recordVersion", "model", "dataDigest"],
    [],
    "AI change record.previous",
  );
  checkDigest(previous.recordDigest, "AI change record.previous.recordDigest");
  checkString(previous.recordVersion, "AI change record.previous.recordVersion");
  checkModelIdentity(previous.model, "AI change record.previous.model");
  checkDigest(previous.dataDigest, "AI change record.previous.dataDigest");
  const next = checkObject(record.next, "AI change record.next");
  checkFields(
    next,
    ["recordVersion", "model", "dataDigest"],
    ["recordDigest"],
    "AI change record.next",
  );
  checkString(next.recordVersion, "AI change record.next.recordVersion");
  checkModelIdentity(next.model, "AI change record.next.model");
  checkDigest(next.dataDigest, "AI change record.next.dataDigest");
  if ("recordDigest" in next) checkDigest(next.recordDigest, "AI change record.next.recordDigest");
  const issues = aiChangeIssues(record);
  if (issues.length > 0) throw new ReleaseInputError(issues[0]!.message);
  checkSignature(record.signature, "AI change record.signature");
  return record as unknown as AiChangeRecord;
}

/**
 * Create and sign an `evidence.ai-change/1` record binding a prior AI system
 * record to its next version. A model change must change the model identity,
 * version or digest; a data change must change the data governance digest; any
 * change requires a new record version.
 */
export function createAiChangeRecord(
  priorRecord: AiSystemRecord,
  input: AiChangeRecordInput,
  privateKey: string | KeyObject,
  keyId: string,
): AiChangeRecord {
  const prior = parseAiSystemRecord(priorRecord);
  if (!isRecord(input)) throw new ReleaseInputError("AI change record input must be an object");
  const change = {
    schema: AI_CHANGE_SCHEMA,
    changeId: input.changeId,
    systemId: prior.systemId,
    deploymentId: prior.deployment.deploymentId,
    kind: input.kind,
    changedAt: input.changedAt,
    changedBy: input.changedBy,
    reason: input.reason,
    previous: {
      recordDigest: aiSystemRecordDigest(prior),
      recordVersion: prior.version,
      model: prior.model,
      dataDigest: prior.dataGovernance.digest,
    },
    next: input.next,
    signature: null,
  };
  const parsed = parseAiChangeRecord(change);
  return signAiChangeRecord(parsed, privateKey, keyId);
}

/** Sign an AI change record over RFC 8785 canonical JSON (everything except `signature`). */
export function signAiChangeRecord<T extends object>(
  record: T,
  privateKey: string | KeyObject,
  keyId: string,
): T & { signature: ReleaseSignature } {
  if (!isRecord(record)) throw new ReleaseInputError("AI change record must be an object");
  if (record.schema !== AI_CHANGE_SCHEMA) {
    throw new ReleaseInputError(`AI change record schema must be ${AI_CHANGE_SCHEMA}`);
  }
  const { signature: _signature, ...payload } = record as Record<string, unknown>;
  return { ...record, signature: signPayload(payload, privateKey, keyId) };
}

/**
 * Build and sign the new AI system record for a change. The new record must
 * carry its own version, model, data governance digest, instructions-for-use
 * and test references; prior evidence (test refs, instructions, oversight
 * event links) is not inherited. The new record declares `supersedes` with
 * the prior record digest so the prior record's authorization is broken.
 */
export function supersedeAiSystemRecord(
  priorRecord: AiSystemRecord,
  change: AiChangeRecord,
  updates: AiSystemSupersessionUpdates,
  privateKey: string | KeyObject,
  keyId: string,
): AiSystemRecord {
  const prior = parseAiSystemRecord(priorRecord);
  const parsedChange = parseAiChangeRecord(change);
  const priorDigest = aiSystemRecordDigest(prior);
  if (parsedChange.previous.recordDigest !== priorDigest) {
    throw new ReleaseInputError("AI change record does not bind the prior AI system record digest");
  }
  if (parsedChange.systemId !== prior.systemId) {
    throw new ReleaseInputError("AI change record systemId does not match the prior record");
  }
  if (parsedChange.deploymentId !== prior.deployment.deploymentId) {
    throw new ReleaseInputError("AI change record deploymentId does not match the prior record");
  }
  if (!isRecord(updates)) throw new ReleaseInputError("supersession updates must be an object");
  if (updates.recordId === prior.recordId) {
    throw new ReleaseInputError("a superseding record requires a new recordId");
  }
  if (updates.version !== parsedChange.next.recordVersion) {
    throw new ReleaseInputError("superseding record version must equal the change next.recordVersion");
  }
  const model = checkModelIdentity(updates.model, "supersession updates.model");
  if (
    model.modelId !== parsedChange.next.model.modelId ||
    model.version !== parsedChange.next.model.version ||
    (model.digest ?? null) !== (parsedChange.next.model.digest ?? null)
  ) {
    throw new ReleaseInputError("superseding record model must equal the change next.model");
  }
  const dataGovernance = checkObject(updates.dataGovernance, "supersession updates.dataGovernance");
  if (dataGovernance.digest !== parsedChange.next.dataDigest) {
    throw new ReleaseInputError("superseding record data governance digest must equal the change next.dataDigest");
  }
  const humanOversight: AiHumanOversight = updates.humanOversight ?? {
    assignment: prior.humanOversight.assignment,
    eventLinks: [],
  };
  const unsigned = {
    schema: AI_SYSTEM_SCHEMA,
    recordId: updates.recordId,
    systemId: prior.systemId,
    name: prior.name,
    version: updates.version,
    createdAt: updates.createdAt,
    deployment: prior.deployment,
    roles: prior.roles,
    intendedPurpose: prior.intendedPurpose,
    classification: prior.classification,
    model,
    dataGovernance,
    humanOversight,
    instructionsForUse: updates.instructionsForUse,
    testRefs: updates.testRefs,
    unknowns: updates.unknowns ?? [],
    supersedes: priorDigest,
    signature: null,
  };
  const parsed = parseAiSystemRecord(unsigned);
  if (
    parsedChange.next.recordDigest !== undefined &&
    parsedChange.next.recordDigest !== aiSystemRecordDigest(parsed)
  ) {
    throw new ReleaseInputError("AI change record next.recordDigest does not match the superseding record");
  }
  return signAiSystemRecord(parsed, privateKey, keyId);
}

/** Strict validation of an `evidence.ai-governance-pack/1` container. */
export function parseAiGovernancePack(data: unknown): AiGovernancePack {
  const pack = checkObject(data, "AI governance pack");
  checkFields(
    pack,
    ["schema", "packId", "createdAt", "deployment", "aiSystem"],
    ["gpaiModel", "oversightEvents", "changes"],
    "AI governance pack",
  );
  if (pack.schema !== AI_GOVERNANCE_PACK_SCHEMA) {
    throw new ReleaseInputError(`unsupported AI governance pack schema: ${String(pack.schema)}`);
  }
  checkString(pack.packId, "AI governance pack.packId");
  checkTimestamp(pack.createdAt, "AI governance pack.createdAt");
  const deployment = checkObject(pack.deployment, "AI governance pack.deployment");
  checkFields(deployment, ["deploymentId", "profile"], [], "AI governance pack.deployment");
  checkString(deployment.deploymentId, "AI governance pack.deployment.deploymentId");
  checkEnum(deployment.profile, AI_DEPLOYMENT_PROFILES, "AI governance pack.deployment.profile");
  const aiSystem = parseAiSystemRecord(pack.aiSystem);
  if (aiSystem.deployment.deploymentId !== deployment.deploymentId) {
    throw new ReleaseInputError(
      "AI system record deploymentId does not match the pack deployment; records cannot be reused across deployments",
    );
  }
  if (aiSystem.deployment.profile !== deployment.profile) {
    throw new ReleaseInputError(
      "AI system record profile does not match the pack deployment profile; profiles cannot cross-inherit",
    );
  }
  if ("gpaiModel" in pack) parseGpaiModelRecord(pack.gpaiModel);
  if ("oversightEvents" in pack) {
    if (!Array.isArray(pack.oversightEvents)) {
      throw new ReleaseInputError("AI governance pack.oversightEvents must be an array");
    }
    pack.oversightEvents.forEach((event) => parseOversightEvent(event));
  }
  if ("changes" in pack) {
    if (!Array.isArray(pack.changes)) {
      throw new ReleaseInputError("AI governance pack.changes must be an array");
    }
    pack.changes.forEach((change) => parseAiChangeRecord(change));
  }
  return pack as unknown as AiGovernancePack;
}

/** Build and validate an `evidence.ai-governance-pack/1` container. */
export function createAiGovernancePack(input: AiGovernancePackInput): AiGovernancePack {
  if (!isRecord(input)) throw new ReleaseInputError("AI governance pack input must be an object");
  const pack = {
    schema: AI_GOVERNANCE_PACK_SCHEMA,
    packId: input.packId,
    createdAt: input.createdAt ?? new Date().toISOString(),
    deployment: input.deployment,
    aiSystem: input.aiSystem,
    ...(input.gpaiModel !== undefined ? { gpaiModel: input.gpaiModel } : {}),
    ...(input.oversightEvents !== undefined ? { oversightEvents: input.oversightEvents } : {}),
    ...(input.changes !== undefined ? { changes: input.changes } : {}),
  };
  return parseAiGovernancePack(pack);
}
