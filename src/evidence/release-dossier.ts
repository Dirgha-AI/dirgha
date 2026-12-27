/**
 * `evidence.release/1` — signed release dossier schema, trust store and
 * signing primitives.
 *
 * A release dossier binds one release to its exact evidence: the source
 * review diff, build provenance and image digest, test/scan/SBOM annexes,
 * policy digest/head, approver/deployment/outcome identities, sensitivity
 * manifest and customer acceptance. The envelope is Ed25519-signed over the
 * RFC 8785 canonical JSON of every member except `signature`.
 *
 * A valid signature proves integrity and key possession only. It does not
 * prove legal conformance, certification, factual truth or that a deployed
 * control works; `legal_conformance` is always `NOT_ASSESSED`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { parseTimestampMicros } from "../receipts/trust-store.js";
import { canonicalizeJcs, publicKeyFingerprint, sha256Hex } from "./canonical.js";

export const RELEASE_DOSSIER_SCHEMA = "evidence.release/1" as const;
export const RELEASE_PROFILE_SCHEMA = "evidence.release-profile/1" as const;
export const RELEASE_TRUST_STORE_SCHEMA = "evidence.trust-store/1" as const;
export const RELEASE_VERIFICATION_SCHEMA = "evidence.release-verification/1" as const;
export const LEGAL_CONFORMANCE = "NOT_ASSESSED" as const;

export const RELEASE_ANNEX_KINDS = [
  "test",
  "scan",
  "sbom",
  "diff",
  "provenance",
  "policy",
  "ledger",
  "checkpoint",
  "other",
] as const;
export type ReleaseAnnexKind = (typeof RELEASE_ANNEX_KINDS)[number];

export const RELEASE_APPROVAL_ROLES = [
  "author",
  "reviewer",
  "approver",
  "deployer",
  "customer",
] as const;
export type ReleaseApprovalRole = (typeof RELEASE_APPROVAL_ROLES)[number];

export const RELEASE_OUTCOME_STATUSES = [
  "SUCCEEDED",
  "FAILED",
  "ROLLED_BACK",
  "PENDING",
] as const;
export type ReleaseOutcomeStatus = (typeof RELEASE_OUTCOME_STATUSES)[number];

export const RELEASE_CLASSIFICATIONS = [
  "public",
  "internal",
  "confidential",
  "restricted",
] as const;
export type ReleaseClassification = (typeof RELEASE_CLASSIFICATIONS)[number];

export const RELEASE_ACCEPTANCE_STATUSES = [
  "ACCEPTED",
  "PENDING",
  "DECLINED",
  "NOT_REQUIRED",
] as const;
export type ReleaseAcceptanceStatus = (typeof RELEASE_ACCEPTANCE_STATUSES)[number];

export const RELEASE_CLAUSE_STATUSES = ["present", "unknown", "not_applicable"] as const;
export type ReleaseClauseStatus = (typeof RELEASE_CLAUSE_STATUSES)[number];

export interface ReleaseArtifactRef {
  /** Relative path inside the dossier package; absolute paths and `..` are rejected. */
  path: string;
  /** `sha256:<64 lowercase hex>` over the exact file bytes. */
  sha256: string;
  /** Exact byte length of the file. */
  bytes: number;
  mediaType?: string;
}

export interface ReleaseReviewDiffRef extends ReleaseArtifactRef {
  /** 40-character lowercase hex commit the review diff applies to. */
  baseCommit: string;
  /** 40-character lowercase hex commit the review diff ends at; must equal `subject.commit`. */
  headCommit: string;
}

export interface ReleaseSource {
  reviewDiff: ReleaseReviewDiffRef;
  /** VCS tree/source digest (`sha256:<64 hex>`). */
  treeDigest: string;
  /** Optional attested source archive digest. */
  attestedSourceDigest?: string;
}

export interface ReleaseBuild {
  provenance: ReleaseArtifactRef;
  /** `sha256:<64 hex>` of the built image. */
  imageDigest: string;
  builderId?: string;
  /** A reproducibility claim requires a `reproducibility` evidence ref. */
  reproducible?: boolean;
  reproducibility?: ReleaseArtifactRef;
}

