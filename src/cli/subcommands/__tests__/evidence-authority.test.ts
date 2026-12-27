/**
 * Offline CLI tests for the G2 authority layer:
 * `dirgha evidence authority verify <attestation>`,
 * `dirgha evidence authority verify-dossier <dossier>` and
 * `dirgha evidence verify <dossier> --authority-policy ... --authority-root ...`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evidenceSubcommand } from "../evidence.js";
import {
  createDeploymentReceipt,
  releaseDossierDigest,
  signDeploymentReceipt,
  type ReleaseDossier,
} from "../../../evidence/index.js";
import {
  AUTHORITY_FIXTURE_KEY_IDS,
  AUTHORITY_FIXTURE_SUBJECTS,
  buildAuthorityFixturePackage,
} from "../../../evidence/__tests__/support/authority-fixtures.js";
import type {
  AuthorityVerificationReport,
  ReleaseAuthorityVerificationReport,
} from "../../../evidence/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "..", "..", "evidence", "fixtures", "authority");
const ROOT = join(FIXTURE_ROOT, "root-public.pem");
const POLICY = join(FIXTURE_ROOT, "authority-policy.json");
const ATTACKER_POLICY = join(FIXTURE_ROOT, "attacker-policy.json");
const PROFILE = join(FIXTURE_ROOT, "profile.json");
const NOW = "2026-12-26T22:00:00Z";
const LATER = "2027-06-01T00:00:00Z";
const EXPIRED_NOW = "2027-03-01T00:00:00Z";

function attestationPath(name: string): string {
  return join(FIXTURE_ROOT, "attestations", `${name}.json`);
}

function dossierPath(name: string): string {
  return join(FIXTURE_ROOT, "dossiers", name);
}

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-authority-cli-"));
  stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function stdoutText(): string {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function authorityArgs(name: string, extra: string[] = []): string[] {
  return [
    "authority",
    "verify",
    attestationPath(name),
    "--policy",
    POLICY,
    "--root",
    ROOT,
    "--now",
    NOW,
    ...extra,
  ];
}

function combinedArgs(dossier: string, extra: string[] = []): string[] {
  return [
    "verify",
    dossierPath(dossier),
    "--profile",
    PROFILE,
    "--authority-policy",
    POLICY,
    "--authority-root",
    ROOT,
    "--now",
    NOW,
    ...extra,
  ];
}

describe("dirgha evidence authority verify", () => {
  it("verifies a valid attestation with the expected subject digest", async () => {
    const attestation = JSON.parse(await readFile(attestationPath("valid-approver"), "utf8")) as {
      subjectDigest: string;
    };
    const exit = await evidenceSubcommand.run(
      authorityArgs("valid-approver", ["--subject-digest", attestation.subjectDigest]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as AuthorityVerificationReport;
    expect(report.schema).toBe("evidence.authority-verification/1");
    expect(report.verified).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.attestation?.authorized).toBe(true);
    expect(report.attestation?.authorityId).toBe("authority-alice");
    expect(report.errors).toEqual([]);
    expect(stderrText()).toBe("");
  });

  it("exits 1 for role mismatch, expired key and attacker policy", async () => {
    expect(await evidenceSubcommand.run(authorityArgs("role-mismatch"), { cwd: directory })).toBe(1);
    let report = JSON.parse(stdoutText()) as AuthorityVerificationReport;
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toContain("role_mismatch");

    stdout.mockClear();
    expect(
      await evidenceSubcommand.run(
        [
          "authority",
          "verify",
          attestationPath("expired-key"),
          "--policy",
          POLICY,
          "--root",
          ROOT,
          "--now",
          EXPIRED_NOW,
        ],
        { cwd: directory },
      ),
    ).toBe(1);
    report = JSON.parse(stdoutText()) as AuthorityVerificationReport;
    expect(report.errors.join("\n")).toContain("key_expired: alice-approver-1");

    stdout.mockClear();
    expect(
      await evidenceSubcommand.run(
        [
          "authority",
          "verify",
          attestationPath("valid-approver"),
          "--policy",
          ATTACKER_POLICY,
          "--root",
          ROOT,
          "--now",
          NOW,
        ],
        { cwd: directory },
      ),
    ).toBe(1);
    report = JSON.parse(stdoutText()) as AuthorityVerificationReport;
    expect(report.errors.join("\n")).toContain("authority.root_fingerprint");
  });

  it("verifies a historical attestation after rotation with a warning", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "authority",
        "verify",
        attestationPath("historical-rotated"),
        "--policy",
        POLICY,
        "--root",
        ROOT,
        "--now",
        LATER,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as AuthorityVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.attestation?.keyStateAtSigning).toBe("valid");
    expect(report.attestation?.keyStateAtVerification).toBe("expired");
    expect(report.warnings.join("\n")).toContain("valid at signing time");
  });

  it("writes the report to --out, renders escaped text and documents --help", async () => {
    const out = join(directory, "authority-report.json");
    const exit = await evidenceSubcommand.run(authorityArgs("valid-approver", ["--out", out]), {
      cwd: directory,
    });
    expect(exit).toBe(0);
    expect(stdoutText()).toBe("");
    const report = JSON.parse(await readFile(out, "utf8")) as AuthorityVerificationReport;
    expect(report.verified).toBe(true);

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      authorityArgs("valid-approver", ["--text"]),
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Authority verification");
    expect(text).toContain("Verified: true");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");

    stdout.mockClear();
    expect(await evidenceSubcommand.run(["--help"], { cwd: directory })).toBe(0);
    const help = stdoutText();
    expect(help).toContain("authority verify");
    expect(help).toContain("authority verify-dossier");
    expect(help).toContain("--authority-policy");
    expect(help).toContain("--authority-root");
    expect(help).toContain("NOT_ASSESSED");
  });

  it("exits 2 on missing or invalid authority input", async () => {
    expect(await evidenceSubcommand.run(["authority", "verify"], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain("requires <attestation.json>");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(["authority", "verify", attestationPath("valid-approver")], {
        cwd: directory,
      }),
    ).toBe(2);
    expect(stderrText()).toContain("requires --policy");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        ["authority", "verify", attestationPath("valid-approver"), "--policy", POLICY],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("requires --root");

    stderr.mockClear();
    const badPolicy = join(directory, "bad-policy.json");
    await writeFile(badPolicy, '{"schema":', "utf8");
    expect(
      await evidenceSubcommand.run(
        [
          "authority",
          "verify",
          attestationPath("valid-approver"),
          "--policy",
          badPolicy,
          "--root",
          ROOT,
        ],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("malformed authority policy JSON");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        authorityArgs("valid-approver", ["--subject-digest", "not-a-digest"]),
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");
    expect(stdoutText()).toBe("");
  });
});

describe("dirgha evidence authority verify-dossier", () => {
  it("verifies a valid dossier and rejects four-eyes", async () => {
    const validExit = await evidenceSubcommand.run(
      [
        "authority",
        "verify-dossier",
        dossierPath("valid"),
        "--policy",
        POLICY,
        "--root",
        ROOT,
        "--now",
        NOW,
      ],
      { cwd: directory },
    );
    expect(validExit).toBe(0);
    const valid = JSON.parse(stdoutText()) as AuthorityVerificationReport;
    expect(valid.verified).toBe(true);
    expect(valid.subject.kind).toBe("release-dossier");
    expect(valid.approvals).toHaveLength(3);
    expect(valid.approvals.every((approval) => approval.authorized)).toBe(true);

    stdout.mockClear();
    const fourEyesExit = await evidenceSubcommand.run(
      [
        "authority",
        "verify-dossier",
        dossierPath("four-eyes"),
        "--policy",
        POLICY,
        "--root",
        ROOT,
        "--now",
        NOW,
      ],
      { cwd: directory },
    );
    expect(fourEyesExit).toBe(1);
    const fourEyes = JSON.parse(stdoutText()) as AuthorityVerificationReport;
    expect(fourEyes.verified).toBe(false);
    expect(fourEyes.errors.join("\n")).toContain("separation.approver.author");
  });

  it("exits 2 on missing dossier or flags", async () => {
    expect(
      await evidenceSubcommand.run(["authority", "verify-dossier"], { cwd: directory }),
    ).toBe(2);
    expect(stderrText()).toContain("requires <dossier>");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        ["authority", "verify-dossier", dossierPath("valid"), "--policy", POLICY],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("requires --root");
  });
});

describe("dirgha evidence verify with authority policy", () => {
  it("verifies and completes a valid release with authority bindings", async () => {
    const exit = await evidenceSubcommand.run(combinedArgs("valid"), { cwd: directory });
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as ReleaseAuthorityVerificationReport;
    expect(report.schema).toBe("evidence.release-authority-verification/1");
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.release.verified).toBe(true);
    expect(report.release.complete).toBe(true);
    expect(report.authority.verified).toBe(true);
    expect(report.errors).toEqual([]);
    expect(stderrText()).toBe("");
  });

  it("exits 1 when four-eyes fails even though release integrity passes", async () => {
    const exit = await evidenceSubcommand.run(combinedArgs("four-eyes"), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as ReleaseAuthorityVerificationReport;
    expect(report.release.verified).toBe(true);
    expect(report.release.complete).toBe(true);
    expect(report.authority.verified).toBe(false);
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.errors.join("\n")).toContain("authority: separation.approver.author");
  });

  it("verifies a historical release after key rotation/expiry", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "verify",
        dossierPath("historical"),
        "--profile",
        PROFILE,
        "--authority-policy",
        POLICY,
        "--authority-root",
        ROOT,
        "--now",
        LATER,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as ReleaseAuthorityVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.release.verified).toBe(true);
    expect(report.authority.verified).toBe(true);
    expect(report.warnings.join("\n")).toContain("valid at signing time");
  });

  it("verifies a historical release with a G3 deployment receipt at signing time", async () => {
    const fixture = buildAuthorityFixturePackage();
    const dossier = JSON.parse(
      await readFile(join(dossierPath("valid"), "dossier.json"), "utf8"),
    ) as ReleaseDossier;
    const release = {
      releaseId: dossier.releaseId,
      releaseDigest: releaseDossierDigest(dossier),
    };
    const deployment = signDeploymentReceipt(
      createDeploymentReceipt({
        receiptId: "dep-authority-cli-historical",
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
        },
      }),
      fixture.keys.releaseSigner1,
      AUTHORITY_FIXTURE_KEY_IDS.releaseSigner1,
    );
    const deploymentFile = join(directory, "deployment.json");
    await writeFile(deploymentFile, JSON.stringify(deployment), "utf8");
    const exit = await evidenceSubcommand.run(
      [
        "verify",
        dossierPath("valid"),
        "--profile",
        PROFILE,
        "--authority-policy",
        POLICY,
        "--authority-root",
        ROOT,
        "--deployment",
        deploymentFile,
        "--now",
        EXPIRED_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as ReleaseAuthorityVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.release.checks.find((entry) => entry.id === "deployment.key")?.result).toBe(
      "PASS",
    );
    expect(
      report.release.checks.find((entry) => entry.id === "deployment.key_at_verification")?.result,
    ).toBe("WARN");
  });

  it("renders escaped combined text with --text", async () => {
    const exit = await evidenceSubcommand.run(combinedArgs("valid", ["--text"]), {
      cwd: directory,
    });
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Release authority verification");
    expect(text).toContain("Verified: true");
    expect(text).toContain("Complete: true");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
  });

  it("exits 2 on conflicting or missing authority flags", async () => {
    expect(
      await evidenceSubcommand.run(
        combinedArgs("valid", ["--trust-store", join(FIXTURE_ROOT, "profile.json")]),
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("--trust-store cannot be combined with --authority-policy");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        [
          "verify",
          dossierPath("valid"),
          "--profile",
          PROFILE,
          "--authority-policy",
          POLICY,
        ],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("requires --authority-root");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        [
          "verify",
          dossierPath("valid"),
          "--profile",
          PROFILE,
          "--authority-root",
          ROOT,
        ],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("requires --authority-policy");
  });
});
