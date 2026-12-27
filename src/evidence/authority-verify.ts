/**
 * Offline verifier for the G2 authority layer: pinned root of trust,
 * authority policy signature, key lifecycle (epochs, rotation overlap,
 * revocation, validity windows), role/authority grants, four-eyes
 * separation and historical trust at each signature's signing time.
 *
 * `verified` means every integrity, lifecycle, authority and separation
 * check passed. `legal_conformance` is always `NOT_ASSESSED`; verification
 * is offline and the caller-supplied clock is not trusted time.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { parseTimestampMicros } from "../receipts/trust-store.js";
import { canonicalizeJcs, publicKeyFingerprint } from "./canonical.js";
import {
  AUTHORITY_VERIFICATION_SCHEMA,
  RELEASE_AUTHORITY_VERIFICATION_SCHEMA,
  authorityGrantStateAt,
  authorityKeyStateAt,
  authorityPolicyDigest,
  authorityPolicyStateAt,
  authorityTrustStore,
  evaluateAuthority,
  parseAuthorityAttestation,
  parseAuthorityPolicy,
  type AuthorityGrantStateResult,
  type AuthorityKeyState,
  type AuthorityKeyStateResult,
  type AuthorityPolicy,
  type AuthorityRole,
} from "./authority.js";
import {
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  parseReleaseDossier,
  releaseDossierDigest,
  type ReleaseTrustKey,
} from "./release-dossier.js";
import {
  escapeReleaseReportText,
  verifyReleaseDossier,
  type ReleaseVerificationReport,
} from "./release-verify.js";

export type AuthorityCheckCategory = "integrity" | "authority" | "lifecycle" | "separation";
export type AuthorityCheckResult = "PASS" | "FAIL" | "WARN";

export interface AuthorityCheck {
  id: string;
  category: AuthorityCheckCategory;
  result: AuthorityCheckResult;
  detail: string;
}

export interface AuthorityKeySummary {
  keyId: string;
  epoch: number;
  status: "active" | "revoked";
  notBefore: string;
  notAfter: string | null;
  revokedAt: string | null;
  rotatedFrom: string | null;
  rotatedTo: string | null;
  stateAtVerification: AuthorityKeyState;
}

export interface AuthorityApprovalEvaluation {
  role: AuthorityRole;
  identity: string;
  approvedAt: string;
  keyId: string | null;
  authorized: boolean;
  authorityId: string | null;
  workloadIdentity: string | null;
  customerRole: string | null;
  reason: string;
  detail: string;
  grantStateAtSigning: string | null;
  grantStateAtVerification: string | null;
  keyStateAtSigning: AuthorityKeyState | null;
  keyStateAtVerification: AuthorityKeyState | null;
}

export interface AuthorityAttestationEvaluation {
  attestationId: string;
  subject: string;
  role: AuthorityRole;
  workloadIdentity: string;
  customerRole: string;
  subjectDigest: string;
  issuedAt: string;
  keyId: string | null;
  authorized: boolean;
  authorityId: string | null;
  reason: string;
  detail: string;
  grantStateAtSigning: string | null;
  grantStateAtVerification: string | null;
  keyStateAtSigning: AuthorityKeyState | null;
  keyStateAtVerification: AuthorityKeyState | null;
}

export interface AuthorityVerificationReport {
  schema: typeof AUTHORITY_VERIFICATION_SCHEMA;
  subject:
    | {
        kind: "attestation";
        attestationId: string;
        subjectDigest: string;
        expectedSubjectDigest: string | null;
      }
    | { kind: "release-dossier"; releaseId: string; releaseDigest: string };
  policy: {
    policyId: string;
    version: string;
    policyDigest: string;
    rootKeyId: string;
    rootFingerprint: string;
  };
  verified: boolean;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  checkedAt: string;
  trustedTime: false;
  checks: AuthorityCheck[];
  approvals: AuthorityApprovalEvaluation[];
  attestation: AuthorityAttestationEvaluation | null;
  keys: AuthorityKeySummary[];
  errors: string[];
  warnings: string[];
  limitations: string[];
}

export interface ReleaseAuthorityVerificationReport {
  schema: typeof RELEASE_AUTHORITY_VERIFICATION_SCHEMA;
  subject: { kind: "release-dossier"; releaseId: string; releaseDigest: string };
  policy: AuthorityVerificationReport["policy"];
  verified: boolean;
  complete: boolean;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  checkedAt: string;
  trustedTime: false;
  release: ReleaseVerificationReport;
  authority: AuthorityVerificationReport;
  errors: string[];
  warnings: string[];
  limitations: string[];
}

export interface AuthorityVerifyOptions {
  /** Pinned root public key PEM, provisioned out of band. */
  rootPublicKeyPem: string;
  /** Optional pinned root key id; must match `policy.root.keyId`. */
  rootKeyId?: string;
  /** Optional pinned root fingerprint (`key:sha256:<hex>`). */
  rootFingerprint?: string;
  /** Verification clock (RFC 3339 string or Date); defaults to the system clock. */
  now?: string | Date;
  /** Maximum allowed future skew in milliseconds (default 120000). */
  maxFutureSkewMs?: number;
  /** Expected payload digest for attestation verification. */
  expectedSubjectDigest?: string;
}

