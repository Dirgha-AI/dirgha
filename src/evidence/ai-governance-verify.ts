/**
 * Offline verifier for Trace-Safety G9 AI system, GPAI model and deployment
 * governance packs.
 *
 * `verified` and `complete` are separate:
 * - `verified` is true when every integrity check passes: record schemas,
 *   Ed25519 signatures under trusted keys valid at the verification time (or
 *   at signing time when a historical resolver is supplied), per-deployment
 *   classification consistency and non-cross-inheriting obligation sets,
 *   deployment/profile binding, GPAI model binding, oversight event binding
 *   and interruption invariants, change binding (a superseded prior record is
 *   not authorized) and record timestamps not in the future beyond the skew
 *   allowance.
 * - `complete` is true only when `verified` is true, every required field is
 *   present, at least one linked oversight event verified, the GPAI model
 *   record is present for a `gpai-only` profile, the systemic-risk
 *   classification is not `UNKNOWN`, and no explicit unknowns remain.
 *
 * `legal_conformance` is always `NOT_ASSESSED` and `trustedTime` is always
 * `false`. Verification is offline and makes no network calls.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { parseTimestampMicros } from "../receipts/trust-store.js";
import {
  AI_ACT_APPLICABILITY_DATES,
  AI_CHANGE_KINDS,
  AI_CHANGE_SCHEMA,
  AI_CLASSIFICATION_DECISIONS,
  AI_DEPLOYMENT_PROFILES,
  AI_EXEMPTION_BASES,
  AI_GOVERNANCE_PACK_SCHEMA,
  AI_GOVERNANCE_VERIFICATION_SCHEMA,
  AI_SYSTEM_ROLES,
  AI_SYSTEM_SCHEMA,
  GPAI_MODEL_SCHEMA,
  GPAI_PROVIDER_ROLES,
  GPAI_SYSTEMIC_RISK_BASES,
  GPAI_SYSTEMIC_RISK_CLASSIFICATIONS,
  OVERSIGHT_DECISIONS,
  OVERSIGHT_EVENT_KINDS,
  OVERSIGHT_EVENT_SCHEMA,
  aiActApplicability,
  aiChangeIssues,
  aiClassificationIssues,
  oversightEventIssues,
  type AiActApplicability,
  type AiDeploymentProfile,
  type AiUnknown,
} from "./ai-governance.js";
import { canonicalizeJcs, sha256Hex } from "./canonical.js";
import {
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  isRecord,
  isSafeReleasePath,
  parseReleaseTrustStore,
  releaseKeyValidityError,
  type ReleaseTrustKey,
  type ReleaseTrustStore,
} from "./release-dossier.js";
import { escapeReleaseReportText } from "./release-verify.js";
import {
  CheckCollector,
  decodeBase64UrlSignature,
  resolveVerificationNow,
  timestampMs,
  type EvidenceCheck,
} from "./verify-common.js";

export interface AiGovernanceVerifyOptions {
  /** Verification clock (RFC 3339 string or Date); defaults to the system clock. */
  now?: string | Date;
  /** Maximum allowed future skew for record timestamps in milliseconds (default 120000). */
  maxFutureSkewMs?: number;
  /**
   * Optional historical key-validity resolver. When supplied, each signing
   * key is checked against the signature's signing time (AI system
   * `createdAt`, GPAI model `createdAt`, oversight event `occurredAt`, change
   * `changedAt`) instead of the verification clock.
   */
  keyValidityAt?: (key: ReleaseTrustKey, signedAt: string) => string | null;
}

export interface AiGovernanceVerificationReport {
  schema: typeof AI_GOVERNANCE_VERIFICATION_SCHEMA;
  packId: string | null;
  deployment: { deploymentId: string | null; profile: string | null };
  verified: boolean;
  complete: boolean;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  trustedTime: false;
  checkedAt: string;
  classification: {
    decision: string | null;
    profile: string | null;
    applicabilityDate: string | null;
    obligations: string[];
    inForce: string[];
    notYetInForce: string[];
  };
  missingFields: string[];
  unknowns: AiUnknown[];
  oversight: {
    assignmentId: string | null;
    operatorId: string | null;
    operatorName: string | null;
    role: string | null;
    linkedEvents: number;
    verifiedEvents: number;
  };
  changeBinding: {
    supersedes: string | null;
    changes: number;
    authorizationBroken: boolean;
  };
  checks: EvidenceCheck[];
  errors: string[];
  warnings: string[];
  limitations: string[];
}

const LIMITATIONS = [
  "Offline verification checks record integrity, per-deployment classification consistency and completeness only; it does not establish legal conformance, certification, factual truth or that a classification is legally correct.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time.",
  "A valid signature proves integrity and key possession, not that the signer was authorized for the role or that the referenced documents and tests are accurate.",
  "Document and test references are digest-bound pointers; the verifier does not fetch or attest the referenced content.",
  "Change binding is enforced against change records supplied in the pack; an offline verifier cannot detect an unrecorded external model or data change.",
  "Applicability dates follow Regulation (EU) 2024/1689 as amended by Regulation (EU) 2026/1744; whether an obligation applies to a specific deployment remains the accountable owner's legal assessment.",
] as const;

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type MissingFn = (path: string) => void;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && parseTimestampMicros(value) !== null;
}

function reqString(
  obj: Record<string, unknown> | null,
  key: string,
  path: string,
  missing: MissingFn,
): string | null {
  if (!obj || !(key in obj) || obj[key] === undefined || obj[key] === null) {
    missing(path);
    return null;
  }
  if (!isNonEmptyString(obj[key])) {
    missing(path);
    return null;
  }
  return obj[key] as string;
}

function reqTimestamp(
  obj: Record<string, unknown> | null,
  key: string,
  path: string,
  missing: MissingFn,
): string | null {
  if (!obj || !(key in obj) || obj[key] === undefined || obj[key] === null) {
    missing(path);
    return null;
  }
  if (!isTimestamp(obj[key])) {
    missing(path);
    return null;
  }
  return obj[key] as string;
}

function reqDigest(
  obj: Record<string, unknown> | null,
  key: string,
  path: string,
  missing: MissingFn,
): string | null {
  if (!obj || !(key in obj) || obj[key] === undefined || obj[key] === null) {
    missing(path);
    return null;
  }
  if (!isSha256(obj[key])) {
    missing(path);
    return null;
  }
  return obj[key] as string;
}

function reqEnum<T extends string>(
  obj: Record<string, unknown> | null,
  key: string,
  allowed: readonly T[],
  path: string,
  missing: MissingFn,
): T | null {
  if (!obj || !(key in obj) || obj[key] === undefined || obj[key] === null) {
    missing(path);
    return null;
  }
  if (typeof obj[key] !== "string" || !(allowed as readonly string[]).includes(obj[key] as string)) {
    missing(path);
    return null;
  }
  return obj[key] as T;
}

function checkRefFields(value: unknown, path: string, missing: MissingFn): void {
  if (!isRecord(value)) {
    missing(path);
    return;
  }
  reqString(value, "id", `${path}.id`, missing);
  const ref = reqString(value, "ref", `${path}.ref`, missing);
  if (ref !== null && !isSafeReleasePath(ref)) missing(`${path}.ref`);
  reqDigest(value, "digest", `${path}.digest`, missing);
  if ("version" in value && value.version !== undefined && !isNonEmptyString(value.version)) {
    missing(`${path}.version`);
  }
  if ("mediaType" in value && value.mediaType !== undefined && !isNonEmptyString(value.mediaType)) {
    missing(`${path}.mediaType`);
  }
  if (
    "description" in value &&
    value.description !== undefined &&
    !isNonEmptyString(value.description)
  ) {
    missing(`${path}.description`);
  }
}

