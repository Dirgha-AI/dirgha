/**
 * Deterministic G2 authority fixtures: pinned root, operational keys with
 * epochs/rotation/revocation, role definitions, authority grants,
 * attestations and release dossiers for the authority layer.
 *
 * Every key is derived from a fixed test-only 32-byte seed. No private key
 * file is committed: the policy carries public keys only and the root public
 * key is pinned out of band.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { toPrivateKeyObject } from "../../../receipts/index.js";
import { canonicalizeJcs, sha256Hex } from "../../canonical.js";
import { createEvidenceCheckpoint, signEvidenceCheckpoint } from "../../checkpoint.js";
import { createDecisionReceipt, signReceipt } from "../../decision-receipt.js";
import {
  signReleaseDossier,
  type ReleaseApproval,
  type ReleaseDossier,
  type ReleaseOutcomeStatus,
  type ReleaseProfile,
} from "../../release-dossier.js";
import {
  createAuthorityAttestation,
  createAuthorityPolicy,
  signAuthorityAttestation,
  signAuthorityPolicy,
  type AuthorityAttestation,
  type AuthorityGrant,
  type AuthorityKeyRecord,
  type AuthorityPolicy,
  type AuthorityRoleDefinition,
} from "../../authority.js";
import {
  RELEASE_FIXTURE_KEY_IDS,
  RELEASE_FIXTURE_NOW,
  buildReleaseFixturePackage,
  updatePathRefs,
} from "./release-fixtures.js";

export const AUTHORITY_FIXTURE_NOW = RELEASE_FIXTURE_NOW;
export const AUTHORITY_FIXTURE_LATER = "2027-06-01T00:00:00Z";
export const AUTHORITY_FIXTURE_EXPIRED_NOW = "2027-03-01T00:00:00Z";

export const AUTHORITY_COMMITTED_DOSSIERS = [
  "valid",
  "four-eyes",
  "historical",
  "role-mismatch",
  "expired-key",
  "revoked-approval-key",
] as const;

export const AUTHORITY_FIXTURE_SEEDS = {
  root: 0x60,
  attackerRoot: 0x61,
  releaseSigner1: 0x7a,
  releaseSigner2: 0x62,
  alice1: 0x63,
  alice2: 0x64,
  bob: 0x65,
  carol: 0x66,
  dave1: 0x67,
  dave2: 0x68,
  erin: 0x69,
  frank: 0x6a,
  grace: 0x6b,
  heidi: 0x6c,
  ivan: 0x6d,
  unbound: 0x6e,
  untrusted: 0x6f,
} as const;

export const AUTHORITY_FIXTURE_KEY_IDS = {
  root: "authority-root-2026",
  attackerRoot: "attacker-root-2026",
  releaseSigner1: RELEASE_FIXTURE_KEY_IDS.valid,
  releaseSigner2: "release-signer-2027",
  alice1: "alice-approver-1",
  alice2: "alice-approver-2",
  bob: "bob-deployer-1",
  carol: "carol-author-1",
  dave1: "dave-reviewer-1",
  dave2: "dave-reviewer-2",
  erin: "erin-issue-1",
  frank: "frank-clinical-1",
  grace: "grace-reviewer-1",
  heidi: "heidi-reviewer-1",
  ivan: "ivan-revoked-forever",
  unbound: "unbound-signer-1",
  untrusted: "untrusted-key",
} as const;

export const AUTHORITY_FIXTURE_SUBJECTS = {
  releaseBot: "release-bot@example.test",
  alice: "alice@example.test",
  bob: "bob@example.test",
  carol: "carol@example.test",
  dave: "dave@example.test",
  erin: "erin@example.test",
  frank: "frank@example.test",
  grace: "grace@example.test",
  heidi: "heidi@example.test",
  ivan: "ivan@example.test",
  mallory: "mallory@example.test",
} as const;

export const AUTHORITY_FIXTURE_WORKLOADS = {
  releaseBot: "ci://acme/release-pipeline",
  alice: "spiffe://acme/release/approver",
  bob: "spiffe://acme/deploy/operator",
  carol: "spiffe://acme/eng/author",
  dave: "spiffe://acme/security/reviewer",
  erin: "spiffe://acme/security/advisory",
  frank: "spiffe://acme/clinical/approver",
} as const;

export const AUTHORITY_FIXTURE_CUSTOMER_ROLES = {
  releaseEngineer: "release_engineer",
  releaseManager: "release_manager",
  deploymentOperator: "deployment_operator",
  engineer: "engineer",
  securityReviewer: "security_reviewer",
  securityLead: "security_lead",
  clinicalApprover: "clinical_approver",
  customerAcceptance: "customer_acceptance",
} as const;

export interface AuthorityFixtureKeys {
  root: KeyObject;
  attackerRoot: KeyObject;
  releaseSigner1: KeyObject;
  releaseSigner2: KeyObject;
  alice1: KeyObject;
  alice2: KeyObject;
  bob: KeyObject;
  carol: KeyObject;
  dave1: KeyObject;
  dave2: KeyObject;
  erin: KeyObject;
  frank: KeyObject;
  grace: KeyObject;
  heidi: KeyObject;
  ivan: KeyObject;
  unbound: KeyObject;
  untrusted: KeyObject;
}

export interface AuthorityDossierFixture {
  dossier: ReleaseDossier;
  files: Record<string, string>;
}

export interface AuthorityFixturePackage {
  keys: AuthorityFixtureKeys;
  rootPublicKeyPem: string;
  attackerRootPublicKeyPem: string;
  policy: AuthorityPolicy;
  attackerPolicy: AuthorityPolicy;
  attestations: Record<string, AuthorityAttestation>;
  profile: ReleaseProfile;
  annexFiles: Record<string, string>;
  dossiers: Record<string, AuthorityDossierFixture>;
}

function publicKeyPem(key: KeyObject): string {
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function digest(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

function keyRecord(
  keyId: string,
  epoch: number,
  key: KeyObject,
  notBefore: string,
  notAfter: string | null,
  extra: Partial<AuthorityKeyRecord> = {},
): AuthorityKeyRecord {
  return {
    keyId,
    epoch,
    algorithm: "Ed25519",
    publicKeyPem: publicKeyPem(key),
    status: "active",
    notBefore,
    notAfter,
    ...extra,
  };
}

function buildPolicy(
  rootKeyId: string,
  rootKey: KeyObject,
  keys: AuthorityKeyRecord[],
  roles: AuthorityRoleDefinition[],
  authorities: AuthorityGrant[],
  options: { policyId?: string; version?: string; issuedAt?: string } = {},
): AuthorityPolicy {
  const unsigned = createAuthorityPolicy({
    policyId: options.policyId ?? "acme-release-authority",
    version: options.version ?? "1",
    issuedAt: options.issuedAt ?? "2026-01-01T00:00:00Z",
    description:
      "Synthetic G2 authority policy: roles, workload/customer-role bindings, key epochs and rotation overlap.",
    root: {
      keyId: rootKeyId,
      algorithm: "Ed25519",
      fingerprint: `key:sha256:${sha256Hex(
        createPublicKey(rootKey).export({ type: "spki", format: "der" }),
      )}`,
    },
    keys,
    roles,
    authorities,
    signature: null,
  });
  return signAuthorityPolicy(unsigned, rootKey);
}

function makeAttestation(
  input: {
    attestationId: string;
    subject: string;
    role: AuthorityAttestation["role"];
    workloadIdentity: string;
    customerRole: string;
    subjectDigest: string;
    issuedAt: string;
    key: KeyObject;
    keyId: string;
  },
): AuthorityAttestation {
  const unsigned = createAuthorityAttestation({
    attestationId: input.attestationId,
    subject: input.subject,
    role: input.role,
    workloadIdentity: input.workloadIdentity,
    customerRole: input.customerRole,
    subjectDigest: input.subjectDigest,
    issuedAt: input.issuedAt,
  });
  return signAuthorityAttestation(unsigned, input.key, input.keyId);
}

/** Build the deterministic G2 authority fixture package in memory. */
export function buildAuthorityFixturePackage(): AuthorityFixturePackage {
  const keys: AuthorityFixtureKeys = {
    root: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.root)),
    attackerRoot: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.attackerRoot)),
    releaseSigner1: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.releaseSigner1)),
    releaseSigner2: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.releaseSigner2)),
    alice1: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.alice1)),
    alice2: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.alice2)),
    bob: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.bob)),
    carol: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.carol)),
    dave1: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.dave1)),
    dave2: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.dave2)),
    erin: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.erin)),
    frank: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.frank)),
    grace: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.grace)),
    heidi: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.heidi)),
    ivan: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.ivan)),
    unbound: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.unbound)),
    untrusted: toPrivateKeyObject(Buffer.alloc(32, AUTHORITY_FIXTURE_SEEDS.untrusted)),
  };

  const keyIds = AUTHORITY_FIXTURE_KEY_IDS;
  const policyKeys: AuthorityKeyRecord[] = [
    keyRecord(keyIds.releaseSigner1, 1, keys.releaseSigner1, "2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z", {
      rotatedTo: keyIds.releaseSigner2,
    }),
    keyRecord(keyIds.releaseSigner2, 2, keys.releaseSigner2, "2026-12-01T00:00:00Z", "2028-01-01T00:00:00Z", {
      rotatedFrom: keyIds.releaseSigner1,
    }),
    keyRecord(keyIds.alice1, 1, keys.alice1, "2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z", {
      rotatedTo: keyIds.alice2,
    }),
    keyRecord(keyIds.alice2, 2, keys.alice2, "2026-12-01T00:00:00Z", "2028-01-01T00:00:00Z", {
      rotatedFrom: keyIds.alice1,
    }),
    keyRecord(keyIds.bob, 1, keys.bob, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z"),
    keyRecord(keyIds.carol, 1, keys.carol, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z"),
    keyRecord(keyIds.dave1, 1, keys.dave1, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z"),
    keyRecord(keyIds.dave2, 1, keys.dave2, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z", {
      status: "revoked",
      revokedAt: "2026-12-20T00:00:00Z",
      revocationReason: "superseded",
    }),
    keyRecord(keyIds.erin, 1, keys.erin, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z"),
    keyRecord(keyIds.frank, 1, keys.frank, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z"),
    keyRecord(keyIds.grace, 1, keys.grace, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z"),
    keyRecord(keyIds.heidi, 1, keys.heidi, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z"),
    keyRecord(keyIds.ivan, 1, keys.ivan, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z", {
      status: "revoked",
      revokedAt: null,
      revocationReason: "compromised",
    }),
    keyRecord(keyIds.unbound, 1, keys.unbound, "2026-01-01T00:00:00Z", "2027-06-01T00:00:00Z"),
  ];

  const roles: AuthorityRoleDefinition[] = [
    {
      role: "author",
      customerRoles: ["engineer", "release_engineer", "release_manager"],
      workloadIdentities: [
        AUTHORITY_FIXTURE_WORKLOADS.releaseBot,
        AUTHORITY_FIXTURE_WORKLOADS.carol,
        AUTHORITY_FIXTURE_WORKLOADS.alice,
      ],
      requiresSignature: false,
    },
    {
      role: "reviewer",
      customerRoles: ["security_reviewer", "release_manager"],
      workloadIdentities: [AUTHORITY_FIXTURE_WORKLOADS.dave, AUTHORITY_FIXTURE_WORKLOADS.alice],
      distinctFrom: ["author"],
      requiresSignature: false,
    },
    {
      role: "approver",
      customerRoles: ["release_manager", "clinical_approver"],
      workloadIdentities: [AUTHORITY_FIXTURE_WORKLOADS.alice, AUTHORITY_FIXTURE_WORKLOADS.frank],
      distinctFrom: ["author"],
      requiresSignature: true,
    },
    {
      role: "deployer",
      customerRoles: ["deployment_operator"],
      workloadIdentities: [AUTHORITY_FIXTURE_WORKLOADS.bob],
      requiresSignature: true,
    },
    {
      role: "customer",
      customerRoles: ["customer_acceptance"],
      workloadIdentities: ["spiffe://acme/customer/acceptance"],
      requiresSignature: false,
    },
    {
      role: "issue_authority",
      customerRoles: ["security_lead"],
      workloadIdentities: [AUTHORITY_FIXTURE_WORKLOADS.erin],
      requiresSignature: true,
    },
  ];

  const authorities: AuthorityGrant[] = [
    {
      authorityId: "authority-release-bot",
      subject: AUTHORITY_FIXTURE_SUBJECTS.releaseBot,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.releaseBot,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseEngineer,
      roles: ["author"],
      keyIds: [keyIds.releaseSigner1, keyIds.releaseSigner2],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "active",
    },
    {
      authorityId: "authority-alice",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      roles: ["author", "approver"],
      keyIds: [keyIds.alice1, keyIds.alice2],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "active",
    },
    {
      authorityId: "authority-bob",
      subject: AUTHORITY_FIXTURE_SUBJECTS.bob,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.bob,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.deploymentOperator,
      roles: ["deployer"],
      keyIds: [keyIds.bob],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "active",
    },
    {
      authorityId: "authority-carol",
      subject: AUTHORITY_FIXTURE_SUBJECTS.carol,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.carol,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.engineer,
      roles: ["author"],
      keyIds: [keyIds.carol],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "active",
    },
    {
      authorityId: "authority-dave",
      subject: AUTHORITY_FIXTURE_SUBJECTS.dave,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      roles: ["reviewer"],
      keyIds: [keyIds.dave1, keyIds.dave2],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "active",
    },
    {
      authorityId: "authority-erin",
      subject: AUTHORITY_FIXTURE_SUBJECTS.erin,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.erin,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityLead,
      roles: ["issue_authority"],
      keyIds: [keyIds.erin],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "active",
    },
    {
      authorityId: "authority-frank",
      subject: AUTHORITY_FIXTURE_SUBJECTS.frank,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.frank,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.clinicalApprover,
      roles: ["approver"],
      keyIds: [keyIds.frank],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "active",
    },
    {
      authorityId: "authority-grace",
      subject: AUTHORITY_FIXTURE_SUBJECTS.grace,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      roles: ["reviewer"],
      keyIds: [keyIds.grace],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: "2026-12-01T00:00:00Z",
      status: "active",
    },
    {
      authorityId: "authority-heidi",
      subject: AUTHORITY_FIXTURE_SUBJECTS.heidi,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      roles: ["reviewer"],
      keyIds: [keyIds.heidi],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "revoked",
      revokedAt: "2026-12-20T00:00:00Z",
    },
    {
      authorityId: "authority-ivan",
      subject: AUTHORITY_FIXTURE_SUBJECTS.ivan,
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      roles: ["reviewer"],
      keyIds: [keyIds.ivan],
      validFrom: "2026-01-01T00:00:00Z",
      validUntil: null,
      status: "active",
    },
  ];

  const policy = buildPolicy(keyIds.root, keys.root, policyKeys, roles, authorities);

  const attackerPolicy = buildPolicy(
    keyIds.attackerRoot,
    keys.attackerRoot,
    [keyRecord("attacker-key-1", 1, keys.untrusted, "2026-01-01T00:00:00Z", "2028-01-01T00:00:00Z")],
    roles,
    [
      {
        authorityId: "attacker-authority",
        subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
        workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
        customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
        roles: ["author", "approver"],
        keyIds: ["attacker-key-1"],
        validFrom: "2026-01-01T00:00:00Z",
        validUntil: null,
        status: "active",
      },
    ],
    { policyId: "attacker-release-authority", version: "1" },
  );

  const releaseDigest = digest("release-rel-authority-2026-12-26");
  const advisoryDigest = digest("advisory-2026-001");
  const reviewDigest = digest("review-2026-001");

  const attestations: Record<string, AuthorityAttestation> = {
    "valid-approver": makeAttestation({
      attestationId: "att-valid-approver",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2026-12-26T20:45:00Z",
      key: keys.alice1,
      keyId: keyIds.alice1,
    }),
    "valid-approver-rotated": makeAttestation({
      attestationId: "att-valid-approver-rotated",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2026-12-15T10:00:00Z",
      key: keys.alice2,
      keyId: keyIds.alice2,
    }),
    "valid-issue-authority": makeAttestation({
      attestationId: "att-valid-issue-authority",
      subject: AUTHORITY_FIXTURE_SUBJECTS.erin,
      role: "issue_authority",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.erin,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityLead,
      subjectDigest: advisoryDigest,
      issuedAt: "2026-12-26T20:00:00Z",
      key: keys.erin,
      keyId: keyIds.erin,
    }),
    "valid-reviewer": makeAttestation({
      attestationId: "att-valid-reviewer",
      subject: AUTHORITY_FIXTURE_SUBJECTS.dave,
      role: "reviewer",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      subjectDigest: reviewDigest,
      issuedAt: "2026-12-26T20:30:00Z",
      key: keys.dave1,
      keyId: keyIds.dave1,
    }),
    "historical-rotated": makeAttestation({
      attestationId: "att-historical-rotated",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2026-12-15T10:00:00Z",
      key: keys.alice1,
      keyId: keyIds.alice1,
    }),
    "historical-revoked": makeAttestation({
      attestationId: "att-historical-revoked",
      subject: AUTHORITY_FIXTURE_SUBJECTS.dave,
      role: "reviewer",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      subjectDigest: reviewDigest,
      issuedAt: "2026-12-15T10:00:00Z",
      key: keys.dave2,
      keyId: keyIds.dave2,
    }),
    "historical-grant-revoked": makeAttestation({
      attestationId: "att-historical-grant-revoked",
      subject: AUTHORITY_FIXTURE_SUBJECTS.heidi,
      role: "reviewer",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      subjectDigest: reviewDigest,
      issuedAt: "2026-12-15T10:00:00Z",
      key: keys.heidi,
      keyId: keyIds.heidi,
    }),
    "expired-key": makeAttestation({
      attestationId: "att-expired-key",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2027-02-01T00:00:00Z",
      key: keys.alice1,
      keyId: keyIds.alice1,
    }),
    "not-yet-valid-key": makeAttestation({
      attestationId: "att-not-yet-valid-key",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2026-11-15T00:00:00Z",
      key: keys.alice2,
      keyId: keyIds.alice2,
    }),
    "revoked-key": makeAttestation({
      attestationId: "att-revoked-key",
      subject: AUTHORITY_FIXTURE_SUBJECTS.dave,
      role: "reviewer",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      subjectDigest: reviewDigest,
      issuedAt: "2026-12-21T00:00:00Z",
      key: keys.dave2,
      keyId: keyIds.dave2,
    }),
    "revoked-forever": makeAttestation({
      attestationId: "att-revoked-forever",
      subject: AUTHORITY_FIXTURE_SUBJECTS.ivan,
      role: "reviewer",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      subjectDigest: reviewDigest,
      issuedAt: "2026-12-26T20:00:00Z",
      key: keys.ivan,
      keyId: keyIds.ivan,
    }),
    "role-mismatch": makeAttestation({
      attestationId: "att-role-mismatch",
      subject: AUTHORITY_FIXTURE_SUBJECTS.bob,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.frank,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.clinicalApprover,
      subjectDigest: digest("clinical-approval-1"),
      issuedAt: "2026-12-26T20:00:00Z",
      key: keys.bob,
      keyId: keyIds.bob,
    }),
    "wrong-subject": makeAttestation({
      attestationId: "att-wrong-subject",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2026-12-26T20:45:00Z",
      key: keys.bob,
      keyId: keyIds.bob,
    }),
    "unknown-subject": makeAttestation({
      attestationId: "att-unknown-subject",
      subject: AUTHORITY_FIXTURE_SUBJECTS.mallory,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2026-12-26T20:45:00Z",
      key: keys.alice1,
      keyId: keyIds.alice1,
    }),
    "unknown-key": makeAttestation({
      attestationId: "att-unknown-key",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2026-12-26T20:45:00Z",
      key: keys.untrusted,
      keyId: keyIds.untrusted,
    }),
    "grant-expired": makeAttestation({
      attestationId: "att-grant-expired",
      subject: AUTHORITY_FIXTURE_SUBJECTS.grace,
      role: "reviewer",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      subjectDigest: reviewDigest,
      issuedAt: "2026-12-15T10:00:00Z",
      key: keys.grace,
      keyId: keyIds.grace,
    }),
    "grant-revoked": makeAttestation({
      attestationId: "att-grant-revoked",
      subject: AUTHORITY_FIXTURE_SUBJECTS.heidi,
      role: "reviewer",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.dave,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.securityReviewer,
      subjectDigest: reviewDigest,
      issuedAt: "2026-12-21T00:00:00Z",
      key: keys.heidi,
      keyId: keyIds.heidi,
    }),
    "future-issued": makeAttestation({
      attestationId: "att-future-issued",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: releaseDigest,
      issuedAt: "2026-12-27T22:00:00Z",
      key: keys.alice1,
      keyId: keyIds.alice1,
    }),
    "other-payload": makeAttestation({
      attestationId: "att-other-payload",
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      subjectDigest: digest("other-release"),
      issuedAt: "2026-12-26T20:45:00Z",
      key: keys.alice1,
      keyId: keyIds.alice1,
    }),
  };
  {
    const tampered = structuredClone(attestations["valid-approver"]!);
    tampered.subject = "eve@example.test";
    attestations.tampered = tampered;
    const unsigned = structuredClone(attestations["valid-approver"]!);
    unsigned.signature = null;
    attestations.unsigned = unsigned;
  }

  const g1 = buildReleaseFixturePackage();
  const annexFiles: Record<string, string> = {};
  for (const [path, content] of Object.entries(g1.packages.valid!)) {
    if (path !== "dossier.json") annexFiles[path] = content;
  }

  const buildDossier = (options: {
    releaseId: string;
    createdAt: string;
    signerKey: KeyObject;
    signerKeyId: string;
    approvals: ReleaseApproval[];
    deployer: { identity: string; keyId?: string };
    deployedAt: string;
    observedAt: string;
    acceptedAt: string;
    receiptTimes: [string, string];
    checkpointCreatedAt: string;
    outcomeStatus?: ReleaseOutcomeStatus;
  }): AuthorityDossierFixture => {
    const files = { ...annexFiles };
    const dossier = structuredClone(g1.validDossier);
    dossier.releaseId = options.releaseId;
    dossier.createdAt = options.createdAt;
    dossier.approvals = options.approvals;
    dossier.deployment = {
      environment: "fixture-staging",
      target: "fixture-cluster",
      deployer: options.deployer,
      deployedAt: options.deployedAt,
      outcome: {
        status: options.outcomeStatus ?? "SUCCEEDED",
        observedAt: options.observedAt,
        digest: digest("fixture-deployment-outcome"),
        observer: "fixture-observer",
      },
    };
    dossier.customerAcceptance = {
      status: "ACCEPTED",
      acceptedBy: "fixture-customer@example.test",
      acceptedAt: options.acceptedAt,
      reference: "FIXTURE-ACCEPTANCE-001",
    };
    const receipts = options.receiptTimes.map((issuedAt, index) =>
      signReceipt(
        createDecisionReceipt({
          receiptId: `dr_authority_${index + 1}`,
          actionId: `authority-action-${index + 1}`,
          actionDigest: digest(`authority-action-${index + 1}`),
          decision: "ALLOW",
          reasonCode: "FIXTURE_ALLOW",
          policy: { id: "fixture-policy/1", digest: dossier.policy!.digest },
          approvals: [],
          obligations: [],
          evidenceRefs: [],
          outcomeRef: null,
          issuedAt,
        }),
        options.signerKey,
        options.signerKeyId,
      ),
    );
    const ledger = `${receipts.map((receipt) => canonicalizeJcs(receipt)).join("\n")}\n`;
    const checkpoint = signEvidenceCheckpoint(
      createEvidenceCheckpoint(receipts, options.checkpointCreatedAt),
      options.signerKey,
      options.signerKeyId,
    );
    const checkpointText = `${canonicalizeJcs(checkpoint)}\n`;
    files["annex/ledger.jsonl"] = ledger;
    files["annex/checkpoint.json"] = checkpointText;
    updatePathRefs(dossier, "annex/ledger.jsonl", ledger);
    updatePathRefs(dossier, "annex/checkpoint.json", checkpointText);
    const signed = signReleaseDossier(dossier, options.signerKey, options.signerKeyId);
    files["dossier.json"] = `${JSON.stringify(signed, null, 2)}\n`;
    return { dossier: signed, files };
  };

  const defaultApprovals: ReleaseApproval[] = [
    {
      role: "author",
      identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
      approvedAt: "2026-12-26T20:00:00Z",
      keyId: keyIds.carol,
    },
    {
      role: "reviewer",
      identity: AUTHORITY_FIXTURE_SUBJECTS.dave,
      approvedAt: "2026-12-26T20:30:00Z",
      keyId: keyIds.dave1,
    },
    {
      role: "approver",
      identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
      approvedAt: "2026-12-26T20:45:00Z",
      keyId: keyIds.alice1,
    },
  ];
  const defaultDeployment = {
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-12-26T21:10:00Z",
    observedAt: "2026-12-26T21:12:00Z",
    acceptedAt: "2026-12-26T21:30:00Z",
    receiptTimes: ["2026-12-26T20:01:00Z", "2026-12-26T20:02:00Z"] as [string, string],
    checkpointCreatedAt: "2026-12-26T21:00:00Z",
  };

  const dossiers: Record<string, AuthorityDossierFixture> = {};
  dossiers.valid = buildDossier({
    releaseId: "rel-authority-2026-12-26",
    createdAt: "2026-12-26T21:40:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: defaultApprovals,
    ...defaultDeployment,
  });

  dossiers["four-eyes"] = buildDossier({
    releaseId: "rel-authority-four-eyes",
    createdAt: "2026-12-26T21:40:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-26T20:00:00Z",
        keyId: keyIds.alice1,
      },
      defaultApprovals[1]!,
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-26T20:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    ...defaultDeployment,
  });

  dossiers["role-mismatch"] = buildDossier({
    releaseId: "rel-authority-role-mismatch",
    createdAt: "2026-12-26T21:40:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      defaultApprovals[0]!,
      defaultApprovals[1]!,
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.bob,
        approvedAt: "2026-12-26T20:45:00Z",
        keyId: keyIds.bob,
      },
    ],
    ...defaultDeployment,
  });

  dossiers["wrong-subject"] = buildDossier({
    releaseId: "rel-authority-wrong-subject",
    createdAt: "2026-12-26T21:40:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      defaultApprovals[0]!,
      defaultApprovals[1]!,
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-26T20:45:00Z",
        keyId: keyIds.bob,
      },
    ],
    ...defaultDeployment,
  });

  dossiers["expired-key"] = buildDossier({
    releaseId: "rel-authority-expired-key",
    createdAt: "2027-02-01T10:00:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2027-02-01T09:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.dave,
        approvedAt: "2027-02-01T09:30:00Z",
        keyId: keyIds.dave1,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2027-02-01T09:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2027-02-01T10:10:00Z",
    observedAt: "2027-02-01T10:12:00Z",
    acceptedAt: "2027-02-01T10:30:00Z",
    receiptTimes: ["2027-02-01T09:01:00Z", "2027-02-01T09:02:00Z"],
    checkpointCreatedAt: "2027-02-01T09:30:00Z",
  });

  dossiers["not-yet-valid"] = buildDossier({
    releaseId: "rel-authority-not-yet-valid",
    createdAt: "2026-11-15T10:00:00Z",
    signerKey: keys.releaseSigner2,
    signerKeyId: keyIds.releaseSigner2,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2026-11-15T09:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.dave,
        approvedAt: "2026-11-15T09:30:00Z",
        keyId: keyIds.dave1,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-11-15T09:45:00Z",
        keyId: keyIds.alice2,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-11-15T10:10:00Z",
    observedAt: "2026-11-15T10:12:00Z",
    acceptedAt: "2026-11-15T10:30:00Z",
    receiptTimes: ["2026-11-15T09:01:00Z", "2026-11-15T09:02:00Z"],
    checkpointCreatedAt: "2026-11-15T09:30:00Z",
  });

  dossiers.historical = buildDossier({
    releaseId: "rel-authority-historical",
    createdAt: "2026-12-15T10:00:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2026-12-15T09:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.dave,
        approvedAt: "2026-12-15T09:30:00Z",
        keyId: keyIds.dave1,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-15T09:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-12-15T10:10:00Z",
    observedAt: "2026-12-15T10:12:00Z",
    acceptedAt: "2026-12-15T10:30:00Z",
    receiptTimes: ["2026-12-15T09:01:00Z", "2026-12-15T09:02:00Z"],
    checkpointCreatedAt: "2026-12-15T09:30:00Z",
  });

  dossiers["historical-revoked"] = buildDossier({
    releaseId: "rel-authority-historical-revoked",
    createdAt: "2026-12-15T10:00:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2026-12-15T09:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.dave,
        approvedAt: "2026-12-15T09:30:00Z",
        keyId: keyIds.dave2,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-15T09:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-12-15T10:10:00Z",
    observedAt: "2026-12-15T10:12:00Z",
    acceptedAt: "2026-12-15T10:30:00Z",
    receiptTimes: ["2026-12-15T09:01:00Z", "2026-12-15T09:02:00Z"],
    checkpointCreatedAt: "2026-12-15T09:30:00Z",
  });

  dossiers["revoked-approval-key"] = buildDossier({
    releaseId: "rel-authority-revoked-approval-key",
    createdAt: "2026-12-21T10:00:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2026-12-21T09:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.dave,
        approvedAt: "2026-12-21T09:30:00Z",
        keyId: keyIds.dave2,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-21T09:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-12-21T10:10:00Z",
    observedAt: "2026-12-21T10:12:00Z",
    acceptedAt: "2026-12-21T10:30:00Z",
    receiptTimes: ["2026-12-21T09:01:00Z", "2026-12-21T09:02:00Z"],
    checkpointCreatedAt: "2026-12-21T09:30:00Z",
  });

  dossiers["unbound-signer"] = buildDossier({
    releaseId: "rel-authority-unbound-signer",
    createdAt: "2026-12-26T21:40:00Z",
    signerKey: keys.unbound,
    signerKeyId: keyIds.unbound,
    approvals: defaultApprovals,
    ...defaultDeployment,
  });

  dossiers["unknown-signer"] = buildDossier({
    releaseId: "rel-authority-unknown-signer",
    createdAt: "2026-12-26T21:40:00Z",
    signerKey: keys.untrusted,
    signerKeyId: keyIds.untrusted,
    approvals: defaultApprovals,
    ...defaultDeployment,
  });

  dossiers["deployer-role-mismatch"] = buildDossier({
    releaseId: "rel-authority-deployer-role-mismatch",
    createdAt: "2026-12-26T21:40:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: defaultApprovals,
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.carol, keyId: keyIds.carol },
    deployedAt: "2026-12-26T21:10:00Z",
    observedAt: "2026-12-26T21:12:00Z",
    acceptedAt: "2026-12-26T21:30:00Z",
    receiptTimes: ["2026-12-26T20:01:00Z", "2026-12-26T20:02:00Z"],
    checkpointCreatedAt: "2026-12-26T21:00:00Z",
  });

  dossiers["grant-expired-approval"] = buildDossier({
    releaseId: "rel-authority-grant-expired-approval",
    createdAt: "2026-12-15T10:00:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2026-12-15T09:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.grace,
        approvedAt: "2026-12-15T09:30:00Z",
        keyId: keyIds.grace,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-15T09:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-12-15T10:10:00Z",
    observedAt: "2026-12-15T10:12:00Z",
    acceptedAt: "2026-12-15T10:30:00Z",
    receiptTimes: ["2026-12-15T09:01:00Z", "2026-12-15T09:02:00Z"],
    checkpointCreatedAt: "2026-12-15T09:30:00Z",
  });

  dossiers["grant-revoked-approval"] = buildDossier({
    releaseId: "rel-authority-grant-revoked-approval",
    createdAt: "2026-12-21T10:00:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2026-12-21T09:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.heidi,
        approvedAt: "2026-12-21T09:30:00Z",
        keyId: keyIds.heidi,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-21T09:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-12-21T10:10:00Z",
    observedAt: "2026-12-21T10:12:00Z",
    acceptedAt: "2026-12-21T10:30:00Z",
    receiptTimes: ["2026-12-21T09:01:00Z", "2026-12-21T09:02:00Z"],
    checkpointCreatedAt: "2026-12-21T09:30:00Z",
  });

  dossiers["historical-grant-revoked-approval"] = buildDossier({
    releaseId: "rel-authority-historical-grant-revoked-approval",
    createdAt: "2026-12-15T10:00:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2026-12-15T09:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.heidi,
        approvedAt: "2026-12-15T09:30:00Z",
        keyId: keyIds.heidi,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-15T09:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-12-15T10:10:00Z",
    observedAt: "2026-12-15T10:12:00Z",
    acceptedAt: "2026-12-15T10:30:00Z",
    receiptTimes: ["2026-12-15T09:01:00Z", "2026-12-15T09:02:00Z"],
    checkpointCreatedAt: "2026-12-15T09:30:00Z",
  });

  dossiers["future-dated"] = buildDossier({
    releaseId: "rel-authority-future-dated",
    createdAt: "2026-12-27T22:00:00Z",
    signerKey: keys.releaseSigner1,
    signerKeyId: keyIds.releaseSigner1,
    approvals: [
      {
        role: "author",
        identity: AUTHORITY_FIXTURE_SUBJECTS.carol,
        approvedAt: "2026-12-27T20:00:00Z",
        keyId: keyIds.carol,
      },
      {
        role: "reviewer",
        identity: AUTHORITY_FIXTURE_SUBJECTS.dave,
        approvedAt: "2026-12-27T20:30:00Z",
        keyId: keyIds.dave1,
      },
      {
        role: "approver",
        identity: AUTHORITY_FIXTURE_SUBJECTS.alice,
        approvedAt: "2026-12-27T20:45:00Z",
        keyId: keyIds.alice1,
      },
    ],
    deployer: { identity: AUTHORITY_FIXTURE_SUBJECTS.bob, keyId: keyIds.bob },
    deployedAt: "2026-12-27T21:10:00Z",
    observedAt: "2026-12-27T21:12:00Z",
    acceptedAt: "2026-12-27T21:30:00Z",
    receiptTimes: ["2026-12-27T20:01:00Z", "2026-12-27T20:02:00Z"],
    checkpointCreatedAt: "2026-12-27T21:00:00Z",
  });

  {
    const tampered = structuredClone(dossiers.valid!);
    tampered.dossier.deployment!.target = "fixture-cluster-other";
    tampered.files["dossier.json"] = `${JSON.stringify(tampered.dossier, null, 2)}\n`;
    dossiers.tampered = tampered;
    const unsigned = structuredClone(dossiers.valid!);
    unsigned.dossier.signature = null;
    unsigned.files["dossier.json"] = `${JSON.stringify(unsigned.dossier, null, 2)}\n`;
    dossiers.unsigned = unsigned;
  }

  return {
    keys,
    rootPublicKeyPem: publicKeyPem(keys.root),
    attackerRootPublicKeyPem: publicKeyPem(keys.attackerRoot),
    policy,
    attackerPolicy,
    attestations,
    profile: g1.profile,
    annexFiles,
    dossiers,
  };
}

/** Write the committed authority fixture tree (public keys and signed records only). */
export async function writeAuthorityFixtureTree(root: string): Promise<AuthorityFixturePackage> {
  const fixture = buildAuthorityFixturePackage();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "root-public.pem"), fixture.rootPublicKeyPem, "utf8");
  await writeFile(
    join(root, "authority-policy.json"),
    `${JSON.stringify(fixture.policy, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(root, "attacker-policy.json"),
    `${JSON.stringify(fixture.attackerPolicy, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(root, "profile.json"),
    `${JSON.stringify(fixture.profile, null, 2)}\n`,
    "utf8",
  );
  await mkdir(join(root, "attestations"), { recursive: true });
  for (const [name, attestation] of Object.entries(fixture.attestations)) {
    await writeFile(
      join(root, "attestations", `${name}.json`),
      `${JSON.stringify(attestation, null, 2)}\n`,
      "utf8",
    );
  }
  for (const name of AUTHORITY_COMMITTED_DOSSIERS) {
    const files = fixture.dossiers[name]!.files;
    for (const [relativePath, content] of Object.entries(files)) {
      const target = join(root, "dossiers", name, relativePath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
  }
  return fixture;
}