export interface ReleaseAuthorityVerifyOptions extends AuthorityVerifyOptions {
  /** Directory relative annex/ref paths resolve against. */
  dossierDir: string;
  /** Display path recorded in the release report. */
  dossierPath?: string;
  /** External anchor (`evidence.anchor/1`) supplied separately from the dossier package. */
  anchor?: unknown;
  /** Path of the anchor file; an anchor inside `dossierDir` is not detached. */
  anchorPath?: string;
  /** Deployed-instance receipt (`evidence.deployment/1`) verified against the release digest. */
  deployment?: unknown;
  /** Rollback/kill receipt (`evidence.rollback/1`) verified against the release digest. */
  rollback?: unknown;
  /** Optional maximum anchor age in milliseconds relative to the verification clock. */
  maxAnchorAgeMs?: number;
}

const AUTHORITY_LIMITATIONS = [
  "Offline authority verification checks the pinned root, policy signature, key lifecycle, role/authority grants and separation-of-duties rules only; it does not establish legal conformance, certification, factual truth, or that a deployed control works.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time.",
  "A valid signature proves integrity and key possession; authorization additionally requires a matching authority grant, workload identity, customer role and valid-at time from the out-of-band authority policy.",
  "Historical verification evaluates each signature against the key and grant state at its signing time; a key or grant that is expired or revoked at verification time is reported as a warning, not silently accepted or retried.",
] as const;

const COMBINED_LIMITATIONS = [
  ...AUTHORITY_LIMITATIONS,
  "Release integrity and profile completeness are reported separately from authority verification; both must pass for verified and complete to be true.",
] as const;

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;

class CheckCollector {
  readonly items: AuthorityCheck[] = [];

  add(id: string, category: AuthorityCheckCategory, ok: boolean, detail: string): void {
    this.items.push({ id, category, result: ok ? "PASS" : "FAIL", detail });
  }

  pass(id: string, category: AuthorityCheckCategory, detail: string): void {
    this.items.push({ id, category, result: "PASS", detail });
  }

  fail(id: string, category: AuthorityCheckCategory, detail: string): void {
    this.items.push({ id, category, result: "FAIL", detail });
  }

  warn(id: string, category: AuthorityCheckCategory, detail: string): void {
    this.items.push({ id, category, result: "WARN", detail });
  }
}

interface ParsedRootKey {
  keyObject: KeyObject;
  fingerprint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveNow(now: string | Date | undefined): number {
  if (now === undefined) return Date.now();
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) throw new ReleaseInputError("invalid verification time");
    return ms;
  }
  const micros = parseTimestampMicros(now);
  if (micros === null) {
    throw new ReleaseInputError("verification time must be an RFC 3339 timestamp");
  }
  return Math.floor(micros / 1000);
}

function timestampMs(value: string): number {
  return Math.floor((parseTimestampMicros(value) ?? 0) / 1000);
}

