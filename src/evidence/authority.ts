/**
 * `evidence.authority-policy/1` and `evidence.authority-attestation/1` —
 * roles, authority grants and key lifecycle for the release evidence layer.
 *
 * The authority policy is provisioned out of band and signed by a root key
 * that the verifier pins independently (public key PEM and/or fingerprint).
 * It carries no root public key of its own: a policy cannot attest its own
 * root, and replacing the policy with an attacker-rooted one fails against
 * the pinned root.
 *
 * A valid key is not an authorization. Every role action must match an
 * authority grant that binds a human subject, a workload identity, a
 * customer role, one or more roles, the keys bound to that authority and a
 * valid-at window. Key lifecycle records carry epochs, validity windows,
 * rotation links and revocation instants so a signature made at time T can
 * be verified against the key state valid at T rather than only at the
 * verification clock.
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
import {
  RELEASE_TRUST_STORE_SCHEMA,
  ReleaseInputError,
  type ReleaseTrustStore,
} from "./release-dossier.js";

export const AUTHORITY_POLICY_SCHEMA = "evidence.authority-policy/1" as const;
export const AUTHORITY_ATTESTATION_SCHEMA = "evidence.authority-attestation/1" as const;
export const AUTHORITY_VERIFICATION_SCHEMA = "evidence.authority-verification/1" as const;
export const RELEASE_AUTHORITY_VERIFICATION_SCHEMA =
  "evidence.release-authority-verification/1" as const;

export const AUTHORITY_ROLES = [
  "author",
  "reviewer",
  "approver",
  "deployer",
  "customer",
  "issue_authority",
] as const;
export type AuthorityRole = (typeof AUTHORITY_ROLES)[number];

export interface AuthorityRoot {
  keyId: string;
  algorithm: "Ed25519";
  /** `key:sha256:<hex>` fingerprint of the pinned root public key (SPKI DER). */
  fingerprint: string;
}

export interface AuthorityKeyRecord {
  keyId: string;
  /** Rotation epoch; a rotated key has a strictly higher epoch than its predecessor. */
  epoch: number;
  algorithm: "Ed25519";
  publicKeyPem: string;
  status: "active" | "revoked";
  notBefore: string;
  notAfter?: string | null;
  revokedAt?: string | null;
  revocationReason?: string | null;
  /** Previous key in the rotation chain (lower epoch). */
  rotatedFrom?: string | null;
  /** Next key in the rotation chain (higher epoch). */
  rotatedTo?: string | null;
}

export interface AuthorityRoleDefinition {
  role: AuthorityRole;
  /** Customer roles allowed to hold this authority role. */
  customerRoles: string[];
  /** Workload identities allowed to act in this authority role. */
  workloadIdentities: string[];
  /** Roles that must be held by a different subject (four-eyes / separation of duties). */
  distinctFrom?: AuthorityRole[];
  /** Whether an approval in this role must name a signing key bound to the authority. */
  requiresSignature?: boolean;
  description?: string;
}

export interface AuthorityGrant {
  authorityId: string;
  /** Human subject identity (IdP subject or email). */
  subject: string;
  /** Workload identity through which the subject acts. */
  workloadIdentity: string;
  /** Customer role the subject holds. */
  customerRole: string;
  /** Roles this grant authorizes. */
  roles: AuthorityRole[];
  /** Key ids bound to this authority; a valid key held elsewhere is not authority. */
  keyIds: string[];
  validFrom: string;
  validUntil?: string | null;
  status: "active" | "revoked";
  revokedAt?: string | null;
  epoch?: number;
}

export interface AuthoritySignature {
  alg: "Ed25519";
  kid: string;
  value: string;
}

export interface AuthorityPolicy {
  schema: typeof AUTHORITY_POLICY_SCHEMA;
  policyId: string;
  version: string;
  issuedAt: string;
  description?: string;
  validFrom?: string;
  validUntil?: string | null;
  root: AuthorityRoot;
  keys: AuthorityKeyRecord[];
  roles: AuthorityRoleDefinition[];
  authorities: AuthorityGrant[];
  signature: AuthoritySignature | null;
}

export interface AuthorityPolicyInput {
  policyId: string;
  version: string;
  issuedAt: string;
  description?: string;
  validFrom?: string;
  validUntil?: string | null;
  root: AuthorityRoot;
  keys: AuthorityKeyRecord[];
  roles: AuthorityRoleDefinition[];
  authorities: AuthorityGrant[];
}

export interface AuthorityAttestation {
  schema: typeof AUTHORITY_ATTESTATION_SCHEMA;
  attestationId: string;
  /** Human subject identity claimed by the attestation. */
  subject: string;
  /** Role the subject claims for this attestation. */
  role: AuthorityRole;
  /** Workload identity through which the subject acts. */
  workloadIdentity: string;
  /** Customer role the subject holds. */
  customerRole: string;
  /** `sha256:<hex>` digest of the payload being authorized. */
  subjectDigest: string;
  /** Signing time T (RFC 3339). */
  issuedAt: string;
  note?: string;
  signature: AuthoritySignature | null;
}

