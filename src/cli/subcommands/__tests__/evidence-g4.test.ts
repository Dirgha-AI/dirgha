/**
 * Offline CLI tests for Trace-Safety G4: `dirgha evidence incident
 * verify|deadlines|report`.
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
  G4_FIXTURE_NOW,
  G4_KEY_IDS,
  buildG4FixturePackage,
} from "../../../evidence/__tests__/support/g4-fixtures.js";
import {
  buildIncidentReportPack,
  signIncidentReportPack,
  type IncidentDeadline,
  type IncidentReportPack,
  type IncidentVerificationReport,
} from "../../../evidence/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..", "evidence", "fixtures", "trace-safety-g4");
const CASE = join(ROOT, "case.json");
const TIMELINE = join(ROOT, "timeline.jsonl");
const TRUST_STORE = join(ROOT, "trust-store.json");
const REPORT_CONTEXT = join(ROOT, "report-context.json");
const REPORT_FINAL = join(ROOT, "report-final.json");
const REPORT_INITIAL = join(ROOT, "report-initial.json");
const ARTIFACTS = join(ROOT, "artifacts");

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-g4-cli-"));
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

function artifact(name: string): string {
  return join(ARTIFACTS, name);
}

function verifyArgs(extra: string[] = []): string[] {
  return [
    "incident",
    "verify",
    CASE,
    "--timeline",
    TIMELINE,
    "--trust-store",
    TRUST_STORE,
    "--now",
    G4_FIXTURE_NOW,
    ...extra,
  ];
}

describe("dirgha evidence incident verify", () => {
  it("verifies and completes the committed fixture with a signed final report pack", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", REPORT_FINAL, "--stage", "final"]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as IncidentVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.stage).toBe("final");
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.externalFiling).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.reportPack).toMatchObject({
      stage: "final",
      status: "DRAFT",
      complete: true,
      missingFields: [],
    });
    expect(report.deadlines.find((deadline) => deadline.id === "DORA:initial")).toMatchObject({
      dueAt: "2026-12-27T11:00:00Z",
      status: "MET",
    });
    expect(stderrText()).toBe("");
  });

  it("prints escaped verification text with --text", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", REPORT_INITIAL, "--stage", "initial", "--text"]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Incident verification");
    expect(text).toContain("Verified: true");
    expect(text).toContain("Complete: true");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("External filing: false");
    expect(text).toContain("[MET] DORA:initial");
  });

  it("exits 1 with verified true and complete false for an unknown-fields case", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "incident",
        "verify",
        artifact("case.unknowns.json"),
        "--timeline",
        TIMELINE,
        "--trust-store",
        TRUST_STORE,
        "--report-pack",
        artifact("report.final.unknown.json"),
        "--stage",
        "final",
        "--now",
        G4_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as IncidentVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.reportPack.missingFields).toEqual(["4.0", "4.5", "prevention_actions"]);
    expect(report.reportPack.unknowns).toHaveLength(5);
  });

  it("exits 1 for a tampered case and a truncated timeline", async () => {
    const tamperedExit = await evidenceSubcommand.run(
      [
        "incident",
        "verify",
        artifact("case.tampered.json"),
        "--timeline",
        TIMELINE,
        "--trust-store",
        TRUST_STORE,
        "--now",
        G4_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(tamperedExit).toBe(1);
    const tampered = JSON.parse(stdoutText()) as IncidentVerificationReport;
    expect(tampered.verified).toBe(false);
    expect(tampered.errors.join(" ")).toContain("signature.case");

    stdout.mockClear();
    const truncatedExit = await evidenceSubcommand.run(
      [
        "incident",
        "verify",
        CASE,
        "--timeline",
        artifact("timeline.truncated.jsonl"),
        "--trust-store",
        TRUST_STORE,
        "--now",
        G4_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(truncatedExit).toBe(1);
    const truncated = JSON.parse(stdoutText()) as IncidentVerificationReport;
    expect(truncated.verified).toBe(false);
    expect(truncated.errors.join(" ")).toContain("timeline.head");
  });

  it("writes the verification report to --out", async () => {
    const out = join(directory, "report.json");
    const exit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", REPORT_FINAL, "--stage", "final", "--out", out]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(await readFile(out, "utf8")) as IncidentVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
  });

  it("exits 2 for missing flags, malformed input and a pack claiming external filing", async () => {
    const missingTimeline = await evidenceSubcommand.run(
      ["incident", "verify", CASE, "--trust-store", TRUST_STORE],
      { cwd: directory },
    );
    expect(missingTimeline).toBe(2);
    expect(stderrText()).toContain("--timeline");

    stderr.mockClear();
    const missingTrust = await evidenceSubcommand.run(
      ["incident", "verify", CASE, "--timeline", TIMELINE],
      { cwd: directory },
    );
    expect(missingTrust).toBe(2);
    expect(stderrText()).toContain("--trust-store");

    stderr.mockClear();
    const malformed = join(directory, "malformed.json");
    await writeFile(malformed, "{not json", "utf8");
    const malformedExit = await evidenceSubcommand.run(
      ["incident", "verify", malformed, "--timeline", TIMELINE, "--trust-store", TRUST_STORE],
      { cwd: directory },
    );
    expect(malformedExit).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");

    stderr.mockClear();
    const externalFilingExit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", artifact("report.initial.external-filing.json")]),
      { cwd: directory },
    );
    expect(externalFilingExit).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");
  });
});

describe("dirgha evidence incident deadlines", () => {
  it("prints computed per-regime deadlines as JSON and escaped text", async () => {
    const exit = await evidenceSubcommand.run(
      ["incident", "deadlines", CASE, "--now", G4_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const deadlines = JSON.parse(stdoutText()) as IncidentDeadline[];
    expect(deadlines.map((deadline) => deadline.id)).toEqual([
      "DORA:initial",
      "DORA:intermediate",
      "DORA:final",
      "GDPR:authority_notification",
      "NIS2_BSIG:not_applicable",
      "CRA:not_applicable",
      "AI_ACT:not_applicable",
    ]);
    expect(deadlines[0]).toMatchObject({
      dueAt: "2026-12-27T11:00:00Z",
      status: "MET",
    });

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      ["incident", "deadlines", CASE, "--now", G4_FIXTURE_NOW, "--text"],
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    expect(stdoutText()).toContain("[MET] DORA:initial");
    expect(stdoutText()).toContain("RTS (EU) 2025/301");
  });

  it("exits 2 when the case is missing", async () => {
    const exit = await evidenceSubcommand.run(["incident", "deadlines"], { cwd: directory });
    expect(exit).toBe(2);
    expect(stderrText()).toContain("requires <case.json>");
  });
});

describe("dirgha evidence incident report", () => {
  it("builds a complete DRAFT report pack as JSON and escaped text", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "incident",
        "report",
        CASE,
        "--stage",
        "initial",
        "--report-context",
        REPORT_CONTEXT,
        "--now",
        G4_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const pack = JSON.parse(stdoutText()) as IncidentReportPack;
    expect(pack.status).toBe("DRAFT");
    expect(pack.externalFiling).toBe(false);
    expect(pack.legal_conformance).toBe("NOT_ASSESSED");
    expect(pack.complete).toBe(true);
    expect(pack.missingFields).toEqual([]);
    expect(pack.draftText).toContain("DRAFT — NOT FILED — legal_conformance: NOT_ASSESSED");

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      [
        "incident",
        "report",
        CASE,
        "--stage",
        "final",
        "--report-context",
        REPORT_CONTEXT,
        "--now",
        G4_FIXTURE_NOW,
        "--text",
      ],
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("DORA major ICT incident report pack — Final report");
    expect(text).toContain("External filing: false");
    expect(text).toContain("[prevention_actions]");
  });

  it("preserves unknowns and escapes hostile case text in the draft", async () => {
    const unknownExit = await evidenceSubcommand.run(
      [
        "incident",
        "report",
        artifact("case.unknowns.json"),
        "--stage",
        "final",
        "--report-context",
        REPORT_CONTEXT,
        "--now",
        G4_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(unknownExit).toBe(0);
    const unknownPack = JSON.parse(stdoutText()) as IncidentReportPack;
    expect(unknownPack.complete).toBe(false);
    expect(unknownPack.missingFields).toEqual(["4.0", "4.5", "prevention_actions"]);
    expect(unknownPack.unknowns).toHaveLength(5);

    const hostileCase = JSON.parse(await readFile(CASE, "utf8")) as Record<string, unknown>;
    hostileCase.title = '<script>alert("x")</script>\nline2';
    hostileCase.summary = '<script>alert("x")</script>\nline2';
    const hostilePath = join(directory, "hostile-case.json");
    await writeFile(hostilePath, JSON.stringify(hostileCase), "utf8");
    stdout.mockClear();
    const hostileExit = await evidenceSubcommand.run(
      [
        "incident",
        "report",
        hostilePath,
        "--stage",
        "initial",
        "--report-context",
        REPORT_CONTEXT,
        "--now",
        G4_FIXTURE_NOW,
        "--text",
      ],
      { cwd: directory },
    );
    expect(hostileExit).toBe(0);
    const text = stdoutText();
    expect(text).not.toContain("<script>");
    expect(text).toContain("&lt;script&gt;");
    expect(text).toContain("\\u000a");
  });

  it("exits 2 when --stage is missing or invalid", async () => {
    const missingStage = await evidenceSubcommand.run(["incident", "report", CASE], {
      cwd: directory,
    });
    expect(missingStage).toBe(2);
    expect(stderrText()).toContain("--stage");

    stderr.mockClear();
    const invalidStage = await evidenceSubcommand.run(
      ["incident", "report", CASE, "--stage", "quarterly"],
      { cwd: directory },
    );
    expect(invalidStage).toBe(2);
    expect(stderrText()).toContain("--stage must be initial, intermediate or final");
  });
});

describe("dirgha evidence incident DORA extension and historical trust flags", () => {
  it("records DORA extension inputs in report packs and prints extended deadlines", async () => {
    const reportExit = await evidenceSubcommand.run(
      [
        "incident",
        "report",
        CASE,
        "--stage",
        "initial",
        "--report-context",
        REPORT_CONTEXT,
        "--now",
        G4_FIXTURE_NOW,
        "--dora-extension-eligible",
        "all",
        "--dora-extension-utc-offset",
        "60",
      ],
      { cwd: directory },
    );
    expect(reportExit).toBe(0);
    const pack = JSON.parse(stdoutText()) as IncidentReportPack;
    expect(pack.doraExtension).toEqual({ eligible: true, utcOffsetMinutes: 60 });
    expect(pack.deadline?.extendedDueAt).toBe("2026-12-28T11:00:00Z");
    expect(pack.draftText).toContain("(extended: 2026-12-28T11:00:00Z)");

    stdout.mockClear();
    const deadlinesExit = await evidenceSubcommand.run(
      [
        "incident",
        "deadlines",
        CASE,
        "--now",
        G4_FIXTURE_NOW,
        "--dora-extension-eligible",
        "all",
        "--dora-extension-utc-offset",
        "60",
      ],
      { cwd: directory },
    );
    expect(deadlinesExit).toBe(0);
    const deadlines = JSON.parse(stdoutText()) as IncidentDeadline[];
    expect(deadlines.find((deadline) => deadline.id === "DORA:initial")?.extendedDueAt).toBe(
      "2026-12-28T11:00:00Z",
    );

    stdout.mockClear();
    const finalOnlyExit = await evidenceSubcommand.run(
      [
        "incident",
        "deadlines",
        CASE,
        "--now",
        G4_FIXTURE_NOW,
        "--dora-extension-eligible",
        "final",
        "--dora-extension-utc-offset",
        "60",
      ],
      { cwd: directory },
    );
    expect(finalOnlyExit).toBe(0);
    const finalOnly = JSON.parse(stdoutText()) as IncidentDeadline[];
    expect(finalOnly.find((deadline) => deadline.id === "DORA:initial")?.extendedDueAt).toBeNull();
  });

  it("verifies a signed extended pack without flags and compares supplied flags", async () => {
    const fixture = buildG4FixturePackage();
    const unsigned = buildIncidentReportPack(fixture.incident, {
      stage: "initial",
      reportContext: fixture.reportContext,
      now: G4_FIXTURE_NOW,
      doraExtension: { eligible: true, utcOffsetMinutes: 60 },
    });
    const signed = signIncidentReportPack(unsigned, fixture.keys.report, G4_KEY_IDS.report);
    const packPath = join(directory, "extended-pack.json");
    await writeFile(packPath, JSON.stringify(signed), "utf8");

    const recordedExit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", packPath, "--stage", "initial"]),
      { cwd: directory },
    );
    expect(recordedExit).toBe(0);
    const recorded = JSON.parse(stdoutText()) as IncidentVerificationReport;
    expect(recorded.verified).toBe(true);
    expect(
      recorded.deadlines.find((deadline) => deadline.id === "DORA:initial")?.extendedDueAt,
    ).toBe("2026-12-28T11:00:00Z");

    stdout.mockClear();
    const matchingExit = await evidenceSubcommand.run(
      verifyArgs([
        "--report-pack",
        packPath,
        "--stage",
        "initial",
        "--dora-extension-eligible",
        "all",
        "--dora-extension-utc-offset",
        "60",
      ]),
      { cwd: directory },
    );
    expect(matchingExit).toBe(0);

    stdout.mockClear();
    const mismatchedExit = await evidenceSubcommand.run(
      verifyArgs([
        "--report-pack",
        packPath,
        "--stage",
        "initial",
        "--dora-extension-eligible",
        "none",
      ]),
      { cwd: directory },
    );
    expect(mismatchedExit).toBe(1);
    const mismatched = JSON.parse(stdoutText()) as IncidentVerificationReport;
    expect(mismatched.verified).toBe(false);
    expect(mismatched.errors.join(" ")).toContain("report.dora_extension");
  });

  it("verifies with signing-time key validity at a later clock", async () => {
    const expiredExit = await evidenceSubcommand.run(
      verifyArgs([
        "--report-pack",
        REPORT_INITIAL,
        "--stage",
        "initial",
        "--now",
        "2027-06-01T00:00:00Z",
      ]),
      { cwd: directory },
    );
    expect(expiredExit).toBe(1);
    const expired = JSON.parse(stdoutText()) as IncidentVerificationReport;
    expect(expired.errors.join(" ")).toContain("trust.key");

    stdout.mockClear();
    const historicalExit = await evidenceSubcommand.run(
      verifyArgs([
        "--report-pack",
        REPORT_INITIAL,
        "--stage",
        "initial",
        "--now",
        "2027-06-01T00:00:00Z",
        "--key-validity-at-signing",
      ]),
      { cwd: directory },
    );
    expect(historicalExit).toBe(0);
    const historical = JSON.parse(stdoutText()) as IncidentVerificationReport;
    expect(historical.verified).toBe(true);
  });

  it("exits 2 for invalid DORA extension flags", async () => {
    const badStage = await evidenceSubcommand.run(
      ["incident", "deadlines", CASE, "--dora-extension-eligible", "bogus"],
      { cwd: directory },
    );
    expect(badStage).toBe(2);
    expect(stderrText()).toContain("--dora-extension-eligible");

    stderr.mockClear();
    const badOffset = await evidenceSubcommand.run(
      [
        "incident",
        "deadlines",
        CASE,
        "--dora-extension-eligible",
        "all",
        "--dora-extension-utc-offset",
        "9999",
      ],
      { cwd: directory },
    );
    expect(badOffset).toBe(2);
    expect(stderrText()).toContain("--dora-extension-utc-offset");

    stderr.mockClear();
    const extensionPath = join(directory, "extension.json");
    await writeFile(extensionPath, JSON.stringify({ eligible: true }), "utf8");
    const combined = await evidenceSubcommand.run(
      [
        "incident",
        "deadlines",
        CASE,
        "--dora-extension",
        extensionPath,
        "--dora-extension-eligible",
        "all",
      ],
      { cwd: directory },
    );
    expect(combined).toBe(2);
    expect(stderrText()).toContain("--dora-extension cannot be combined");
  });
});
