/**
 * Offline CLI tests for Trace-Safety G13: `dirgha evidence ai-incident
 * verify|deadlines|draft|role` and `dirgha evidence ai-log adapt|export|verify`.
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
  G13_FIXTURE_NOW,
  G13_KEY_IDS,
  buildG13FixturePackage,
} from "../../../evidence/__tests__/support/g13-fixtures.js";
import {
  aiLogExportDigest,
  aiLogRecordDigest,
  type AiIncidentDraft,
  type AiIncidentVerificationReport,
  type AiLogExport,
  type AiLogRecord,
  type AiLogVerificationReport,
  type AiRoleClassification,
  type IncidentDeadline,
} from "../../../evidence/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..", "evidence", "fixtures", "trace-safety-g13");
const INCIDENT = join(ROOT, "incident.json");
const TRUST_STORE = join(ROOT, "trust-store.json");
const LOG_EXPORT = join(ROOT, "log-export.json");
const LOG_EXPORT_UNKNOWN = join(ROOT, "log-export.unknown.json");
const DRAFT = join(ROOT, "draft.json");
const G4_CASE = join(ROOT, "g4-case.json");
const G4_TIMELINE = join(ROOT, "g4-timeline.jsonl");
const ROLE_PROVIDER = join(ROOT, "role.provider.json");
const ROLE_DEPLOYER = join(ROOT, "role.deployer.json");
const ARTIFACTS = join(ROOT, "artifacts");
const SOURCES = join(ROOT, "sources");
const FIXTURE = buildG13FixturePackage();

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-g13-cli-"));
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
    "ai-incident",
    "verify",
    INCIDENT,
    "--trust-store",
    TRUST_STORE,
    "--now",
    G13_FIXTURE_NOW,
    ...extra,
  ];
}

async function writePrivateKey(name: keyof typeof FIXTURE.keys): Promise<string> {
  const path = join(directory, `${name}.pem`);
  const pem = FIXTURE.keys[name].export({ type: "pkcs8", format: "pem" }).toString();
  await writeFile(path, pem, "utf8");
  return path;
}

describe("dirgha evidence ai-incident verify", () => {
  it("verifies and completes the committed fixture with case, log export and draft", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs([
        "--log-export",
        LOG_EXPORT,
        "--case",
        G4_CASE,
        "--timeline",
        G4_TIMELINE,
        "--draft",
        DRAFT,
      ]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as AiIncidentVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.externalFiling).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.role).toMatchObject({ role: "PROVIDER", highRisk: true });
    expect(report.severity).toBe("SERIOUS_INCIDENT");
    expect(report.missingFields).toEqual([]);
    expect(report.deadlines.find((deadline) => deadline.regime === "AI_ACT")).toMatchObject({
      id: "AI_ACT:serious_incident_notification",
      dueAt: "2027-01-11T06:10:00Z",
      status: "MET",
    });
    expect(report.logExport).toMatchObject({
      verified: true,
      complete: true,
      recordCount: 5,
      reissuedLogicalIds: ["evt-0001"],
    });
    expect(report.draft).toMatchObject({ status: "DRAFT", complete: true });
    expect(report.caseLink).toMatchObject({ incidentId: "INC-2026-12-27-001", verified: true });
    expect(stderrText()).toBe("");
  });

  it("prints escaped verification text with --text", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(["--log-export", LOG_EXPORT, "--draft", DRAFT, "--text"]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("AI incident verification");
    expect(text).toContain("Verified: true");
    expect(text).toContain("Complete: true");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("External filing: false");
    expect(text).toContain("Role: PROVIDER");
    expect(text).toContain("[MET] AI_ACT:serious_incident_notification");
  });

  it("exits 1 with verified true and complete false for an unknown-fields incident", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "ai-incident",
        "verify",
        artifact("incident.unknowns.json"),
        "--trust-store",
        TRUST_STORE,
        "--log-export",
        LOG_EXPORT_UNKNOWN,
        "--now",
        G13_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as AiIncidentVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.missingFields).toEqual([
      "affectedPersons.count",
      "affectedPersons.description",
      "correctiveMeasures",
      "authorityCase.reference",
    ]);
    expect(report.unknowns).toHaveLength(4);
    expect(report.logExport).toMatchObject({
      verified: true,
      complete: false,
      missingFields: ["records[1].actor.identity"],
    });
  });

  it("exits 1 for tampered, unsigned, expired-key and bad-order incidents", async () => {
    for (const name of [
      "incident.tampered.json",
      "incident.unsigned.json",
      "incident.expired-key.json",
      "incident.bad-order.json",
    ]) {
      stdout.mockClear();
      const exit = await evidenceSubcommand.run(
        [
          "ai-incident",
          "verify",
          artifact(name),
          "--trust-store",
          TRUST_STORE,
          "--now",
          G13_FIXTURE_NOW,
        ],
        { cwd: directory },
      );
      expect(exit).toBe(1);
      const report = JSON.parse(stdoutText()) as AiIncidentVerificationReport;
      expect(report.verified).toBe(false);
    }
  });

  it("exits 2 for external-filing drafts, timeline without case and missing trust store", async () => {
    const externalFiling = await evidenceSubcommand.run(
      verifyArgs(["--draft", artifact("draft.external-filing.json")]),
      { cwd: directory },
    );
    expect(externalFiling).toBe(2);

    const timelineOnly = await evidenceSubcommand.run(
      verifyArgs(["--timeline", G4_TIMELINE]),
      { cwd: directory },
    );
    expect(timelineOnly).toBe(2);

    const noTrustStore = await evidenceSubcommand.run(
      ["ai-incident", "verify", INCIDENT, "--now", G13_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(noTrustStore).toBe(2);
  });
});

describe("dirgha evidence ai-incident deadlines", () => {
  it("computes the Art. 73 deadline as JSON and escaped text", async () => {
    const exit = await evidenceSubcommand.run(
      ["ai-incident", "deadlines", INCIDENT, "--now", G13_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const deadlines = JSON.parse(stdoutText()) as IncidentDeadline[];
    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]).toMatchObject({
      id: "AI_ACT:serious_incident_notification",
      dueAt: "2027-01-11T06:10:00Z",
      status: "MET",
    });

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      ["ai-incident", "deadlines", INCIDENT, "--now", G13_FIXTURE_NOW, "--text"],
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    expect(stdoutText()).toContain("[MET] AI_ACT:serious_incident_notification");
    expect(stdoutText()).toContain("AI Act Art. 73(2)");
  });

  it("computes 2-day and 10-day deadlines for the widespread and death fixtures", async () => {
    const widespreadExit = await evidenceSubcommand.run(
      ["ai-incident", "deadlines", artifact("incident.widespread.json"), "--now", G13_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(widespreadExit).toBe(0);
    const widespread = JSON.parse(stdoutText()) as IncidentDeadline[];
    expect(widespread[0]).toMatchObject({
      dueAt: "2026-12-29T06:10:00Z",
      citation: "AI Act Art. 73(3)",
    });

    stdout.mockClear();
    const deathExit = await evidenceSubcommand.run(
      ["ai-incident", "deadlines", artifact("incident.death.json"), "--now", G13_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(deathExit).toBe(0);
    const death = JSON.parse(stdoutText()) as IncidentDeadline[];
    expect(death[0]).toMatchObject({
      dueAt: "2027-01-06T06:10:00Z",
      citation: "AI Act Art. 73(4)",
    });
  });
});

describe("dirgha evidence ai-incident draft and role", () => {
  it("builds an unsigned draft and a signed draft with --key/--key-id", async () => {
    const exit = await evidenceSubcommand.run(
      ["ai-incident", "draft", INCIDENT, "--now", G13_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const draft = JSON.parse(stdoutText()) as AiIncidentDraft;
    expect(draft.status).toBe("DRAFT");
    expect(draft.externalFiling).toBe(false);
    expect(draft.legal_conformance).toBe("NOT_ASSESSED");
    expect(draft.complete).toBe(true);
    expect(draft.signature).toBeNull();

    const keyPath = await writePrivateKey("draft");
    stdout.mockClear();
    const signedExit = await evidenceSubcommand.run(
      [
        "ai-incident",
        "draft",
        INCIDENT,
        "--now",
        G13_FIXTURE_NOW,
        "--key",
        keyPath,
        "--key-id",
        G13_KEY_IDS.draft,
      ],
      { cwd: directory },
    );
    expect(signedExit).toBe(0);
    const signed = JSON.parse(stdoutText()) as AiIncidentDraft;
    expect(signed.signature?.kid).toBe(G13_KEY_IDS.draft);
    expect(signed.draftText).toBe(draft.draftText);

    const missingKeyId = await evidenceSubcommand.run(
      ["ai-incident", "draft", INCIDENT, "--key", keyPath],
      { cwd: directory },
    );
    expect(missingKeyId).toBe(2);

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      ["ai-incident", "draft", INCIDENT, "--now", G13_FIXTURE_NOW, "--text"],
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    expect(stdoutText()).toContain("DRAFT — NOT FILED — legal_conformance: NOT_ASSESSED");
  });

  it("validates and prints role classifications per intended purpose", async () => {
    const providerExit = await evidenceSubcommand.run(
      ["ai-incident", "role", ROLE_PROVIDER],
      { cwd: directory },
    );
    expect(providerExit).toBe(0);
    const provider = JSON.parse(stdoutText()) as AiRoleClassification;
    expect(provider.role).toBe("PROVIDER");
    expect(provider.intendedPurpose).toContain("placed on the market");

    stdout.mockClear();
    const deployerExit = await evidenceSubcommand.run(
      ["ai-incident", "role", ROLE_DEPLOYER, "--text"],
      { cwd: directory },
    );
    expect(deployerExit).toBe(0);
    expect(stdoutText()).toContain("Role: DEPLOYER");
    expect(stdoutText()).toContain("Intended purpose:");

    const invalidPath = join(directory, "invalid-role.json");
    await writeFile(
      invalidPath,
      JSON.stringify({ ...FIXTURE.providerRole, role: "AGENT" }),
      "utf8",
    );
    const invalidExit = await evidenceSubcommand.run(
      ["ai-incident", "role", invalidPath],
      { cwd: directory },
    );
    expect(invalidExit).toBe(2);
  });
});

describe("dirgha evidence ai-log adapt and export", () => {
  it("adapts a Savvy receipt with incident binding and controlled retention", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "ai-log",
        "adapt",
        join(SOURCES, "savvy-original.json"),
        "--source",
        "savvy.signed-v1",
        "--logical-id",
        "evt-0001",
        "--retention",
        "ART_19_PROVIDER",
        "--incident",
        INCIDENT,
        "--now",
        G13_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const record = JSON.parse(stdoutText()) as AiLogRecord;
    expect(record.recordId).toBe("evt-0001");
    expect(record.kind).toBe("action.outcome");
    expect(record.source.format).toBe("savvy.signed-v1");
    expect(record.source.nativeVerification).toBe("NOT_PERFORMED");
    expect(record.retention.policy).toBe("ART_19_PROVIDER");
    expect(record.retention.minimumMonths).toBe(6);
    expect(record.retention.retainUntil).toBe("2027-06-27T06:05:00Z");
    expect(record.missingFields).toEqual([]);
    expect(record.model?.version).toBe("1.0.0");
    expect(record.policy?.version).toBe("2.3.0");
    expect(record.release?.releaseDigest).toBe(FIXTURE.incident.release.releaseDigest);
  });

  it("refuses retention shorter than six months for high-risk logs", async () => {
    const optionsPath = join(directory, "short-retention.json");
    await writeFile(
      optionsPath,
      JSON.stringify({ retention: { minimumMonths: 3 } }),
      "utf8",
    );
    const exit = await evidenceSubcommand.run(
      [
        "ai-log",
        "adapt",
        join(SOURCES, "model-version.json"),
        "--source",
        "model-version-record",
        "--logical-id",
        "model-version-1",
        "--retention",
        "ART_19_PROVIDER",
        "--options",
        optionsPath,
        "--incident",
        INCIDENT,
        "--now",
        G13_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(2);
    expect(stderrText()).toContain("at least 6");
  });

  it("reissues a log record preserving the prior revision link", async () => {
    const originalPath = join(directory, "original.json");
    const originalExit = await evidenceSubcommand.run(
      [
        "ai-log",
        "adapt",
        join(SOURCES, "savvy-original.json"),
        "--source",
        "savvy.signed-v1",
        "--logical-id",
        "evt-0001",
        "--retention",
        "ART_19_PROVIDER",
        "--incident",
        INCIDENT,
        "--now",
        G13_FIXTURE_NOW,
        "--out",
        originalPath,
      ],
      { cwd: directory },
    );
    expect(originalExit).toBe(0);
    const original = JSON.parse(await readFile(originalPath, "utf8")) as AiLogRecord;

    stdout.mockClear();
    const reissuedExit = await evidenceSubcommand.run(
      [
        "ai-log",
        "adapt",
        join(SOURCES, "savvy-reissued.json"),
        "--source",
        "savvy.signed-v1",
        "--retention",
        "ART_19_PROVIDER",
        "--incident",
        INCIDENT,
        "--supersedes",
        originalPath,
        "--reissue-reason",
        "Source log reissued after correcting the recorded outcome",
        "--now",
        G13_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(reissuedExit).toBe(0);
    const reissued = JSON.parse(stdoutText()) as AiLogRecord;
    expect(reissued.logicalId).toBe("evt-0001");
    expect(reissued.revision).toBe(2);
    expect(reissued.recordId).toBe("evt-0001:r2");
    expect(reissued.supersedes).toBe(aiLogRecordDigest(original));
    expect(reissued.action?.outcome).toBe("completed_after_review");
  });

  it("exports and verifies a signed log export built from adapted records", async () => {
    const recordsPath = join(directory, "records.jsonl");
    await writeFile(
      recordsPath,
      `${FIXTURE.logExport.records.map((record) => JSON.stringify(record)).join("\n")}\n`,
      "utf8",
    );
    const keyPath = await writePrivateKey("logExport");
    const exportPath = join(directory, "export.json");
    const exportExit = await evidenceSubcommand.run(
      [
        "ai-log",
        "export",
        recordsPath,
        "--export-id",
        "cli-export-001",
        "--incident",
        INCIDENT,
        "--key",
        keyPath,
        "--key-id",
        G13_KEY_IDS.logExport,
        "--now",
        G13_FIXTURE_NOW,
        "--out",
        exportPath,
      ],
      { cwd: directory },
    );
    expect(exportExit).toBe(0);
    const exported = JSON.parse(await readFile(exportPath, "utf8")) as AiLogExport;
    expect(exported.exportId).toBe("cli-export-001");
    expect(exported.complete).toBe(true);
    expect(exported.records).toHaveLength(5);
    expect(exported.signature?.kid).toBe(G13_KEY_IDS.logExport);
    expect(aiLogExportDigest(exported)).toMatch(/^sha256:[a-f0-9]{64}$/);

    const verifyExit = await evidenceSubcommand.run(
      [
        "ai-log",
        "verify",
        exportPath,
        "--trust-store",
        TRUST_STORE,
        "--incident",
        INCIDENT,
        "--now",
        G13_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(verifyExit).toBe(0);
    const report = JSON.parse(stdoutText()) as AiLogVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.reissuedLogicalIds).toEqual(["evt-0001"]);
  });
});

describe("dirgha evidence ai-log verify", () => {
  it("verifies the committed log export and prints escaped text", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "ai-log",
        "verify",
        LOG_EXPORT,
        "--trust-store",
        TRUST_STORE,
        "--incident",
        INCIDENT,
        "--now",
        G13_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as AiLogVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.recordCount).toBe(5);
    expect(report.reissuedLogicalIds).toEqual(["evt-0001"]);
    expect(report.retention).toMatchObject({
      policy: "ART_19_PROVIDER",
      minimumMonths: 6,
      legalHold: false,
    });

    stdout.mockClear();
    const textExit = await evidenceSubcommand.run(
      [
        "ai-log",
        "verify",
        LOG_EXPORT,
        "--trust-store",
        TRUST_STORE,
        "--now",
        G13_FIXTURE_NOW,
        "--text",
      ],
      { cwd: directory },
    );
    expect(textExit).toBe(0);
    expect(stdoutText()).toContain("AI log export verification");
    expect(stdoutText()).toContain("Reissued logical ids: evt-0001");
    expect(stdoutText()).toContain("Legal conformance: NOT_ASSESSED");
  });

  it("exits 1 for incomplete, tampered, short-retention and dropped-reissue exports", async () => {
    const unknownExit = await evidenceSubcommand.run(
      [
        "ai-log",
        "verify",
        LOG_EXPORT_UNKNOWN,
        "--trust-store",
        TRUST_STORE,
        "--now",
        G13_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(unknownExit).toBe(1);
    const unknownReport = JSON.parse(stdoutText()) as AiLogVerificationReport;
    expect(unknownReport.verified).toBe(true);
    expect(unknownReport.complete).toBe(false);
    expect(unknownReport.missingFields).toEqual(["records[1].actor.identity"]);

    for (const [name, checkId] of [
      ["log-export.tampered.json", "logs.source_digest"],
      ["log-export.short-retention.json", "logs.retention"],
      ["log-export.reissue-dropped.json", "logs.reissue_persistence"],
      ["log-export.reissue-tampered.json", "logs.reissue_persistence"],
      ["log-export.unsigned.json", "signature.export"],
    ] as const) {
      stdout.mockClear();
      const exit = await evidenceSubcommand.run(
        [
          "ai-log",
          "verify",
          artifact(name),
          "--trust-store",
          TRUST_STORE,
          "--now",
          G13_FIXTURE_NOW,
        ],
        { cwd: directory },
      );
      expect(exit).toBe(1);
      const report = JSON.parse(stdoutText()) as AiLogVerificationReport;
      expect(report.verified).toBe(false);
      expect(report.checks.find((check) => check.id === checkId)?.result).toBe("FAIL");
    }
  });

  it("exits 2 when the trust store is missing", async () => {
    const exit = await evidenceSubcommand.run(
      ["ai-log", "verify", LOG_EXPORT, "--now", G13_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(exit).toBe(2);
  });
});
