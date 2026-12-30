/**
 * Direct contract tests for the authority verifiers
 * (`src/evidence/authority-verify.ts`): attestation verification under the
 * pinned root key, release-dossier authority verification, wrong-pin refusal
 * and the text renderers.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderAuthorityReportText,
  renderReleaseAuthorityReportText,
  verifyAuthorityAttestation,
  verifyReleaseAuthority,
  verifyReleaseWithAuthority,
} from "../authority-verify.js";
import { AUTHORITY_VERIFICATION_SCHEMA } from "../authority.js";
import { ReleaseInputError } from "../release-dossier.js";
import { AUTHORITY_FIXTURE_NOW, buildAuthorityFixturePackage } from "./support/authority-fixtures.js";

const FIXTURE = buildAuthorityFixturePackage();
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function writeDossierFiles(files: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "dirgha-authority-verify-"));
  directories.push(directory);
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(directory, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return directory;
}

function failedCheckIds(report: { checks: Array<{ id: string; result: string }> }): string[] {
  return report.checks.filter((check) => check.result === "FAIL").map((check) => check.id);
}

describe("verifyAuthorityAttestation", () => {
  it("verifies a valid approver attestation under the pinned root key", () => {
    const report = verifyAuthorityAttestation(
      FIXTURE.attestations["valid-approver"],
      FIXTURE.policy,
      {
        rootPublicKeyPem: FIXTURE.rootPublicKeyPem,
        now: AUTHORITY_FIXTURE_NOW,
      },
    );
    expect(report.schema).toBe(AUTHORITY_VERIFICATION_SCHEMA);
    expect(report.subject.kind).toBe("attestation");
    expect(report.verified).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(failedCheckIds(report)).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.policy.policyId).toBe(FIXTURE.policy.policyId);
    expect(report.attestation?.keyId).toBeTruthy();
    expect(report.limitations.length).toBeGreaterThan(0);
  });

  it("fails verification when the policy is pinned to a different root key", () => {
    const report = verifyAuthorityAttestation(
      FIXTURE.attestations["valid-approver"],
      FIXTURE.policy,
      {
        rootPublicKeyPem: FIXTURE.attackerRootPublicKeyPem,
        now: AUTHORITY_FIXTURE_NOW,
      },
    );
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report).length).toBeGreaterThan(0);
    expect(report.errors.join("\n")).toContain("authority.root_fingerprint");
  });

  it("rejects a tampered attestation and an invalid root key input", () => {
    const attestation = structuredClone(FIXTURE.attestations["valid-approver"]);
    (attestation as { subjectDigest: string }).subjectDigest = `sha256:${"0".repeat(64)}`;
    const report = verifyAuthorityAttestation(attestation, FIXTURE.policy, {
      rootPublicKeyPem: FIXTURE.rootPublicKeyPem,
      now: AUTHORITY_FIXTURE_NOW,
    });
    expect(report.verified).toBe(false);
    expect(() =>
      verifyAuthorityAttestation(FIXTURE.attestations["valid-approver"], FIXTURE.policy, {
        rootPublicKeyPem: "not-a-pem",
        now: AUTHORITY_FIXTURE_NOW,
      }),
    ).toThrow(ReleaseInputError);
  });
});

describe("verifyReleaseAuthority", () => {
  it("verifies the release dossier authority chain of the valid fixture", () => {
    const report = verifyReleaseAuthority(
      FIXTURE.dossiers.valid!.dossier,
      FIXTURE.policy,
      {
        rootPublicKeyPem: FIXTURE.rootPublicKeyPem,
        now: AUTHORITY_FIXTURE_NOW,
      },
    );
    expect(report.subject.kind).toBe("release-dossier");
    expect(report.verified).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(failedCheckIds(report)).toEqual([]);
    expect(report.errors).toEqual([]);
  });

  it("does not verify the valid dossier under an attacker root key", () => {
    const report = verifyReleaseAuthority(
      FIXTURE.dossiers.valid!.dossier,
      FIXTURE.policy,
      {
        rootPublicKeyPem: FIXTURE.attackerRootPublicKeyPem,
        now: AUTHORITY_FIXTURE_NOW,
      },
    );
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report).length).toBeGreaterThan(0);
  });
});

describe("authority text renderers", () => {
  it("renders the attestation verification report", () => {
    const report = verifyAuthorityAttestation(
      FIXTURE.attestations["valid-approver"],
      FIXTURE.policy,
      {
        rootPublicKeyPem: FIXTURE.rootPublicKeyPem,
        now: AUTHORITY_FIXTURE_NOW,
      },
    );
    const text = renderAuthorityReportText(report);
    expect(text).toContain("trustedTime: false");
    expect(text).toContain(FIXTURE.policy.policyId);
  });

  it("renders the combined release authority verification report", async () => {
    const directory = await writeDossierFiles(FIXTURE.dossiers.valid!.files);
    const report = await verifyReleaseWithAuthority(
      FIXTURE.dossiers.valid!.dossier,
      FIXTURE.profile,
      FIXTURE.policy,
      {
        dossierDir: directory,
        dossierPath: "valid",
        rootPublicKeyPem: FIXTURE.rootPublicKeyPem,
        now: AUTHORITY_FIXTURE_NOW,
      },
    );
    expect(report.verified).toBe(true);
    const text = renderReleaseAuthorityReportText(report);
    expect(text).toContain("trustedTime: false");
    expect(text).toContain(report.subject.releaseId);
  });

  it("renders the authority report text", () => {
    const report = verifyReleaseAuthority(
      FIXTURE.dossiers.valid!.dossier,
      FIXTURE.policy,
      {
        rootPublicKeyPem: FIXTURE.rootPublicKeyPem,
        now: AUTHORITY_FIXTURE_NOW,
      },
    );
    expect(renderAuthorityReportText(report).length).toBeGreaterThan(40);
  });
});