function parseRootPublicKey(pem: unknown): ParsedRootKey {
  if (typeof pem !== "string") {
    throw new ReleaseInputError("root public key must be a PEM string");
  }
  const trimmed = pem.trim();
  if (
    !trimmed.startsWith("-----BEGIN PUBLIC KEY-----") ||
    !trimmed.endsWith("-----END PUBLIC KEY-----")
  ) {
    throw new ReleaseInputError(
      "root public key must be a public key PEM (BEGIN PUBLIC KEY); private key material is rejected",
    );
  }
  let keyObject: KeyObject;
  try {
    keyObject = createPublicKey(trimmed);
    if (keyObject.type !== "public" || keyObject.asymmetricKeyType !== "ed25519") {
      throw new Error("not an Ed25519 public key");
    }
  } catch (error) {
    throw new ReleaseInputError(
      `root public key is not a valid Ed25519 public key: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { keyObject, fingerprint: publicKeyFingerprint(keyObject) };
}

function decodeBase64UrlSignature(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== 64 || bytes.toString("base64url") !== value) return null;
  return bytes;
}

function verifyEd25519(
  payload: string,
  publicKey: KeyObject | string,
  signature: string,
): boolean {
  const sigBytes = decodeBase64UrlSignature(signature);
  if (sigBytes === null) return false;
  try {
    const keyObject = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
    return cryptoVerify(null, Buffer.from(payload, "utf8"), keyObject, sigBytes);
  } catch {
    return false;
  }
}

interface PolicyVerificationContext {
  policy: AuthorityPolicy;
  policyDigest: string;
  rootFingerprint: string;
  nowMs: number;
  nowMicros: number;
  maxFutureSkewMs: number;
}

function verifyPolicyRootAndSignature(
  policy: AuthorityPolicy,
  root: ParsedRootKey,
  options: AuthorityVerifyOptions,
  nowMs: number,
  maxFutureSkewMs: number,
  checks: CheckCollector,
): PolicyVerificationContext {
  const nowMicros = nowMs * 1000;
  const policyDigest = authorityPolicyDigest(policy);

  const fingerprintOk = policy.root.fingerprint === root.fingerprint;
  checks.add(
    "authority.root_fingerprint",
    "integrity",
    fingerprintOk,
    fingerprintOk
      ? `policy root fingerprint matches pinned root key ${root.fingerprint}`
      : `policy root fingerprint ${policy.root.fingerprint} does not match pinned root key ${root.fingerprint}`,
  );

  if (options.rootKeyId !== undefined) {
    const keyIdOk = policy.root.keyId === options.rootKeyId;
    checks.add(
      "authority.root_key_id",
      "integrity",
      keyIdOk,
      keyIdOk
        ? `policy root key id ${policy.root.keyId} matches pinned root key id`
        : `policy root key id ${policy.root.keyId} does not match pinned root key id ${options.rootKeyId}`,
    );
  }
  if (options.rootFingerprint !== undefined) {
    const pinOk = root.fingerprint === options.rootFingerprint;
    checks.add(
      "authority.root_fingerprint_pin",
      "integrity",
      pinOk,
      pinOk
        ? `pinned root key matches expected fingerprint ${options.rootFingerprint}`
        : `pinned root key fingerprint ${root.fingerprint} does not match expected ${options.rootFingerprint}`,
    );
  }

  const rootCollisions = policy.keys.filter(
    (key) => publicKeyFingerprint(key.publicKeyPem) === root.fingerprint,
  );
  if (rootCollisions.length > 0) {
    checks.fail(
      "authority.root_distinct",
      "integrity",
      `root key must not be used as an operational signing key: ${rootCollisions
        .map((key) => key.keyId)
        .join(", ")}`,
    );
  } else {
    checks.pass(
      "authority.root_distinct",
      "integrity",
      `root key is distinct from ${policy.keys.length} operational key(s)`,
    );
  }

  if (policy.signature === null) {
    checks.fail("authority.policy_signature", "integrity", "authority policy is unsigned");
  } else if (policy.signature.kid !== policy.root.keyId) {
    checks.fail(
      "authority.policy_signature",
      "integrity",
      `policy signature kid ${policy.signature.kid} does not match root keyId ${policy.root.keyId}`,
    );
  } else {
    const { signature: _signature, ...payload } = policy;
    const ok = verifyEd25519(canonicalizeJcs(payload), root.keyObject, policy.signature.value);
    checks.add(
      "authority.policy_signature",
      "integrity",
      ok,
      ok
        ? `Ed25519 policy signature verified with pinned root key ${policy.root.keyId}`
        : "policy signature verification failed under the pinned root key",
    );
  }

  const policyState = authorityPolicyStateAt(policy, nowMicros);
  if (policyState.valid) {
    checks.pass(
      "authority.policy_validity",
      "lifecycle",
      "authority policy is valid at the verification time",
    );
  } else {
    checks.fail(
      "authority.policy_validity",
      "lifecycle",
      `${policyState.reason}: authority policy ${policy.policyId} at verification time`,
    );
  }

  const issuedMs = timestampMs(policy.issuedAt);
  if (issuedMs > nowMs + maxFutureSkewMs) {
    checks.fail(
      "authority.policy_time",
      "integrity",
      "authority policy issuedAt is in the future of the verification clock",
    );
  } else {
    checks.pass(
      "authority.policy_time",
      "integrity",
      "authority policy issuedAt is not in the future of the verification clock",
    );
  }

  const epochs = new Set(policy.keys.map((key) => key.epoch));
  // Rotation-chain consistency (reciprocal links, strictly increasing epochs,
  // one grant per key) is enforced by parseAuthorityPolicy before this check;
  // this PASS summarizes the parsed policy's key inventory and cannot fail.
  checks.pass(
    "lifecycle.keys",
    "lifecycle",
    `${policy.keys.length} key(s) across ${epochs.size} epoch(s); rotation chains validated at policy parse time`,
  );

  return { policy, policyDigest, rootFingerprint: root.fingerprint, nowMs, nowMicros, maxFutureSkewMs };
}

function keySummaries(policy: AuthorityPolicy, nowMicros: number): AuthorityKeySummary[] {
  return policy.keys.map((key) => ({
    keyId: key.keyId,
    epoch: key.epoch,
    status: key.status,
    notBefore: key.notBefore,
    notAfter: key.notAfter ?? null,
    revokedAt: key.revokedAt ?? null,
    rotatedFrom: key.rotatedFrom ?? null,
    rotatedTo: key.rotatedTo ?? null,
    stateAtVerification: authorityKeyStateAt(key, nowMicros).state,
  }));
}

function buildReport(
  subject: AuthorityVerificationReport["subject"],
  ctx: PolicyVerificationContext,
  checks: CheckCollector,
  approvals: AuthorityApprovalEvaluation[],
  attestation: AuthorityAttestationEvaluation | null,
): AuthorityVerificationReport {
  const errors = checks.items
    .filter((check) => check.result === "FAIL")
    .map((check) => `${check.id}: ${check.detail}`);
  const warnings = checks.items
    .filter((check) => check.result === "WARN")
    .map((check) => `${check.id}: ${check.detail}`);
  const verified = !checks.items.some((check) => check.result === "FAIL");
  return {
    schema: AUTHORITY_VERIFICATION_SCHEMA,
    subject,
    policy: {
      policyId: ctx.policy.policyId,
      version: ctx.policy.version,
      policyDigest: ctx.policyDigest,
      rootKeyId: ctx.policy.root.keyId,
      rootFingerprint: ctx.rootFingerprint,
    },
    verified,
    legal_conformance: LEGAL_CONFORMANCE,
    checkedAt: new Date(ctx.nowMs).toISOString(),
    trustedTime: false,
    checks: checks.items,
    approvals,
    attestation,
    keys: keySummaries(ctx.policy, ctx.nowMicros),
    errors,
    warnings,
    limitations: [...AUTHORITY_LIMITATIONS],
  };
}

interface SignerBindingResult {
  bound: boolean;
  authorityId: string | null;
  detail: string;
  grantStateAtVerification: AuthorityGrantStateResult | null;
}

const RELEASE_SIGNER_ROLES: readonly AuthorityRole[] = ["author", "issue_authority"];

function evaluateSignerBinding(
  policy: AuthorityPolicy,
  keyId: string,
  atMicros: number,
  nowMicros: number,
): SignerBindingResult {
  const grants = policy.authorities.filter((grant) => grant.keyIds.includes(keyId));
  if (grants.length === 0) {
    return {
      bound: false,
      authorityId: null,
      detail: `key ${keyId} is not bound to any authority grant`,
      grantStateAtVerification: null,
    };
  }
  const signerGrants = grants.filter((grant) =>
    grant.roles.some((role) => RELEASE_SIGNER_ROLES.includes(role)),
  );
  if (signerGrants.length === 0) {
    const first = grants[0]!;
    return {
      bound: false,
      authorityId: first.authorityId,
      detail: `key ${keyId} is bound to authority ${first.authorityId} with roles ${first.roles.join(", ")}, none of which is a release-authority role (${RELEASE_SIGNER_ROLES.join(", ")})`,
      grantStateAtVerification: authorityGrantStateAt(first, nowMicros),
    };
  }
  for (const grant of signerGrants) {
    const state = authorityGrantStateAt(grant, atMicros);
    if (state.valid) {
      return {
        bound: true,
        authorityId: grant.authorityId,
        detail: `signing key ${keyId} is bound to authority ${grant.authorityId} (subject ${grant.subject}, roles ${grant.roles.join(", ")}) valid at signing time`,
        grantStateAtVerification: authorityGrantStateAt(grant, nowMicros),
      };
    }
  }
  const first = signerGrants[0]!;
  const state = authorityGrantStateAt(first, atMicros);
  return {
    bound: false,
    authorityId: first.authorityId,
    detail: `${state.reason}: authority ${first.authorityId} for signing key ${keyId} at signing time`,
    grantStateAtVerification: authorityGrantStateAt(first, nowMicros),
  };
}

/** Verify one `evidence.authority-attestation/1` against a pinned authority policy. */
export function verifyAuthorityAttestation(
  attestationInput: unknown,
  policyInput: unknown,
  options: AuthorityVerifyOptions,
): AuthorityVerificationReport {
  const attestation = parseAuthorityAttestation(attestationInput);
  const policy = parseAuthorityPolicy(policyInput);
  if (!isRecord(options) || typeof options.rootPublicKeyPem !== "string") {
    throw new ReleaseInputError("rootPublicKeyPem is required");
  }
  const root = parseRootPublicKey(options.rootPublicKeyPem);
  const nowMs = resolveNow(options.now);
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  if (
    options.expectedSubjectDigest !== undefined &&
    !SHA256_RE.test(options.expectedSubjectDigest)
  ) {
    throw new ReleaseInputError("expectedSubjectDigest must be a sha256:<64 hex> digest");
  }
  const checks = new CheckCollector();
  const ctx = verifyPolicyRootAndSignature(policy, root, options, nowMs, maxFutureSkewMs, checks);

  const issuedMs = timestampMs(attestation.issuedAt);
  if (issuedMs > nowMs + maxFutureSkewMs) {
    checks.fail(
      "time.skew",
      "integrity",
      "attestation issuedAt is in the future of the verification clock",
    );
  } else {
    checks.pass(
      "time.skew",
      "integrity",
      "attestation issuedAt is not in the future of the verification clock",
    );
  }

  const signature = attestation.signature;
  let keyStateAtSigning: AuthorityKeyStateResult | null = null;
  let keyStateAtVerification: AuthorityKeyStateResult | null = null;
  if (signature === null) {
    checks.fail("attestation.signature", "integrity", "attestation is unsigned");
  } else {
    const key = policy.keys.find((entry) => entry.keyId === signature.kid) ?? null;
    if (!key) {
      checks.fail("attestation.signature", "integrity", `unknown key: ${signature.kid}`);
    } else {
      const { signature: _signature, ...payload } = attestation;
      const sigOk = verifyEd25519(canonicalizeJcs(payload), key.publicKeyPem, signature.value);
      checks.add(
        "attestation.signature",
        "integrity",
        sigOk,
        sigOk
          ? `Ed25519 signature verified with key ${key.keyId}`
          : "signature verification failed",
      );
      const issuedMicros = parseTimestampMicros(attestation.issuedAt)!;
      keyStateAtSigning = authorityKeyStateAt(key, issuedMicros);
      if (keyStateAtSigning.valid) {
        checks.pass(
          "lifecycle.attestation_key_at_signing",
          "lifecycle",
          `key ${key.keyId} (epoch ${key.epoch}) is valid at signing time ${attestation.issuedAt}`,
        );
      } else {
        checks.fail(
          "lifecycle.attestation_key_at_signing",
          "lifecycle",
          `${keyStateAtSigning.reason}: ${key.keyId} at ${attestation.issuedAt}`,
        );
      }
      keyStateAtVerification = authorityKeyStateAt(key, ctx.nowMicros);
      if (keyStateAtVerification.valid) {
        checks.pass(
          "lifecycle.attestation_key_at_verification",
          "lifecycle",
          `key ${key.keyId} is valid at the verification time`,
        );
      } else {
        checks.warn(
          "lifecycle.attestation_key_at_verification",
          "lifecycle",
          `key ${key.keyId} is ${keyStateAtVerification.state} at the verification time${
            keyStateAtSigning.valid
              ? ` but was valid at signing time ${attestation.issuedAt}`
              : ""
          }`,
        );
      }
    }
  }

  const evaluation = evaluateAuthority(policy, {
    subject: attestation.subject,
    role: attestation.role,
    workloadIdentity: attestation.workloadIdentity,
    customerRole: attestation.customerRole,
    keyId: signature?.kid ?? null,
    at: attestation.issuedAt,
    nowMicros: ctx.nowMicros,
  });
  checks.add("authority.attestation", "authority", evaluation.authorized, evaluation.detail);
  if (evaluation.authorized && evaluation.grantStateAtVerification) {
    if (evaluation.grantStateAtVerification.valid) {
      checks.pass(
        "lifecycle.attestation_grant_at_verification",
        "lifecycle",
        `authority ${evaluation.authorityId} is valid at the verification time`,
      );
    } else {
      checks.warn(
        "lifecycle.attestation_grant_at_verification",
        "lifecycle",
        `authority ${evaluation.authorityId} is ${evaluation.grantStateAtVerification.state} at the verification time but was valid at signing time ${attestation.issuedAt}`,
      );
    }
  }

  if (options.expectedSubjectDigest !== undefined) {
    const ok = attestation.subjectDigest === options.expectedSubjectDigest;
    checks.add(
      "attestation.subject_digest",
      "integrity",
      ok,
      ok
        ? `subject digest matches ${options.expectedSubjectDigest}`
        : `subject_digest_mismatch: expected ${options.expectedSubjectDigest}, got ${attestation.subjectDigest}`,
    );
  } else {
    checks.warn(
      "attestation.subject_digest",
      "integrity",
      `subject digest ${attestation.subjectDigest} was not checked against an expected payload digest`,
    );
  }

  const attestationEvaluation: AuthorityAttestationEvaluation = {
    attestationId: attestation.attestationId,
    subject: attestation.subject,
    role: attestation.role,
    workloadIdentity: attestation.workloadIdentity,
    customerRole: attestation.customerRole,
    subjectDigest: attestation.subjectDigest,
    issuedAt: attestation.issuedAt,
    keyId: signature?.kid ?? null,
    authorized: evaluation.authorized,
    authorityId: evaluation.authorityId,
    reason: evaluation.reason,
    detail: evaluation.detail,
    grantStateAtSigning: evaluation.grantStateAtSigning?.state ?? null,
    grantStateAtVerification: evaluation.grantStateAtVerification?.state ?? null,
    keyStateAtSigning: keyStateAtSigning?.state ?? evaluation.keyStateAtSigning?.state ?? null,
    keyStateAtVerification:
      keyStateAtVerification?.state ?? evaluation.keyStateAtVerification?.state ?? null,
  };

  return buildReport(
    {
      kind: "attestation",
      attestationId: attestation.attestationId,
      subjectDigest: attestation.subjectDigest,
      expectedSubjectDigest: options.expectedSubjectDigest ?? null,
    },
    ctx,
    checks,
    [],
    attestationEvaluation,
  );
}

/** Verify the authority bindings and historical key state of a release dossier. */
export function verifyReleaseAuthority(
  dossierInput: unknown,
  policyInput: unknown,
  options: AuthorityVerifyOptions,
): AuthorityVerificationReport {
  const dossier = parseReleaseDossier(dossierInput);
  const policy = parseAuthorityPolicy(policyInput);
  if (!isRecord(options) || typeof options.rootPublicKeyPem !== "string") {
    throw new ReleaseInputError("rootPublicKeyPem is required");
  }
  const root = parseRootPublicKey(options.rootPublicKeyPem);
  const nowMs = resolveNow(options.now);
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  const checks = new CheckCollector();
  const ctx = verifyPolicyRootAndSignature(policy, root, options, nowMs, maxFutureSkewMs, checks);
  const releaseDigest = releaseDossierDigest(dossier);

  if (timestampMs(dossier.createdAt) > nowMs + maxFutureSkewMs) {
    checks.fail(
      "time.dossier_created",
      "integrity",
      "dossier createdAt is in the future of the verification clock",
    );
  } else {
    checks.pass(
      "time.dossier_created",
      "integrity",
      "dossier createdAt is not in the future of the verification clock",
    );
  }
  if (dossier.deployment) {
    if (timestampMs(dossier.deployment.deployedAt) > nowMs + maxFutureSkewMs) {
      checks.fail(
        "time.deployment",
        "integrity",
        "deployment deployedAt is in the future of the verification clock",
      );
    } else {
      checks.pass(
        "time.deployment",
        "integrity",
        "deployment deployedAt is not in the future of the verification clock",
      );
    }
  }

  const signature = dossier.signature;
  if (signature === null) {
    checks.fail("authority.dossier_signature", "integrity", "dossier is unsigned");
  } else {
    const signerKey = policy.keys.find((entry) => entry.keyId === signature.kid) ?? null;
    if (!signerKey) {
      checks.fail("authority.dossier_signature", "integrity", `unknown key: ${signature.kid}`);
    } else {
      const { signature: _signature, ...payload } = dossier;
      const sigOk = verifyEd25519(
        canonicalizeJcs(payload),
        signerKey.publicKeyPem,
        signature.value,
      );
      checks.add(
        "authority.dossier_signature",
        "integrity",
        sigOk,
        sigOk
          ? `Ed25519 dossier signature verified with key ${signerKey.keyId}`
          : "dossier signature verification failed",
      );
      const createdMicros = parseTimestampMicros(dossier.createdAt)!;
      const keyStateAtSigning = authorityKeyStateAt(signerKey, createdMicros);
      if (keyStateAtSigning.valid) {
        checks.pass(
          "lifecycle.dossier_key_at_signing",
          "lifecycle",
          `key ${signerKey.keyId} (epoch ${signerKey.epoch}) is valid at signing time ${dossier.createdAt}`,
        );
      } else {
        checks.fail(
          "lifecycle.dossier_key_at_signing",
          "lifecycle",
          `${keyStateAtSigning.reason}: ${signerKey.keyId} at ${dossier.createdAt}`,
        );
      }
      const keyStateAtVerification = authorityKeyStateAt(signerKey, ctx.nowMicros);
      if (keyStateAtVerification.valid) {
        checks.pass(
          "lifecycle.dossier_key_at_verification",
          "lifecycle",
          `key ${signerKey.keyId} is valid at the verification time`,
        );
      } else {
        checks.warn(
          "lifecycle.dossier_key_at_verification",
          "lifecycle",
          `key ${signerKey.keyId} is ${keyStateAtVerification.state} at the verification time${
            keyStateAtSigning.valid
              ? ` but was valid at signing time ${dossier.createdAt}`
              : ""
          }`,
        );
      }
      const binding = evaluateSignerBinding(
        policy,
        signerKey.keyId,
        createdMicros,
        ctx.nowMicros,
      );
      checks.add("authority.dossier_signer_binding", "authority", binding.bound, binding.detail);
      if (binding.bound && binding.grantStateAtVerification) {
        if (binding.grantStateAtVerification.valid) {
          checks.pass(
            "lifecycle.dossier_signer_grant_at_verification",
            "lifecycle",
            `authority ${binding.authorityId} is valid at the verification time`,
          );
        } else {
          checks.warn(
            "lifecycle.dossier_signer_grant_at_verification",
            "lifecycle",
            `authority ${binding.authorityId} is ${binding.grantStateAtVerification.state} at the verification time but was valid at signing time ${dossier.createdAt}`,
          );
        }
      }
    }
  }

  const approvals: AuthorityApprovalEvaluation[] = [];
  const dossierApprovals = dossier.approvals ?? [];
  if (dossierApprovals.length === 0) {
    checks.warn(
      "authority.approvals",
      "authority",
      "dossier contains no approvals; no role authorization was evaluated",
    );
  }
  dossierApprovals.forEach((approval, index) => {
    if (timestampMs(approval.approvedAt) > nowMs + maxFutureSkewMs) {
      checks.fail(
        `time.approval.${index}`,
        "integrity",
        `approval ${approval.role} ${approval.identity} approvedAt is in the future of the verification clock`,
      );
    }
    const evaluation = evaluateAuthority(policy, {
      subject: approval.identity,
      role: approval.role as AuthorityRole,
      keyId: approval.keyId ?? null,
      at: approval.approvedAt,
      nowMicros: ctx.nowMicros,
    });
    checks.add(
      `authority.approval.${index}`,
      "authority",
      evaluation.authorized,
      `${approval.role} ${approval.identity}: ${evaluation.detail}`,
    );
    if (approval.keyId) {
      const key = policy.keys.find((entry) => entry.keyId === approval.keyId) ?? null;
      if (!key) {
        checks.fail(
          `lifecycle.approval_key.${index}.signing`,
          "lifecycle",
          `unknown key: ${approval.keyId}`,
        );
      } else {
        const approvedMicros = parseTimestampMicros(approval.approvedAt)!;
        const stateAtSigning = authorityKeyStateAt(key, approvedMicros);
        if (stateAtSigning.valid) {
          checks.pass(
            `lifecycle.approval_key.${index}.signing`,
            "lifecycle",
            `key ${key.keyId} (epoch ${key.epoch}) is valid at approval time ${approval.approvedAt}`,
          );
        } else {
          checks.fail(
            `lifecycle.approval_key.${index}.signing`,
            "lifecycle",
            `${stateAtSigning.reason}: ${key.keyId} at ${approval.approvedAt}`,
          );
        }
        const stateAtVerification = authorityKeyStateAt(key, ctx.nowMicros);
        if (stateAtVerification.valid) {
          checks.pass(
            `lifecycle.approval_key.${index}.verification`,
            "lifecycle",
            `key ${key.keyId} is valid at the verification time`,
          );
        } else {
          checks.warn(
            `lifecycle.approval_key.${index}.verification`,
            "lifecycle",
            `key ${key.keyId} is ${stateAtVerification.state} at the verification time${
              stateAtSigning.valid ? ` but was valid at approval time ${approval.approvedAt}` : ""
            }`,
          );
        }
      }
    }
    if (evaluation.authorized && evaluation.grantStateAtVerification) {
      if (evaluation.grantStateAtVerification.valid) {
        checks.pass(
          `lifecycle.approval_grant.${index}.verification`,
          "lifecycle",
          `authority ${evaluation.authorityId} is valid at the verification time`,
        );
      } else {
        checks.warn(
          `lifecycle.approval_grant.${index}.verification`,
          "lifecycle",
          `authority ${evaluation.authorityId} is ${evaluation.grantStateAtVerification.state} at the verification time but was valid at approval time ${approval.approvedAt}`,
        );
      }
    }
    approvals.push({
      role: approval.role as AuthorityRole,
      identity: approval.identity,
      approvedAt: approval.approvedAt,
      keyId: approval.keyId ?? null,
      authorized: evaluation.authorized,
      authorityId: evaluation.authorityId,
      workloadIdentity: evaluation.workloadIdentity,
      customerRole: evaluation.customerRole,
      reason: evaluation.reason,
      detail: evaluation.detail,
      grantStateAtSigning: evaluation.grantStateAtSigning?.state ?? null,
      grantStateAtVerification: evaluation.grantStateAtVerification?.state ?? null,
      keyStateAtSigning: evaluation.keyStateAtSigning?.state ?? null,
      keyStateAtVerification: evaluation.keyStateAtVerification?.state ?? null,
    });
  });

  if (dossier.deployment) {
    const deployer = dossier.deployment.deployer;
    const deployerRoleDefined = policy.roles.some((entry) => entry.role === "deployer");
    if (!deployerRoleDefined) {
      checks.warn(
        "authority.deployment_deployer",
        "authority",
        "authority policy does not define a deployer role; deployment deployer not evaluated",
      );
    } else {
      const evaluation = evaluateAuthority(policy, {
        subject: deployer.identity,
        role: "deployer",
        keyId: deployer.keyId ?? null,
        at: dossier.deployment.deployedAt,
        nowMicros: ctx.nowMicros,
      });
      checks.add(
        "authority.deployment_deployer",
        "authority",
        evaluation.authorized,
        `deployer ${deployer.identity}: ${evaluation.detail}`,
      );
      if (deployer.keyId) {
        const key = policy.keys.find((entry) => entry.keyId === deployer.keyId) ?? null;
        if (!key) {
          checks.fail(
            "lifecycle.deployer_key.signing",
            "lifecycle",
            `unknown key: ${deployer.keyId}`,
          );
        } else {
          const deployedMicros = parseTimestampMicros(dossier.deployment.deployedAt)!;
          const stateAtSigning = authorityKeyStateAt(key, deployedMicros);
          if (stateAtSigning.valid) {
            checks.pass(
              "lifecycle.deployer_key.signing",
              "lifecycle",
              `key ${key.keyId} (epoch ${key.epoch}) is valid at deployment time ${dossier.deployment.deployedAt}`,
            );
          } else {
            checks.fail(
              "lifecycle.deployer_key.signing",
              "lifecycle",
              `${stateAtSigning.reason}: ${key.keyId} at ${dossier.deployment.deployedAt}`,
            );
          }
          const stateAtVerification = authorityKeyStateAt(key, ctx.nowMicros);
          if (stateAtVerification.valid) {
            checks.pass(
              "lifecycle.deployer_key.verification",
              "lifecycle",
              `key ${key.keyId} is valid at the verification time`,
            );
          } else {
            checks.warn(
              "lifecycle.deployer_key.verification",
              "lifecycle",
              `key ${key.keyId} is ${stateAtVerification.state} at the verification time${
                stateAtSigning.valid
                  ? ` but was valid at deployment time ${dossier.deployment.deployedAt}`
                  : ""
              }`,
            );
          }
        }
      }
    }
  }

  for (const roleDef of policy.roles) {
    const distinctFrom = roleDef.distinctFrom ?? [];
    for (const otherRole of distinctFrom) {
      const roleApprovals = dossierApprovals.filter((approval) => approval.role === roleDef.role);
      const otherApprovals = dossierApprovals.filter((approval) => approval.role === otherRole);
      if (roleApprovals.length === 0 || otherApprovals.length === 0) {
        const missing = [
          ...(roleApprovals.length === 0 ? [roleDef.role] : []),
          ...(otherApprovals.length === 0 ? [otherRole] : []),
        ];
        checks.warn(
          `separation.${roleDef.role}.${otherRole}`,
          "separation",
          `separation ${roleDef.role}/${otherRole} not evaluated: no ${missing.join(" or ")} approval present`,
        );
        continue;
      }
      const conflicts: string[] = [];
      for (const first of roleApprovals) {
        for (const second of otherApprovals) {
          if (first.identity === second.identity) conflicts.push(first.identity);
        }
      }
      const uniqueConflicts = [...new Set(conflicts)];
      if (uniqueConflicts.length > 0) {
        checks.fail(
          `separation.${roleDef.role}.${otherRole}`,
          "separation",
          `subject ${uniqueConflicts.join(", ")} holds both ${roleDef.role} and ${otherRole}; four-eyes requires distinct subjects`,
        );
      } else {
        checks.pass(
          `separation.${roleDef.role}.${otherRole}`,
          "separation",
          `no subject holds both ${roleDef.role} and ${otherRole}`,
        );
      }
    }
  }

  return buildReport(
    { kind: "release-dossier", releaseId: dossier.releaseId, releaseDigest },
    ctx,
    checks,
    approvals,
    null,
  );
}

/**
 * Verify a release dossier end to end: G1 integrity/completeness with key
 * validity evaluated at each signature's signing time from the authority
 * policy's key lifecycle, plus G2 authority/role/four-eyes verification.
 */
export async function verifyReleaseWithAuthority(
  dossierInput: unknown,
  profileInput: unknown,
  policyInput: unknown,
  options: ReleaseAuthorityVerifyOptions,
): Promise<ReleaseAuthorityVerificationReport> {
  const dossier = parseReleaseDossier(dossierInput);
  const policy = parseAuthorityPolicy(policyInput);
  if (
    !isRecord(options) ||
    typeof options.dossierDir !== "string" ||
    options.dossierDir.length === 0
  ) {
    throw new ReleaseInputError("dossierDir is required");
  }
  if (typeof options.rootPublicKeyPem !== "string") {
    throw new ReleaseInputError("rootPublicKeyPem is required");
  }
  parseRootPublicKey(options.rootPublicKeyPem);
  const nowMs = resolveNow(options.now);
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  const trustStore = authorityTrustStore(policy);
  const keyById = new Map(policy.keys.map((key) => [key.keyId, key]));
  const keyValidityAt = (key: ReleaseTrustKey, signedAt: string): string | null => {
    const record = keyById.get(key.keyId);
    if (!record) return "unknown_key";
    const atMicros = parseTimestampMicros(signedAt);
    if (atMicros === null) return "invalid_signing_time";
    const state = authorityKeyStateAt(record, atMicros);
    return state.valid ? null : state.reason;
  };
  const release = await verifyReleaseDossier(dossier, profileInput, trustStore, {
    dossierDir: options.dossierDir,
    dossierPath: options.dossierPath,
    now: options.now,
    maxFutureSkewMs,
    keyValidityAt,
    anchor: options.anchor,
    anchorPath: options.anchorPath,
    deployment: options.deployment,
    rollback: options.rollback,
    maxAnchorAgeMs: options.maxAnchorAgeMs,
  });
  const authority = verifyReleaseAuthority(dossier, policy, {
    rootPublicKeyPem: options.rootPublicKeyPem,
    rootKeyId: options.rootKeyId,
    rootFingerprint: options.rootFingerprint,
    now: options.now,
    maxFutureSkewMs,
  });
  const verified = release.verified && authority.verified;
  const complete = release.complete && authority.verified;
  const errors = [
    ...release.errors.map((error) => `release: ${error}`),
    ...authority.errors.map((error) => `authority: ${error}`),
  ];
  const warnings = [
    ...release.warnings.map((warning) => `release: ${warning}`),
    ...authority.warnings.map((warning) => `authority: ${warning}`),
  ];
  return {
    schema: RELEASE_AUTHORITY_VERIFICATION_SCHEMA,
    subject: {
      kind: "release-dossier",
      releaseId: dossier.releaseId,
      releaseDigest: releaseDossierDigest(dossier),
    },
    policy: authority.policy,
    verified,
    complete,
    legal_conformance: LEGAL_CONFORMANCE,
    checkedAt: new Date(nowMs).toISOString(),
    trustedTime: false,
    release,
    authority,
    errors,
    warnings,
    limitations: [...COMBINED_LIMITATIONS],
  };
}

/** Human-readable authority report; every dynamic value is escaped. JSON is authoritative. */
export function renderAuthorityReportText(report: AuthorityVerificationReport): string {
  const lines = [
    "Authority verification",
    `Subject: ${escapeReleaseReportText(report.subject.kind)}`,
    ...(report.subject.kind === "attestation"
      ? [
          `Attestation: ${escapeReleaseReportText(report.subject.attestationId)}`,
          `Subject digest: ${escapeReleaseReportText(report.subject.subjectDigest)}`,
          `Expected subject digest: ${escapeReleaseReportText(
            report.subject.expectedSubjectDigest ?? "(not supplied)",
          )}`,
        ]
      : [
          `Release: ${escapeReleaseReportText(report.subject.releaseId)}`,
          `Release digest: ${escapeReleaseReportText(report.subject.releaseDigest)}`,
        ]),
    `Policy: ${escapeReleaseReportText(report.policy.policyId)} v${escapeReleaseReportText(
      report.policy.version,
    )}`,
    `Policy digest: ${escapeReleaseReportText(report.policy.policyDigest)}`,
    `Root: ${escapeReleaseReportText(report.policy.rootKeyId)} (${escapeReleaseReportText(
      report.policy.rootFingerprint,
    )})`,
    `Verified: ${report.verified ? "true" : "false"}`,
    `Legal conformance: ${report.legal_conformance}`,
    `Checked at: ${escapeReleaseReportText(report.checkedAt)} (trustedTime: ${
      report.trustedTime ? "true" : "false"
    })`,
    "",
    "Checks:",
    ...report.checks.map(
      (check) =>
        `  [${check.result}] ${escapeReleaseReportText(check.id)} (${check.category}): ${escapeReleaseReportText(
          check.detail,
        )}`,
    ),
    "",
    "Keys:",
    ...report.keys.map(
      (key) =>
        `  ${escapeReleaseReportText(key.keyId)} epoch ${key.epoch} ${key.status} [${key.stateAtVerification}]`,
    ),
    "",
    "Errors:",
    ...(report.errors.length === 0
      ? ["  (none)"]
      : report.errors.map((error) => `  - ${escapeReleaseReportText(error)}`)),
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

/** Human-readable combined release+authority report; every dynamic value is escaped. */
export function renderReleaseAuthorityReportText(
  report: ReleaseAuthorityVerificationReport,
): string {
  const lines = [
    "Release authority verification",
    `Release: ${escapeReleaseReportText(report.subject.releaseId)}`,
    `Release digest: ${escapeReleaseReportText(report.subject.releaseDigest)}`,
    `Policy: ${escapeReleaseReportText(report.policy.policyId)} v${escapeReleaseReportText(
      report.policy.version,
    )}`,
    `Verified: ${report.verified ? "true" : "false"}`,
    `Complete: ${report.complete ? "true" : "false"}`,
    `Legal conformance: ${report.legal_conformance}`,
    `Checked at: ${escapeReleaseReportText(report.checkedAt)} (trustedTime: ${
      report.trustedTime ? "true" : "false"
    })`,
    "",
    "Release verification:",
    `  verified: ${report.release.verified ? "true" : "false"}`,
    `  complete: ${report.release.complete ? "true" : "false"}`,
    "",
    "Authority checks:",
    ...report.authority.checks.map(
      (check) =>
        `  [${check.result}] ${escapeReleaseReportText(check.id)} (${check.category}): ${escapeReleaseReportText(
          check.detail,
        )}`,
    ),
    "",
    "Errors:",
    ...(report.errors.length === 0
      ? ["  (none)"]
      : report.errors.map((error) => `  - ${escapeReleaseReportText(error)}`)),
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
