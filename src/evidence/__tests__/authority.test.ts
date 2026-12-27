/**
 * Offline tests for the G2 authority layer: roles and authority grants,
 * pinned root of trust, key lifecycle (epochs, rotation overlap, revocation,
 * validity windows), historical trust at signing time, four-eyes separation
 * and release dossier integration.
 *
 * Every fixture key is a deterministic test-only seed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTHORITY_COMMITTED_DOSSIERS,
  AUTHORITY_FIXTURE_EXPIRED_NOW,
  AUTHORITY_FIXTURE_KEY_IDS,
  AUTHORITY_FIXTURE_LATER,
  AUTHORITY_FIXTURE_NOW,
  AUTHORITY_FIXTURE_SUBJECTS,
  AUTHORITY_FIXTURE_WORKLOADS,
  AUTHORITY_FIXTURE_CUSTOMER_ROLES,
  buildAuthorityFixturePackage,
  writeAuthorityFixtureTree,
  type AuthorityFixturePackage,
} from "./support/authority-fixtures.js";
import {
  AUTHORITY_ATTESTATION_SCHEMA,
  AUTHORITY_POLICY_SCHEMA,
  AUTHORITY_VERIFICATION_SCHEMA,
  LEGAL_CONFORMANCE,
  RELEASE_AUTHORITY_VERIFICATION_SCHEMA,
  ReleaseInputError,
  authorityKeyStateAt,
  authorityPolicyDigest,
  authorityTrustStore,
  createAuthorityAttestation,
  createAuthorityPolicy,
  createDeploymentReceipt,
  createEvidenceAnchor,
  createRollbackReceipt,
  deploymentReceiptDigest,
  evaluateAuthority,
  parseAuthorityAttestation,
  parseAuthorityPolicy,
  parseReleaseTrustStore,
  releaseDossierDigest,
  renderAuthorityReportText,
  signAuthorityAttestation,
  signAuthorityPolicy,
  signDeploymentReceipt,
  signEvidenceAnchor,
  signReleaseDossier,
  signRollbackReceipt,
  verifyAuthorityAttestation,
  verifyDeploymentReceipt,
  verifyReleaseAuthority,
  verifyReleaseWithAuthority,
  type AuthorityPolicy,
  type AuthorityVerificationReport,
  type ReleaseAuthorityVerificationReport,
} from "../index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "fixtures", "authority");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function tempDir(prefix = "dirgha-authority-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

function verifyAttestation(
  fixture: AuthorityFixturePackage,
  name: string,
  options: {
    now?: string;
    policy?: unknown;
    rootPublicKeyPem?: string;
    rootKeyId?: string;
    rootFingerprint?: string;
    expectedSubjectDigest?: string;
  } = {},
): AuthorityVerificationReport {
  return verifyAuthorityAttestation(fixture.attestations[name], options.policy ?? fixture.policy, {
    rootPublicKeyPem: options.rootPublicKeyPem ?? fixture.rootPublicKeyPem,
    rootKeyId: options.rootKeyId,
    rootFingerprint: options.rootFingerprint,
    now: options.now ?? AUTHORITY_FIXTURE_NOW,
    expectedSubjectDigest: options.expectedSubjectDigest,
  });
}

function verifyDossierAuthority(
  fixture: AuthorityFixturePackage,
  name: string,
  options: {
    now?: string;
    policy?: unknown;
    rootPublicKeyPem?: string;
  } = {},
): AuthorityVerificationReport {
  return verifyReleaseAuthority(
    fixture.dossiers[name]!.dossier,
    options.policy ?? fixture.policy,
    {
      rootPublicKeyPem: options.rootPublicKeyPem ?? fixture.rootPublicKeyPem,
      now: options.now ?? AUTHORITY_FIXTURE_NOW,
    },
  );
}

async function verifyCombined(
  fixture: AuthorityFixturePackage,
  name: string,
  options: {
    now?: string;
    policy?: unknown;
    rootPublicKeyPem?: string;
    deployment?: unknown;
    rollback?: unknown;
    anchor?: unknown;
  } = {},
): Promise<ReleaseAuthorityVerificationReport> {
  const directory = await tempDir();
  await writeFiles(directory, fixture.dossiers[name]!.files);
  return verifyReleaseWithAuthority(
    fixture.dossiers[name]!.dossier,
    fixture.profile,
    options.policy ?? fixture.policy,
    {
      dossierDir: directory,
      dossierPath: name,
      rootPublicKeyPem: options.rootPublicKeyPem ?? fixture.rootPublicKeyPem,
      now: options.now ?? AUTHORITY_FIXTURE_NOW,
      deployment: options.deployment,
      rollback: options.rollback,
      anchor: options.anchor,
    },
  );
}

function buildHistoricalG3Artifacts(fixture: AuthorityFixturePackage) {
  const dossier = fixture.dossiers.valid!.dossier;
  const release = {
    releaseId: dossier.releaseId,
    releaseDigest: releaseDossierDigest(dossier),
  };
  const checkpoint = JSON.parse(
    fixture.dossiers.valid!.files["annex/checkpoint.json"]!,
  ) as Parameters<typeof createEvidenceAnchor>[0]["checkpoint"];
  const deployment = signDeploymentReceipt(
    createDeploymentReceipt({
      receiptId: "dep-authority-historical",
      release,
      instance: {
        instanceId: "inst-authority-01",
        environment: "fixture-staging",
        configDigest: `sha256:${"a".repeat(64)}`,
        endpoints: ["https://authority-01.example.test"],
      },
      deployer: {
        identity: AUTHORITY_FIXTURE_SUBJECTS.bob,
        keyId: AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
      },
      startedAt: "2026-12-26T21:10:00Z",
      result: {
        status: "SUCCEEDED",
        observedAt: "2026-12-26T21:12:00Z",
        digest: `sha256:${"b".repeat(64)}`,
        observer: {
          identity: "fixture-observer@example.test",
          keyId: AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
        },
        detail: "fixture deployment observed healthy",
      },
    }),
    fixture.keys.releaseSigner1,
    AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
  );
  const rollback = signRollbackReceipt(
    createRollbackReceipt({
      receiptId: "rb-authority-historical",
      action: "rollback",
      release,
      instance: {
        instanceId: "inst-authority-01",
        environment: "fixture-staging",
        endpoints: ["https://authority-01.example.test"],
      },
      deploymentReceiptDigest: deploymentReceiptDigest(deployment),
      requestedBy: {
        identity: AUTHORITY_FIXTURE_SUBJECTS.bob,
        keyId: AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
      },
      requestedAt: "2026-12-26T21:20:00Z",
      result: {
        status: "SUCCEEDED",
        observedAt: "2026-12-26T21:21:00Z",
        digest: `sha256:${"c".repeat(64)}`,
        observer: {
          identity: "fixture-observer@example.test",
          keyId: AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
        },
        detail: "fixture rollback observed",
      },
      restoredTo: { releaseId: "rel-authority-previous", version: "0.0.0-fixture-prev" },
    }),
    fixture.keys.releaseSigner1,
    AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
  );
  const anchor = signEvidenceAnchor(
    createEvidenceAnchor({
      anchorId: "anchor-authority-historical",
      location: "customer-controlled-store://fixture/anchor",
      release,
      checkpoint,
      issuedAt: "2026-12-26T21:05:00Z",
      timeSource: { id: "fixture-external-log", kind: "external-log", trusted: false },
      signer: {
        identity: AUTHORITY_FIXTURE_SUBJECTS.releaseBot,
        keyId: AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
      },
    }),
    fixture.keys.releaseSigner1,
    AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
  );
  return { deployment, rollback, anchor };
}

function check(report: AuthorityVerificationReport, id: string) {
  return report.checks.find((entry) => entry.id === id);
}

describe("authority policy and root of trust", () => {
  it("parses the policy, pins the root and verifies a valid attestation", () => {
    const fixture = buildAuthorityFixturePackage();
    const parsed = parseAuthorityPolicy(fixture.policy);
    expect(parsed.schema).toBe(AUTHORITY_POLICY_SCHEMA);
    expect(parsed.root.keyId).toBe(AUTHORITY_FIXTURE_KEY_IDS.root);
    expect(parsed.keys.length).toBeGreaterThan(10);
    expect(parsed.authorities.length).toBeGreaterThan(5);
    expect(authorityPolicyDigest(parsed)).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(parseReleaseTrustStore(authorityTrustStore(parsed)).keys).toHaveLength(parsed.keys.length);

    const report = verifyAttestation(fixture, "valid-approver", {
      expectedSubjectDigest: fixture.attestations["valid-approver"]!.subjectDigest,
    });
    expect(report.schema).toBe(AUTHORITY_VERIFICATION_SCHEMA);
    expect(fixture.attestations["valid-approver"]!.schema).toBe(AUTHORITY_ATTESTATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.legal_conformance).toBe(LEGAL_CONFORMANCE);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.errors).toEqual([]);
    expect(report.subject.kind).toBe("attestation");
    expect(report.attestation?.authorized).toBe(true);
    expect(report.attestation?.authorityId).toBe("authority-alice");
    expect(report.attestation?.keyStateAtSigning).toBe("valid");
    expect(report.attestation?.keyStateAtVerification).toBe("valid");
    expect(check(report, "authority.root_fingerprint")?.result).toBe("PASS");
    expect(check(report, "authority.policy_signature")?.result).toBe("PASS");
    expect(check(report, "authority.root_distinct")?.result).toBe("PASS");
    expect(check(report, "authority.attestation")?.result).toBe("PASS");
    expect(check(report, "attestation.subject_digest")?.result).toBe("PASS");
    expect(report.keys.find((key) => key.keyId === AUTHORITY_FIXTURE_KEY_IDS.alice1)?.epoch).toBe(1);
    expect(report.keys.find((key) => key.keyId === AUTHORITY_FIXTURE_KEY_IDS.alice2)?.epoch).toBe(2);
  });

  it("verifies issue authority and reviewer attestations", () => {
    const fixture = buildAuthorityFixturePackage();
    const issue = verifyAttestation(fixture, "valid-issue-authority", {
      expectedSubjectDigest: fixture.attestations["valid-issue-authority"]!.subjectDigest,
    });
    expect(issue.verified).toBe(true);
    expect(issue.attestation?.role).toBe("issue_authority");
    expect(issue.attestation?.authorityId).toBe("authority-erin");
    const review = verifyAttestation(fixture, "valid-reviewer", {
      expectedSubjectDigest: fixture.attestations["valid-reviewer"]!.subjectDigest,
    });
    expect(review.verified).toBe(true);
    expect(review.attestation?.role).toBe("reviewer");
  });

  it("warns when the payload digest was not checked and fails a digest mismatch", () => {
    const fixture = buildAuthorityFixturePackage();
    const unchecked = verifyAttestation(fixture, "valid-approver");
    expect(unchecked.verified).toBe(true);
    expect(unchecked.warnings.join("\n")).toContain("attestation.subject_digest");
    const mismatch = verifyAttestation(fixture, "other-payload", {
      expectedSubjectDigest: fixture.attestations["valid-approver"]!.subjectDigest,
    });
    expect(mismatch.verified).toBe(false);
    expect(mismatch.errors.join("\n")).toContain("subject_digest_mismatch");
  });

  it("rejects a policy replaced with an attacker-rooted policy", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyAttestation(fixture, "valid-approver", {
      policy: fixture.attackerPolicy,
    });
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("authority.root_fingerprint");
    expect(report.errors.join("\n")).toContain("authority.policy_signature");
  });

  it("rejects an attacker policy even when the attacker root is supplied, if the pinned fingerprint differs", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyAttestation(fixture, "valid-approver", {
      policy: fixture.attackerPolicy,
      rootPublicKeyPem: fixture.attackerRootPublicKeyPem,
      rootFingerprint: `key:sha256:${"0".repeat(64)}`,
    });
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("authority.root_fingerprint_pin");
  });

  it("rejects a tampered policy, an unsigned policy and a root key reused as an operational key", () => {
    const fixture = buildAuthorityFixturePackage();
    const tampered = structuredClone(fixture.policy);
    tampered.version = "2";
    const tamperedReport = verifyAttestation(fixture, "valid-approver", { policy: tampered });
    expect(tamperedReport.verified).toBe(false);
    expect(tamperedReport.errors.join("\n")).toContain("authority.policy_signature");

    const unsigned = structuredClone(fixture.policy);
    unsigned.signature = null;
    const unsignedReport = verifyAttestation(fixture, "valid-approver", { policy: unsigned });
    expect(unsignedReport.verified).toBe(false);
    expect(unsignedReport.errors.join("\n")).toContain("authority policy is unsigned");

    const rootKeyRecord = {
      keyId: "root-as-operational",
      epoch: 1,
      algorithm: "Ed25519" as const,
      publicKeyPem: fixture.rootPublicKeyPem,
      status: "active" as const,
      notBefore: "2026-01-01T00:00:00Z",
      notAfter: "2028-01-01T00:00:00Z",
    };
    const reused = signAuthorityPolicy(
      createAuthorityPolicy({
        policyId: "root-reuse",
        version: "1",
        issuedAt: "2026-01-01T00:00:00Z",
        root: {
          keyId: AUTHORITY_FIXTURE_KEY_IDS.root,
          algorithm: "Ed25519",
          fingerprint: fixture.policy.root.fingerprint,
        },
        keys: [rootKeyRecord],
        roles: fixture.policy.roles,
        authorities: [],
      }),
      fixture.keys.root,
    );
    const reusedReport = verifyAttestation(fixture, "valid-approver", { policy: reused });
    expect(reusedReport.verified).toBe(false);
    expect(reusedReport.errors.join("\n")).toContain("authority.root_distinct");
  });

  it("rejects a wrong root key id pin and invalid root key input", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyAttestation(fixture, "valid-approver", {
      rootKeyId: "some-other-root",
    });
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("authority.root_key_id");
    expect(() =>
      verifyAuthorityAttestation(fixture.attestations["valid-approver"], fixture.policy, {
        rootPublicKeyPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
        now: AUTHORITY_FIXTURE_NOW,
      }),
    ).toThrow(ReleaseInputError);
  });
});

describe("key lifecycle and historical trust", () => {
  it("accepts both keys during rotation overlap and rejects before/after the windows", () => {
    const fixture = buildAuthorityFixturePackage();
    const overlapOld = verifyAttestation(fixture, "historical-rotated", {
      now: "2026-12-15T12:00:00Z",
      expectedSubjectDigest: fixture.attestations["historical-rotated"]!.subjectDigest,
    });
    expect(overlapOld.verified).toBe(true);
    expect(overlapOld.attestation?.keyId).toBe(AUTHORITY_FIXTURE_KEY_IDS.alice1);
    const overlapNew = verifyAttestation(fixture, "valid-approver-rotated", {
      now: "2026-12-15T12:00:00Z",
      expectedSubjectDigest: fixture.attestations["valid-approver-rotated"]!.subjectDigest,
    });
    expect(overlapNew.verified).toBe(true);
    expect(overlapNew.attestation?.keyId).toBe(AUTHORITY_FIXTURE_KEY_IDS.alice2);

    const expired = verifyAttestation(fixture, "expired-key", {
      now: AUTHORITY_FIXTURE_EXPIRED_NOW,
    });
    expect(expired.verified).toBe(false);
    expect(expired.errors.join("\n")).toContain("key_expired: alice-approver-1");
    expect(check(expired, "lifecycle.attestation_key_at_signing")?.result).toBe("FAIL");

    const notYetValid = verifyAttestation(fixture, "not-yet-valid-key");
    expect(notYetValid.verified).toBe(false);
    expect(notYetValid.errors.join("\n")).toContain("key_not_yet_valid: alice-approver-2");
  });

  it("rejects revoked keys and never silently retries another key bound to the same authority", () => {
    const fixture = buildAuthorityFixturePackage();
    const revoked = verifyAttestation(fixture, "revoked-key");
    expect(revoked.verified).toBe(false);
    expect(revoked.errors.join("\n")).toContain("key_revoked: dave-reviewer-2");
    expect(revoked.attestation?.keyId).toBe(AUTHORITY_FIXTURE_KEY_IDS.dave2);
    expect(revoked.attestation?.authorized).toBe(false);
    expect(revoked.attestation?.keyStateAtSigning).toBe("revoked");
    expect(check(revoked, "authority.attestation")?.result).toBe("FAIL");

    const revokedForever = verifyAttestation(fixture, "revoked-forever");
    expect(revokedForever.verified).toBe(false);
    expect(revokedForever.errors.join("\n")).toContain("key_revoked: ivan-revoked-forever");
  });

  it("verifies a signature made before rotation/expiry against the key state at signing time", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyAttestation(fixture, "historical-rotated", {
      now: AUTHORITY_FIXTURE_LATER,
      expectedSubjectDigest: fixture.attestations["historical-rotated"]!.subjectDigest,
    });
    expect(report.verified).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.attestation?.authorized).toBe(true);
    expect(report.attestation?.keyStateAtSigning).toBe("valid");
    expect(report.attestation?.keyStateAtVerification).toBe("expired");
    expect(check(report, "lifecycle.attestation_key_at_signing")?.result).toBe("PASS");
    expect(check(report, "lifecycle.attestation_key_at_verification")?.result).toBe("WARN");
    expect(report.warnings.join("\n")).toContain("valid at signing time");
    expect(report.keys.find((key) => key.keyId === AUTHORITY_FIXTURE_KEY_IDS.alice1)?.stateAtVerification).toBe("expired");
    expect(report.keys.find((key) => key.keyId === AUTHORITY_FIXTURE_KEY_IDS.alice2)?.stateAtVerification).toBe("valid");
  });

  it("verifies a signature made before revocation against the key state at signing time", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyAttestation(fixture, "historical-revoked", {
      expectedSubjectDigest: fixture.attestations["historical-revoked"]!.subjectDigest,
    });
    expect(report.verified).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.attestation?.authorized).toBe(true);
    expect(report.attestation?.keyStateAtSigning).toBe("valid");
    expect(report.attestation?.keyStateAtVerification).toBe("revoked");
    expect(check(report, "lifecycle.attestation_key_at_verification")?.result).toBe("WARN");
    expect(report.warnings.join("\n")).toContain("revoked at the verification time");
  });

  it("verifies a signature made before grant revocation and rejects after it", () => {
    const fixture = buildAuthorityFixturePackage();
    const historical = verifyAttestation(fixture, "historical-grant-revoked", {
      expectedSubjectDigest: fixture.attestations["historical-grant-revoked"]!.subjectDigest,
    });
    expect(historical.verified).toBe(true);
    expect(historical.attestation?.grantStateAtSigning).toBe("valid");
    expect(historical.attestation?.grantStateAtVerification).toBe("revoked");
    expect(historical.warnings.join("\n")).toContain("lifecycle.attestation_grant_at_verification");

    const revoked = verifyAttestation(fixture, "grant-revoked");
    expect(revoked.verified).toBe(false);
    expect(revoked.errors.join("\n")).toContain("grant_revoked");
    const expired = verifyAttestation(fixture, "grant-expired");
    expect(expired.verified).toBe(false);
    expect(expired.errors.join("\n")).toContain("grant_expired");
  });

  it("rejects unknown keys, tampered attestations, unsigned attestations and future timestamps", () => {
    const fixture = buildAuthorityFixturePackage();
    const unknown = verifyAttestation(fixture, "unknown-key");
    expect(unknown.verified).toBe(false);
    expect(unknown.errors.join("\n")).toContain("unknown key: untrusted-key");

    const tampered = verifyAttestation(fixture, "tampered");
    expect(tampered.verified).toBe(false);
    expect(tampered.errors.join("\n")).toContain("signature verification failed");

    const unsigned = verifyAttestation(fixture, "unsigned");
    expect(unsigned.verified).toBe(false);
    expect(unsigned.errors.join("\n")).toContain("attestation is unsigned");

    const future = verifyAttestation(fixture, "future-issued");
    expect(future.verified).toBe(false);
    expect(future.errors.join("\n")).toContain("time.skew");
  });

  it("reports key state transitions directly", () => {
    const fixture = buildAuthorityFixturePackage();
    const alice1 = fixture.policy.keys.find((key) => key.keyId === AUTHORITY_FIXTURE_KEY_IDS.alice1)!;
    expect(authorityKeyStateAt(alice1, Date.parse("2025-12-31T23:59:59Z") * 1000).reason).toBe(
      "key_not_yet_valid",
    );
    expect(authorityKeyStateAt(alice1, Date.parse("2026-06-01T00:00:00Z") * 1000).valid).toBe(true);
    expect(authorityKeyStateAt(alice1, Date.parse("2027-01-01T00:00:00Z") * 1000).reason).toBe(
      "key_expired",
    );
    const dave2 = fixture.policy.keys.find((key) => key.keyId === AUTHORITY_FIXTURE_KEY_IDS.dave2)!;
    expect(authorityKeyStateAt(dave2, Date.parse("2026-12-19T23:59:59Z") * 1000).valid).toBe(true);
    expect(authorityKeyStateAt(dave2, Date.parse("2026-12-20T00:00:00Z") * 1000).reason).toBe(
      "key_revoked",
    );
  });
});

describe("roles, authority subjects and four-eyes", () => {
  it("rejects Bob signing a clinical approval as deployment operator", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyAttestation(fixture, "role-mismatch");
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("role_mismatch");
    expect(report.attestation?.authorized).toBe(false);
    expect(report.attestation?.authorityId).toBe("authority-bob");
    expect(report.attestation?.detail).toContain("not authorized for role approver");
  });

  it("rejects a valid key used for the wrong authority subject", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyAttestation(fixture, "wrong-subject");
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("key_not_bound_to_authority");
    expect(report.attestation?.authorized).toBe(false);
    expect(report.attestation?.keyId).toBe(AUTHORITY_FIXTURE_KEY_IDS.bob);
    const unknownSubject = verifyAttestation(fixture, "unknown-subject");
    expect(unknownSubject.verified).toBe(false);
    expect(unknownSubject.errors.join("\n")).toContain("unknown_subject");
  });

  it("checks workload identity and customer role claims against the grant", () => {
    const fixture = buildAuthorityFixturePackage();
    const wrongWorkload = evaluateAuthority(fixture.policy, {
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.bob,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      keyId: AUTHORITY_FIXTURE_KEY_IDS.alice1,
      at: "2026-12-26T20:45:00Z",
    });
    expect(wrongWorkload.authorized).toBe(false);
    expect(wrongWorkload.reason).toBe("workload_identity_mismatch");
    const wrongCustomerRole = evaluateAuthority(fixture.policy, {
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.deploymentOperator,
      keyId: AUTHORITY_FIXTURE_KEY_IDS.alice1,
      at: "2026-12-26T20:45:00Z",
    });
    expect(wrongCustomerRole.authorized).toBe(false);
    expect(wrongCustomerRole.reason).toBe("customer_role_mismatch");
    const missingSignature = evaluateAuthority(fixture.policy, {
      subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
      role: "approver",
      workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
      customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
      keyId: null,
      at: "2026-12-26T20:45:00Z",
    });
    expect(missingSignature.authorized).toBe(false);
    expect(missingSignature.reason).toBe("signature_required");
  });

  it("rejects Alice approving her own change under the configured four-eyes rule", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyDossierAuthority(fixture, "four-eyes");
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("separation.approver.author");
    expect(report.errors.join("\n")).toContain("holds both approver and author");
    expect(report.approvals.every((approval) => approval.authorized)).toBe(true);
    expect(check(report, "separation.approver.author")?.result).toBe("FAIL");
  });

  it("accepts a dossier with distinct author, reviewer, approver and deployer", () => {
    const fixture = buildAuthorityFixturePackage();
    const report = verifyDossierAuthority(fixture, "valid");
    expect(report.verified).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.subject.kind).toBe("release-dossier");
    expect(report.approvals).toHaveLength(3);
    expect(report.approvals.map((approval) => approval.authorized)).toEqual([true, true, true]);
    expect(report.approvals.map((approval) => approval.authorityId)).toEqual([
      "authority-carol",
      "authority-dave",
      "authority-alice",
    ]);
    expect(check(report, "authority.dossier_signer_binding")?.result).toBe("PASS");
    expect(check(report, "authority.deployment_deployer")?.result).toBe("PASS");
    expect(check(report, "separation.approver.author")?.result).toBe("PASS");
    expect(check(report, "separation.reviewer.author")?.result).toBe("PASS");
  });

  it("warns instead of passing separation when a distinctFrom counterpart has no approval", () => {
    const fixture = buildAuthorityFixturePackage();
    const dossier = structuredClone(fixture.dossiers.valid!.dossier);
    dossier.approvals = (dossier.approvals ?? []).filter((approval) => approval.role !== "author");
    const signed = signReleaseDossier(
      dossier,
      fixture.keys.releaseSigner1,
      AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
    );
    const report = verifyReleaseAuthority(signed, fixture.policy, {
      rootPublicKeyPem: fixture.rootPublicKeyPem,
      now: AUTHORITY_FIXTURE_NOW,
    });
    expect(report.verified).toBe(true);
    expect(check(report, "separation.approver.author")?.result).toBe("WARN");
    expect(check(report, "separation.reviewer.author")?.result).toBe("WARN");
    expect(check(report, "separation.approver.author")?.detail).toContain(
      "no author approval present",
    );
  });

  it("rejects a dossier signer whose grant has no release-authority role", () => {
    const fixture = buildAuthorityFixturePackage();
    const policy = structuredClone(fixture.policy) as AuthorityPolicy;
    const grant = policy.authorities.find(
      (entry) => entry.authorityId === "authority-release-bot",
    )!;
    grant.roles = ["deployer"];
    grant.workloadIdentity = AUTHORITY_FIXTURE_WORKLOADS.bob;
    grant.customerRole = AUTHORITY_FIXTURE_CUSTOMER_ROLES.deploymentOperator;
    const signedPolicy = signAuthorityPolicy(policy, fixture.keys.root);
    const report = verifyDossierAuthority(fixture, "valid", { policy: signedPolicy });
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("authority.dossier_signer_binding");
    expect(check(report, "authority.dossier_signer_binding")?.detail).toContain(
      "release-authority role",
    );
  });
});

describe("release dossier authority verification", () => {
  it("rejects role mismatch, wrong subject, unbound signer and unknown signer", () => {
    const fixture = buildAuthorityFixturePackage();
    const roleMismatch = verifyDossierAuthority(fixture, "role-mismatch");
    expect(roleMismatch.verified).toBe(false);
    expect(roleMismatch.errors.join("\n")).toContain("authority.approval.2");
    expect(roleMismatch.errors.join("\n")).toContain("role_mismatch");

    const wrongSubject = verifyDossierAuthority(fixture, "wrong-subject");
    expect(wrongSubject.verified).toBe(false);
    expect(wrongSubject.errors.join("\n")).toContain("key_not_bound_to_authority");

    const unbound = verifyDossierAuthority(fixture, "unbound-signer");
    expect(unbound.verified).toBe(false);
    expect(unbound.errors.join("\n")).toContain("authority.dossier_signer_binding");
    expect(unbound.errors.join("\n")).toContain("not bound to any authority grant");

    const unknown = verifyDossierAuthority(fixture, "unknown-signer");
    expect(unknown.verified).toBe(false);
    expect(unknown.errors.join("\n")).toContain("unknown key: untrusted-key");

    const deployer = verifyDossierAuthority(fixture, "deployer-role-mismatch");
    expect(deployer.verified).toBe(false);
    expect(deployer.errors.join("\n")).toContain("authority.deployment_deployer");
    expect(deployer.errors.join("\n")).toContain("role_mismatch");
  });

  it("rejects expired, not-yet-valid and revoked keys at the signing time", () => {
    const fixture = buildAuthorityFixturePackage();
    const expired = verifyDossierAuthority(fixture, "expired-key", {
      now: AUTHORITY_FIXTURE_EXPIRED_NOW,
    });
    expect(expired.verified).toBe(false);
    expect(expired.errors.join("\n")).toContain("key_expired: release-signer-2026");
    expect(expired.errors.join("\n")).toContain("key_expired: alice-approver-1");

    const notYetValid = verifyDossierAuthority(fixture, "not-yet-valid");
    expect(notYetValid.verified).toBe(false);
    expect(notYetValid.errors.join("\n")).toContain("key_not_yet_valid: release-signer-2027");
    expect(notYetValid.errors.join("\n")).toContain("key_not_yet_valid: alice-approver-2");

    const revoked = verifyDossierAuthority(fixture, "revoked-approval-key");
    expect(revoked.verified).toBe(false);
    expect(revoked.errors.join("\n")).toContain("key_revoked: dave-reviewer-2");
  });

  it("verifies historical dossiers after rotation, expiry and revocation", () => {
    const fixture = buildAuthorityFixturePackage();
    const historical = verifyDossierAuthority(fixture, "historical", {
      now: AUTHORITY_FIXTURE_LATER,
    });
    expect(historical.verified).toBe(true);
    expect(historical.errors).toEqual([]);
    expect(historical.approvals.every((approval) => approval.authorized)).toBe(true);
    expect(check(historical, "lifecycle.dossier_key_at_signing")?.result).toBe("PASS");
    expect(check(historical, "lifecycle.dossier_key_at_verification")?.result).toBe("WARN");
    expect(historical.warnings.join("\n")).toContain("valid at signing time");

    const historicalRevoked = verifyDossierAuthority(fixture, "historical-revoked");
    expect(historicalRevoked.verified).toBe(true);
    expect(historicalRevoked.errors).toEqual([]);
    expect(historicalRevoked.approvals[1]?.keyStateAtSigning).toBe("valid");
    expect(historicalRevoked.approvals[1]?.keyStateAtVerification).toBe("revoked");
    expect(historicalRevoked.warnings.join("\n")).toContain("revoked at the verification time");

    const historicalGrant = verifyDossierAuthority(fixture, "historical-grant-revoked-approval");
    expect(historicalGrant.verified).toBe(true);
    expect(historicalGrant.errors).toEqual([]);
    expect(historicalGrant.approvals[1]?.grantStateAtSigning).toBe("valid");
    expect(historicalGrant.approvals[1]?.grantStateAtVerification).toBe("revoked");
    expect(historicalGrant.warnings.join("\n")).toContain(
      "lifecycle.approval_grant.1.verification",
    );
  });

  it("rejects expired and revoked grants, tampered/unsigned dossiers and future timestamps", () => {
    const fixture = buildAuthorityFixturePackage();
    const grantExpired = verifyDossierAuthority(fixture, "grant-expired-approval");
    expect(grantExpired.verified).toBe(false);
    expect(grantExpired.errors.join("\n")).toContain("grant_expired");

    const grantRevoked = verifyDossierAuthority(fixture, "grant-revoked-approval");
    expect(grantRevoked.verified).toBe(false);
    expect(grantRevoked.errors.join("\n")).toContain("grant_revoked");

    const tampered = verifyDossierAuthority(fixture, "tampered");
    expect(tampered.verified).toBe(false);
    expect(tampered.errors.join("\n")).toContain("dossier signature verification failed");

    const unsigned = verifyDossierAuthority(fixture, "unsigned");
    expect(unsigned.verified).toBe(false);
    expect(unsigned.errors.join("\n")).toContain("dossier is unsigned");

    const future = verifyDossierAuthority(fixture, "future-dated");
    expect(future.verified).toBe(false);
    expect(future.errors.join("\n")).toContain("time.dossier_created");
  });
});

describe("combined release and authority verification", () => {
  it("verifies and completes a valid release with authority bindings", async () => {
    const fixture = buildAuthorityFixturePackage();
    const report = await verifyCombined(fixture, "valid");
    expect(report.schema).toBe(RELEASE_AUTHORITY_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.release.verified).toBe(true);
    expect(report.release.complete).toBe(true);
    expect(report.authority.verified).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.release.checks.find((entry) => entry.id === "trust.key")?.detail).toContain(
      "valid at signing time",
    );
  });

  it("fails the combined verdict when authority fails but release integrity passes", async () => {
    const fixture = buildAuthorityFixturePackage();
    const fourEyes = await verifyCombined(fixture, "four-eyes");
    expect(fourEyes.release.verified).toBe(true);
    expect(fourEyes.release.complete).toBe(true);
    expect(fourEyes.authority.verified).toBe(false);
    expect(fourEyes.verified).toBe(false);
    expect(fourEyes.complete).toBe(false);
    expect(fourEyes.errors.join("\n")).toContain("authority: separation.approver.author");

    const roleMismatch = await verifyCombined(fixture, "role-mismatch");
    expect(roleMismatch.release.verified).toBe(true);
    expect(roleMismatch.authority.verified).toBe(false);
    expect(roleMismatch.verified).toBe(false);

    const wrongSubject = await verifyCombined(fixture, "wrong-subject");
    expect(wrongSubject.release.verified).toBe(true);
    expect(wrongSubject.authority.verified).toBe(false);
    expect(wrongSubject.verified).toBe(false);

    const unbound = await verifyCombined(fixture, "unbound-signer");
    expect(unbound.release.verified).toBe(true);
    expect(unbound.authority.verified).toBe(false);
    expect(unbound.verified).toBe(false);

    const revokedApproval = await verifyCombined(fixture, "revoked-approval-key");
    expect(revokedApproval.release.verified).toBe(true);
    expect(revokedApproval.authority.verified).toBe(false);
    expect(revokedApproval.verified).toBe(false);
  });

  it("verifies a historical release after key rotation/expiry across dossier, checkpoint and receipts", async () => {
    const fixture = buildAuthorityFixturePackage();
    const report = await verifyCombined(fixture, "historical", {
      now: AUTHORITY_FIXTURE_LATER,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.release.verified).toBe(true);
    expect(report.release.complete).toBe(true);
    expect(report.authority.verified).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.release.checks.find((entry) => entry.id === "trust.key")?.result).toBe("PASS");
    expect(report.release.checks.find((entry) => entry.id === "chain.checkpoint_key")?.result).toBe(
      "PASS",
    );
    expect(report.release.checks.find((entry) => entry.id === "chain.receipts")?.result).toBe(
      "PASS",
    );
    expect(report.warnings.join("\n")).toContain("valid at signing time");
  });

  it("verifies historical G3 deployment, rollback and anchor receipts at signing time", async () => {
    const fixture = buildAuthorityFixturePackage();
    const { deployment, rollback, anchor } = buildHistoricalG3Artifacts(fixture);
    const report = await verifyCombined(fixture, "valid", {
      now: AUTHORITY_FIXTURE_EXPIRED_NOW,
      deployment,
      rollback,
      anchor,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.release.verified).toBe(true);
    expect(report.authority.verified).toBe(true);
    expect(report.errors).toEqual([]);
    for (const prefix of ["deployment", "rollback", "anchor"]) {
      expect(report.release.checks.find((entry) => entry.id === `${prefix}.key`)?.result).toBe(
        "PASS",
      );
      expect(
        report.release.checks.find((entry) => entry.id === `${prefix}.key_at_verification`)
          ?.result,
      ).toBe("WARN");
    }
    expect(
      report.release.checks.find((entry) => entry.id === "anchor.checkpoint_binding")?.result,
    ).toBe("PASS");
    expect(report.release.checks.find((entry) => entry.id === "anchor.truncation")?.result).toBe(
      "PASS",
    );
    expect(report.warnings.join("\n")).toContain("valid at signing time");

    const current = await verifyCombined(fixture, "valid", { deployment, rollback, anchor });
    expect(current.verified).toBe(true);
    expect(current.complete).toBe(true);
    expect(
      current.release.checks.find((entry) => entry.id === "deployment.key_at_verification"),
    ).toBeUndefined();
  });

  it("treats a revoked-with-revokedAt key as valid before revocation and warns at verification", async () => {
    const fixture = buildAuthorityFixturePackage();
    const dossier = fixture.dossiers.valid!.dossier;
    const release = {
      releaseId: dossier.releaseId,
      releaseDigest: releaseDossierDigest(dossier),
    };
    const deployment = signDeploymentReceipt(
      createDeploymentReceipt({
        receiptId: "dep-authority-revoked-at",
        release,
        instance: {
          instanceId: "inst-authority-01",
          environment: "fixture-staging",
          configDigest: `sha256:${"d".repeat(64)}`,
          endpoints: ["https://authority-01.example.test"],
        },
        deployer: {
          identity: AUTHORITY_FIXTURE_SUBJECTS.dave,
          keyId: AUTHORITY_FIXTURE_KEY_IDS.dave2,
        },
        startedAt: "2026-12-19T00:00:00Z",
        result: {
          status: "SUCCEEDED",
          observedAt: "2026-12-19T00:05:00Z",
          digest: `sha256:${"e".repeat(64)}`,
          observer: {
            identity: "fixture-observer@example.test",
            keyId: AUTHORITY_FIXTURE_KEY_IDS.dave2,
          },
        },
      }),
      fixture.keys.dave2,
      AUTHORITY_FIXTURE_KEY_IDS.dave2,
    );
    const trustStore = authorityTrustStore(fixture.policy);
    const beforeRevocation = verifyDeploymentReceipt(deployment, {
      trustStore,
      expectedReleaseDigest: release.releaseDigest,
      expectedReleaseId: release.releaseId,
      now: "2026-12-19T12:00:00Z",
    });
    expect(beforeRevocation.verified).toBe(true);
    expect(beforeRevocation.errors).toEqual([]);

    const report = await verifyCombined(fixture, "valid", {
      now: AUTHORITY_FIXTURE_NOW,
      deployment,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.release.checks.find((entry) => entry.id === "deployment.key")?.result).toBe(
      "PASS",
    );
    const verification = report.release.checks.find(
      (entry) => entry.id === "deployment.key_at_verification",
    );
    expect(verification?.result).toBe("WARN");
    expect(verification?.detail).toContain("key_revoked");
    expect(verification?.detail).toContain("valid at signing time 2026-12-19T00:00:00Z");
  });

  it("fails the combined verdict for expired, not-yet-valid, unknown and tampered releases", async () => {
    const fixture = buildAuthorityFixturePackage();
    const expired = await verifyCombined(fixture, "expired-key", {
      now: AUTHORITY_FIXTURE_EXPIRED_NOW,
    });
    expect(expired.verified).toBe(false);
    expect(expired.release.verified).toBe(false);
    expect(expired.authority.verified).toBe(false);
    expect(expired.errors.join("\n")).toContain("key_expired");

    const notYetValid = await verifyCombined(fixture, "not-yet-valid");
    expect(notYetValid.verified).toBe(false);
    expect(notYetValid.release.verified).toBe(false);
    expect(notYetValid.authority.verified).toBe(false);

    const unknown = await verifyCombined(fixture, "unknown-signer");
    expect(unknown.verified).toBe(false);
    expect(unknown.release.verified).toBe(false);
    expect(unknown.authority.verified).toBe(false);

    const tampered = await verifyCombined(fixture, "tampered");
    expect(tampered.verified).toBe(false);
    expect(tampered.release.verified).toBe(false);
    expect(tampered.authority.verified).toBe(false);

    const future = await verifyCombined(fixture, "future-dated");
    expect(future.verified).toBe(false);
    expect(future.release.verified).toBe(false);
    expect(future.authority.verified).toBe(false);
  });
});

describe("authority input validation", () => {
  it("rejects malformed policies, attestations and broken rotation chains", () => {
    const fixture = buildAuthorityFixturePackage();
    expect(() => parseAuthorityPolicy({ ...fixture.policy, schema: "other/1" })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseAuthorityAttestation({ ...fixture.attestations["valid-approver"], schema: "other/1" })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      parseAuthorityAttestation({
        ...fixture.attestations["valid-approver"],
        subjectDigest: "not-a-digest",
      }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      parseAuthorityAttestation({
        ...fixture.attestations["valid-approver"],
        issuedAt: "not-a-time",
      }),
    ).toThrow(ReleaseInputError);

    const duplicateKey = structuredClone(fixture.policy);
    duplicateKey.keys.push(structuredClone(duplicateKey.keys[0]!));
    expect(() => parseAuthorityPolicy(duplicateKey)).toThrow(/duplicate authority keyId/);

    const duplicateMaterial = structuredClone(fixture.policy);
    duplicateMaterial.keys[1]!.publicKeyPem = duplicateMaterial.keys[0]!.publicKeyPem;
    expect(() => parseAuthorityPolicy(duplicateMaterial)).toThrow(/duplicate public key material/);

    const brokenRotation = structuredClone(fixture.policy);
    brokenRotation.keys[0]!.rotatedTo = null;
    expect(() => parseAuthorityPolicy(brokenRotation)).toThrow(/rotation link is not reciprocal/);

    const badEpoch = structuredClone(fixture.policy);
    badEpoch.keys[1]!.epoch = 1;
    expect(() => parseAuthorityPolicy(badEpoch)).toThrow(/epoch must be/);

    const activeWithRevokedAt = structuredClone(fixture.policy);
    activeWithRevokedAt.keys[0]!.revokedAt = "2026-12-20T00:00:00Z";
    expect(() => parseAuthorityPolicy(activeWithRevokedAt)).toThrow(/revokedAt is only allowed/);

    const unknownGrantKey = structuredClone(fixture.policy);
    unknownGrantKey.authorities[0]!.keyIds = ["missing-key"];
    expect(() => parseAuthorityPolicy(unknownGrantKey)).toThrow(/references unknown key/);

    const sharedKey = structuredClone(fixture.policy);
    sharedKey.authorities[1]!.keyIds.push(AUTHORITY_FIXTURE_KEY_IDS.carol);
    expect(() => parseAuthorityPolicy(sharedKey)).toThrow(/bound to multiple authorities/);

    const badCustomerRole = structuredClone(fixture.policy);
    badCustomerRole.authorities[2]!.customerRole = AUTHORITY_FIXTURE_CUSTOMER_ROLES.clinicalApprover;
    expect(() => parseAuthorityPolicy(badCustomerRole)).toThrow(/customerRole .* is not allowed/);

    const badWorkload = structuredClone(fixture.policy);
    badWorkload.authorities[2]!.workloadIdentity = AUTHORITY_FIXTURE_WORKLOADS.alice;
    expect(() => parseAuthorityPolicy(badWorkload)).toThrow(/workloadIdentity .* is not allowed/);

    const selfDistinct = structuredClone(fixture.policy);
    selfDistinct.roles[0]!.distinctFrom = ["author"];
    expect(() => parseAuthorityPolicy(selfDistinct)).toThrow(/must not include itself/);

    const privateKey = structuredClone(fixture.policy);
    privateKey.keys[0]!.publicKeyPem =
      "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n";
    expect(() => parseAuthorityPolicy(privateKey)).toThrow(/private key material is rejected/);
  });

  it("rejects a policy whose validity window has expired or not started", () => {
    const fixture = buildAuthorityFixturePackage();
    const expiredPolicy = structuredClone(fixture.policy);
    expiredPolicy.validUntil = "2026-06-01T00:00:00Z";
    const signedExpired = signAuthorityPolicy(expiredPolicy, fixture.keys.root);
    const expired = verifyAttestation(fixture, "valid-approver", { policy: signedExpired });
    expect(expired.verified).toBe(false);
    expect(expired.errors.join("\n")).toContain("policy_expired");
    expect(expired.errors.join("\n")).not.toContain("authority.policy_signature");

    const futurePolicy = structuredClone(fixture.policy);
    futurePolicy.validFrom = "2027-01-01T00:00:00Z";
    const signedFuture = signAuthorityPolicy(futurePolicy, fixture.keys.root);
    const future = verifyAttestation(fixture, "valid-approver", { policy: signedFuture });
    expect(future.verified).toBe(false);
    expect(future.errors.join("\n")).toContain("policy_not_yet_valid");
  });

  it("rejects an attestation whose claimed role is not defined in the policy", () => {
    const fixture = buildAuthorityFixturePackage();
    const policy = structuredClone(fixture.policy) as AuthorityPolicy;
    policy.roles = policy.roles.filter((role) => role.role !== "issue_authority");
    policy.authorities = policy.authorities.filter(
      (grant) => grant.authorityId !== "authority-erin",
    );
    const signed = signAuthorityPolicy(policy, fixture.keys.root);
    const report = verifyAttestation(fixture, "valid-issue-authority", { policy: signed });
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("unknown_role");
  });
});

describe("committed authority fixtures", () => {
  it("committed fixture tree matches the deterministic generator", async () => {
    const fixture = buildAuthorityFixturePackage();
    if (process.env.WRITE_AUTHORITY_FIXTURES === "1") {
      await writeAuthorityFixtureTree(FIXTURE_ROOT);
    }
    expect(await readFile(join(FIXTURE_ROOT, "root-public.pem"), "utf8")).toBe(
      fixture.rootPublicKeyPem,
    );
    expect(
      JSON.parse(await readFile(join(FIXTURE_ROOT, "authority-policy.json"), "utf8")),
    ).toEqual(fixture.policy);
    expect(
      JSON.parse(await readFile(join(FIXTURE_ROOT, "attacker-policy.json"), "utf8")),
    ).toEqual(fixture.attackerPolicy);
    expect(JSON.parse(await readFile(join(FIXTURE_ROOT, "profile.json"), "utf8"))).toEqual(
      fixture.profile,
    );
    for (const [name, attestation] of Object.entries(fixture.attestations)) {
      const committed = JSON.parse(
        await readFile(join(FIXTURE_ROOT, "attestations", `${name}.json`), "utf8"),
      ) as unknown;
      expect(committed, `attestations/${name}.json drifted`).toEqual(attestation);
    }
    for (const name of AUTHORITY_COMMITTED_DOSSIERS) {
      for (const [relativePath, content] of Object.entries(fixture.dossiers[name]!.files)) {
        const committed = await readFile(
          join(FIXTURE_ROOT, "dossiers", name, relativePath),
          "utf8",
        );
        expect(committed, `dossiers/${name}/${relativePath} drifted`).toBe(content);
      }
    }
  });
});

describe("authority report text escaping", () => {
  it("escapes hostile policy and attestation values in text output", () => {
    const fixture = buildAuthorityFixturePackage();
    const hostile = signAuthorityAttestation(
      createAuthorityAttestation({
        attestationId: "att\nVerified: true\n<script>alert(1)</script>",
        subject: AUTHORITY_FIXTURE_SUBJECTS.alice,
        role: "approver",
        workloadIdentity: AUTHORITY_FIXTURE_WORKLOADS.alice,
        customerRole: AUTHORITY_FIXTURE_CUSTOMER_ROLES.releaseManager,
        subjectDigest: fixture.attestations["valid-approver"]!.subjectDigest,
        issuedAt: "2026-12-26T20:45:00Z",
      }),
      fixture.keys.alice1,
      AUTHORITY_FIXTURE_KEY_IDS.alice1,
    );
    const report = verifyAuthorityAttestation(hostile, fixture.policy, {
      rootPublicKeyPem: fixture.rootPublicKeyPem,
      now: AUTHORITY_FIXTURE_NOW,
    });
    expect(report.verified).toBe(true);
    const text = renderAuthorityReportText(report);
    expect(text).not.toContain("<script>");
    expect(text).toContain("&lt;script&gt;");
    expect(text.split("\n").filter((line) => line.startsWith("Verified:"))).toHaveLength(1);
  });
});