function checkRefArrayFields(
  value: unknown,
  path: string,
  missing: MissingFn,
  checks: CheckCollector,
  requireNonEmpty: boolean,
): void {
  if (!Array.isArray(value)) {
    missing(path);
    return;
  }
  if (requireNonEmpty && value.length === 0) {
    missing(path);
    return;
  }
  const ids = new Set<string>();
  value.forEach((item, index) => {
    checkRefFields(item, `${path}[${index}]`, missing);
    if (isRecord(item) && isNonEmptyString(item.id)) {
      if (ids.has(item.id)) {
        checks.fail(`refs.${path}.duplicate`, `duplicate ref id ${item.id} in ${path}`, "integrity");
      }
      ids.add(item.id);
    }
  });
}

interface ModelFields {
  modelId: string | null;
  version: string | null;
  digest: string | null;
}

function checkModelFields(value: unknown, path: string, missing: MissingFn): ModelFields {
  if (!isRecord(value)) {
    missing(path);
    return { modelId: null, version: null, digest: null };
  }
  const modelId = reqString(value, "modelId", `${path}.modelId`, missing);
  const version = reqString(value, "version", `${path}.version`, missing);
  let digest: string | null = null;
  if ("digest" in value && value.digest !== undefined) {
    if (isSha256(value.digest)) digest = value.digest;
    else missing(`${path}.digest`);
  }
  if ("provider" in value && value.provider !== undefined && !isNonEmptyString(value.provider)) {
    missing(`${path}.provider`);
  }
  return { modelId, version, digest };
}

function sameModel(a: unknown, b: unknown): boolean {
  if (!isRecord(a) || !isRecord(b)) return false;
  return (
    a.modelId === b.modelId &&
    a.version === b.version &&
    (a.digest ?? null) === (b.digest ?? null)
  );
}

function collectUnknowns(
  value: unknown,
  path: string,
  missing: MissingFn,
  out: AiUnknown[],
): void {
  if (!Array.isArray(value)) {
    missing(path);
    return;
  }
  value.forEach((item, index) => {
    const loc = `${path}[${index}]`;
    if (!isRecord(item)) {
      missing(loc);
      return;
    }
    const field = reqString(item, "field", `${loc}.field`, missing);
    const reason = reqString(item, "reason", `${loc}.reason`, missing);
    if ("owner" in item && item.owner !== undefined && !isNonEmptyString(item.owner)) {
      missing(`${loc}.owner`);
    }
    if ("dueAt" in item && item.dueAt !== undefined && !isTimestamp(item.dueAt)) {
      missing(`${loc}.dueAt`);
    }
    if (field !== null && reason !== null) {
      out.push({
        field,
        reason,
        ...(isNonEmptyString(item.owner) ? { owner: item.owner } : {}),
        ...(isTimestamp(item.dueAt) ? { dueAt: item.dueAt } : {}),
      });
    }
  });
}

function recordDigest(record: Record<string, unknown>): string | null {
  try {
    const { signature: _signature, ...payload } = record;
    return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
  } catch {
    return null;
  }
}

function verifyRecordSignature(
  label: string,
  record: Record<string, unknown>,
  signedAt: string | null,
  trustStore: ReleaseTrustStore,
  nowMicros: number,
  options: AiGovernanceVerifyOptions,
  checks: CheckCollector,
): boolean {
  const signature = record.signature;
  if (!isRecord(signature)) {
    checks.fail(`signature.${label}`, "record is unsigned or signature is malformed");
    return false;
  }
  if (
    signature.alg !== "Ed25519" ||
    !isNonEmptyString(signature.kid) ||
    !isNonEmptyString(signature.value)
  ) {
    checks.fail(`signature.${label}`, "signature must be { alg: Ed25519, kid, value }");
    return false;
  }
  const key = trustStore.keys.find((entry) => entry.keyId === signature.kid);
  if (!key) {
    checks.fail(`trust.key.${label}`, `unknown key: ${signature.kid}`);
    checks.fail(`signature.${label}`, `cannot verify signature: unknown key ${signature.kid}`);
    return false;
  }
  const historical = options.keyValidityAt !== undefined && signedAt !== null && isTimestamp(signedAt);
  const keyError = historical
    ? options.keyValidityAt!(key, signedAt!)
    : releaseKeyValidityError(key, nowMicros);
  if (keyError) {
    checks.fail(`trust.key.${label}`, `${keyError}: ${key.keyId}`);
  } else {
    checks.pass(
      `trust.key.${label}`,
      historical
        ? `key ${key.keyId} is valid at signing time ${signedAt}`
        : `key ${key.keyId} is active and valid at the verification time`,
    );
  }
  const sigBytes = decodeBase64UrlSignature(signature.value);
  if (sigBytes === null) {
    checks.fail(`signature.${label}`, "signature encoding invalid");
    return false;
  }
  const { signature: _signature, ...payload } = record;
  let ok = false;
  try {
    ok = cryptoVerify(
      null,
      Buffer.from(canonicalizeJcs(payload), "utf8"),
      createPublicKey(key.publicKeyPem),
      sigBytes,
    );
  } catch {
    ok = false;
  }
  checks.add(
    `signature.${label}`,
    "integrity",
    ok,
    ok ? `Ed25519 signature verified with key ${key.keyId}` : "signature verification failed",
  );
  return ok;
}

/**
 * Verify an `evidence.ai-governance-pack/1` pack offline.
 *
 * Throws `ReleaseInputError` for malformed/unsupported pack, trust store or
 * verification-time input (CLI exit 2). Every verification or completeness
 * failure is reported in the returned report (CLI exit 1).
 */