export interface AuthorityAttestationInput {
  attestationId: string;
  subject: string;
  role: AuthorityRole;
  workloadIdentity: string;
  customerRole: string;
  subjectDigest: string;
  issuedAt: string;
  note?: string;
}

export type AuthorityKeyState =
  | "valid"
  | "not_yet_valid"
  | "expired"
  | "revoked"
  | "invalid_timestamp";

export interface AuthorityKeyStateResult {
  state: AuthorityKeyState;
  valid: boolean;
  reason: string | null;
}

export type AuthorityGrantState =
  | "valid"
  | "not_yet_valid"
  | "expired"
  | "revoked"
  | "invalid_timestamp";

export interface AuthorityGrantStateResult {
  state: AuthorityGrantState;
  valid: boolean;
  reason: string | null;
}

export interface AuthorityPolicyStateResult {
  state: "valid" | "not_yet_valid" | "expired" | "invalid_timestamp";
  valid: boolean;
  reason: string | null;
}

export interface AuthorityEvaluationInput {
  subject: string;
  role: AuthorityRole;
  /** Claimed workload identity; omitted for dossier approvals that rely on the grant binding. */
  workloadIdentity?: string;
  /** Claimed customer role; omitted for dossier approvals that rely on the grant binding. */
  customerRole?: string;
  keyId?: string | null;
  /** Signing/approval time T (RFC 3339). */
  at: string;
  /** Verification clock in microseconds, used only for at-verification reporting. */
  nowMicros?: number;
}

export interface AuthorityEvaluationResult {
  authorized: boolean;
  authorityId: string | null;
  subject: string;
  role: AuthorityRole;
  workloadIdentity: string | null;
  customerRole: string | null;
  keyId: string | null;
  reason: string;
  detail: string;
  grantStateAtSigning: AuthorityGrantStateResult | null;
  grantStateAtVerification: AuthorityGrantStateResult | null;
  keyStateAtSigning: AuthorityKeyStateResult | null;
  keyStateAtVerification: AuthorityKeyStateResult | null;
}

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const FINGERPRINT_RE = /^key:sha256:[a-f0-9]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkObject(value: unknown, locator: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ReleaseInputError(`${locator} must be an object`);
  return value;
}

function checkFields(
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

function checkString(value: unknown, locator: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ReleaseInputError(`${locator} must be a non-empty string`);
  }
  if (hasLoneSurrogate(value)) {
    throw new ReleaseInputError(`${locator} contains an unpaired UTF-16 surrogate`);
  }
  return value;
}

function checkDigest(value: unknown, locator: string): string {
  if (typeof value !== "string" || !SHA256_RE.test(value)) {
    throw new ReleaseInputError(`${locator} must be a sha256:<64 hex> digest`);
  }
  return value;
}

function checkTimestamp(value: unknown, locator: string): string {
  if (typeof value !== "string" || parseTimestampMicros(value) === null) {
    throw new ReleaseInputError(`${locator} must be an RFC 3339 timestamp`);
  }
  return value;
}

function checkOptionalString(obj: Record<string, unknown>, key: string, locator: string): void {
  if (key in obj) checkString(obj[key], `${locator}.${key}`);
}

function checkEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  locator: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ReleaseInputError(`${locator} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function checkStringArray(value: unknown, locator: string): string[] {
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const item = checkString(value[index], `${locator}[${index}]`);
    if (seen.has(item)) throw new ReleaseInputError(`${locator} contains duplicate entry: ${item}`);
    seen.add(item);
  }
  return value as string[];
}

function checkPublicKeyPem(value: unknown, locator: string): string {
  const pem = checkString(value, locator);
  const trimmedPem = pem.trim();
  if (
    !trimmedPem.startsWith("-----BEGIN PUBLIC KEY-----") ||
    !trimmedPem.endsWith("-----END PUBLIC KEY-----")
  ) {
    throw new ReleaseInputError(
      `${locator} must be a public key PEM (BEGIN PUBLIC KEY); private key material is rejected`,
    );
  }
  try {
    const keyObject = createPublicKey(trimmedPem);
    if (keyObject.type !== "public" || keyObject.asymmetricKeyType !== "ed25519") {
      throw new Error("not an Ed25519 public key");
    }
  } catch (error) {
    throw new ReleaseInputError(
      `${locator} is not a valid Ed25519 public key: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return pem;
}

function checkSignature(value: unknown, locator: string): AuthoritySignature | null {
  if (value === null) return null;
  const signature = checkObject(value, locator);
  checkFields(signature, ["alg", "kid", "value"], [], locator);
  if (signature.alg !== "Ed25519") {
    throw new ReleaseInputError(`${locator}.alg must be Ed25519`);
  }
  checkString(signature.kid, `${locator}.kid`);
  if (typeof signature.value !== "string" || !BASE64URL_RE.test(signature.value)) {
    throw new ReleaseInputError(`${locator}.value must be base64url text`);
  }
  return signature as unknown as AuthoritySignature;
}