export interface ReleasePolicy {
  policyId: string;
  version: string;
  /** `sha256:<64 hex>` of the policy; must equal `artifact.sha256` when an artifact is supplied. */
  digest: string;
  /** `sha256:<64 hex>` chain/head binding for the policy. */
  head: string;
  artifact?: ReleaseArtifactRef;
}

export interface ReleaseAnnex extends ReleaseArtifactRef {
  id: string;
  kind: ReleaseAnnexKind;
  description?: string;
}

export interface ReleaseApproval {
  role: ReleaseApprovalRole;
  identity: string;
  approvedAt: string;
  keyId?: string;
  note?: string;
}

export interface ReleaseDeployment {
  environment: string;
  target: string;
  deployer: { identity: string; keyId?: string };
  deployedAt: string;
  outcome: {
    status: ReleaseOutcomeStatus;
    observedAt: string;
    digest: string;
    observer?: string;
  };
}

export interface ReleaseSensitivityEntry {
  path: string;
  classification: ReleaseClassification;
  sha256: string;
}

export interface ReleaseSensitivity {
  classification: ReleaseClassification;
  containsPersonalData: boolean;
  containsSecrets: boolean;
  personalDataBasis?: string;
  manifest: ReleaseSensitivityEntry[];
}

export interface ReleaseCustomerAcceptance {
  status: ReleaseAcceptanceStatus;
  acceptedBy?: string;
  acceptedAt?: string;
  reference?: string;
  reviewer?: string;
  reason?: string;
}

export interface ReleaseClauseDeclaration {
  status: ReleaseClauseStatus;
  /** Annex id or safe relative path supplying the clause evidence. */
  ref?: string;
  digest?: string;
  /** Required for `not_applicable`; names the accountable reviewer. */
  reviewer?: string;
  /** Required for `not_applicable` and `unknown`. */
  reason?: string;
  scope?: string;
}

export interface ReleaseChain {
  ledger: ReleaseArtifactRef;
  checkpoint: ReleaseArtifactRef;
}

export interface ReleaseSignature {
  alg: "Ed25519";
  kid: string;
  value: string;
}

export interface ReleaseDossier {
  schema: typeof RELEASE_DOSSIER_SCHEMA;
  releaseId: string;
  createdAt: string;
  subject: {
    product: string;
    version: string;
    /** 40-character lowercase hex VCS commit. */
    commit: string;
  };
  source?: ReleaseSource;
  build?: ReleaseBuild;
  policy?: ReleasePolicy;
  annexes?: ReleaseAnnex[];
  approvals?: ReleaseApproval[];
  deployment?: ReleaseDeployment;
  sensitivity?: ReleaseSensitivity;
  customerAcceptance?: ReleaseCustomerAcceptance;
  clauses?: Record<string, ReleaseClauseDeclaration>;
  chain?: ReleaseChain;
  signature: ReleaseSignature | null;
}

export interface ReleaseDossierInput {
  releaseId: string;
  createdAt?: string;
  subject: ReleaseDossier["subject"];
  source?: ReleaseSource;
  build?: ReleaseBuild;
  policy?: ReleasePolicy;
  annexes?: ReleaseAnnex[];
  approvals?: ReleaseApproval[];
  deployment?: ReleaseDeployment;
  sensitivity?: ReleaseSensitivity;
  customerAcceptance?: ReleaseCustomerAcceptance;
  clauses?: Record<string, ReleaseClauseDeclaration>;
  chain?: ReleaseChain;
}

export interface ReleaseProfile {
  schema: typeof RELEASE_PROFILE_SCHEMA;
  profileId: string;
  version: string;
  description?: string;
  required: {
    clauses?: string[];
    artifacts?: string[];
  };
  expected?: {
    policyDigest?: string;
    policyHead?: string;
    imageDigest?: string;
    sourceCommit?: string;
    treeDigest?: string;
  };
}

export interface ReleaseTrustKey {
  keyId: string;
  algorithm: "Ed25519";
  publicKeyPem: string;
  status: "active" | "revoked";
  notBefore?: string | null;
  notAfter?: string | null;
  revokedAt?: string | null;
  revocationReason?: string | null;
}

export interface ReleaseTrustStore {
  schema: typeof RELEASE_TRUST_STORE_SCHEMA;
  keys: ReleaseTrustKey[];
}