export function verifyAiGovernancePack(
  packInput: unknown,
  trustStoreInput: unknown,
  optionsInput: AiGovernanceVerifyOptions = {},
): AiGovernanceVerificationReport {
  const trustStore = parseReleaseTrustStore(trustStoreInput);
  if (!isRecord(packInput)) throw new ReleaseInputError("AI governance pack must be an object");
  if (packInput.schema !== AI_GOVERNANCE_PACK_SCHEMA) {
    throw new ReleaseInputError(
      `unsupported AI governance pack schema: ${String(packInput.schema)}`,
    );
  }
  if (!isRecord(optionsInput)) throw new ReleaseInputError("verify options must be an object");
  const options: AiGovernanceVerifyOptions = optionsInput;
  if (options.keyValidityAt !== undefined && typeof options.keyValidityAt !== "function") {
    throw new ReleaseInputError("keyValidityAt must be a function");
  }
  const nowMs = resolveVerificationNow(options.now);
  const nowMicros = nowMs * 1000;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  const checkedAt = new Date(nowMs).toISOString();
  const checks = new CheckCollector();
  const missingFields: string[] = [];
  const missing: MissingFn = (path) => {
    if (!missingFields.includes(path)) missingFields.push(path);
  };
  const unknowns: AiUnknown[] = [];
  const futureTimes: string[] = [];
  const noteTime = (label: string, value: string | null): void => {
    if (value !== null && timestampMs(value) > nowMs + maxFutureSkewMs) futureTimes.push(label);
  };

  checks.warn(
    "time.trusted",
    "verification time is caller-supplied or the local system clock; not independently trusted time",
  );

  const packId = isNonEmptyString(packInput.packId) ? packInput.packId : null;
  if (packId === null) missing("packId");
  const packCreatedAt = isTimestamp(packInput.createdAt) ? packInput.createdAt : null;
  if (packCreatedAt === null) missing("createdAt");
  else noteTime("pack.createdAt", packCreatedAt);

  const deploymentRaw = isRecord(packInput.deployment) ? packInput.deployment : null;
  const packDeploymentId = reqString(
    deploymentRaw,
    "deploymentId",
    "deployment.deploymentId",
    missing,
  );
  const packProfile = reqEnum(
    deploymentRaw,
    "profile",
    AI_DEPLOYMENT_PROFILES,
    "deployment.profile",
    missing,
  );

  // --- AI system record ---------------------------------------------------
  const aiSystemRaw = packInput.aiSystem;
  let aiSystem: Record<string, unknown> | null = null;
  let aiSystemDigest: string | null = null;
  let recordDeploymentId: string | null = null;
  let recordProfile: AiDeploymentProfile | null = null;
  let modelInfo: ModelFields = { modelId: null, version: null, digest: null };
  let dataDigest: string | null = null;
  let assignmentId: string | null = null;
  let operatorId: string | null = null;
  let operatorName: string | null = null;
  let operatorRole: string | null = null;
  let assignedAt: string | null = null;
  let eventLinks: Array<Record<string, unknown>> = [];
  let supersedes: string | null = null;
  let classDecision: string | null = null;
  let classProfile: string | null = null;
  let classApplicabilityDate: string | null = null;
  let classObligations: string[] = [];
  let applicability: AiActApplicability | null = null;

  if (!isRecord(aiSystemRaw)) {
    missing("aiSystem");
    checks.fail("ai_system.present", "aiSystem record is missing or not an object", "integrity");
  } else {
    aiSystem = aiSystemRaw;
    checks.pass("ai_system.present", "aiSystem record present");
    if (aiSystem.schema !== AI_SYSTEM_SCHEMA) {
      checks.fail("ai_system.schema", `aiSystem schema must be ${AI_SYSTEM_SCHEMA}`, "integrity");
    } else {
      checks.pass("ai_system.schema", `aiSystem schema ${AI_SYSTEM_SCHEMA}`);
    }
    const createdAt = reqTimestamp(aiSystem, "createdAt", "aiSystem.createdAt", missing);
    noteTime("aiSystem.createdAt", createdAt);
    verifyRecordSignature(
      "ai_system",
      aiSystem,
      createdAt,
      trustStore,
      nowMicros,
      options,
      checks,
    );
    aiSystemDigest = recordDigest(aiSystem);

    reqString(aiSystem, "recordId", "aiSystem.recordId", missing);
    reqString(aiSystem, "systemId", "aiSystem.systemId", missing);
    reqString(aiSystem, "name", "aiSystem.name", missing);
    reqString(aiSystem, "version", "aiSystem.version", missing);

    const recordDeployment = isRecord(aiSystem.deployment) ? aiSystem.deployment : null;
    recordDeploymentId = reqString(
      recordDeployment,
      "deploymentId",
      "aiSystem.deployment.deploymentId",
      missing,
    );
    recordProfile = reqEnum(
      recordDeployment,
      "profile",
      AI_DEPLOYMENT_PROFILES,
      "aiSystem.deployment.profile",
      missing,
    );
    if (
      recordDeployment &&
      "environment" in recordDeployment &&
      recordDeployment.environment !== undefined &&
      !isNonEmptyString(recordDeployment.environment)
    ) {
      missing("aiSystem.deployment.environment");
    }

    // deployment binding: a record classified for one deployment/profile cannot be reused
    if (
      recordDeploymentId !== null &&
      packDeploymentId !== null &&
      recordDeploymentId !== packDeploymentId
    ) {
      checks.fail(
        "deployment.binding",
        `AI system record deployment ${recordDeploymentId} cannot be reused for deployment ${packDeploymentId}`,
        "integrity",
      );
    } else if (recordDeploymentId !== null && packDeploymentId !== null) {
      checks.pass("deployment.binding", `record bound to deployment ${recordDeploymentId}`);
    }
    if (recordProfile !== null && packProfile !== null && recordProfile !== packProfile) {
      checks.fail(
        "deployment.profile",
        `AI system record profile ${recordProfile} cannot be reused for profile ${packProfile}`,
        "integrity",
      );
    } else if (recordProfile !== null && packProfile !== null) {
      checks.pass("deployment.profile", `record bound to profile ${recordProfile}`);
    }

    // roles
    const rolesRaw = aiSystem.roles;
    if (!isRecord(rolesRaw)) {
      missing("aiSystem.roles");
    } else {
      const role = reqEnum(rolesRaw, "role", AI_SYSTEM_ROLES, "aiSystem.roles.role", missing);
      if (role === "provider" || role === "both") {
        reqString(rolesRaw, "providerIdentity", "aiSystem.roles.providerIdentity", missing);
      }
      if (role === "deployer" || role === "both") {
        reqString(rolesRaw, "deployerIdentity", "aiSystem.roles.deployerIdentity", missing);
      }
      if (
        "providerIdentity" in rolesRaw &&
        rolesRaw.providerIdentity !== undefined &&
        !isNonEmptyString(rolesRaw.providerIdentity)
      ) {
        missing("aiSystem.roles.providerIdentity");
      }
      if (
        "deployerIdentity" in rolesRaw &&
        rolesRaw.deployerIdentity !== undefined &&
        !isNonEmptyString(rolesRaw.deployerIdentity)
      ) {
        missing("aiSystem.roles.deployerIdentity");
      }
      if (role !== null) checks.pass("roles.role", `provider/deployer role: ${role}`);
    }

    // intended purpose
    const purposeRaw = aiSystem.intendedPurpose;
    if (!isRecord(purposeRaw)) {
      missing("aiSystem.intendedPurpose");
    } else {
      reqString(purposeRaw, "summary", "aiSystem.intendedPurpose.summary", missing);
      if (!Array.isArray(purposeRaw.useCases) || purposeRaw.useCases.length === 0) {
        missing("aiSystem.intendedPurpose.useCases");
      } else {
        purposeRaw.useCases.forEach((entry, index) => {
          if (!isNonEmptyString(entry)) missing(`aiSystem.intendedPurpose.useCases[${index}]`);
        });
      }
      for (const key of ["outOfScopeUses", "targetUsers"] as const) {
        if (key in purposeRaw && purposeRaw[key] !== undefined) {
          if (!Array.isArray(purposeRaw[key])) {
            missing(`aiSystem.intendedPurpose.${key}`);
          } else {
            (purposeRaw[key] as unknown[]).forEach((entry, index) => {
              if (!isNonEmptyString(entry)) missing(`aiSystem.intendedPurpose.${key}[${index}]`);
            });
          }
        }
      }
    }

    // classification
    const classificationRaw = aiSystem.classification;
    if (!isRecord(classificationRaw)) {
      missing("aiSystem.classification");
      checks.fail(
        "classification.present",
        "classification is missing or not an object",
        "completeness",
      );
    } else {
      const classification = classificationRaw;
      const decision = reqEnum(
        classification,
        "decision",
        AI_CLASSIFICATION_DECISIONS,
        "aiSystem.classification.decision",
        missing,
      );
      classDecision = decision;
      const profile = reqEnum(
        classification,
        "profile",
        AI_DEPLOYMENT_PROFILES,
        "aiSystem.classification.profile",
        missing,
      );
      classProfile = profile;
      reqString(classification, "deploymentId", "aiSystem.classification.deploymentId", missing);
      reqString(classification, "basis", "aiSystem.classification.basis", missing);
      const decidedAt = reqTimestamp(
        classification,
        "decidedAt",
        "aiSystem.classification.decidedAt",
        missing,
      );
      noteTime("aiSystem.classification.decidedAt", decidedAt);
      reqString(classification, "decidedBy", "aiSystem.classification.decidedBy", missing);
      reqString(classification, "rationale", "aiSystem.classification.rationale", missing);
      const applicabilityDate = reqString(
        classification,
        "applicabilityDate",
        "aiSystem.classification.applicabilityDate",
        missing,
      );
      if (applicabilityDate !== null && !DATE_RE.test(applicabilityDate)) {
        missing("aiSystem.classification.applicabilityDate");
      }
      classApplicabilityDate = applicabilityDate;
      if (!Array.isArray(classification.obligations) || classification.obligations.length === 0) {
        missing("aiSystem.classification.obligations");
      } else {
        classification.obligations.forEach((entry, index) => {
          if (!isNonEmptyString(entry)) {
            missing(`aiSystem.classification.obligations[${index}]`);
          }
        });
        classObligations = classification.obligations.filter(
          (entry): entry is string => typeof entry === "string",
        );
      }
      if ("annexIII" in classification && classification.annexIII !== undefined) {
        const annex = classification.annexIII;
        if (!isRecord(annex)) {
          missing("aiSystem.classification.annexIII");
        } else {
          if (
            typeof annex.point !== "number" ||
            !Number.isInteger(annex.point) ||
            annex.point < 1 ||
            annex.point > 8
          ) {
            missing("aiSystem.classification.annexIII.point");
          }
          reqString(annex, "area", "aiSystem.classification.annexIII.area", missing);
          if ("item" in annex && annex.item !== undefined && !isNonEmptyString(annex.item)) {
            missing("aiSystem.classification.annexIII.item");
          }
        }
      }
      if ("exemptionBasis" in classification && classification.exemptionBasis !== undefined) {
        if (
          typeof classification.exemptionBasis !== "string" ||
          !(AI_EXEMPTION_BASES as readonly string[]).includes(classification.exemptionBasis)
        ) {
          missing("aiSystem.classification.exemptionBasis");
        }
      }
      if (
        "profiling" in classification &&
        classification.profiling !== undefined &&
        typeof classification.profiling !== "boolean"
      ) {
        missing("aiSystem.classification.profiling");
      }
      if (
        "sectorContext" in classification &&
        classification.sectorContext !== undefined &&
        !isNonEmptyString(classification.sectorContext)
      ) {
        missing("aiSystem.classification.sectorContext");
      }
      const issues = aiClassificationIssues(classification, {
        deploymentId: recordDeploymentId ?? packDeploymentId ?? undefined,
        profile: recordProfile ?? packProfile ?? undefined,
      });
      for (const issue of issues) checks.fail(issue.id, issue.message, "integrity");
      if (issues.length === 0) {
        checks.pass(
          "classification.consistency",
          "classification matches the deployment profile and obligation set",
        );
      }
      if (profile !== null) {
        applicability = aiActApplicability(profile, checkedAt);
        checks.pass(
          "applicability.dates",
          `profile ${profile}: GPAI ${AI_ACT_APPLICABILITY_DATES.GPAI}, Art. 50 transparency ${AI_ACT_APPLICABILITY_DATES.TRANSPARENCY_ART_50}, Annex III high-risk ${AI_ACT_APPLICABILITY_DATES.ANNEX_III_HIGH_RISK}; in force at ${checkedAt}: ${applicability.inForce.join(", ") || "(none)"}`,
        );
        if (applicability.notYetInForce.length > 0) {
          checks.warn(
            "applicability.in_force",
            `obligations not yet in force at verification time: ${applicability.notYetInForce.join(", ")}`,
          );
        }
      }
    }

    // model identity
    modelInfo = checkModelFields(aiSystem.model, "aiSystem.model", missing);

    // data governance
    const dataGovRaw = aiSystem.dataGovernance;
    if (!isRecord(dataGovRaw)) {
      missing("aiSystem.dataGovernance");
    } else {
      reqString(dataGovRaw, "summary", "aiSystem.dataGovernance.summary", missing);
      dataDigest = reqDigest(dataGovRaw, "digest", "aiSystem.dataGovernance.digest", missing);
      if ("trainingDataRefs" in dataGovRaw && dataGovRaw.trainingDataRefs !== undefined) {
        checkRefArrayFields(
          dataGovRaw.trainingDataRefs,
          "aiSystem.dataGovernance.trainingDataRefs",
          missing,
          checks,
          true,
        );
      }
      for (const key of ["personalData", "specialCategoryData"] as const) {
        if (key in dataGovRaw && dataGovRaw[key] !== undefined && typeof dataGovRaw[key] !== "boolean") {
          missing(`aiSystem.dataGovernance.${key}`);
        }
      }
      for (const key of ["dataQualityMeasures", "biasMitigation"] as const) {
        if (key in dataGovRaw && dataGovRaw[key] !== undefined) {
          if (!Array.isArray(dataGovRaw[key])) {
            missing(`aiSystem.dataGovernance.${key}`);
          } else {
            (dataGovRaw[key] as unknown[]).forEach((entry, index) => {
              if (!isNonEmptyString(entry)) {
                missing(`aiSystem.dataGovernance.${key}[${index}]`);
              }
            });
          }
        }
      }
    }

    // human oversight assignment and event links
    const oversightRaw = aiSystem.humanOversight;
    if (!isRecord(oversightRaw)) {
      missing("aiSystem.humanOversight");
    } else {
      const assignmentRaw = oversightRaw.assignment;
      if (!isRecord(assignmentRaw)) {
        missing("aiSystem.humanOversight.assignment");
      } else {
        assignmentId = reqString(
          assignmentRaw,
          "assignmentId",
          "aiSystem.humanOversight.assignment.assignmentId",
          missing,
        );
        operatorId = reqString(
          assignmentRaw,
          "operatorId",
          "aiSystem.humanOversight.assignment.operatorId",
          missing,
        );
        operatorName = reqString(
          assignmentRaw,
          "operatorName",
          "aiSystem.humanOversight.assignment.operatorName",
          missing,
        );
        operatorRole = reqString(
          assignmentRaw,
          "role",
          "aiSystem.humanOversight.assignment.role",
          missing,
        );
        assignedAt = reqTimestamp(
          assignmentRaw,
          "assignedAt",
          "aiSystem.humanOversight.assignment.assignedAt",
          missing,
        );
        noteTime("aiSystem.humanOversight.assignment.assignedAt", assignedAt);
        reqString(
          assignmentRaw,
          "assignedBy",
          "aiSystem.humanOversight.assignment.assignedBy",
          missing,
        );
        if (
          "authorityRef" in assignmentRaw &&
          assignmentRaw.authorityRef !== undefined &&
          !isNonEmptyString(assignmentRaw.authorityRef)
        ) {
          missing("aiSystem.humanOversight.assignment.authorityRef");
        }
      }
      if (!Array.isArray(oversightRaw.eventLinks)) {
        missing("aiSystem.humanOversight.eventLinks");
      } else {
        oversightRaw.eventLinks.forEach((entry, index) => {
          const loc = `aiSystem.humanOversight.eventLinks[${index}]`;
          if (!isRecord(entry)) {
            missing(loc);
            return;
          }
          eventLinks.push(entry);
          reqString(entry, "eventId", `${loc}.eventId`, missing);
          reqDigest(entry, "eventDigest", `${loc}.eventDigest`, missing);
          reqEnum(entry, "kind", OVERSIGHT_EVENT_KINDS, `${loc}.kind`, missing);
          reqEnum(entry, "decision", OVERSIGHT_DECISIONS, `${loc}.decision`, missing);
          const occurredAt = reqTimestamp(entry, "occurredAt", `${loc}.occurredAt`, missing);
          noteTime(`${loc}.occurredAt`, occurredAt);
          if (typeof entry.interruptedBeforeSideEffect !== "boolean") {
            missing(`${loc}.interruptedBeforeSideEffect`);
          }
        });
      }
    }

    // instructions for use and test references
    checkRefFields(aiSystem.instructionsForUse, "aiSystem.instructionsForUse", missing);
    const testRefsRaw = aiSystem.testRefs;
    if (!isRecord(testRefsRaw)) {
      missing("aiSystem.testRefs");
    } else {
      for (const key of ["risk", "performance", "quality", "bias"] as const) {
        checkRefArrayFields(testRefsRaw[key], `aiSystem.testRefs.${key}`, missing, checks, true);
      }
    }

    collectUnknowns(aiSystem.unknowns, "aiSystem.unknowns", missing, unknowns);
    if ("supersedes" in aiSystem && aiSystem.supersedes !== undefined) {
      if (isSha256(aiSystem.supersedes)) supersedes = aiSystem.supersedes;
      else missing("aiSystem.supersedes");
    }
  }

  // --- GPAI model record --------------------------------------------------
  const gpaiRaw = packInput.gpaiModel;
  if (gpaiRaw === undefined || gpaiRaw === null) {
    if (recordProfile === "gpai-only" || packProfile === "gpai-only") {
      missing("gpaiModel");
      checks.fail(
        "gpai_model.required",
        "gpai-only profile requires a GPAI model record",
        "completeness",
      );
    }
  } else if (!isRecord(gpaiRaw)) {
    missing("gpaiModel");
    checks.fail("gpai_model.present", "gpaiModel is not an object", "integrity");
  } else {
    const gpaiModel = gpaiRaw;
    checks.pass("gpai_model.present", "GPAI model record present");
    if (gpaiModel.schema !== GPAI_MODEL_SCHEMA) {
      checks.fail("gpai_model.schema", `gpaiModel schema must be ${GPAI_MODEL_SCHEMA}`, "integrity");
    } else {
      checks.pass("gpai_model.schema", `gpaiModel schema ${GPAI_MODEL_SCHEMA}`);
    }
    const createdAt = reqTimestamp(gpaiModel, "createdAt", "gpaiModel.createdAt", missing);
    noteTime("gpaiModel.createdAt", createdAt);
    verifyRecordSignature(
      "gpai_model",
      gpaiModel,
      createdAt,
      trustStore,
      nowMicros,
      options,
      checks,
    );
    reqString(gpaiModel, "recordId", "gpaiModel.recordId", missing);
    const gpaiModelInfo = checkModelFields(gpaiModel.model, "gpaiModel.model", missing);
    if (
      modelInfo.modelId !== null &&
      gpaiModelInfo.modelId !== null &&
      modelInfo.modelId !== gpaiModelInfo.modelId
    ) {
      checks.fail(
        "gpai_model.binding",
        `GPAI model ${gpaiModelInfo.modelId} does not match AI system model ${modelInfo.modelId}`,
        "integrity",
      );
    } else if (
      modelInfo.version !== null &&
      gpaiModelInfo.version !== null &&
      modelInfo.version !== gpaiModelInfo.version
    ) {
      checks.fail(
        "gpai_model.binding",
        `GPAI model version ${gpaiModelInfo.version} does not match AI system model version ${modelInfo.version}`,
        "integrity",
      );
    } else if (
      modelInfo.digest !== null &&
      gpaiModelInfo.digest !== null &&
      modelInfo.digest !== gpaiModelInfo.digest
    ) {
      checks.fail(
        "gpai_model.binding",
        "GPAI model digest does not match the AI system model digest",
        "integrity",
      );
    } else if (modelInfo.modelId !== null && gpaiModelInfo.modelId !== null) {
      checks.pass(
        "gpai_model.binding",
        `GPAI model ${gpaiModelInfo.modelId}@${gpaiModelInfo.version} matches the AI system model`,
      );
    }

    const providerRoleRaw = gpaiModel.providerRole;
    if (!isRecord(providerRoleRaw)) {
      missing("gpaiModel.providerRole");
    } else {
      const providerRole = reqEnum(
        providerRoleRaw,
        "role",
        GPAI_PROVIDER_ROLES,
        "gpaiModel.providerRole.role",
        missing,
      );
      reqString(providerRoleRaw, "identity", "gpaiModel.providerRole.identity", missing);
      if (
        (recordProfile === "gpai-only" || packProfile === "gpai-only") &&
        providerRole !== null &&
        providerRole !== "GPAI_PROVIDER"
      ) {
        checks.fail(
          "gpai_model.provider_role",
          "gpai-only profile requires the GPAI_PROVIDER role",
          "integrity",
        );
      }
    }

    checkRefArrayFields(gpaiModel.annexXiRefs, "gpaiModel.annexXiRefs", missing, checks, true);
    checkRefArrayFields(gpaiModel.annexXiiRefs, "gpaiModel.annexXiiRefs", missing, checks, true);
    checkRefFields(gpaiModel.copyrightPolicyRef, "gpaiModel.copyrightPolicyRef", missing);
    checkRefFields(
      gpaiModel.trainingContentSummaryRef,
      "gpaiModel.trainingContentSummaryRef",
      missing,
    );

    const riskRaw = gpaiModel.systemicRisk;
    if (!isRecord(riskRaw)) {
      missing("gpaiModel.systemicRisk");
    } else {
      const riskClass = reqEnum(
        riskRaw,
        "classification",
        GPAI_SYSTEMIC_RISK_CLASSIFICATIONS,
        "gpaiModel.systemicRisk.classification",
        missing,
      );
      const decidedAt = reqTimestamp(
        riskRaw,
        "decidedAt",
        "gpaiModel.systemicRisk.decidedAt",
        missing,
      );
      noteTime("gpaiModel.systemicRisk.decidedAt", decidedAt);
      reqString(riskRaw, "decidedBy", "gpaiModel.systemicRisk.decidedBy", missing);
      reqString(riskRaw, "rationale", "gpaiModel.systemicRisk.rationale", missing);
      let basis: string | null = null;
      if ("thresholdBasis" in riskRaw && riskRaw.thresholdBasis !== undefined) {
        basis = reqEnum(
          riskRaw,
          "thresholdBasis",
          GPAI_SYSTEMIC_RISK_BASES,
          "gpaiModel.systemicRisk.thresholdBasis",
          missing,
        );
      }
      if (
        riskClass === "SYSTEMIC_RISK" &&
        basis !== "COMPUTE_GT_1E25_FLOP" &&
        basis !== "COMMISSION_DESIGNATION"
      ) {
        checks.fail(
          "gpai_model.systemic_risk",
          "SYSTEMIC_RISK requires thresholdBasis COMPUTE_GT_1E25_FLOP or COMMISSION_DESIGNATION",
          "integrity",
        );
      } else if (
        riskClass === "NOT_SYSTEMIC_RISK" &&
        basis !== "BELOW_THRESHOLD" &&
        basis !== "OTHER"
      ) {
        checks.fail(
          "gpai_model.systemic_risk",
          "NOT_SYSTEMIC_RISK requires thresholdBasis BELOW_THRESHOLD or OTHER",
          "integrity",
        );
      } else if (riskClass === "UNKNOWN") {
        checks.fail(
          "gpai_model.systemic_risk",
          "systemic-risk classification is UNKNOWN",
          "completeness",
        );
      } else if (riskClass !== null) {
        checks.pass("gpai_model.systemic_risk", `systemic-risk classification ${riskClass}`);
      }
    }

    checkRefArrayFields(gpaiModel.evaluationRefs, "gpaiModel.evaluationRefs", missing, checks, true);
    collectUnknowns(gpaiModel.unknowns, "gpaiModel.unknowns", missing, unknowns);
    if (
      "supersedes" in gpaiModel &&
      gpaiModel.supersedes !== undefined &&
      !isSha256(gpaiModel.supersedes)
    ) {
      missing("gpaiModel.supersedes");
    }
    if ("classification" in gpaiModel || "obligations" in gpaiModel) {
      checks.fail(
        "gpai_model.cross_inheritance",
        "GPAI model record must not carry AI system classification or Annex III obligations",
        "integrity",
      );
    }
  }

  // --- oversight events ---------------------------------------------------
  const eventsRaw = packInput.oversightEvents;
  const suppliedEvents: Array<Record<string, unknown>> = [];
  const eventIntegrityOk = new Map<Record<string, unknown>, boolean>();
  if (eventsRaw !== undefined) {
    if (!Array.isArray(eventsRaw)) {
      checks.fail("oversight.events", "oversightEvents must be an array", "integrity");
    } else {
      eventsRaw.forEach((entry, index) => {
        const loc = `oversightEvents[${index}]`;
        if (!isRecord(entry)) {
          checks.fail("oversight.event", `${loc} is not an object`, "integrity");
          return;
        }
        suppliedEvents.push(entry);
        let ok = true;
        const eventId = isNonEmptyString(entry.eventId) ? entry.eventId : `#${index}`;
        if (entry.schema !== OVERSIGHT_EVENT_SCHEMA) {
          checks.fail(
            "oversight.event_schema",
            `${loc} schema must be ${OVERSIGHT_EVENT_SCHEMA}`,
            "integrity",
          );
          ok = false;
        }
        const occurredAt = reqTimestamp(entry, "occurredAt", `${loc}.occurredAt`, missing);
        noteTime(`${loc}.occurredAt`, occurredAt);
        const signatureOk = verifyRecordSignature(
          `oversight_event.${eventId}`,
          entry,
          occurredAt,
          trustStore,
          nowMicros,
          options,
          checks,
        );
        if (!signatureOk) ok = false;
        reqString(entry, "eventId", `${loc}.eventId`, missing);
        reqString(entry, "systemId", `${loc}.systemId`, missing);
        reqString(entry, "deploymentId", `${loc}.deploymentId`, missing);
        reqString(entry, "assignmentId", `${loc}.assignmentId`, missing);
        const operatorRaw = isRecord(entry.operator) ? entry.operator : null;
        if (!operatorRaw) {
          missing(`${loc}.operator`);
        } else {
          reqString(operatorRaw, "operatorId", `${loc}.operator.operatorId`, missing);
          reqString(operatorRaw, "operatorName", `${loc}.operator.operatorName`, missing);
          reqString(operatorRaw, "role", `${loc}.operator.role`, missing);
        }
        reqEnum(entry, "kind", OVERSIGHT_EVENT_KINDS, `${loc}.kind`, missing);
        reqEnum(entry, "decision", OVERSIGHT_DECISIONS, `${loc}.decision`, missing);
        const actionRaw = isRecord(entry.action) ? entry.action : null;
        if (!actionRaw) {
          missing(`${loc}.action`);
        } else {
          reqString(actionRaw, "actionId", `${loc}.action.actionId`, missing);
          reqDigest(actionRaw, "actionDigest", `${loc}.action.actionDigest`, missing);
          if (
            "description" in actionRaw &&
            actionRaw.description !== undefined &&
            !isNonEmptyString(actionRaw.description)
          ) {
            missing(`${loc}.action.description`);
          }
        }
        if (typeof entry.interruptedBeforeSideEffect !== "boolean") {
          missing(`${loc}.interruptedBeforeSideEffect`);
        }
        if (typeof entry.sideEffectObserved !== "boolean") {
          missing(`${loc}.sideEffectObserved`);
        }
        if (
          "decisionReceiptId" in entry &&
          entry.decisionReceiptId !== undefined &&
          !isNonEmptyString(entry.decisionReceiptId)
        ) {
          missing(`${loc}.decisionReceiptId`);
        }
        if ("note" in entry && entry.note !== undefined && !isNonEmptyString(entry.note)) {
          missing(`${loc}.note`);
        }
        for (const issue of oversightEventIssues(entry)) {
          checks.fail(issue.id, `${eventId}: ${issue.message}`, "integrity");
          ok = false;
        }
        if (aiSystem) {
          const systemId = isNonEmptyString(aiSystem.systemId) ? aiSystem.systemId : null;
          const deploymentId = recordDeploymentId ?? packDeploymentId;
          if (systemId !== null && isNonEmptyString(entry.systemId) && entry.systemId !== systemId) {
            checks.fail(
              "oversight.binding",
              `${eventId}: systemId ${entry.systemId} does not match ${systemId}`,
              "integrity",
            );
            ok = false;
          }
          if (
            deploymentId !== null &&
            isNonEmptyString(entry.deploymentId) &&
            entry.deploymentId !== deploymentId
          ) {
            checks.fail(
              "oversight.binding",
              `${eventId}: deploymentId ${entry.deploymentId} does not match ${deploymentId}`,
              "integrity",
            );
            ok = false;
          }
          if (
            assignmentId !== null &&
            isNonEmptyString(entry.assignmentId) &&
            entry.assignmentId !== assignmentId
          ) {
            checks.fail(
              "oversight.binding",
              `${eventId}: assignmentId ${entry.assignmentId} does not match ${assignmentId}`,
              "integrity",
            );
            ok = false;
          }
          if (operatorRaw && operatorId !== null && operatorName !== null && operatorRole !== null) {
            if (
              operatorRaw.operatorId !== operatorId ||
              operatorRaw.operatorName !== operatorName ||
              operatorRaw.role !== operatorRole
            ) {
              checks.fail(
                "oversight.operator",
                `${eventId}: operator does not match the assigned operator ${operatorId}`,
                "integrity",
              );
              ok = false;
            }
          }
          if (
            assignedAt !== null &&
            occurredAt !== null &&
            timestampMs(occurredAt) < timestampMs(assignedAt)
          ) {
            checks.fail(
              "oversight.assignment_order",
              `${eventId}: event occurred before the operator assignment`,
              "integrity",
            );
            ok = false;
          }
        }
        eventIntegrityOk.set(entry, ok);
      });
    }
  }

  let verifiedLinkedEvents = 0;
  const linkedIds = new Set<string>();
  for (const link of eventLinks) {
    const eventId = isNonEmptyString(link.eventId) ? link.eventId : null;
    if (eventId === null) continue;
    linkedIds.add(eventId);
    const supplied = suppliedEvents.find((event) => event.eventId === eventId);
    if (!supplied) {
      checks.fail(
        "oversight.event",
        `linked oversight event ${eventId} is not supplied`,
        "completeness",
      );
      continue;
    }
    const digest = recordDigest(supplied);
    const linkDigest = isSha256(link.eventDigest) ? link.eventDigest : null;
    if (digest !== null && linkDigest !== null && digest !== linkDigest) {
      checks.fail(
        "oversight.event_digest",
        `linked oversight event ${eventId} digest does not match the supplied event`,
        "integrity",
      );
      continue;
    }
    const matches =
      supplied.kind === link.kind &&
      supplied.decision === link.decision &&
      supplied.occurredAt === link.occurredAt &&
      supplied.interruptedBeforeSideEffect === link.interruptedBeforeSideEffect;
    if (!matches) {
      checks.fail(
        "oversight.event_link",
        `linked oversight event ${eventId} fields do not match the supplied event`,
        "integrity",
      );
      continue;
    }
    if (eventIntegrityOk.get(supplied) === true) verifiedLinkedEvents += 1;
  }
  if (verifiedLinkedEvents > 0) {
    checks.pass(
      "oversight.linked",
      `${verifiedLinkedEvents} linked oversight event(s) verified`,
      "completeness",
    );
  } else if (eventLinks.length === 0) {
    checks.fail(
      "oversight.linked",
      "no oversight block/review event is linked to the assignment",
      "completeness",
    );
  } else {
    checks.fail("oversight.linked", "no linked oversight event verified", "completeness");
  }
  for (const event of suppliedEvents) {
    if (isNonEmptyString(event.eventId) && !linkedIds.has(event.eventId)) {
      checks.warn(
        "oversight.unlinked",
        `supplied oversight event ${event.eventId} is not linked in the AI system record`,
      );
    }
  }

  // --- change binding -----------------------------------------------------
  const changesRaw = packInput.changes;
  const suppliedChanges: Array<Record<string, unknown>> = [];
  const changeIntegrityOk = new Map<Record<string, unknown>, boolean>();
  let authorizationBroken = false;
  if (changesRaw !== undefined) {
    if (!Array.isArray(changesRaw)) {
      checks.fail("change.records", "changes must be an array", "integrity");
    } else {
      changesRaw.forEach((entry, index) => {
        const loc = `changes[${index}]`;
        if (!isRecord(entry)) {
          checks.fail("change.record", `${loc} is not an object`, "integrity");
          return;
        }
        suppliedChanges.push(entry);
        let ok = true;
        const changeId = isNonEmptyString(entry.changeId) ? entry.changeId : `#${index}`;
        if (entry.schema !== AI_CHANGE_SCHEMA) {
          checks.fail("change.schema", `${loc} schema must be ${AI_CHANGE_SCHEMA}`, "integrity");
          ok = false;
        }
        const changedAt = reqTimestamp(entry, "changedAt", `${loc}.changedAt`, missing);
        noteTime(`${loc}.changedAt`, changedAt);
        const signatureOk = verifyRecordSignature(
          `change.${changeId}`,
          entry,
          changedAt,
          trustStore,
          nowMicros,
          options,
          checks,
        );
        if (!signatureOk) ok = false;
        reqString(entry, "changeId", `${loc}.changeId`, missing);
        reqString(entry, "systemId", `${loc}.systemId`, missing);
        reqString(entry, "deploymentId", `${loc}.deploymentId`, missing);
        reqEnum(entry, "kind", AI_CHANGE_KINDS, `${loc}.kind`, missing);
        reqString(entry, "changedBy", `${loc}.changedBy`, missing);
        reqString(entry, "reason", `${loc}.reason`, missing);
        const previousRaw = isRecord(entry.previous) ? entry.previous : null;
        if (!previousRaw) {
          missing(`${loc}.previous`);
        } else {
          reqDigest(previousRaw, "recordDigest", `${loc}.previous.recordDigest`, missing);
          reqString(previousRaw, "recordVersion", `${loc}.previous.recordVersion`, missing);
          checkModelFields(previousRaw.model, `${loc}.previous.model`, missing);
          reqDigest(previousRaw, "dataDigest", `${loc}.previous.dataDigest`, missing);
        }
        const nextRaw = isRecord(entry.next) ? entry.next : null;
        if (!nextRaw) {
          missing(`${loc}.next`);
        } else {
          reqString(nextRaw, "recordVersion", `${loc}.next.recordVersion`, missing);
          checkModelFields(nextRaw.model, `${loc}.next.model`, missing);
          reqDigest(nextRaw, "dataDigest", `${loc}.next.dataDigest`, missing);
          if (
            "recordDigest" in nextRaw &&
            nextRaw.recordDigest !== undefined &&
            !isSha256(nextRaw.recordDigest)
          ) {
            missing(`${loc}.next.recordDigest`);
          }
        }
        for (const issue of aiChangeIssues(entry)) {
          checks.fail(issue.id, `${changeId}: ${issue.message}`, "integrity");
          ok = false;
        }
        if (aiSystem) {
          const systemId = isNonEmptyString(aiSystem.systemId) ? aiSystem.systemId : null;
          const deploymentId = recordDeploymentId ?? packDeploymentId;
          if (systemId !== null && isNonEmptyString(entry.systemId) && entry.systemId !== systemId) {
            checks.fail(
              "change.binding",
              `${changeId}: systemId ${entry.systemId} does not match ${systemId}`,
              "integrity",
            );
            ok = false;
          }
          if (
            deploymentId !== null &&
            isNonEmptyString(entry.deploymentId) &&
            entry.deploymentId !== deploymentId
          ) {
            checks.fail(
              "change.binding",
              `${changeId}: deploymentId ${entry.deploymentId} does not match ${deploymentId}`,
              "integrity",
            );
            ok = false;
          }
        }
        changeIntegrityOk.set(entry, ok);
      });
    }
  }

  if (aiSystem && aiSystemDigest !== null) {
    let supersedingChange: Record<string, unknown> | null = null;
    for (const change of suppliedChanges) {
      const previous = isRecord(change.previous) ? change.previous : null;
      const next = isRecord(change.next) ? change.next : null;
      const changeOk = changeIntegrityOk.get(change) === true;
      if (previous && previous.recordDigest === aiSystemDigest && changeOk) {
        authorizationBroken = true;
        checks.fail(
          "change.authorization",
          `prior evidence superseded by change ${String(change.changeId)}; prior evidence cannot be reused`,
          "integrity",
        );
      }
      if (supersedes !== null && previous && previous.recordDigest === supersedes) {
        supersedingChange = change;
      }
      if (supersedes === null && next && previous && previous.recordDigest !== aiSystemDigest) {
        const matchesNext =
          next.recordVersion === aiSystem.version &&
          sameModel(next.model, aiSystem.model) &&
          next.dataDigest === dataDigest;
        if (matchesNext || next.recordDigest === aiSystemDigest) {
          checks.fail(
            "change.binding",
            `new record must declare supersedes ${String(previous.recordDigest)}`,
            "integrity",
          );
        }
      }
    }
    if (supersedes !== null) {
      if (!supersedingChange) {
        checks.fail(
          "change.binding",
          `record supersedes ${supersedes} but no matching change record is supplied`,
          "integrity",
        );
      } else if (changeIntegrityOk.get(supersedingChange) !== true) {
        checks.fail(
          "change.binding",
          "superseding change record failed integrity verification",
          "integrity",
        );
      } else {
        const previous = isRecord(supersedingChange.previous) ? supersedingChange.previous : null;
        const next = isRecord(supersedingChange.next) ? supersedingChange.next : null;
        let ok = true;
        if (next && next.recordVersion !== aiSystem.version) {
          checks.fail(
            "change.binding",
            "superseding record version does not match change next.recordVersion",
            "integrity",
          );
          ok = false;
        }
        if (next && !sameModel(next.model, aiSystem.model)) {
          checks.fail(
            "change.binding",
            "superseding record model does not match change next.model",
            "integrity",
          );
          ok = false;
        }
        if (next && next.dataDigest !== dataDigest) {
          checks.fail(
            "change.binding",
            "superseding record data governance digest does not match change next.dataDigest",
            "integrity",
          );
          ok = false;
        }
        if (next && next.recordDigest !== undefined && next.recordDigest !== aiSystemDigest) {
          checks.fail(
            "change.binding",
            "change next.recordDigest does not match the superseding record digest",
            "integrity",
          );
          ok = false;
        }
        if (previous && previous.recordVersion === aiSystem.version) {
          checks.fail(
            "change.version",
            "superseding record reuses the prior record version",
            "integrity",
          );
          ok = false;
        }
        if (ok) {
          checks.pass(
            "change.binding",
            `record supersedes ${supersedes} via change ${String(supersedingChange.changeId)}`,
          );
        }
      }
    } else if (!authorizationBroken) {
      checks.pass("change.binding", "no superseding change record; record is current");
    }
  }

  // --- unknowns, missing fields and time ----------------------------------
  if (unknowns.length > 0) {
    checks.fail(
      "unknowns",
      `explicit unknowns remain: ${unknowns.map((entry) => entry.field).join(", ")}`,
      "completeness",
    );
  } else {
    checks.pass("unknowns", "no explicit unknowns", "completeness");
  }
  for (const path of missingFields) {
    checks.fail(`field.${path}`, `required field is missing: ${path}`, "completeness");
  }
  checks.add(
    "fields.required",
    "completeness",
    missingFields.length === 0,
    missingFields.length === 0
      ? "all required fields present"
      : `missing required field(s): ${missingFields.join(", ")}`,
  );
  if (futureTimes.length > 0) {
    checks.fail(
      "time.skew",
      `future-dated timestamp(s): ${futureTimes.join(", ")}`,
      "integrity",
    );
  } else {
    checks.pass("time.skew", "record timestamps are not in the future of the verification clock");
  }

  const integrityFailed = checks.items.some(
    (check) => check.category === "integrity" && check.result === "FAIL",
  );
  const completenessFailed = checks.items.some(
    (check) => check.category === "completeness" && check.result === "FAIL",
  );
  const verified = !integrityFailed;
  const complete =
    verified &&
    !completenessFailed &&
    missingFields.length === 0 &&
    unknowns.length === 0;
  const errors = checks.items
    .filter((check) => check.result === "FAIL")
    .map((check) => `${check.id}: ${check.detail}`);
  const warnings = checks.items
    .filter((check) => check.result === "WARN")
    .map((check) => `${check.id}: ${check.detail}`);

  return {
    schema: AI_GOVERNANCE_VERIFICATION_SCHEMA,
    packId,
    deployment: { deploymentId: packDeploymentId, profile: packProfile },
    verified,
    complete,
    legal_conformance: LEGAL_CONFORMANCE,
    trustedTime: false,
    checkedAt,
    classification: {
      decision: classDecision,
      profile: classProfile,
      applicabilityDate: classApplicabilityDate,
      obligations: classObligations,
      inForce: applicability?.inForce ?? [],
      notYetInForce: applicability?.notYetInForce ?? [],
    },
    missingFields,
    unknowns,
    oversight: {
      assignmentId,
      operatorId,
      operatorName,
      role: operatorRole,
      linkedEvents: eventLinks.length,
      verifiedEvents: verifiedLinkedEvents,
    },
    changeBinding: {
      supersedes,
      changes: suppliedChanges.length,
      authorizationBroken,
    },
    checks: checks.items,
    errors,
    warnings,
    limitations: [...LIMITATIONS],
  };
}