/** Validate an `evidence.authority-policy/1` policy. Throws `ReleaseInputError`. */
export function parseAuthorityPolicy(data: unknown): AuthorityPolicy {
  const policy = checkObject(data, "authority policy");
  checkFields(
    policy,
    [
      "schema",
      "policyId",
      "version",
      "issuedAt",
      "root",
      "keys",
      "roles",
      "authorities",
      "signature",
    ],
    ["description", "validFrom", "validUntil"],
    "authority policy",
  );
  if (policy.schema !== AUTHORITY_POLICY_SCHEMA) {
    throw new ReleaseInputError(`unsupported authority policy schema: ${String(policy.schema)}`);
  }
  checkString(policy.policyId, "authority policy.policyId");
  checkString(policy.version, "authority policy.version");
  checkTimestamp(policy.issuedAt, "authority policy.issuedAt");
  checkOptionalString(policy, "description", "authority policy");
  if ("validFrom" in policy) checkTimestamp(policy.validFrom, "authority policy.validFrom");
  if ("validUntil" in policy && policy.validUntil !== null) {
    checkTimestamp(policy.validUntil, "authority policy.validUntil");
  }
  if (
    typeof policy.validFrom === "string" &&
    typeof policy.validUntil === "string" &&
    (parseTimestampMicros(policy.validFrom) ?? 0) >=
      (parseTimestampMicros(policy.validUntil) ?? 0)
  ) {
    throw new ReleaseInputError("authority policy.validFrom must be earlier than validUntil");
  }

  const root = checkObject(policy.root, "authority policy.root");
  checkFields(root, ["keyId", "algorithm", "fingerprint"], [], "authority policy.root");
  checkString(root.keyId, "authority policy.root.keyId");
  if (root.algorithm !== "Ed25519") {
    throw new ReleaseInputError("authority policy.root.algorithm must be Ed25519");
  }
  if (typeof root.fingerprint !== "string" || !FINGERPRINT_RE.test(root.fingerprint)) {
    throw new ReleaseInputError(
      "authority policy.root.fingerprint must be key:sha256:<64 hex>",
    );
  }

  if (!Array.isArray(policy.keys)) {
    throw new ReleaseInputError("authority policy.keys must be an array");
  }
  const keyIdSet = new Set<string>();
  const fingerprints = new Set<string>();
  const keyById = new Map<string, Record<string, unknown>>();
  policy.keys.forEach((entry, index) => {
    const locator = `authority policy.keys[${index}]`;
    const key = checkObject(entry, locator);
    checkFields(
      key,
      ["keyId", "epoch", "algorithm", "publicKeyPem", "status", "notBefore"],
      ["notAfter", "revokedAt", "revocationReason", "rotatedFrom", "rotatedTo"],
      locator,
    );
    const keyId = checkString(key.keyId, `${locator}.keyId`);
    if (keyIdSet.has(keyId)) throw new ReleaseInputError(`duplicate authority keyId: ${keyId}`);
    keyIdSet.add(keyId);
    keyById.set(keyId, key);
    if (typeof key.epoch !== "number" || !Number.isSafeInteger(key.epoch) || key.epoch < 1) {
      throw new ReleaseInputError(`${locator}.epoch must be a positive integer`);
    }
    if (key.algorithm !== "Ed25519") {
      throw new ReleaseInputError(`${locator}.algorithm must be Ed25519`);
    }
    const pem = checkPublicKeyPem(key.publicKeyPem, `${locator}.publicKeyPem`);
    const fingerprint = publicKeyFingerprint(pem);
    if (fingerprints.has(fingerprint)) {
      throw new ReleaseInputError(`duplicate public key material in authority policy: ${keyId}`);
    }
    fingerprints.add(fingerprint);
    if (key.status !== "active" && key.status !== "revoked") {
      throw new ReleaseInputError(`${locator}.status must be active or revoked`);
    }
    checkTimestamp(key.notBefore, `${locator}.notBefore`);
    if ("notAfter" in key && key.notAfter !== null) {
      checkTimestamp(key.notAfter, `${locator}.notAfter`);
    }
    if ("revokedAt" in key && key.revokedAt !== null) {
      checkTimestamp(key.revokedAt, `${locator}.revokedAt`);
    }
    if ("revocationReason" in key && key.revocationReason !== null) {
      checkString(key.revocationReason, `${locator}.revocationReason`);
    }
    if ("rotatedFrom" in key && key.rotatedFrom !== null) {
      checkString(key.rotatedFrom, `${locator}.rotatedFrom`);
    }
    if ("rotatedTo" in key && key.rotatedTo !== null) {
      checkString(key.rotatedTo, `${locator}.rotatedTo`);
    }
    if (key.status === "active" && key.revokedAt != null) {
      throw new ReleaseInputError(`${locator}.revokedAt is only allowed when status is revoked`);
    }
    if (
      typeof key.notBefore === "string" &&
      typeof key.notAfter === "string" &&
      (parseTimestampMicros(key.notBefore) ?? 0) >= (parseTimestampMicros(key.notAfter) ?? 0)
    ) {
      throw new ReleaseInputError(`${locator}.notBefore must be earlier than notAfter`);
    }
  });
  for (const [keyId, key] of keyById) {
    const rotatedFrom = key.rotatedFrom;
    const rotatedTo = key.rotatedTo;
    if (typeof rotatedFrom === "string") {
      const previous = keyById.get(rotatedFrom);
      if (!previous) {
        throw new ReleaseInputError(
          `authority key ${keyId}.rotatedFrom references unknown key ${rotatedFrom}`,
        );
      }
      if ((previous.epoch as number) >= (key.epoch as number)) {
        throw new ReleaseInputError(
          `authority key ${keyId} epoch must be greater than rotatedFrom key ${rotatedFrom}`,
        );
      }
      if (previous.rotatedTo !== keyId) {
        throw new ReleaseInputError(
          `authority key rotation link is not reciprocal: ${rotatedFrom}.rotatedTo must be ${keyId}`,
        );
      }
    }
    if (typeof rotatedTo === "string") {
      const next = keyById.get(rotatedTo);
      if (!next) {
        throw new ReleaseInputError(
          `authority key ${keyId}.rotatedTo references unknown key ${rotatedTo}`,
        );
      }
      if ((next.epoch as number) <= (key.epoch as number)) {
        throw new ReleaseInputError(
          `authority key ${keyId} epoch must be less than rotatedTo key ${rotatedTo}`,
        );
      }
      if (next.rotatedFrom !== keyId) {
        throw new ReleaseInputError(
          `authority key rotation link is not reciprocal: ${rotatedTo}.rotatedFrom must be ${keyId}`,
        );
      }
    }
  }

  if (!Array.isArray(policy.roles)) {
    throw new ReleaseInputError("authority policy.roles must be an array");
  }
  const roleNames = new Set<string>();
  const roleDefs = new Map<string, Record<string, unknown>>();
  policy.roles.forEach((entry, index) => {
    const locator = `authority policy.roles[${index}]`;
    const role = checkObject(entry, locator);
    checkFields(
      role,
      ["role", "customerRoles", "workloadIdentities"],
      ["distinctFrom", "requiresSignature", "description"],
      locator,
    );
    const roleName = checkEnum(role.role, AUTHORITY_ROLES, `${locator}.role`);
    if (roleNames.has(roleName)) {
      throw new ReleaseInputError(`duplicate authority role definition: ${roleName}`);
    }
    roleNames.add(roleName);
    roleDefs.set(roleName, role);
    const customerRoles = checkStringArray(role.customerRoles, `${locator}.customerRoles`);
    if (customerRoles.length === 0) {
      throw new ReleaseInputError(`${locator}.customerRoles must not be empty`);
    }
    const workloadIdentities = checkStringArray(
      role.workloadIdentities,
      `${locator}.workloadIdentities`,
    );
    if (workloadIdentities.length === 0) {
      throw new ReleaseInputError(`${locator}.workloadIdentities must not be empty`);
    }
    if ("distinctFrom" in role) {
      if (!Array.isArray(role.distinctFrom)) {
        throw new ReleaseInputError(`${locator}.distinctFrom must be an array`);
      }
      const seen = new Set<string>();
      role.distinctFrom.forEach((item, itemIndex) => {
        const other = checkEnum(item, AUTHORITY_ROLES, `${locator}.distinctFrom[${itemIndex}]`);
        if (other === roleName) {
          throw new ReleaseInputError(`${locator}.distinctFrom must not include itself`);
        }
        if (seen.has(other)) {
          throw new ReleaseInputError(`${locator}.distinctFrom contains duplicate entry: ${other}`);
        }
        seen.add(other);
      });
    }
    if ("requiresSignature" in role && typeof role.requiresSignature !== "boolean") {
      throw new ReleaseInputError(`${locator}.requiresSignature must be a boolean`);
    }
    checkOptionalString(role, "description", locator);
  });
  for (const [roleName, role] of roleDefs) {
    if (Array.isArray(role.distinctFrom)) {
      for (const other of role.distinctFrom as string[]) {
        if (!roleNames.has(other)) {
          throw new ReleaseInputError(
            `authority role ${roleName}.distinctFrom references undefined role ${other}`,
          );
        }
      }
    }
  }

  if (!Array.isArray(policy.authorities)) {
    throw new ReleaseInputError("authority policy.authorities must be an array");
  }
  const authorityIds = new Set<string>();
  const boundKeys = new Map<string, string>();
  policy.authorities.forEach((entry, index) => {
    const locator = `authority policy.authorities[${index}]`;
    const grant = checkObject(entry, locator);
    checkFields(
      grant,
      [
        "authorityId",
        "subject",
        "workloadIdentity",
        "customerRole",
        "roles",
        "keyIds",
        "validFrom",
        "status",
      ],
      ["validUntil", "revokedAt", "epoch"],
      locator,
    );
    const authorityId = checkString(grant.authorityId, `${locator}.authorityId`);
    if (authorityIds.has(authorityId)) {
      throw new ReleaseInputError(`duplicate authorityId: ${authorityId}`);
    }
    authorityIds.add(authorityId);
    checkString(grant.subject, `${locator}.subject`);
    const workloadIdentity = checkString(grant.workloadIdentity, `${locator}.workloadIdentity`);
    const customerRole = checkString(grant.customerRole, `${locator}.customerRole`);
    if (!Array.isArray(grant.roles) || grant.roles.length === 0) {
      throw new ReleaseInputError(`${locator}.roles must be a non-empty array`);
    }
    const rolesSeen = new Set<string>();
    const grantRoles: AuthorityRole[] = [];
    grant.roles.forEach((item, roleIndex) => {
      const roleName = checkEnum(item, AUTHORITY_ROLES, `${locator}.roles[${roleIndex}]`);
      if (rolesSeen.has(roleName)) {
        throw new ReleaseInputError(`${locator}.roles contains duplicate entry: ${roleName}`);
      }
      rolesSeen.add(roleName);
      grantRoles.push(roleName);
    });
    const keyIds = checkStringArray(grant.keyIds, `${locator}.keyIds`);
    for (const keyId of keyIds) {
      if (!keyIdSet.has(keyId)) {
        throw new ReleaseInputError(`${locator}.keyIds references unknown key ${keyId}`);
      }
      const existing = boundKeys.get(keyId);
      if (existing) {
        throw new ReleaseInputError(
          `key ${keyId} is bound to multiple authorities: ${existing}, ${authorityId}`,
        );
      }
      boundKeys.set(keyId, authorityId);
    }
    checkTimestamp(grant.validFrom, `${locator}.validFrom`);
    if ("validUntil" in grant && grant.validUntil !== null) {
      checkTimestamp(grant.validUntil, `${locator}.validUntil`);
    }
    if (
      typeof grant.validFrom === "string" &&
      typeof grant.validUntil === "string" &&
      (parseTimestampMicros(grant.validFrom) ?? 0) >=
        (parseTimestampMicros(grant.validUntil) ?? 0)
    ) {
      throw new ReleaseInputError(`${locator}.validFrom must be earlier than validUntil`);
    }
    if (grant.status !== "active" && grant.status !== "revoked") {
      throw new ReleaseInputError(`${locator}.status must be active or revoked`);
    }
    if ("revokedAt" in grant && grant.revokedAt !== null) {
      checkTimestamp(grant.revokedAt, `${locator}.revokedAt`);
    }
    if (grant.status === "active" && grant.revokedAt != null) {
      throw new ReleaseInputError(`${locator}.revokedAt is only allowed when status is revoked`);
    }
    if (
      "epoch" in grant &&
      (typeof grant.epoch !== "number" || !Number.isSafeInteger(grant.epoch) || grant.epoch < 1)
    ) {
      throw new ReleaseInputError(`${locator}.epoch must be a positive integer`);
    }
    for (const roleName of grantRoles) {
      const roleDef = roleDefs.get(roleName);
      if (!roleDef) {
        throw new ReleaseInputError(
          `${locator}.roles references undefined role ${roleName}`,
        );
      }
      const allowedCustomerRoles = roleDef.customerRoles as string[];
      const allowedWorkloads = roleDef.workloadIdentities as string[];
      if (!allowedCustomerRoles.includes(customerRole)) {
        throw new ReleaseInputError(
          `${locator}.customerRole ${customerRole} is not allowed for role ${roleName}`,
        );
      }
      if (!allowedWorkloads.includes(workloadIdentity)) {
        throw new ReleaseInputError(
          `${locator}.workloadIdentity ${workloadIdentity} is not allowed for role ${roleName}`,
        );
      }
      if (roleDef.requiresSignature === true && keyIds.length === 0) {
        throw new ReleaseInputError(
          `${locator}.keyIds must not be empty for role ${roleName} which requires a signature`,
        );
      }
    }
  });

  checkSignature(policy.signature, "authority policy.signature");
  return policy as unknown as AuthorityPolicy;
}