/** Malformed, unsupported or trustless input; the CLI maps this to exit 2. */
export class ReleaseInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseInputError";
  }
}

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const COMMIT_RE = /^[a-f0-9]{40}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function checkObject(value: unknown, locator: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ReleaseInputError(`${locator} must be an object`);
  return value;
}

export function checkFields(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  locator: string,
): void {
  for (const key of required) {
    if (!(key in obj) || obj[key] === undefined) {
      throw new ReleaseInputError(`${locator}.${key} is required`);
    }
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new ReleaseInputError(`${locator}.${key} is not allowed`);
  }
}

/** True when a string contains an unpaired UTF-16 surrogate (not valid Unicode). */
function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function checkString(value: unknown, locator: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ReleaseInputError(`${locator} must be a non-empty string`);
  }
  if (hasLoneSurrogate(value)) {
    throw new ReleaseInputError(`${locator} contains an unpaired UTF-16 surrogate`);
  }
  return value;
}

export function checkDigest(value: unknown, locator: string): string {
  if (typeof value !== "string" || !SHA256_RE.test(value)) {
    throw new ReleaseInputError(`${locator} must be a sha256:<64 hex> digest`);
  }
  return value;
}

export function checkTimestamp(value: unknown, locator: string): string {
  if (typeof value !== "string" || parseTimestampMicros(value) === null) {
    throw new ReleaseInputError(`${locator} must be an RFC 3339 timestamp`);
  }
  return value;
}

function checkCommit(value: unknown, locator: string): string {
  if (typeof value !== "string" || !COMMIT_RE.test(value)) {
    throw new ReleaseInputError(`${locator} must be a 40-character lowercase hex commit`);
  }
  return value;
}

function checkBytes(value: unknown, locator: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ReleaseInputError(`${locator} must be a non-negative integer`);
  }
  return value;
}

/** Safe relative package path: no absolute path, backslash, NUL, `.` or `..` segment. */
export function isSafeReleasePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (hasLoneSurrogate(value)) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function checkPath(value: unknown, locator: string): string {
  if (!isSafeReleasePath(value)) {
    throw new ReleaseInputError(`${locator} must be a safe relative path inside the dossier package`);
  }
  return value;
}

export function checkOptionalString(obj: Record<string, unknown>, key: string, locator: string): void {
  if (key in obj) checkString(obj[key], `${locator}.${key}`);
}

export function checkOptionalTimestamp(obj: Record<string, unknown>, key: string, locator: string): void {
  if (key in obj) checkTimestamp(obj[key], `${locator}.${key}`);
}

function checkArtifactRef(
  value: unknown,
  locator: string,
  extraRequired: readonly string[] = [],
  extraOptional: readonly string[] = [],
): Record<string, unknown> {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["path", "sha256", "bytes", ...extraRequired],
    ["mediaType", ...extraOptional],
    locator,
  );
  checkPath(obj.path, `${locator}.path`);
  checkDigest(obj.sha256, `${locator}.sha256`);
  checkBytes(obj.bytes, `${locator}.bytes`);
  checkOptionalString(obj, "mediaType", locator);
  return obj;
}

