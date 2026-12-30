/**
 * Direct contract tests for the release dossier verifier
 * (`src/evidence/release-verify.ts`): valid dossier verification from disk,
 * tampered annex refusal, tamper of the dossier text and the text renderer
 * with escaping.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  escapeReleaseReportText,
  renderReleaseReportText,
  verifyReleaseDossier,
} from "../release-verify.js";
import { RELEASE_VERIFICATION_SCHEMA, ReleaseInputError } from "../release-dossier.js";
import {
  RELEASE_FIXTURE_NOW,
  buildReleaseFixturePackage,
  writeReleaseFixturePackage,
} from "./support/release-fixtures.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function verifyFiles(
  fixture: ReturnType<typeof buildReleaseFixturePackage>,
  files: Record<string, string>,
  options: { mutate?: (files: Record<string, string>) => void } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "dirgha-release-verify-"));
  directories.push(directory);
  const copy = { ...files };
  options.mutate?.(copy);
  await writeReleaseFixturePackage(directory, copy);
  const dossier = JSON.parse(copy["dossier.json"] ?? "null") as unknown;
  const report = await verifyReleaseDossier(dossier, fixture.profile, fixture.trustStore, {
    dossierDir: directory,
    dossierPath: "fixture",
    now: RELEASE_FIXTURE_NOW,
  });
  return report;
}

function failedCheckIds(report: { checks: Array<{ id: string; result: string }> }): string[] {
  return report.checks.filter((check) => check.result === "FAIL").map((check) => check.id);
}

describe("verifyReleaseDossier", () => {
  it("verifies and completes the valid release fixture package", async () => {
    const fixture = buildReleaseFixturePackage();
    const report = await verifyFiles(fixture, fixture.packages["valid"]!);
    expect(report.schema).toBe(RELEASE_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.dossier.releaseId).toBe(fixture.validDossier.releaseId);
    expect(failedCheckIds(report)).toEqual([]);
  });

  it("fails verification when an annex file on disk is tampered", async () => {
    const fixture = buildReleaseFixturePackage();
    const files = { ...fixture.packages["valid"]! };
    const annexKey = Object.keys(files).find((name) => name !== "dossier.json")!;
    const report = await verifyFiles(fixture, files, {
      mutate: (mutated) => {
        mutated[annexKey] = `${mutated[annexKey] ?? ""}\n`;
      },
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report).length).toBeGreaterThan(0);
  });

  it("fails verification for the tampered-annex fixture package", async () => {
    const fixture = buildReleaseFixturePackage();
    const report = await verifyFiles(fixture, fixture.packages["tamper-annex"]!);
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report).length).toBeGreaterThan(0);
  });

  it("rejects malformed dossier input", async () => {
    const fixture = buildReleaseFixturePackage();
    const directory = await mkdtemp(join(tmpdir(), "dirgha-release-verify-"));
    directories.push(directory);
    await expect(
      verifyReleaseDossier({ schema: "wrong/1" }, fixture.profile, fixture.trustStore, {
        dossierDir: directory,
        dossierPath: "fixture",
        now: RELEASE_FIXTURE_NOW,
      }),
    ).rejects.toThrow(ReleaseInputError);
  });
});

describe("release report rendering", () => {
  it("escapes markup characters in report text", () => {
    expect(escapeReleaseReportText("<b>hostile</b> & text")).not.toContain("<b>");
    expect(escapeReleaseReportText("plain")).toBe("plain");
  });

  it("renders the verification report with trust caveats", async () => {
    const fixture = buildReleaseFixturePackage();
    const report = await verifyFiles(fixture, fixture.packages["valid"]!);
    const text = renderReleaseReportText(report);
    expect(text).toContain("trustedTime: false");
    expect(text).toContain(report.dossier.releaseId);
  });
});