/** Validate an `evidence.authority-attestation/1` attestation. Throws `ReleaseInputError`. */
export function parseAuthorityAttestation(data: unknown): AuthorityAttestation {
  const attestation = checkObject(data, "attestation");
  checkFields(
    attestation,
    [
      "schema",
      "attestationId",
      "subject",
      "role",
      "workloadIdentity",
      "customerRole",
      "subjectDigest",
      "issuedAt",
      "signature",
    ],
    ["note"],
    "attestation",
  );
  if (attestation.schema !== AUTHORITY_ATTESTATION_SCHEMA) {
    throw new ReleaseInputError(`unsupported attestation schema: ${String(attestation.schema)}`);
  }
  checkString(attestation.attestationId, "attestation.attestationId");
  checkString(attestation.subject, "attestation.subject");
  checkEnum(attestation.role, AUTHORITY_ROLES, "attestation.role");
  checkString(attestation.workloadIdentity, "attestation.workloadIdentity");
  checkString(attestation.customerRole, "attestation.customerRole");
  checkDigest(attestation.subjectDigest, "attestation.subjectDigest");
  checkTimestamp(attestation.issuedAt, "attestation.issuedAt");
  checkOptionalString(attestation, "note", "attestation");
  checkSignature(attestation.signature, "attestation.signature");
  return attestation as unknown as AuthorityAttestation;
}