export function checkEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  locator: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ReleaseInputError(`${locator} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

export function checkStringArray(value: unknown, locator: string): string[] {
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const item = checkString(value[index], `${locator}[${index}]`);
    if (seen.has(item)) throw new ReleaseInputError(`${locator} contains duplicate entry: ${item}`);
    seen.add(item);
  }
  return value as string[];
}

/** Validate an `evidence.release/1` dossier envelope. Throws `ReleaseInputError`. */
export function parseReleaseDossier(data: unknown): ReleaseDossier {
  const dossier = checkObject(data, "dossier");
  checkFields(
    dossier,
    ["schema", "releaseId", "createdAt", "subject", "signature"],
    [
      "source",
      "build",
      "policy",
      "annexes",
      "approvals",
      "deployment",
      "sensitivity",
      "customerAcceptance",
      "clauses",
      "chain",
    ],
    "dossier",
  );
  if (dossier.schema !== RELEASE_DOSSIER_SCHEMA) {
    throw new ReleaseInputError(`unsupported dossier schema: ${String(dossier.schema)}`);
  }
  checkString(dossier.releaseId, "releaseId");
  checkTimestamp(dossier.createdAt, "createdAt");

  const subject = checkObject(dossier.subject, "subject");
  checkFields(subject, ["product", "version", "commit"], [], "subject");
  checkString(subject.product, "subject.product");
  checkString(subject.version, "subject.version");
  checkCommit(subject.commit, "subject.commit");

  if ("source" in dossier) {
    const source = checkObject(dossier.source, "source");
    checkFields(source, ["reviewDiff", "treeDigest"], ["attestedSourceDigest"], "source");
    checkArtifactRef(source.reviewDiff, "source.reviewDiff", ["baseCommit", "headCommit"]);
    const reviewDiff = source.reviewDiff as Record<string, unknown>;
    checkCommit(reviewDiff.baseCommit, "source.reviewDiff.baseCommit");
    checkCommit(reviewDiff.headCommit, "source.reviewDiff.headCommit");
    checkDigest(source.treeDigest, "source.treeDigest");
    if ("attestedSourceDigest" in source) {
      checkDigest(source.attestedSourceDigest, "source.attestedSourceDigest");
    }
  }

  if ("build" in dossier) {
    const build = checkObject(dossier.build, "build");
    checkFields(
      build,
      ["provenance", "imageDigest"],
      ["builderId", "reproducible", "reproducibility"],
      "build",
    );
    checkArtifactRef(build.provenance, "build.provenance");
    checkDigest(build.imageDigest, "build.imageDigest");
    checkOptionalString(build, "builderId", "build");
    if ("reproducible" in build && typeof build.reproducible !== "boolean") {
      throw new ReleaseInputError("build.reproducible must be a boolean");
    }
    if ("reproducibility" in build) {
      checkArtifactRef(build.reproducibility, "build.reproducibility");
    }
  }

  if ("policy" in dossier) {
    const policy = checkObject(dossier.policy, "policy");
    checkFields(policy, ["policyId", "version", "digest", "head"], ["artifact"], "policy");
    checkString(policy.policyId, "policy.policyId");
    checkString(policy.version, "policy.version");
    checkDigest(policy.digest, "policy.digest");
    checkDigest(policy.head, "policy.head");
    if ("artifact" in policy) checkArtifactRef(policy.artifact, "policy.artifact");
  }

  if ("annexes" in dossier) {
    if (!Array.isArray(dossier.annexes)) throw new ReleaseInputError("annexes must be an array");
    dossier.annexes.forEach((entry, index) => {
      const locator = `annexes[${index}]`;
      const annex = checkObject(entry, locator);
      checkFields(annex, ["id", "kind", "path", "sha256", "bytes"], ["mediaType", "description"], locator);
      checkString(annex.id, `${locator}.id`);
      checkEnum(annex.kind, RELEASE_ANNEX_KINDS, `${locator}.kind`);
      checkPath(annex.path, `${locator}.path`);
      checkDigest(annex.sha256, `${locator}.sha256`);
      checkBytes(annex.bytes, `${locator}.bytes`);
      checkOptionalString(annex, "mediaType", locator);
      checkOptionalString(annex, "description", locator);
    });
  }

  if ("approvals" in dossier) {
    if (!Array.isArray(dossier.approvals)) throw new ReleaseInputError("approvals must be an array");
    dossier.approvals.forEach((entry, index) => {
      const locator = `approvals[${index}]`;
      const approval = checkObject(entry, locator);
      checkFields(approval, ["role", "identity", "approvedAt"], ["keyId", "note"], locator);
      checkEnum(approval.role, RELEASE_APPROVAL_ROLES, `${locator}.role`);
      checkString(approval.identity, `${locator}.identity`);
      checkTimestamp(approval.approvedAt, `${locator}.approvedAt`);
      checkOptionalString(approval, "keyId", locator);
      checkOptionalString(approval, "note", locator);
    });
  }

  if ("deployment" in dossier) {
    const deployment = checkObject(dossier.deployment, "deployment");
    checkFields(
      deployment,
      ["environment", "target", "deployer", "deployedAt", "outcome"],
      [],
      "deployment",
    );
    checkString(deployment.environment, "deployment.environment");
    checkString(deployment.target, "deployment.target");
    const deployer = checkObject(deployment.deployer, "deployment.deployer");
    checkFields(deployer, ["identity"], ["keyId"], "deployment.deployer");
    checkString(deployer.identity, "deployment.deployer.identity");
    checkOptionalString(deployer, "keyId", "deployment.deployer");
    checkTimestamp(deployment.deployedAt, "deployment.deployedAt");
    const outcome = checkObject(deployment.outcome, "deployment.outcome");
    checkFields(outcome, ["status", "observedAt", "digest"], ["observer"], "deployment.outcome");
    checkEnum(outcome.status, RELEASE_OUTCOME_STATUSES, "deployment.outcome.status");
    checkTimestamp(outcome.observedAt, "deployment.outcome.observedAt");
    checkDigest(outcome.digest, "deployment.outcome.digest");
    checkOptionalString(outcome, "observer", "deployment.outcome");
  }

  if ("sensitivity" in dossier) {
    const sensitivity = checkObject(dossier.sensitivity, "sensitivity");
    checkFields(
      sensitivity,
      ["classification", "containsPersonalData", "containsSecrets", "manifest"],
      ["personalDataBasis"],
      "sensitivity",
    );
    checkEnum(sensitivity.classification, RELEASE_CLASSIFICATIONS, "sensitivity.classification");
    if (typeof sensitivity.containsPersonalData !== "boolean") {
      throw new ReleaseInputError("sensitivity.containsPersonalData must be a boolean");
    }
    if (typeof sensitivity.containsSecrets !== "boolean") {
      throw new ReleaseInputError("sensitivity.containsSecrets must be a boolean");
    }
    checkOptionalString(sensitivity, "personalDataBasis", "sensitivity");
    if (!Array.isArray(sensitivity.manifest)) {
      throw new ReleaseInputError("sensitivity.manifest must be an array");
    }
    sensitivity.manifest.forEach((entry, index) => {
      const locator = `sensitivity.manifest[${index}]`;
      const item = checkObject(entry, locator);
      checkFields(item, ["path", "classification", "sha256"], [], locator);
      checkPath(item.path, `${locator}.path`);
      checkEnum(item.classification, RELEASE_CLASSIFICATIONS, `${locator}.classification`);
      checkDigest(item.sha256, `${locator}.sha256`);
    });
  }

  if ("customerAcceptance" in dossier) {
    const acceptance = checkObject(dossier.customerAcceptance, "customerAcceptance");
    checkFields(
      acceptance,
      ["status"],
      ["acceptedBy", "acceptedAt", "reference", "reviewer", "reason"],
      "customerAcceptance",
    );
    checkEnum(acceptance.status, RELEASE_ACCEPTANCE_STATUSES, "customerAcceptance.status");
    checkOptionalString(acceptance, "acceptedBy", "customerAcceptance");
    checkOptionalTimestamp(acceptance, "acceptedAt", "customerAcceptance");
    checkOptionalString(acceptance, "reference", "customerAcceptance");
    checkOptionalString(acceptance, "reviewer", "customerAcceptance");
    checkOptionalString(acceptance, "reason", "customerAcceptance");
  }

  if ("clauses" in dossier) {
    const clauses = checkObject(dossier.clauses, "clauses");
    for (const [id, value] of Object.entries(clauses)) {
      checkString(id, "clauses key");
      const locator = `clauses.${id}`;
      const declaration = checkObject(value, locator);
      checkFields(
        declaration,
        ["status"],
        ["ref", "digest", "reviewer", "reason", "scope"],
        locator,
      );
      checkEnum(declaration.status, RELEASE_CLAUSE_STATUSES, `${locator}.status`);
      if ("ref" in declaration) checkPath(declaration.ref, `${locator}.ref`);
      if ("digest" in declaration) checkDigest(declaration.digest, `${locator}.digest`);
      checkOptionalString(declaration, "reviewer", locator);
      checkOptionalString(declaration, "reason", locator);
      checkOptionalString(declaration, "scope", locator);
    }
  }

  if ("chain" in dossier) {
    const chain = checkObject(dossier.chain, "chain");
    checkFields(chain, ["ledger", "checkpoint"], [], "chain");
    checkArtifactRef(chain.ledger, "chain.ledger");
    checkArtifactRef(chain.checkpoint, "chain.checkpoint");
  }

  if (dossier.signature !== null) {
    const signature = checkObject(dossier.signature, "signature");
    checkFields(signature, ["alg", "kid", "value"], [], "signature");
    if (signature.alg !== "Ed25519") {
      throw new ReleaseInputError("signature.alg must be Ed25519");
    }
    checkString(signature.kid, "signature.kid");
    if (typeof signature.value !== "string" || !BASE64URL_RE.test(signature.value)) {
      throw new ReleaseInputError("signature.value must be base64url text");
    }
  }

  return dossier as unknown as ReleaseDossier;
}

/** Validate an `evidence.release-profile/1` profile. Throws `ReleaseInputError`. */
export function parseReleaseProfile(data: unknown): ReleaseProfile {
  const profile = checkObject(data, "profile");
  checkFields(
    profile,
    ["schema", "profileId", "version", "required"],
    ["description", "expected"],
    "profile",
  );
  if (profile.schema !== RELEASE_PROFILE_SCHEMA) {
    throw new ReleaseInputError(`unsupported profile schema: ${String(profile.schema)}`);
  }
  checkString(profile.profileId, "profile.profileId");
  checkString(profile.version, "profile.version");
  checkOptionalString(profile, "description", "profile");

  const required = checkObject(profile.required, "profile.required");
  checkFields(required, [], ["clauses", "artifacts"], "profile.required");
  if ("clauses" in required) checkStringArray(required.clauses, "profile.required.clauses");
  if ("artifacts" in required) checkStringArray(required.artifacts, "profile.required.artifacts");

  if ("expected" in profile) {
    const expected = checkObject(profile.expected, "profile.expected");
    checkFields(
      expected,
      [],
      ["policyDigest", "policyHead", "imageDigest", "sourceCommit", "treeDigest"],
      "profile.expected",
    );
    for (const key of ["policyDigest", "policyHead", "imageDigest", "treeDigest"] as const) {
      if (key in expected) checkDigest(expected[key], `profile.expected.${key}`);
    }
    if ("sourceCommit" in expected) {
      checkCommit(expected.sourceCommit, "profile.expected.sourceCommit");
    }
  }

  return profile as unknown as ReleaseProfile;
}

/** Validate an `evidence.trust-store/1` trust store. Throws `ReleaseInputError`. */
export function parseReleaseTrustStore(data: unknown): ReleaseTrustStore {
  const store = checkObject(data, "trust store");
  checkFields(store, ["schema", "keys"], [], "trust store");
  if (store.schema !== RELEASE_TRUST_STORE_SCHEMA) {
    throw new ReleaseInputError(`unsupported trust store schema: ${String(store.schema)}`);
  }
  if (!Array.isArray(store.keys)) throw new ReleaseInputError("trust store.keys must be an array");

  const keyIds = new Set<string>();
  const fingerprints = new Set<string>();
  store.keys.forEach((entry, index) => {
    const locator = `trust store.keys[${index}]`;
    const key = checkObject(entry, locator);
    checkFields(
      key,
      ["keyId", "algorithm", "publicKeyPem", "status"],
      ["notBefore", "notAfter", "revokedAt", "revocationReason"],
      locator,
    );
    const keyId = checkString(key.keyId, `${locator}.keyId`);
    if (keyIds.has(keyId)) throw new ReleaseInputError(`duplicate trust store keyId: ${keyId}`);
    keyIds.add(keyId);
    if (key.algorithm !== "Ed25519") {
      throw new ReleaseInputError(`${locator}.algorithm must be Ed25519`);
    }
    if (key.status !== "active" && key.status !== "revoked") {
      throw new ReleaseInputError(`${locator}.status must be active or revoked`);
    }
    const pem = checkString(key.publicKeyPem, `${locator}.publicKeyPem`);
    const trimmedPem = pem.trim();
    if (
      !trimmedPem.startsWith("-----BEGIN PUBLIC KEY-----") ||
      !trimmedPem.endsWith("-----END PUBLIC KEY-----")
    ) {
      throw new ReleaseInputError(
        `${locator}.publicKeyPem must be a public key PEM (BEGIN PUBLIC KEY); private key material is rejected`,
      );
    }
    let fingerprint: string;
    try {
      const keyObject = createPublicKey(pem);
      if (keyObject.type !== "public" || keyObject.asymmetricKeyType !== "ed25519") {
        throw new Error("not an Ed25519 public key");
      }
      fingerprint = publicKeyFingerprint(keyObject);
    } catch (error) {
      throw new ReleaseInputError(
        `${locator}.publicKeyPem is not a valid Ed25519 public key: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (fingerprints.has(fingerprint)) {
      throw new ReleaseInputError(`duplicate public key material in trust store: ${keyId}`);
    }
    fingerprints.add(fingerprint);

    for (const field of ["notBefore", "notAfter", "revokedAt"] as const) {
      if (field in key && key[field] !== null) {
        checkTimestamp(key[field], `${locator}.${field}`);
      }
    }
    if ("revocationReason" in key && key.revocationReason !== null) {
      checkString(key.revocationReason, `${locator}.revocationReason`);
    }
    if (
      typeof key.notBefore === "string" &&
      typeof key.notAfter === "string" &&
      (parseTimestampMicros(key.notBefore) ?? 0) >= (parseTimestampMicros(key.notAfter) ?? 0)
    ) {
      throw new ReleaseInputError(`${locator}.notBefore must be earlier than notAfter`);
    }
  });

  return store as unknown as ReleaseTrustStore;
}

