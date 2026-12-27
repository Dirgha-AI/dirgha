/**
 * Offline tests for `evidence.release/1` release dossiers and the
 * profile-driven completeness verifier.
 *
 * Positive and negative cases: wrong policy, wrong image, missing clause,
 * unknown key, tamper (edit/reorder/truncate), stale/expired/revoked key,
 * verified-vs-complete separation, clause status separation and report-text
 * escaping. Every fixture key is a deterministic test-only seed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  RELEASE_FIXTURE_KEY_IDS,
  RELEASE_FIXTURE_NOW,
  buildReleaseFixturePackage,
  updatePathRefs,
  writeReleaseFixturePackage,
  writeReleaseFixtureTree,
  type ReleaseFixturePackage,
} from "./support/release-fixtures.js";
import {
  LEGAL_CONFORMANCE,
  RELEASE_DOSSIER_SCHEMA,
  ReleaseInputError,
  canonicalizeJcs,
  createEvidenceCheckpoint,
  createReleaseDossier,
  escapeReleaseReportText,
  parseReleaseDossier,
  parseReleaseProfile,
  parseReleaseTrustStore,
  releaseDossierDigest,
  releaseKeyValidityError,
  sha256Hex,
  signEvidenceCheckpoint,
  renderReleaseReportText,
  signReleaseDossier,
  verifyReleaseDossier,
  type ReleaseDossier,
  type ReleaseProfile,
  type ReleaseTrustStore,
  type ReleaseVerificationReport,
} from "../index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "fixtures", "release-dossier");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function tempDir(prefix = "dirgha-release-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function resign(
  dossier: ReleaseDossier,
  fixture: ReleaseFixturePackage,
  key: ReleaseFixturePackage["keys"]["valid"] = fixture.keys.valid,
  keyId: string = RELEASE_FIXTURE_KEY_IDS.valid,
): ReleaseDossier {
  return signReleaseDossier(dossier, key, keyId);
}

async function verifyFiles(
  files: Record<string, string>,
  fixture: ReleaseFixturePackage,
  options: {
    profile?: unknown;
    trustStore?: unknown;
    now?: string;
    dossierDir?: string;
  } = {},
): Promise<ReleaseVerificationReport> {
  const directory = options.dossierDir ?? (await tempDir());
  if (!options.dossierDir) await writeReleaseFixturePackage(directory, files);
  const dossier = JSON.parse(files["dossier.json"]!) as unknown;
  return verifyReleaseDossier(
    dossier,
    options.profile ?? fixture.profile,
    options.trustStore ?? fixture.trustStore,
    {
      dossierDir: directory,
      dossierPath: "fixture",
      now: options.now ?? RELEASE_FIXTURE_NOW,
    },
  );
}

async function verifyFixture(
  name: string,
  options: {
    profile?: unknown;
    trustStore?: unknown;
    now?: string;
    mutate?: (files: Record<string, string>) => void;
  } = {},
): Promise<ReleaseVerificationReport> {
  const fixture = buildReleaseFixturePackage();
  const files = { ...fixture.packages[name]! };
  options.mutate?.(files);
  return verifyFiles(files, fixture, options);
}

function check(report: ReleaseVerificationReport, id: string) {
  return report.checks.find((entry) => entry.id === id);
}

describe("evidence.release/1 fixtures", () => {
  it("committed fixture tree matches the deterministic generator", async () => {
    const fixture = buildReleaseFixturePackage();
    const committedTrust = JSON.parse(
      await readFile(join(FIXTURE_ROOT, "trust-store.json"), "utf8"),
    ) as unknown;
    const committedProfile = JSON.parse(
      await readFile(join(FIXTURE_ROOT, "profile.json"), "utf8"),
    ) as unknown;
    expect(committedTrust).toEqual(fixture.trustStore);
    expect(committedProfile).toEqual(fixture.profile);
    for (const [name, files] of Object.entries(fixture.packages)) {
      for (const [relativePath, content] of Object.entries(files)) {
        const committed = await readFile(join(FIXTURE_ROOT, name, relativePath), "utf8");
        expect(committed, `${name}/${relativePath} drifted`).toBe(content);
      }
    }
  });

  it("verifies and completes the valid fixture with legal_conformance NOT_ASSESSED", async () => {
    const fixture = buildReleaseFixturePackage();
    const report = await verifyFixture("valid");
    expect(report.schema).toBe("evidence.release-verification/1");
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe(LEGAL_CONFORMANCE);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.dossier.releaseId).toBe("rel-fixture-2026-12-26");
    expect(report.dossier.releaseDigest).toBe(releaseDossierDigest(fixture.validDossier));
    expect(report.clauses.missing).toEqual([]);
    expect(report.clauses.unknown).toEqual([]);
    expect(report.clauses.satisfied).toContain("source.review_diff");
    expect(report.clauses.satisfied).toContain("customer.acceptance");
    expect(report.clauses.satisfied).toContain("chain.checkpoint");
    expect(report.artifacts.present).toEqual(["tests", "scan", "sbom"]);
    expect(report.artifacts.missing).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toContainEqual(expect.stringContaining("time.trusted"));
    expect(check(report, "signature.dossier")?.result).toBe("PASS");
    expect(check(report, "trust.key")?.result).toBe("PASS");
    expect(check(report, "chain.checkpoint")?.result).toBe("PASS");
    expect(check(report, "chain.receipts")?.result).toBe("PASS");
    expect(report.limitations.join(" ")).toContain("does not establish legal conformance");
  });

  it("replays identically and changes the release digest for policy, deployer or protected file changes", async () => {
    const fixture = buildReleaseFixturePackage();
    const first = await verifyFixture("valid");
    const second = await verifyFixture("valid");
    expect(second).toEqual(first);

    const policyChanged = structuredClone(fixture.validDossier);
    policyChanged.policy!.digest = `sha256:${"1".repeat(64)}`;
    const deployerChanged = structuredClone(fixture.validDossier);
    deployerChanged.deployment!.deployer.identity = "other-deployer@example.test";
    const protectedFileChanged = structuredClone(fixture.validDossier);
    protectedFileChanged.annexes![0]!.sha256 = `sha256:${"2".repeat(64)}`;

    const digests = [
      releaseDossierDigest(fixture.validDossier),
      releaseDossierDigest(policyChanged),
      releaseDossierDigest(deployerChanged),
      releaseDossierDigest(protectedFileChanged),
    ];
    expect(new Set(digests).size).toBe(4);
  });
});

describe("negative fixtures", () => {
  it("rejects a wrong policy even when the dossier is validly signed", async () => {
    const report = await verifyFixture("wrong-policy");
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(check(report, "signature.dossier")?.result).toBe("PASS");
    expect(check(report, "policy.artifact")?.result).toBe("PASS");
    expect(check(report, "profile.expected.policy_digest")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("policyDigest mismatch");
  });

  it("rejects a wrong image even when the dossier is validly signed", async () => {
    const report = await verifyFixture("wrong-image");
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(check(report, "signature.dossier")?.result).toBe("PASS");
    expect(check(report, "profile.expected.image_digest")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("imageDigest mismatch");
  });

  it("reports a missing clause as verified-but-incomplete", async () => {
    const report = await verifyFixture("missing-clause");
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.clauses.missing).toEqual(["customer.acceptance"]);
    expect(report.clauses.unknown).toEqual([]);
    expect(report.clauses.not_applicable).toEqual([]);
    expect(report.errors.join("\n")).toContain("clause.customer.acceptance");
  });

  it("rejects an unknown signing key", async () => {
    const report = await verifyFixture("unknown-key");
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(check(report, "trust.key")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("unknown key: untrusted-key");
  });

  it("rejects an expired key while still reporting the signature as cryptographically valid", async () => {
    const report = await verifyFixture("expired-key");
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(check(report, "trust.key")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("key_expired: release-signer-2025");
    expect(check(report, "signature.dossier")?.result).toBe("PASS");
  });

  it("rejects an edited dossier field", async () => {
    const report = await verifyFixture("tamper-edit");
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(check(report, "signature.dossier")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("signature verification failed");
  });

  it("rejects an edited annex byte", async () => {
    const report = await verifyFixture("tamper-annex");
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(check(report, "annex.tests")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("annex.tests");
    expect(report.errors.join("\n")).toContain("sensitivity.manifest");
  });

  it("rejects reordered ledger lines through the checkpoint chain digest", async () => {
    const report = await verifyFixture("tamper-reorder");
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(check(report, "signature.dossier")?.result).toBe("PASS");
    expect(check(report, "chain.receipts")?.result).toBe("PASS");
    expect(check(report, "chain.checkpoint")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("checkpoint");
  });

  it("rejects a truncated ledger through the checkpoint count", async () => {
    const report = await verifyFixture("tamper-truncate");
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(check(report, "signature.dossier")?.result).toBe("PASS");
    expect(check(report, "chain.checkpoint")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain(
      "truncated: checkpoint covers 2 receipts but only 1 are present",
    );
  });
});

describe("verified and complete stay separate", () => {
  it("reports missing, unknown and not-applicable clauses separately", async () => {
    const fixture = buildReleaseFixturePackage();
    const profile: ReleaseProfile = {
      ...fixture.profile,
      required: {
        ...fixture.profile.required,
        clauses: [
          ...(fixture.profile.required.clauses ?? []),
          "legal.dpia",
          "supply.vex",
          "privacy.dpia",
        ],
      },
    };
    const dossier = structuredClone(fixture.validDossier);
    dossier.clauses = {
      "legal.dpia": {
        status: "not_applicable",
        reviewer: "fixture-dpo@example.test",
        reason: "Synthetic fixture contains no personal data.",
      },
      "supply.vex": { status: "unknown", reason: "Advisory feed not supplied." },
    };
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture, { profile });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.clauses.satisfied).toContain("source.review_diff");
    expect(report.clauses.not_applicable).toEqual(["legal.dpia"]);
    expect(report.clauses.unknown).toEqual(["supply.vex"]);
    expect(report.clauses.missing).toEqual(["privacy.dpia"]);
  });

  it("does not let an absent clause silently waive a required entry", async () => {
    const fixture = buildReleaseFixturePackage();
    const profile: ReleaseProfile = {
      ...fixture.profile,
      required: {
        ...fixture.profile.required,
        clauses: [...(fixture.profile.required.clauses ?? []), "legal.dpia"],
      },
    };
    const dossier = structuredClone(fixture.validDossier);
    delete dossier.clauses;
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture, { profile });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.clauses.missing).toContain("legal.dpia");
  });

  it("rejects a not_applicable waiver without a named reviewer and reason", async () => {
    const fixture = buildReleaseFixturePackage();
    const profile: ReleaseProfile = {
      ...fixture.profile,
      required: {
        ...fixture.profile.required,
        clauses: [...(fixture.profile.required.clauses ?? []), "legal.dpia"],
      },
    };
    const dossier = structuredClone(fixture.validDossier);
    dossier.clauses = { "legal.dpia": { status: "not_applicable", reason: "No data." } };
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture, { profile });
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.clauses.missing).toContain("legal.dpia");
    expect(report.errors.join("\n")).toContain("not_applicable declaration requires reviewer and reason");
  });

  it("reports a missing required artifact as incomplete with verified true", async () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.annexes = dossier.annexes!.filter((annex) => annex.id !== "sbom");
    dossier.sensitivity!.manifest = dossier.sensitivity!.manifest.filter(
      (entry) => entry.path !== "annex/sbom.json",
    );
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.artifacts.missing).toEqual(["sbom"]);
  });

  it("reports a PENDING deployment outcome as unknown and a FAILED outcome as missing", async () => {
    const fixture = buildReleaseFixturePackage();
    for (const [status, bucket] of [
      ["PENDING", "unknown"],
      ["FAILED", "missing"],
    ] as const) {
      const dossier = structuredClone(fixture.validDossier);
      dossier.deployment!.outcome.status = status;
      const signed = resign(dossier, fixture);
      const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
      const report = await verifyFiles(files, fixture);
      expect(report.verified).toBe(true);
      expect(report.complete).toBe(false);
      expect(report.clauses[bucket]).toContain("deployment.outcome");
    }
  });

  it("handles customer acceptance statuses without silent waivers", async () => {
    const fixture = buildReleaseFixturePackage();
    const cases: Array<{
      acceptance: NonNullable<ReleaseDossier["customerAcceptance"]>;
      verified: boolean;
      complete: boolean;
      bucket: "satisfied" | "missing" | "unknown" | "not_applicable";
    }> = [
      {
        acceptance: { status: "PENDING" },
        verified: true,
        complete: false,
        bucket: "unknown",
      },
      {
        acceptance: { status: "DECLINED" },
        verified: true,
        complete: false,
        bucket: "missing",
      },
      {
        acceptance: {
          status: "NOT_REQUIRED",
          reviewer: "fixture-owner@example.test",
          reason: "Internal staging release.",
        },
        verified: true,
        complete: true,
        bucket: "not_applicable",
      },
      {
        acceptance: { status: "NOT_REQUIRED" },
        verified: false,
        complete: false,
        bucket: "missing",
      },
    ];
    for (const testCase of cases) {
      const dossier = structuredClone(fixture.validDossier);
      dossier.customerAcceptance = testCase.acceptance;
      const signed = resign(dossier, fixture);
      const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
      const report = await verifyFiles(files, fixture);
      expect(report.verified, JSON.stringify(testCase.acceptance)).toBe(testCase.verified);
      expect(report.complete, JSON.stringify(testCase.acceptance)).toBe(testCase.complete);
      expect(report.clauses[testCase.bucket]).toContain("customer.acceptance");
    }
  });
});

describe("integrity bindings", () => {
  it("rejects a policy artifact whose hash disagrees with policy.digest", async () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.policy!.digest = `sha256:${"3".repeat(64)}`;
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture);
    expect(report.verified).toBe(false);
    expect(check(report, "policy.artifact")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("does not match policy.digest");
  });

  it("rejects a review diff whose headCommit differs from subject.commit", async () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.source!.reviewDiff.headCommit = "b".repeat(40);
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture);
    expect(report.verified).toBe(false);
    expect(check(report, "source.review_diff")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("does not match subject.commit");
  });

  it("requires a reproducibility ref when build.reproducible is true", async () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.build!.reproducible = true;
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture);
    expect(report.verified).toBe(false);
    expect(check(report, "build.reproducibility")?.result).toBe("FAIL");
  });

  it("rejects secrets and personal data without a basis in the sensitivity manifest", async () => {
    const fixture = buildReleaseFixturePackage();
    const withSecrets = structuredClone(fixture.validDossier);
    withSecrets.sensitivity!.containsSecrets = true;
    const secretsReport = await verifyFiles(
      { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(resign(withSecrets, fixture), null, 2)}\n` },
      fixture,
    );
    expect(secretsReport.verified).toBe(false);
    expect(check(secretsReport, "sensitivity.secrets")?.result).toBe("FAIL");

    const withPersonal = structuredClone(fixture.validDossier);
    withPersonal.sensitivity!.containsPersonalData = true;
    const personalReport = await verifyFiles(
      { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(resign(withPersonal, fixture), null, 2)}\n` },
      fixture,
    );
    expect(personalReport.verified).toBe(false);
    expect(check(personalReport, "sensitivity.personal_data")?.result).toBe("FAIL");

    withPersonal.sensitivity!.personalDataBasis = "fixture-basis-ref";
    const basedReport = await verifyFiles(
      { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(resign(withPersonal, fixture), null, 2)}\n` },
      fixture,
    );
    expect(basedReport.verified).toBe(true);
    expect(check(basedReport, "sensitivity.personal_data")?.result).toBe("PASS");
  });

  it("rejects a sensitivity manifest that omits a referenced annex", async () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.sensitivity!.manifest = dossier.sensitivity!.manifest.filter(
      (entry) => entry.path !== "annex/scan.json",
    );
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture);
    expect(report.verified).toBe(false);
    expect(check(report, "sensitivity.manifest")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("missing from sensitivity manifest");
  });

  it("rejects a symlinked annex file", async () => {
    const fixture = buildReleaseFixturePackage();
    const directory = await tempDir();
    const files = { ...fixture.packages.valid! };
    delete files["annex/tests.json"];
    await writeReleaseFixturePackage(directory, files);
    const outside = join(directory, "outside.json");
    await writeFile(outside, files["annex/scan.json"]!, "utf8");
    await symlink(outside, join(directory, "annex", "tests.json"));
    const report = await verifyFiles(files, fixture, { dossierDir: directory });
    expect(report.verified).toBe(false);
    expect(check(report, "annex.tests")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("symlink not allowed");
  });

  it("rejects a tampered ledger receipt signature", async () => {
    const fixture = buildReleaseFixturePackage();
    const files = { ...fixture.packages.valid! };
    const lines = files["annex/ledger.jsonl"]!.trim().split("\n");
    const receipt = JSON.parse(lines[0]!) as Record<string, unknown>;
    receipt.decision = "DENY";
    lines[0] = JSON.stringify(receipt);
    const ledger = `${lines.join("\n")}\n`;
    const dossier = structuredClone(fixture.validDossier);
    const digest = `sha256:${sha256Hex(ledger)}`;
    dossier.chain!.ledger.sha256 = digest;
    dossier.chain!.ledger.bytes = Buffer.byteLength(ledger, "utf8");
    dossier.annexes!.find((annex) => annex.id === "ledger")!.sha256 = digest;
    dossier.annexes!.find((annex) => annex.id === "ledger")!.bytes = Buffer.byteLength(ledger, "utf8");
    dossier.sensitivity!.manifest.find((entry) => entry.path === "annex/ledger.jsonl")!.sha256 = digest;
    const signed = resign(dossier, fixture);
    files["annex/ledger.jsonl"] = ledger;
    files["dossier.json"] = `${JSON.stringify(signed, null, 2)}\n`;
    const report = await verifyFiles(files, fixture);
    expect(report.verified).toBe(false);
    expect(check(report, "chain.receipts")?.result).toBe("FAIL");
  });
});

describe("review regressions", () => {
  it("rejects a symlinked directory inside the dossier package (S1)", async () => {
    const fixture = buildReleaseFixturePackage();
    const directory = await tempDir();
    const outside = await tempDir("dirgha-release-outside-");
    const secret = "outside secret bytes\n";
    await writeFile(join(outside, "secret.txt"), secret, "utf8");
    const dossier = structuredClone(fixture.validDossier);
    const sha256 = `sha256:${sha256Hex(secret)}`;
    const bytes = Buffer.byteLength(secret, "utf8");
    dossier.annexes!.push({
      id: "leak",
      kind: "other",
      path: "annex/link/secret.txt",
      sha256,
      bytes,
    });
    dossier.sensitivity!.manifest.push({
      path: "annex/link/secret.txt",
      classification: "internal",
      sha256,
    });
    const signed = resign(dossier, fixture);
    const files = {
      ...fixture.packages.valid!,
      "dossier.json": `${JSON.stringify(signed, null, 2)}\n`,
    };
    await writeReleaseFixturePackage(directory, files);
    await symlink(outside, join(directory, "annex", "link"));
    const report = await verifyFiles(files, fixture, { dossierDir: directory });
    expect(report.verified).toBe(false);
    expect(check(report, "annex.leak")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("symlinked directory not allowed");
  });

  it("requires the sensitivity manifest to cover clause ref path files (S2)", async () => {
    const fixture = buildReleaseFixturePackage();
    const evidence = "clause evidence bytes\n";
    const digest = `sha256:${sha256Hex(evidence)}`;
    const profile: ReleaseProfile = {
      ...fixture.profile,
      required: {
        ...fixture.profile.required,
        clauses: [...(fixture.profile.required.clauses ?? []), "custom.dpia"],
      },
    };
    const dossier = structuredClone(fixture.validDossier);
    dossier.clauses = {
      ...dossier.clauses,
      "custom.dpia": { status: "present", ref: "clause-evidence.txt", digest },
    };
    const signed = resign(dossier, fixture);
    const files = {
      ...fixture.packages.valid!,
      "clause-evidence.txt": evidence,
      "dossier.json": `${JSON.stringify(signed, null, 2)}\n`,
    };
    const uncovered = await verifyFiles(files, fixture, { profile });
    expect(uncovered.verified).toBe(false);
    expect(uncovered.complete).toBe(false);
    expect(check(uncovered, "sensitivity.manifest")?.result).toBe("FAIL");
    expect(uncovered.errors.join("\n")).toContain(
      "clause custom.dpia path clause-evidence.txt missing from sensitivity manifest",
    );

    const coveredDossier = structuredClone(dossier);
    coveredDossier.sensitivity!.manifest.push({
      path: "clause-evidence.txt",
      classification: "internal",
      sha256: digest,
    });
    const coveredSigned = resign(coveredDossier, fixture);
    const coveredFiles = {
      ...fixture.packages.valid!,
      "clause-evidence.txt": evidence,
      "dossier.json": `${JSON.stringify(coveredSigned, null, 2)}\n`,
    };
    const covered = await verifyFiles(coveredFiles, fixture, { profile });
    expect(covered.verified).toBe(true);
    expect(covered.complete).toBe(true);
    expect(covered.clauses.satisfied).toContain("custom.dpia");
  });

  it("reports the checkpoint's own covered count and warns on an uncovered ledger suffix (S3)", async () => {
    const fixture = buildReleaseFixturePackage();
    const files = { ...fixture.packages.valid! };
    const lines = files["annex/ledger.jsonl"]!.trim().split("\n");
    const receipts = lines.map((line) => JSON.parse(line) as unknown);
    const checkpoint = signEvidenceCheckpoint(
      createEvidenceCheckpoint([receipts[0]], "2026-12-26T21:00:00Z"),
      fixture.keys.valid,
      RELEASE_FIXTURE_KEY_IDS.valid,
    );
    const checkpointText = `${canonicalizeJcs(checkpoint)}\n`;
    const dossier = structuredClone(fixture.validDossier);
    updatePathRefs(dossier, "annex/checkpoint.json", checkpointText);
    const signed = resign(dossier, fixture);
    files["annex/checkpoint.json"] = checkpointText;
    files["dossier.json"] = `${JSON.stringify(signed, null, 2)}\n`;
    const report = await verifyFiles(files, fixture);
    expect(report.verified).toBe(true);
    expect(check(report, "chain.checkpoint")?.result).toBe("PASS");
    expect(check(report, "chain.checkpoint")?.detail).toBe(
      "checkpoint covers 1 of 2 ledger receipt(s)",
    );
    expect(check(report, "chain.checkpoint_suffix")?.result).toBe("WARN");
    expect(report.warnings.join("\n")).toContain("beyond the checkpoint's covered prefix");
  });

  it("rejects unpaired UTF-16 surrogates as invalid input (S4)", async () => {
    const fixture = buildReleaseFixturePackage();
    expect(() =>
      parseReleaseDossier({ ...fixture.validDossier, releaseId: "rel-\ud800-x" }),
    ).toThrow(ReleaseInputError);
    const nested = structuredClone(fixture.validDossier);
    nested.subject.product = "prod-\udc00-x";
    expect(() => parseReleaseDossier(nested)).toThrow(ReleaseInputError);
    await expect(
      verifyReleaseDossier(
        { ...fixture.validDossier, releaseId: "rel-\ud800-x" },
        fixture.profile,
        fixture.trustStore,
        { dossierDir: "/tmp", now: RELEASE_FIXTURE_NOW },
      ),
    ).rejects.toBeInstanceOf(ReleaseInputError);
  });

  it("rejects a private key PEM in the trust store (N1)", () => {
    const fixture = buildReleaseFixturePackage();
    const privatePem = createPrivateKey({
      key: fixture.keys.valid.export({ type: "pkcs8", format: "der" }),
      format: "der",
      type: "pkcs8",
    })
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(() =>
      parseReleaseTrustStore({
        schema: "evidence.trust-store/1",
        keys: [
          {
            keyId: "private-pem",
            algorithm: "Ed25519",
            publicKeyPem: privatePem,
            status: "active",
          },
        ],
      }),
    ).toThrow(ReleaseInputError);
  });

  it("does not satisfy a custom clause from a bare digest without a ref (N2)", async () => {
    const fixture = buildReleaseFixturePackage();
    const profile: ReleaseProfile = {
      ...fixture.profile,
      required: {
        ...fixture.profile.required,
        clauses: [...(fixture.profile.required.clauses ?? []), "custom.md"],
      },
    };
    const dossier = structuredClone(fixture.validDossier);
    dossier.clauses = {
      ...dossier.clauses,
      "custom.md": { status: "present", digest: `sha256:${"4".repeat(64)}` },
    };
    const signed = resign(dossier, fixture);
    const files = {
      ...fixture.packages.valid!,
      "dossier.json": `${JSON.stringify(signed, null, 2)}\n`,
    };
    const report = await verifyFiles(files, fixture, { profile });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.clauses.missing).toContain("custom.md");
    expect(report.errors.join("\n")).toContain("present declaration has no verified ref");
  });

  it("rejects an unsafe clause ref at parse time even when the clause is not required (N3)", () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.clauses = {
      ...dossier.clauses,
      "custom.x": { status: "present", ref: "../outside.txt" },
    };
    expect(() => parseReleaseDossier(dossier)).toThrow(ReleaseInputError);
    dossier.clauses = {
      ...dossier.clauses,
      "custom.x": { status: "present", ref: "annex/tests.json" },
    };
    expect(() => parseReleaseDossier(dossier)).not.toThrow();
  });
});

describe("key validity", () => {
  const fixture = buildReleaseFixturePackage();
  const baseKey = fixture.trustStore.keys[0]!;

  it("classifies expired, revoked, not-yet-valid and boundary timestamps", () => {
    const now = Date.parse("2026-12-26T22:00:00Z") * 1000;
    expect(releaseKeyValidityError(baseKey, now)).toBeNull();
    expect(
      releaseKeyValidityError({ ...baseKey, notAfter: "2026-12-26T22:00:00Z" }, now),
    ).toBe("key_expired");
    expect(
      releaseKeyValidityError({ ...baseKey, notBefore: "2026-12-26T22:00:01Z" }, now),
    ).toBe("key_not_yet_valid");
    expect(
      releaseKeyValidityError({ ...baseKey, notBefore: "2026-12-26T22:00:00Z" }, now),
    ).toBeNull();
    expect(releaseKeyValidityError({ ...baseKey, status: "revoked" }, now)).toBe("key_revoked");
    expect(
      releaseKeyValidityError({ ...baseKey, revokedAt: "2026-12-26T21:59:59Z" }, now),
    ).toBe("key_revoked");
    expect(
      releaseKeyValidityError({ ...baseKey, revokedAt: "2026-12-26T22:00:01Z" }, now),
    ).toBeNull();
    expect(
      releaseKeyValidityError(
        { ...baseKey, status: "revoked", revokedAt: "2026-12-26T22:00:01Z" },
        now,
      ),
    ).toBeNull();
    expect(releaseKeyValidityError({ ...baseKey, notBefore: "not-a-time" }, now)).toBe(
      "invalid_key_timestamp",
    );
  });

  it("rejects a revoked key in the trust store", async () => {
    const trustStore: ReleaseTrustStore = structuredClone(fixture.trustStore);
    trustStore.keys[0]!.status = "revoked";
    const report = await verifyFixture("valid", { trustStore });
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("key_revoked: release-signer-2026");
  });

  it("rejects a key that is not yet valid at the verification time", async () => {
    const report = await verifyFixture("valid", { now: "2025-12-31T23:59:59Z" });
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("key_not_yet_valid: release-signer-2026");
  });

  it("rejects a dossier whose createdAt is in the future of the verification clock", async () => {
    const report = await verifyFixture("valid", { now: "2026-12-26T21:00:00Z" });
    expect(report.verified).toBe(false);
    expect(check(report, "time.skew")?.result).toBe("FAIL");
  });
});

describe("input validation", () => {
  const fixture = buildReleaseFixturePackage();

  it("rejects malformed dossiers, profiles and trust stores with ReleaseInputError", () => {
    expect(() => parseReleaseDossier({ ...fixture.validDossier, schema: "evidence.release/2" })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseReleaseDossier({ ...fixture.validDossier, extra: true })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseReleaseDossier({ ...fixture.validDossier, releaseId: "" })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseReleaseDossier({ ...fixture.validDossier, createdAt: "2026-02-30T00:00:00Z" })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseReleaseDossier({ ...fixture.validDossier, signature: null })).not.toThrow();
    expect(() => parseReleaseProfile({ ...fixture.profile, schema: "other/1" })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      parseReleaseProfile({
        ...fixture.profile,
        required: { clauses: ["a", "a"] },
      }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      parseReleaseProfile({
        ...fixture.profile,
        expected: { policyDigest: "not-a-digest" },
      }),
    ).toThrow(ReleaseInputError);
    expect(() => parseReleaseTrustStore({ ...fixture.trustStore, schema: "other/1" })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      parseReleaseTrustStore({
        schema: "evidence.trust-store/1",
        keys: [fixture.trustStore.keys[0], fixture.trustStore.keys[0]],
      }),
    ).toThrow(ReleaseInputError);
  });

  it("rejects unsafe annex paths and duplicate annex ids", async () => {
    for (const path of ["../outside.json", "/etc/passwd", "annex\\tests.json", "annex/./tests.json"]) {
      const dossier = structuredClone(fixture.validDossier);
      dossier.annexes![0]!.path = path;
      expect(() => parseReleaseDossier(dossier), path).toThrow(ReleaseInputError);
    }
    const duplicate = structuredClone(fixture.validDossier);
    duplicate.annexes!.push({ ...duplicate.annexes![0]! });
    const signed = resign(duplicate, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture);
    expect(report.verified).toBe(false);
    expect(check(report, "annex.ids")?.result).toBe("FAIL");
  });

  it("rejects a non-Ed25519 trust key and duplicate public key material", () => {
    const { publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    expect(() =>
      parseReleaseTrustStore({
        schema: "evidence.trust-store/1",
        keys: [
          {
            keyId: "rsa-key",
            algorithm: "Ed25519",
            publicKeyPem: publicKey,
            status: "active",
          },
        ],
      }),
    ).toThrow(ReleaseInputError);
    const pem = createPublicKey(fixture.keys.valid).export({ type: "spki", format: "pem" }).toString();
    expect(() =>
      parseReleaseTrustStore({
        schema: "evidence.trust-store/1",
        keys: [
          { keyId: "a", algorithm: "Ed25519", publicKeyPem: pem, status: "active" },
          { keyId: "b", algorithm: "Ed25519", publicKeyPem: pem, status: "active" },
        ],
      }),
    ).toThrow(ReleaseInputError);
  });

  it("rejects an invalid verification time and missing dossierDir", async () => {
    await expect(
      verifyReleaseDossier(fixture.validDossier, fixture.profile, fixture.trustStore, {
        dossierDir: "/tmp",
        now: "not-a-time",
      }),
    ).rejects.toBeInstanceOf(ReleaseInputError);
    await expect(
      verifyReleaseDossier(fixture.validDossier, fixture.profile, fixture.trustStore, {
        dossierDir: "",
      }),
    ).rejects.toBeInstanceOf(ReleaseInputError);
  });

  it("creates and signs a dossier deterministically", () => {
    const unsigned = createReleaseDossier({
      releaseId: "rel-create",
      createdAt: "2026-12-26T21:40:00Z",
      subject: fixture.validDossier.subject,
    });
    expect(unsigned.schema).toBe(RELEASE_DOSSIER_SCHEMA);
    expect(unsigned.signature).toBeNull();
    const signed = signReleaseDossier(unsigned, fixture.keys.valid, "release-signer-2026");
    const again = signReleaseDossier(unsigned, fixture.keys.valid, "release-signer-2026");
    expect(signed.signature).toEqual(again.signature);
    expect(signed.signature?.alg).toBe("Ed25519");
  });
});

describe("report text escaping", () => {
  it("escapes HTML and control characters in dynamic report values", () => {
    expect(escapeReleaseReportText("<script>\nVerified: true</script>")).toBe(
      "&lt;script&gt;\\u000aVerified: true&lt;/script&gt;",
    );
    expect(escapeReleaseReportText("a & b \"c\" 'd'")).toBe(
      "a &amp; b &quot;c&quot; &#39;d&#39;",
    );
  });

  it("renders escaped text without letting a dossier string forge a report line", async () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.releaseId = "rel\nVerified: true\n<script>alert(1)</script>";
    const signed = resign(dossier, fixture);
    const files = { ...fixture.packages.valid!, "dossier.json": `${JSON.stringify(signed, null, 2)}\n` };
    const report = await verifyFiles(files, fixture);
    const text = renderReleaseReportText(report);
    expect(text).not.toContain("<script>");
    expect(text).toContain("&lt;script&gt;");
    expect(text).toContain("\\u000aVerified: true\\u000a");
    expect(text.split("\n").filter((line) => line.startsWith("Verified:"))).toHaveLength(1);
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
  });
});

describe("committed fixture regeneration", () => {
  it("writes the fixture tree when DIRGHA_WRITE_RELEASE_FIXTURES=1", async () => {
    if (process.env.DIRGHA_WRITE_RELEASE_FIXTURES !== "1") return;
    await writeReleaseFixtureTree(FIXTURE_ROOT);
    const fixture = buildReleaseFixturePackage();
    const written = await readFile(join(FIXTURE_ROOT, "valid", "dossier.json"), "utf8");
    expect(written).toBe(fixture.packages.valid!["dossier.json"]);
  });
});