/** Build an unsigned `evidence.authority-policy/1` policy. Validates the shape. */
export function createAuthorityPolicy(input: AuthorityPolicyInput): AuthorityPolicy {
  if (!isRecord(input)) throw new ReleaseInputError("authority policy input must be an object");
  const policy: AuthorityPolicy = {
    schema: AUTHORITY_POLICY_SCHEMA,
    policyId: input.policyId,
    version: input.version,
    issuedAt: input.issuedAt,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
    ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
    root: input.root,
    keys: input.keys,
    roles: input.roles,
    authorities: input.authorities,
    signature: null,
  };
  return parseAuthorityPolicy(policy);
}

/** `sha256:<hex>` over the canonical JSON of the policy without `signature`. */
export function authorityPolicyDigest(policy: AuthorityPolicy | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = policy as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical policy payload with the pinned root private key. */
export function signAuthorityPolicy(
  policy: AuthorityPolicy,
  rootPrivateKey: string | KeyObject,
): AuthorityPolicy {
  const parsed = parseAuthorityPolicy(policy);
  const { signature: _signature, ...payload } = parsed;
  const privateKeyObject =
    typeof rootPrivateKey === "string" ? createPrivateKey(rootPrivateKey) : rootPrivateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...parsed, signature: { alg: "Ed25519", kid: parsed.root.keyId, value } };
}