/**
 * First clock-policy failure for a trust key at `nowMicros`, or `null`.
 * Precedence: malformed timestamp, revoked status without a revocation
 * instant (revoked for all time), revoked at/after `revokedAt`, not-yet-valid,
 * expired (`now >= notAfter`). Equality at `notAfter` is already expired. A
 * key revoked with `revokedAt` remains valid for signatures made before
 * `revokedAt` (historical trust).
 */
export function releaseKeyValidityError(
  key: ReleaseTrustKey,
  nowMicros: number,
): string | null {
  const notBefore = key.notBefore == null ? null : parseTimestampMicros(key.notBefore);
  const notAfter = key.notAfter == null ? null : parseTimestampMicros(key.notAfter);
  const revokedAt = key.revokedAt == null ? null : parseTimestampMicros(key.revokedAt);
  if (
    (key.notBefore != null && notBefore === null) ||
    (key.notAfter != null && notAfter === null) ||
    (key.revokedAt != null && revokedAt === null)
  ) {
    return "invalid_key_timestamp";
  }
  if (key.status === "revoked" && revokedAt === null) return "key_revoked";
  if (revokedAt !== null && nowMicros >= revokedAt) return "key_revoked";
  if (notBefore !== null && nowMicros < notBefore) return "key_not_yet_valid";
  if (notAfter !== null && nowMicros >= notAfter) return "key_expired";
  return null;
}