/** Human-readable report text; every dynamic value is escaped. JSON is authoritative. */
export function renderAiGovernanceReportText(report: AiGovernanceVerificationReport): string {
  const list = (items: readonly string[]): string =>
    items.length === 0 ? "(none)" : items.map(escapeReleaseReportText).join(", ");
  const lines = [
    "AI governance pack verification",
    `Pack: ${escapeReleaseReportText(report.packId ?? "(missing)")}`,
    `Deployment: ${escapeReleaseReportText(report.deployment.deploymentId ?? "(missing)")} (${escapeReleaseReportText(report.deployment.profile ?? "(missing)")})`,
    `Verified: ${report.verified ? "true" : "false"}`,
    `Complete: ${report.complete ? "true" : "false"}`,
    `Legal conformance: ${report.legal_conformance}`,
    `Checked at: ${escapeReleaseReportText(report.checkedAt)} (trustedTime: ${report.trustedTime ? "true" : "false"})`,
    `Classification: ${escapeReleaseReportText(report.classification.decision ?? "(missing)")} (profile ${escapeReleaseReportText(report.classification.profile ?? "(missing)")}, applies from ${escapeReleaseReportText(report.classification.applicabilityDate ?? "(missing)")})`,
    `Obligations: ${list(report.classification.obligations)}`,
    `In force at verification: ${list(report.classification.inForce)}`,
    `Not yet in force: ${list(report.classification.notYetInForce)}`,
    `Missing fields: ${list(report.missingFields)}`,
    `Unknowns: ${list(report.unknowns.map((entry) => entry.field))}`,
    `Oversight: ${escapeReleaseReportText(report.oversight.operatorName ?? "(missing)")} (${escapeReleaseReportText(report.oversight.operatorId ?? "(missing)")}, ${escapeReleaseReportText(report.oversight.role ?? "(missing)")}); linked events ${report.oversight.linkedEvents}, verified ${report.oversight.verifiedEvents}`,
    `Change binding: supersedes ${escapeReleaseReportText(report.changeBinding.supersedes ?? "(none)")}, changes ${report.changeBinding.changes}, authorization broken: ${report.changeBinding.authorizationBroken ? "true" : "false"}`,
    "",
    "Checks:",
    ...report.checks.map(
      (check) =>
        `  [${check.result}] ${escapeReleaseReportText(check.id)} (${check.category}): ${escapeReleaseReportText(check.detail)}`,
    ),
    "",
    "Errors:",
    ...(report.errors.length === 0
      ? ["  (none)"]
      : report.errors.map((error) => `  - ${escapeReleaseReportText(error)}`)),
    "",
    "Warnings:",
    ...(report.warnings.length === 0
      ? ["  (none)"]
      : report.warnings.map((warning) => `  - ${escapeReleaseReportText(warning)}`)),
    "",
    "Limitations:",
    ...report.limitations.map((limitation) => `  - ${escapeReleaseReportText(limitation)}`),
  ];
  return `${lines.join("\n")}\n`;
}
