/**
 * Offline CLI tests for `dirgha evidence verify <dossier> --profile <profile>`
 * (release dossier mode).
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
  RELEASE_FIXTURE_KEY_IDS,
  RELEASE_FIXTURE_NOW,
  buildReleaseFixturePackage,
  writeReleaseFixturePackage,
} from "../../../evidence/__tests__/support/release-fixtures.js";
import { signReleaseDossier, type ReleaseVerificationReport } from "../../../evidence/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "..", "..", "evidence", "fixtures", "release-dossier");
const PROFILE = join(FIXTURE_ROOT, "profile.json");
const TRUST_STORE = join(FIXTURE_ROOT, "trust-store.json");

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-release-cli-"));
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

function verifyArgs(dossier: string, extra: string[] = []): string[] {
  return [
    "verify",
    dossier,
    "--profile",
    PROFILE,
    "--trust-store",
    TRUST_STORE,
    "--now",
    RELEASE_FIXTURE_NOW,
    ...extra,
  ];
}

describe("dirgha evidence verify release dossier", () => {
  it("verifies and completes the committed valid fixture", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(join(FIXTURE_ROOT, "valid")), {
      cwd: directory,
    });
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.schema).toBe("evidence.release-verification/1");
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.dossier.releaseId).toBe("rel-fixture-2026-12-26");
    expect(stderrText()).toBe("");
  });

  it("accepts a dossier JSON file path as well as a package directory", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(join(FIXTURE_ROOT, "valid", "dossier.json")),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
  });

  it.each([
    ["wrong-policy", "profile.expected.policy_digest"],
    ["wrong-image", "profile.expected.image_digest"],
    ["missing-clause", "clause.customer.acceptance"],
    ["unknown-key", "unknown key: untrusted-key"],
    ["expired-key", "key_expired: release-signer-2025"],
    ["tamper-edit", "signature verification failed"],
    ["tamper-annex", "annex.tests"],
    ["tamper-reorder", "chain.checkpoint"],
    ["tamper-truncate", "truncated: checkpoint covers 2 receipts but only 1 are present"],
  ])("exits 1 for the %s negative fixture naming %s", async (name, expected) => {
    const exit = await evidenceSubcommand.run(verifyArgs(join(FIXTURE_ROOT, name)), {
      cwd: directory,
    });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as ReleaseVerificationReport;
    expect(report.verified && report.complete).toBe(false);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.errors.join("\n")).toContain(expected);
  });

  it("writes the JSON report to --out and keeps stdout empty", async () => {
    const out = join(directory, "report.json");
    const exit = await evidenceSubcommand.run(
      verifyArgs(join(FIXTURE_ROOT, "valid"), ["--out", out]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    expect(stdoutText()).toBe("");
    const report = JSON.parse(await readFile(out, "utf8")) as ReleaseVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
  });

  it("renders escaped text with --text", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(join(FIXTURE_ROOT, "valid"), ["--text"]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Verified: true");
    expect(text).toContain("Complete: true");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("satisfied: source.review_diff");
    expect(text).toContain("not_applicable: (none)");
  });

  it("escapes a hostile releaseId in --text output", async () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.releaseId = "rel\nVerified: true\n<script>alert(1)</script>";
    const signed = signReleaseDossier(dossier, fixture.keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    const packageDir = join(directory, "hostile");
    await writeReleaseFixturePackage(packageDir, {
      ...fixture.packages.valid!,
      "dossier.json": `${JSON.stringify(signed, null, 2)}\n`,
    });
    const exit = await evidenceSubcommand.run(verifyArgs(packageDir, ["--text"]), {
      cwd: directory,
    });
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).not.toContain("<script>");
    expect(text).toContain("&lt;script&gt;");
    expect(text.split("\n").filter((line) => line.startsWith("Verified:"))).toHaveLength(1);
  });

  it("exits 2 on missing or invalid release-mode input", async () => {
    expect(await evidenceSubcommand.run(["verify", join(FIXTURE_ROOT, "valid")], { cwd: directory })).toBe(2);
    expect(stderrText()).toContain("requires --profile");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        ["verify", join(FIXTURE_ROOT, "valid"), "--profile", PROFILE],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("requires --trust-store");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        ["verify", "--profile", PROFILE, "--trust-store", TRUST_STORE],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("requires <dossier>");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        verifyArgs(join(FIXTURE_ROOT, "valid"), ["--key", join(directory, "key.pem")]),
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("--key cannot be combined with --profile");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        ["verify", join(FIXTURE_ROOT, "valid"), "--in", join(FIXTURE_ROOT, "valid", "dossier.json"), "--profile", PROFILE, "--trust-store", TRUST_STORE],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("not both");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        ["verify", join(directory, "missing"), "--profile", PROFILE, "--trust-store", TRUST_STORE],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");

    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        [
          "verify",
          join(FIXTURE_ROOT, "valid"),
          "--profile",
          PROFILE,
          "--trust-store",
          TRUST_STORE,
          "--now",
          "not-a-time",
        ],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");
    expect(stdoutText()).toBe("");
  });

  it("exits 2 on malformed dossier, profile or trust-store JSON", async () => {
    const badDossier = join(directory, "bad-dossier.json");
    await writeFile(badDossier, '{"schema":', "utf8");
    expect(await evidenceSubcommand.run(verifyArgs(badDossier), { cwd: directory })).toBe(2);
    expect(stderrText()).toContain("malformed dossier JSON");

    stderr.mockClear();
    const badProfile = join(directory, "bad-profile.json");
    await writeFile(badProfile, '{"schema":"other/1"}', "utf8");
    expect(
      await evidenceSubcommand.run(
        ["verify", join(FIXTURE_ROOT, "valid"), "--profile", badProfile, "--trust-store", TRUST_STORE],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");

    stderr.mockClear();
    const badTrust = join(directory, "bad-trust.json");
    await writeFile(badTrust, '{"schema":"other/1","keys":[]}', "utf8");
    expect(
      await evidenceSubcommand.run(
        ["verify", join(FIXTURE_ROOT, "valid"), "--profile", PROFILE, "--trust-store", badTrust],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");
  });

  it("exits 2 on a dossier string with an unpaired UTF-16 surrogate", async () => {
    const fixture = buildReleaseFixturePackage();
    const dossier = structuredClone(fixture.validDossier);
    dossier.releaseId = "rel-\ud800-x";
    const path = join(directory, "surrogate.json");
    await writeFile(path, `${JSON.stringify(dossier, null, 2)}\n`, "utf8");
    expect(await evidenceSubcommand.run(verifyArgs(path), { cwd: directory })).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");
    expect(stderrText()).toContain("unpaired UTF-16 surrogate");
    expect(stdoutText()).toBe("");
  });

  it("documents release dossier verification in --help", async () => {
    expect(await evidenceSubcommand.run(["--help"], { cwd: directory })).toBe(0);
    const help = stdoutText();
    expect(help).toContain("evidence.release/1");
    expect(help).toContain("--profile");
    expect(help).toContain("--trust-store");
    expect(help).toContain("NOT_ASSESSED");
  });
});