/** Build an unsigned `evidence.release/1` dossier. Validates the envelope shape. */
export function createReleaseDossier(input: ReleaseDossierInput): ReleaseDossier {
  if (!isRecord(input)) throw new ReleaseInputError("dossier input must be an object");
  const dossier: ReleaseDossier = {
    schema: RELEASE_DOSSIER_SCHEMA,
    releaseId: input.releaseId,
    createdAt: input.createdAt ?? new Date().toISOString(),
    subject: input.subject,
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.build !== undefined ? { build: input.build } : {}),
    ...(input.policy !== undefined ? { policy: input.policy } : {}),
    ...(input.annexes !== undefined ? { annexes: input.annexes } : {}),
    ...(input.approvals !== undefined ? { approvals: input.approvals } : {}),
    ...(input.deployment !== undefined ? { deployment: input.deployment } : {}),
    ...(input.sensitivity !== undefined ? { sensitivity: input.sensitivity } : {}),
    ...(input.customerAcceptance !== undefined
      ? { customerAcceptance: input.customerAcceptance }
      : {}),
    ...(input.clauses !== undefined ? { clauses: input.clauses } : {}),
    ...(input.chain !== undefined ? { chain: input.chain } : {}),
    signature: null,
  };
  return parseReleaseDossier(dossier);
}

/** `sha256:<hex>` over the canonical JSON of the dossier without `signature`. */
export function releaseDossierDigest(dossier: ReleaseDossier | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = dossier as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical dossier payload (everything except `signature`). */
export function signReleaseDossier(
  dossier: ReleaseDossier,
  privateKey: string | KeyObject,
  keyId: string,
): ReleaseDossier {
  const parsed = parseReleaseDossier(dossier);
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