/** Build an unsigned `evidence.authority-attestation/1` attestation. */
export function createAuthorityAttestation(
  input: AuthorityAttestationInput,
): AuthorityAttestation {
  if (!isRecord(input)) throw new ReleaseInputError("attestation input must be an object");
  const attestation: AuthorityAttestation = {
    schema: AUTHORITY_ATTESTATION_SCHEMA,
    attestationId: input.attestationId,
    subject: input.subject,
    role: input.role,
    workloadIdentity: input.workloadIdentity,
    customerRole: input.customerRole,
    subjectDigest: input.subjectDigest,
    issuedAt: input.issuedAt,
    ...(input.note !== undefined ? { note: input.note } : {}),
    signature: null,
  };
  return parseAuthorityAttestation(attestation);
}

/** `sha256:<hex>` over the canonical JSON of the attestation without `signature`. */
export function authorityAttestationDigest(
  attestation: AuthorityAttestation | Record<string, unknown>,
): string {
  const { signature: _signature, ...payload } = attestation as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical attestation payload with the authority's bound key. */
export function signAuthorityAttestation(
  attestation: AuthorityAttestation,
  privateKey: string | KeyObject,
  keyId: string,
): AuthorityAttestation {
  const parsed = parseAuthorityAttestation(attestation);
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
 * Key state at `atMicros`. A key revoked with `revokedAt` remains valid for
 * signatures made before `revokedAt` (historical trust); a revoked key with
 * no `revokedAt` is revoked for all time and never authenticates old material.
 */
export function authorityKeyStateAt(
  key: AuthorityKeyRecord,
  atMicros: number,
): AuthorityKeyStateResult {
  const notBefore = parseTimestampMicros(key.notBefore);
  const notAfter = key.notAfter == null ? null : parseTimestampMicros(key.notAfter);
  const revokedAt = key.revokedAt == null ? null : parseTimestampMicros(key.revokedAt);
  if (
    notBefore === null ||
    (key.notAfter != null && notAfter === null) ||
    (key.revokedAt != null && revokedAt === null)
  ) {
    return { state: "invalid_timestamp", valid: false, reason: "invalid_key_timestamp" };
  }
  if (key.status === "revoked" && revokedAt === null) {
    return { state: "revoked", valid: false, reason: "key_revoked" };
  }
  if (revokedAt !== null && atMicros >= revokedAt) {
    return { state: "revoked", valid: false, reason: "key_revoked" };
  }
  if (atMicros < notBefore) {
    return { state: "not_yet_valid", valid: false, reason: "key_not_yet_valid" };
  }
  if (notAfter !== null && atMicros >= notAfter) {
    return { state: "expired", valid: false, reason: "key_expired" };
  }
  return { state: "valid", valid: true, reason: null };
}

/** Grant state at `atMicros`; same historical rule as key state. */
export function authorityGrantStateAt(
  grant: AuthorityGrant,
  atMicros: number,
): AuthorityGrantStateResult {
  const validFrom = parseTimestampMicros(grant.validFrom);
  const validUntil = grant.validUntil == null ? null : parseTimestampMicros(grant.validUntil);
  const revokedAt = grant.revokedAt == null ? null : parseTimestampMicros(grant.revokedAt);
  if (
    validFrom === null ||
    (grant.validUntil != null && validUntil === null) ||
    (grant.revokedAt != null && revokedAt === null)
  ) {
    return { state: "invalid_timestamp", valid: false, reason: "invalid_grant_timestamp" };
  }
  if (grant.status === "revoked" && revokedAt === null) {
    return { state: "revoked", valid: false, reason: "grant_revoked" };
  }
  if (revokedAt !== null && atMicros >= revokedAt) {
    return { state: "revoked", valid: false, reason: "grant_revoked" };
  }
  if (atMicros < validFrom) {
    return { state: "not_yet_valid", valid: false, reason: "grant_not_yet_valid" };
  }
  if (validUntil !== null && atMicros >= validUntil) {
    return { state: "expired", valid: false, reason: "grant_expired" };
  }
  return { state: "valid", valid: true, reason: null };
}

/** Policy validity window at `atMicros`. */
export function authorityPolicyStateAt(
  policy: AuthorityPolicy,
  atMicros: number,
): AuthorityPolicyStateResult {
  const validFrom = policy.validFrom == null ? null : parseTimestampMicros(policy.validFrom);
  const validUntil = policy.validUntil == null ? null : parseTimestampMicros(policy.validUntil);
  if (
    (policy.validFrom != null && validFrom === null) ||
    (policy.validUntil != null && validUntil === null)
  ) {
    return { state: "invalid_timestamp", valid: false, reason: "invalid_policy_timestamp" };
  }
  if (validFrom !== null && atMicros < validFrom) {
    return { state: "not_yet_valid", valid: false, reason: "policy_not_yet_valid" };
  }
  if (validUntil !== null && atMicros >= validUntil) {
    return { state: "expired", valid: false, reason: "policy_expired" };
  }
  return { state: "valid", valid: true, reason: null };
}

/** Project the authority policy's operational keys into an `evidence.trust-store/1`. */
export function authorityTrustStore(policy: AuthorityPolicy): ReleaseTrustStore {
  const parsed = parseAuthorityPolicy(policy);
  return {
    schema: RELEASE_TRUST_STORE_SCHEMA,
    keys: parsed.keys.map((key) => ({
      keyId: key.keyId,
      algorithm: key.algorithm,
      publicKeyPem: key.publicKeyPem,
      status: key.status,
      notBefore: key.notBefore,
      notAfter: key.notAfter ?? null,
      revokedAt: key.revokedAt ?? null,
      revocationReason: key.revocationReason ?? null,
    })),
  };
}

/**
 * Evaluate whether `input.subject` is authorized for `input.role` at
 * `input.at` under the policy's grants, role definitions and key lifecycle.
 * A valid key alone never authorizes: the key must be bound to the matching
 * grant, and the grant's workload identity and customer role must be allowed
 * for the role.
 */
export function evaluateAuthority(
  policy: AuthorityPolicy,
  input: AuthorityEvaluationInput,
): AuthorityEvaluationResult {
  const atMicros = parseTimestampMicros(input.at);
  const base = {
    subject: input.subject,
    role: input.role,
    workloadIdentity: input.workloadIdentity ?? null,
    customerRole: input.customerRole ?? null,
    keyId: input.keyId ?? null,
  };
  const fail = (
    reason: string,
    detail: string,
    extra: Partial<AuthorityEvaluationResult> = {},
  ): AuthorityEvaluationResult => ({
    authorized: false,
    authorityId: null,
    ...base,
    reason,
    detail,
    grantStateAtSigning: null,
    grantStateAtVerification: null,
    keyStateAtSigning: null,
    keyStateAtVerification: null,
    ...extra,
  });
  if (atMicros === null) return fail("invalid_time", `invalid_time: invalid signing time: ${input.at}`);
  const policyState = authorityPolicyStateAt(policy, atMicros);
  if (!policyState.valid) {
    return fail(
      policyState.reason ?? "policy_invalid",
      `${policyState.reason}: authority policy ${policy.policyId} at ${input.at}`,
    );
  }
  const roleDef = policy.roles.find((entry) => entry.role === input.role);
  if (!roleDef) {
    return fail(
      "unknown_role",
      `unknown_role: role ${input.role} is not defined in authority policy ${policy.policyId}`,
    );
  }
  const grants = policy.authorities.filter((grant) => grant.subject === input.subject);
  if (grants.length === 0) {
    return fail(
      "unknown_subject",
      `unknown_subject: no authority grant for subject ${input.subject}`,
    );
  }

  interface Candidate {
    grant: AuthorityGrant;
    failures: Array<{ reason: string; detail: string }>;
    grantStateAtSigning: AuthorityGrantStateResult;
    grantStateAtVerification: AuthorityGrantStateResult | null;
    keyStateAtSigning: AuthorityKeyStateResult | null;
    keyStateAtVerification: AuthorityKeyStateResult | null;
  }

  const candidates: Candidate[] = grants.map((grant) => {
    const failures: Array<{ reason: string; detail: string }> = [];
    const grantStateAtSigning = authorityGrantStateAt(grant, atMicros);
    if (!grantStateAtSigning.valid) {
      failures.push({
        reason: grantStateAtSigning.reason ?? "grant_invalid",
        detail: `${grantStateAtSigning.reason}: authority ${grant.authorityId} at ${input.at}`,
      });
    }
    if (!grant.roles.includes(input.role)) {
      failures.push({
        reason: "role_mismatch",
        detail: `role_mismatch: subject ${input.subject} is not authorized for role ${input.role} (grant ${grant.authorityId} authorizes ${grant.roles.join(", ")})`,
      });
    }
    if (input.workloadIdentity !== undefined && grant.workloadIdentity !== input.workloadIdentity) {
      failures.push({
        reason: "workload_identity_mismatch",
        detail: `workload_identity_mismatch: workload identity ${input.workloadIdentity} does not match grant ${grant.authorityId} (${grant.workloadIdentity})`,
      });
    }
    if (!roleDef.workloadIdentities.includes(grant.workloadIdentity)) {
      failures.push({
        reason: "workload_identity_not_allowed",
        detail: `workload_identity_not_allowed: workload identity ${grant.workloadIdentity} is not allowed for role ${input.role}`,
      });
    }
    if (input.customerRole !== undefined && grant.customerRole !== input.customerRole) {
      failures.push({
        reason: "customer_role_mismatch",
        detail: `customer_role_mismatch: customer role ${input.customerRole} does not match grant ${grant.authorityId} (${grant.customerRole})`,
      });
    }
    if (!roleDef.customerRoles.includes(grant.customerRole)) {
      failures.push({
        reason: "customer_role_not_allowed",
        detail: `customer_role_not_allowed: customer role ${grant.customerRole} is not allowed for role ${input.role}`,
      });
    }
    let keyStateAtSigning: AuthorityKeyStateResult | null = null;
    let keyStateAtVerification: AuthorityKeyStateResult | null = null;
    if (input.keyId != null) {
      const key = policy.keys.find((entry) => entry.keyId === input.keyId) ?? null;
      if (!key) {
        failures.push({ reason: "unknown_key", detail: `unknown_key: unknown key: ${input.keyId}` });
      } else {
        if (!grant.keyIds.includes(input.keyId)) {
          failures.push({
            reason: "key_not_bound_to_authority",
            detail: `key_not_bound_to_authority: key ${input.keyId} is not bound to authority ${grant.authorityId} for subject ${input.subject}`,
          });
        }
        keyStateAtSigning = authorityKeyStateAt(key, atMicros);
        if (!keyStateAtSigning.valid) {
          failures.push({
            reason: keyStateAtSigning.reason ?? "key_invalid",
            detail: `${keyStateAtSigning.reason}: ${key.keyId} at ${input.at}`,
          });
        }
        if (input.nowMicros !== undefined) {
          keyStateAtVerification = authorityKeyStateAt(key, input.nowMicros);
        }
      }
    } else if (roleDef.requiresSignature === true) {
      failures.push({
        reason: "signature_required",
        detail: `signature_required: role ${input.role} requires a signing key bound to the authority`,
      });
    }
    const grantStateAtVerification =
      input.nowMicros !== undefined ? authorityGrantStateAt(grant, input.nowMicros) : null;
    return {
      grant,
      failures,
      grantStateAtSigning,
      grantStateAtVerification,
      keyStateAtSigning,
      keyStateAtVerification,
    };
  });

  const authorized = candidates.find((candidate) => candidate.failures.length === 0);
  if (authorized) {
    const {
      grant,
      grantStateAtSigning,
      grantStateAtVerification,
      keyStateAtSigning,
      keyStateAtVerification,
    } = authorized;
    return {
      authorized: true,
      authorityId: grant.authorityId,
      subject: input.subject,
      role: input.role,
      workloadIdentity: grant.workloadIdentity,
      customerRole: grant.customerRole,
      keyId: input.keyId ?? null,
      reason: "authorized",
      detail: `subject ${input.subject} authorized as ${input.role} via authority ${grant.authorityId} (workload ${grant.workloadIdentity}, customer role ${grant.customerRole})`,
      grantStateAtSigning,
      grantStateAtVerification,
      keyStateAtSigning,
      keyStateAtVerification,
    };
  }
  const best = [...candidates].sort((a, b) => a.failures.length - b.failures.length)[0]!;
  const primary = best.failures[0]!;
  return {
    authorized: false,
    authorityId: best.grant.authorityId,
    subject: input.subject,
    role: input.role,
    workloadIdentity: input.workloadIdentity ?? best.grant.workloadIdentity,
    customerRole: input.customerRole ?? best.grant.customerRole,
    keyId: input.keyId ?? null,
    reason: primary.reason,
    detail: primary.detail,
    grantStateAtSigning: best.grantStateAtSigning,
    grantStateAtVerification: best.grantStateAtVerification,
    keyStateAtSigning: best.keyStateAtSigning,
    keyStateAtVerification: best.keyStateAtVerification,
  };
}
