/**
 * Offline CLI tests for Trace-Safety G12: `dirgha evidence vulnerability
 * intake|support|deadlines|advisory|report|verify`.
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
  G12_FIXTURE_NOW,
  buildG12FixturePackage,
} from "../../../evidence/__tests__/support/g12-fixtures.js";
import type {
  CraReportPack,
  IncidentDeadline,
  SecurityAdvisory,
  SupportPeriodEvaluation,
  VulnerabilityReport,
  VulnerabilityVerificationReport,
} from "../../../evidence/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..", "evidence", "fixtures", "trace-safety-g12");
const REPORT = join(ROOT, "report.json");
const SUPPORT = join(ROOT, "support-period.json");
const ADVISORY = join(ROOT, "advisory.json");
const TRUST_STORE = join(ROOT, "trust-store.json");
const REPORT_FINAL = join(ROOT, "report-final.json");
const REPORT_EARLY = join(ROOT, "report-early-warning.json");
const REPORT_72H = join(ROOT, "report-notification-72h.json");
const ARTIFACTS = join(ROOT, "artifacts");
const FIXTURE = buildG12FixturePackage();

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-g12-cli-"));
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
    "vulnerability",
    "verify",
    REPORT,
    "--trust-store",
    TRUST_STORE,
    "--support-period",
    SUPPORT,
    "--now",
    G12_FIXTURE_NOW,
    ...extra,
  ];
}

describe("dirgha evidence vulnerability verify", () => {
  it("verifies and completes the committed fixture with support, advisory and final pack", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs([
        "--advisory",
        ADVISORY,
        "--report-pack",
        REPORT_FINAL,
        "--stage",
        "final",
      ]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as VulnerabilityVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.stage).toBe("final");
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.externalFiling).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.supportFlagged).toBe(false);
    expect(report.support?.status).toBe("IN_SUPPORT");
    expect(report.advisory).toMatchObject({
      advisoryId: "ADV-2026-001",
      status: "AFFECTED",
      publicationState: "DRAFT",
      fixedVersion: "2.2.9",
    });
    expect(report.reportPack).toMatchObject({
      stage: "final",
      status: "DRAFT",
      complete: true,
      missingFields: [],
    });
    expect(report.deadlines.find((deadline) => deadline.id === "CRA:final")).toMatchObject({
      dueAt: "2027-01-10T08:20:00Z",
      status: "PENDING",
      citation: "CRA Art. 14(2)(c)",
    });
    expect(stderrText()).toBe("");
  });

  it("verifies the early-warning and 72h packs", async () => {
    const earlyExit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", REPORT_EARLY, "--stage", "early_warning"]),
      { cwd: directory },
    );
    expect(earlyExit).toBe(0);
    const early = JSON.parse(stdoutText()) as VulnerabilityVerificationReport;
    expect(early.verified).toBe(true);
    expect(early.complete).toBe(true);
    expect(early.stage).toBe("early_warning");

    stdout.mockClear();
    const notificationExit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", REPORT_72H, "--stage", "notification_72h"]),
      { cwd: directory },
    );
    expect(notificationExit).toBe(0);
    const notification = JSON.parse(stdoutText()) as VulnerabilityVerificationReport;
    expect(notification.verified).toBe(true);
    expect(notification.complete).toBe(true);
    expect(notification.stage).toBe("notification_72h");
  });

  it("prints escaped verification text with --text", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", REPORT_FINAL, "--stage", "final", "--text"]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Vulnerability verification");
    expect(text).toContain("Verified: true");
    expect(text).toContain("Complete: true");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("External filing: false");
    expect(text).toContain("[MET] CRA:early_warning");
    expect(text).toContain("CRA Art. 14(2)(c)");
  });

  it("exits 1 with verified true and complete false when customer evidence is missing", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "verify",
        artifact("report.missing-customer.json"),
        "--trust-store",
        TRUST_STORE,
        "--support-period",
        SUPPORT,
        "--report-pack",
        artifact("pack.final.missing-customer.json"),
        "--stage",
        "final",
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as VulnerabilityVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.reportPack.missingFields).toEqual(["3.7", "3.8"]);
    expect(report.reportPack.unknowns).toHaveLength(2);
  });

  it("flags an out-of-support report without rejecting it", async () => {
    const outSupport = join(directory, "support-out.json");
    await writeFile(outSupport, JSON.stringify(FIXTURE.outOfSupportPeriod, null, 2), "utf8");
    const exit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "verify",
        artifact("report.out-of-support.json"),
        "--trust-store",
        TRUST_STORE,
        "--support-period",
        outSupport,
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as VulnerabilityVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.supportFlagged).toBe(true);
    expect(report.support?.status).toBe("OUT_OF_SUPPORT");
    expect(report.warnings.join(" ")).toContain("outside the support period");
  });

  it("exits 1 for a tampered report and a tampered report pack", async () => {
    const tamperedExit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "verify",
        artifact("report.tampered.json"),
        "--trust-store",
        TRUST_STORE,
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(tamperedExit).toBe(1);
    const tampered = JSON.parse(stdoutText()) as VulnerabilityVerificationReport;
    expect(tampered.verified).toBe(false);
    expect(tampered.errors.join(" ")).toContain("signature.report");

    stdout.mockClear();
    const packExit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", artifact("pack.final.tampered.json"), "--stage", "final"]),
      { cwd: directory },
    );
    expect(packExit).toBe(1);
    const packReport = JSON.parse(stdoutText()) as VulnerabilityVerificationReport;
    expect(packReport.verified).toBe(false);
    expect(packReport.errors.join(" ")).toContain("signature.report_pack");
  });

  it("writes the verification report to --out", async () => {
    const out = join(directory, "report.json");
    const exit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", REPORT_FINAL, "--stage", "final", "--out", out]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(await readFile(out, "utf8")) as VulnerabilityVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
  });

  it("exits 2 for missing flags, malformed input and a pack claiming external filing", async () => {
    const missingTrust = await evidenceSubcommand.run(
      ["vulnerability", "verify", REPORT],
      { cwd: directory },
    );
    expect(missingTrust).toBe(2);
    expect(stderrText()).toContain("--trust-store");

    stderr.mockClear();
    const malformed = join(directory, "malformed.json");
    await writeFile(malformed, "{not json", "utf8");
    const malformedExit = await evidenceSubcommand.run(
      ["vulnerability", "verify", malformed, "--trust-store", TRUST_STORE],
      { cwd: directory },
    );
    expect(malformedExit).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");

    stderr.mockClear();
    const externalFilingExit = await evidenceSubcommand.run(
      verifyArgs(["--report-pack", artifact("pack.final.external-filing.json")]),
      { cwd: directory },
    );
    expect(externalFilingExit).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");

    stderr.mockClear();
    const wrongStageExit = await evidenceSubcommand.run(
      verifyArgs(["--stage", "initial"]),
      { cwd: directory },
    );
    expect(wrongStageExit).toBe(2);
    expect(stderrText()).toContain("not a CRA report stage");
  });
});

describe("dirgha evidence vulnerability deadlines", () => {
  it("prints computed CRA deadlines as JSON and escaped text", async () => {
    const exit = await evidenceSubcommand.run(
      ["vulnerability", "deadlines", REPORT, "--now", G12_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const deadlines = JSON.parse(stdoutText()) as IncidentDeadline[];
    expect(deadlines.map((deadline) => deadline.id)).toEqual([
      "CRA:early_warning",
      "CRA:notification_72h",
      "CRA:final",
    ]);
    expect(deadlines[0]).toMatchObject({
      dueAt: "2026-12-28T06:10:00Z",
      status: "MET",
    });
    expect(deadlines[2]).toMatchObject({
      dueAt: "2027-01-10T08:20:00Z",
      status: "PENDING",
      citation: "CRA Art. 14(2)(c)",
    });

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      ["vulnerability", "deadlines", REPORT, "--now", G12_FIXTURE_NOW, "--text"],
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    expect(stdoutText()).toContain("[MET] CRA:early_warning");
    expect(stdoutText()).toContain("CRA Art. 14(2)(c)");
  });

  it("exits 2 when the report is missing", async () => {
    const exit = await evidenceSubcommand.run(["vulnerability", "deadlines"], {
      cwd: directory,
    });
    expect(exit).toBe(2);
    expect(stderrText()).toContain("requires <report.json>");
  });
});

describe("dirgha evidence vulnerability report", () => {
  it("builds a complete DRAFT final pack as JSON and escaped text", async () => {
    const exit = await evidenceSubcommand.run(
      ["vulnerability", "report", REPORT, "--stage", "final", "--now", G12_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const pack = JSON.parse(stdoutText()) as CraReportPack;
    expect(pack.status).toBe("DRAFT");
    expect(pack.externalFiling).toBe(false);
    expect(pack.legal_conformance).toBe("NOT_ASSESSED");
    expect(pack.complete).toBe(true);
    expect(pack.missingFields).toEqual([]);
    expect(pack.draftText).toContain("DRAFT — NOT FILED — legal_conformance: NOT_ASSESSED");
    expect(pack.deadline?.dueAt).toBe("2027-01-10T08:20:00Z");

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "report",
        REPORT,
        "--stage",
        "early_warning",
        "--now",
        G12_FIXTURE_NOW,
        "--text",
      ],
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("CRA vulnerability report pack — Early warning (24h)");
    expect(text).toContain("External filing: false");
    expect(text).toContain("[2.1] Summary of the vulnerability");
  });

  it("blocks the final report when customer evidence is missing", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "report",
        artifact("report.missing-customer.json"),
        "--stage",
        "final",
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const pack = JSON.parse(stdoutText()) as CraReportPack;
    expect(pack.complete).toBe(false);
    expect(pack.missingFields).toEqual(["3.7", "3.8"]);
    expect(pack.draftText).toContain("Missing required fields: 3.7, 3.8");

    stdout.mockClear();
    const earlyExit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "report",
        artifact("report.missing-customer.json"),
        "--stage",
        "early_warning",
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(earlyExit).toBe(0);
    const early = JSON.parse(stdoutText()) as CraReportPack;
    expect(early.complete).toBe(true);
  });

  it("exits 2 when --stage is missing or is an incident stage", async () => {
    const missing = await evidenceSubcommand.run(
      ["vulnerability", "report", REPORT],
      { cwd: directory },
    );
    expect(missing).toBe(2);
    expect(stderrText()).toContain("--stage early_warning|notification_72h|final");

    stderr.mockClear();
    const wrong = await evidenceSubcommand.run(
      ["vulnerability", "report", REPORT, "--stage", "initial"],
      { cwd: directory },
    );
    expect(wrong).toBe(2);
    expect(stderrText()).toContain("not a CRA report stage");
  });
});

describe("dirgha evidence vulnerability advisory", () => {
  it("builds a DRAFT affected advisory as JSON and escaped text", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "advisory",
        REPORT,
        "--advisory-id",
        "ADV-CLI-001",
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const advisory = JSON.parse(stdoutText()) as SecurityAdvisory;
    expect(advisory.advisoryId).toBe("ADV-CLI-001");
    expect(advisory.status).toBe("AFFECTED");
    expect(advisory.publicationState).toBe("DRAFT");
    expect(advisory.publishedAt).toBeNull();
    expect(advisory.affectedVersions).toEqual([">=2.0.0 <2.2.9"]);
    expect(advisory.fixedVersion).toBe("2.2.9");
    expect(advisory.workaround).toContain("Disable the workspace policy auto-load flag");
    expect(advisory.severity).toBe("HIGH");
    expect(advisory.advisoryHtml).toContain("<!doctype html>");
    expect(advisory.advisoryHtml).toContain("&gt;=2.0.0 &lt;2.2.9");

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      ["vulnerability", "advisory", REPORT, "--now", G12_FIXTURE_NOW, "--text"],
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    expect(stdoutText()).toContain("SECURITY ADVISORY — AFFECTED — DRAFT");
    expect(stdoutText()).toContain("Fixed version: 2.2.9");
  });

  it("records a published advisory and a justified not-affected statement", async () => {
    const publishedExit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "advisory",
        REPORT,
        "--publication-state",
        "PUBLISHED",
        "--published-at",
        "2026-12-27T09:45:00Z",
        "--now",
        "2026-12-27T09:40:00Z",
      ],
      { cwd: directory },
    );
    expect(publishedExit).toBe(0);
    const published = JSON.parse(stdoutText()) as SecurityAdvisory;
    expect(published.publicationState).toBe("PUBLISHED");
    expect(published.publishedAt).toBe("2026-12-27T09:45:00Z");

    stdout.mockClear();
    const notAffectedExit = await evidenceSubcommand.run(
      [
        "vulnerability",
        "advisory",
        REPORT,
        "--not-affected-statement",
        "The vulnerable code path is not reachable in this build.",
        "--not-affected-evidence",
        "ev-scan,ev-test-report",
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(notAffectedExit).toBe(0);
    const notAffected = JSON.parse(stdoutText()) as SecurityAdvisory;
    expect(notAffected.status).toBe("NOT_AFFECTED");
    expect(notAffected.notAffected).toEqual({
      statement: "The vulnerable code path is not reachable in this build.",
      evidenceRefs: ["ev-scan", "ev-test-report"],
    });
  });

  it("exits 2 for an unjustified not-affected statement or a published advisory without a time", async () => {
    const noEvidence = await evidenceSubcommand.run(
      [
        "vulnerability",
        "advisory",
        REPORT,
        "--not-affected-statement",
        "Not affected.",
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(noEvidence).toBe(2);
    expect(stderrText()).toContain("must be supplied together");

    stderr.mockClear();
    const unresolved = await evidenceSubcommand.run(
      [
        "vulnerability",
        "advisory",
        REPORT,
        "--not-affected-statement",
        "Not affected.",
        "--not-affected-evidence",
        "ev-missing",
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(unresolved).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");

    stderr.mockClear();
    const noPublishedAt = await evidenceSubcommand.run(
      [
        "vulnerability",
        "advisory",
        REPORT,
        "--publication-state",
        "PUBLISHED",
        "--now",
        G12_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(noPublishedAt).toBe(2);
    expect(stderrText()).toContain("publishedAt is required");
  });
});

describe("dirgha evidence vulnerability support", () => {
  it("evaluates the support-period boundary as JSON and text", async () => {
    const inSupport = await evidenceSubcommand.run(
      ["vulnerability", "support", SUPPORT, "--at", "2026-12-27T06:10:00Z"],
      { cwd: directory },
    );
    expect(inSupport).toBe(0);
    const evaluation = JSON.parse(stdoutText()) as SupportPeriodEvaluation;
    expect(evaluation.status).toBe("IN_SUPPORT");
    expect(evaluation.flagged).toBe(false);
    expect(evaluation.meetsFiveYearBaseline).toBe(true);
    expect(evaluation.warnings).toEqual([]);

    stdout.mockClear();
    const outOfSupport = await evidenceSubcommand.run(
      ["vulnerability", "support", SUPPORT, "--at", "2031-01-02T00:00:00Z", "--text"],
      { cwd: directory },
    );
    expect(outOfSupport).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Status: OUT_OF_SUPPORT (flagged: true)");
    expect(text).toContain("outside the support period");
  });

  it("exits 2 when the support period is missing", async () => {
    const exit = await evidenceSubcommand.run(["vulnerability", "support"], {
      cwd: directory,
    });
    expect(exit).toBe(2);
    expect(stderrText()).toContain("requires <support-period.json>");
  });
});

describe("dirgha evidence vulnerability intake", () => {
  it("builds an unsigned intake record with a support snapshot", async () => {
    const input = join(directory, "input.json");
    const { signature: _signature, support: _support, ...reportFields } = FIXTURE.report;
    await writeFile(
      input,
      JSON.stringify({ ...reportFields, supportPeriod: FIXTURE.supportPeriod }, null, 2),
      "utf8",
    );
    const out = join(directory, "report.json");
    const exit = await evidenceSubcommand.run(
      ["vulnerability", "intake", input, "--out", out],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(await readFile(out, "utf8")) as VulnerabilityReport;
    expect(report.schema).toBe("evidence.vulnerability-report/1");
    expect(report.reportId).toBe(FIXTURE.report.reportId);
    expect(report.signature).toBeNull();
    expect(report.support).toEqual({
      supportPeriodId: "SUP-2026-001",
      supportEnd: "2031-01-01T00:00:00Z",
      status: "IN_SUPPORT",
      flagged: false,
    });

    const outOfSupportInput = join(directory, "input-out.json");
    await writeFile(
      outOfSupportInput,
      JSON.stringify(
        { ...reportFields, supportPeriod: FIXTURE.outOfSupportPeriod },
        null,
        2,
      ),
      "utf8",
    );
    stdout.mockClear();
    const outOfSupportExit = await evidenceSubcommand.run(
      ["vulnerability", "intake", outOfSupportInput, "--text"],
      { cwd: directory },
    );
    expect(outOfSupportExit).toBe(0);
    expect(stdoutText()).toContain("Support status: OUT_OF_SUPPORT (flagged: true)");
  });

  it("exits 2 when the input is missing", async () => {
    const exit = await evidenceSubcommand.run(["vulnerability", "intake"], {
      cwd: directory,
    });
    expect(exit).toBe(2);
    expect(stderrText()).toContain("requires <input.json>");
  });
});
