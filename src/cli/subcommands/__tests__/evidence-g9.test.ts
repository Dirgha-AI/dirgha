/**
 * Offline CLI tests for Trace-Safety G9: `dirgha evidence ai
 * verify|classify|applicability`.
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
  G9_ANNEX_III_IN_FORCE_NOW,
  G9_FIXTURE_NOW,
} from "../../../evidence/__tests__/support/g9-fixtures.js";
import {
  AI_ACT_APPLICABILITY_DATES,
  AI_PROFILE_OBLIGATIONS,
  ANNEX_III_OBLIGATIONS,
  GPAI_OBLIGATIONS,
  TRANSPARENCY_OBLIGATIONS,
  type AiActApplicability,
  type AiGovernanceVerificationReport,
  type AiSystemClassification,
} from "../../../evidence/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..", "evidence", "fixtures", "trace-safety-g9");
const TRUST_STORE = join(ROOT, "trust-store.json");
const PACK_GPAI = join(ROOT, "pack.gpai-only.json");
const PACK_HIRING = join(ROOT, "pack.annex-iii-hiring.json");
const PACK_EXEMPT = join(ROOT, "pack.annex-iii-exempt.json");
const PACK_TRANSPARENCY = join(ROOT, "pack.transparency-only.json");
const PACK_SUPERSEDED = join(ROOT, "pack.gpai-only-superseded.json");
const PACK_V2 = join(ROOT, "pack.gpai-only-v2.json");
const PACK_MISSING = join(ROOT, "pack.missing-fields.json");
const PACK_TAMPERED = join(ROOT, "pack.tampered.json");
const PACK_CROSS_GPAI = join(ROOT, "pack.cross-inheritance-gpai.json");
const PACK_CROSS_HIRING = join(ROOT, "pack.cross-inheritance-hiring.json");
const PACK_DEPLOYMENT_REUSE = join(ROOT, "pack.deployment-reuse.json");
const PACK_OVERSIGHT_MISMATCH = join(ROOT, "pack.oversight-mismatch.json");
const PACK_OVERSIGHT_SIDE_EFFECT = join(ROOT, "pack.oversight-side-effect.json");
const PACK_UNKNOWNS = join(ROOT, "pack.unknowns.json");
const PACK_EXPIRED = join(ROOT, "pack.expired-key.json");
const PACK_UNSIGNED = join(ROOT, "pack.unsigned.json");
const CLASSIFY_GPAI = join(ROOT, "classification-gpai-only.json");
const CLASSIFY_HIRING = join(ROOT, "classification-annex-iii-hiring.json");
const CLASSIFY_SECTOR_ONLY = join(ROOT, "classification-sector-only.json");

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-g9-cli-"));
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

function verifyArgs(pack: string, extra: string[] = []): string[] {
  return ["ai", "verify", pack, "--trust-store", TRUST_STORE, "--now", G9_FIXTURE_NOW, ...extra];
}

describe("dirgha evidence ai verify", () => {
  it("verifies and completes the committed GPAI-only pack", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_GPAI), { cwd: directory });
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.schema).toBe("evidence.ai-governance-verification/1");
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.deployment).toEqual({
      deploymentId: "dep-gpai-assistant-001",
      profile: "gpai-only",
    });
    expect(report.classification.decision).toBe("GPAI_ONLY");
    expect(report.classification.obligations).toEqual([...AI_PROFILE_OBLIGATIONS["gpai-only"]]);
    expect(report.classification.inForce).toEqual([...AI_PROFILE_OBLIGATIONS["gpai-only"]]);
    expect(report.oversight.operatorName).toBe("Anna Operator");
    expect(report.oversight.verifiedEvents).toBe(1);
    expect(report.missingFields).toEqual([]);
    expect(stderrText()).toBe("");
  });

  it("verifies and completes the committed Annex III hiring pack", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_HIRING), { cwd: directory });
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.classification.decision).toBe("HIGH_RISK_ANNEX_III");
    expect(report.classification.applicabilityDate).toBe("2027-12-02");
    expect(report.classification.obligations).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(report.classification.notYetInForce).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(report.warnings.some((warning) => warning.startsWith("applicability.in_force"))).toBe(
      true,
    );
    expect(report.oversight.operatorName).toBe("Ben Reviewer");
  });

  it("reports Annex III obligations in force from 2 December 2027", async () => {
    const exit = await evidenceSubcommand.run(
      ["ai", "verify", PACK_HIRING, "--trust-store", TRUST_STORE, "--now", G9_ANNEX_III_IN_FORCE_NOW],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.classification.inForce).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(report.classification.notYetInForce).toEqual([]);
    expect(report.warnings.some((warning) => warning.startsWith("applicability.in_force"))).toBe(
      false,
    );
  });

  it("verifies the Art. 6(3) exempt and transparency-only packs", async () => {
    const exemptExit = await evidenceSubcommand.run(verifyArgs(PACK_EXEMPT), { cwd: directory });
    expect(exemptExit).toBe(0);
    const exempt = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(exempt.verified).toBe(true);
    expect(exempt.complete).toBe(true);
    expect(exempt.classification.decision).toBe("NOT_HIGH_RISK");
    expect(exempt.classification.applicabilityDate).toBe("2026-08-02");

    stdout.mockClear();
    const transparencyExit = await evidenceSubcommand.run(verifyArgs(PACK_TRANSPARENCY), {
      cwd: directory,
    });
    expect(transparencyExit).toBe(0);
    const transparency = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(transparency.verified).toBe(true);
    expect(transparency.complete).toBe(true);
    expect(transparency.classification.inForce).toEqual([...TRANSPARENCY_OBLIGATIONS]);
  });

  it("reports missing required fields as incomplete with exit 1", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_MISSING), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.missingFields).toEqual(
      expect.arrayContaining(["aiSystem.instructionsForUse", "aiSystem.testRefs.bias"]),
    );
  });

  it("reports explicit unknowns as incomplete with exit 1", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_UNKNOWNS), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.unknowns).toHaveLength(1);
  });

  it("fails a tampered pack with exit 1", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_TAMPERED), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.errors.join("\n")).toMatch(/signature\.ai_system/);
  });

  it("fails an unsigned pack with exit 1", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_UNSIGNED), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toMatch(/signature\.ai_system/);
  });

  it("fails an expired-key pack with exit 1", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_EXPIRED), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toMatch(/trust\.key\.ai_system/);
  });

  it("fails cross-inherited obligations in both directions", async () => {
    const gpaiExit = await evidenceSubcommand.run(verifyArgs(PACK_CROSS_GPAI), { cwd: directory });
    expect(gpaiExit).toBe(1);
    const gpaiReport = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(gpaiReport.verified).toBe(false);
    expect(gpaiReport.errors.join("\n")).toMatch(/classification\.cross_inheritance/);

    stdout.mockClear();
    const hiringExit = await evidenceSubcommand.run(verifyArgs(PACK_CROSS_HIRING), {
      cwd: directory,
    });
    expect(hiringExit).toBe(1);
    const hiringReport = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(hiringReport.verified).toBe(false);
    expect(hiringReport.errors.join("\n")).toMatch(/classification\.cross_inheritance/);
  });

  it("fails a record reused for another deployment", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_DEPLOYMENT_REUSE), {
      cwd: directory,
    });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(false);
    expect(report.errors.join("\n")).toMatch(/deployment\.binding/);
  });

  it("breaks prior evidence authorization when a model change supersedes the record", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_SUPERSEDED), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.changeBinding.authorizationBroken).toBe(true);
    expect(report.errors.join("\n")).toMatch(/change\.authorization/);
  });

  it("verifies the new record bound to its change record", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_V2), { cwd: directory });
    expect(exit).toBe(0);
    const report = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.changeBinding.authorizationBroken).toBe(false);
    expect(report.changeBinding.supersedes).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(report.changeBinding.changes).toBe(1);
  });

  it("fails oversight operator mismatch and side-effect violations", async () => {
    const mismatchExit = await evidenceSubcommand.run(verifyArgs(PACK_OVERSIGHT_MISMATCH), {
      cwd: directory,
    });
    expect(mismatchExit).toBe(1);
    const mismatch = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(mismatch.verified).toBe(false);
    expect(mismatch.errors.join("\n")).toMatch(/oversight\.operator/);

    stdout.mockClear();
    const sideEffectExit = await evidenceSubcommand.run(verifyArgs(PACK_OVERSIGHT_SIDE_EFFECT), {
      cwd: directory,
    });
    expect(sideEffectExit).toBe(1);
    const sideEffect = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(sideEffect.verified).toBe(false);
    expect(sideEffect.errors.join("\n")).toMatch(/oversight\.interruption/);
  });

  it("honors --key-validity-at-signing for historical key validity", async () => {
    const late = "2028-06-01T00:00:00Z";
    const withoutFlag = await evidenceSubcommand.run(
      ["ai", "verify", PACK_GPAI, "--trust-store", TRUST_STORE, "--now", late],
      { cwd: directory },
    );
    expect(withoutFlag).toBe(1);
    const failed = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(failed.verified).toBe(false);
    expect(failed.errors.join("\n")).toMatch(/trust\.key\.ai_system/);

    stdout.mockClear();
    const withFlag = await evidenceSubcommand.run(
      [
        "ai",
        "verify",
        PACK_GPAI,
        "--trust-store",
        TRUST_STORE,
        "--now",
        late,
        "--key-validity-at-signing",
      ],
      { cwd: directory },
    );
    expect(withFlag).toBe(0);
    const historical = JSON.parse(stdoutText()) as AiGovernanceVerificationReport;
    expect(historical.verified).toBe(true);
    expect(historical.complete).toBe(true);
    expect(historical.errors).toEqual([]);
    expect(
      historical.checks.some(
        (check) => check.id === "trust.key.ai_system" && check.detail.includes("valid at signing time"),
      ),
    ).toBe(true);
  });

  it("prints escaped verification text with --text", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_GPAI, ["--text"]), {
      cwd: directory,
    });
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("AI governance pack verification");
    expect(text).toContain("Verified: true");
    expect(text).toContain("Complete: true");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("trustedTime: false");
    expect(text).toContain("Anna Operator");
  });

  it("writes the report to --out", async () => {
    const out = join(directory, "report.json");
    const exit = await evidenceSubcommand.run(verifyArgs(PACK_GPAI, ["--out", out]), {
      cwd: directory,
    });
    expect(exit).toBe(0);
    expect(stdoutText()).toBe("");
    const report = JSON.parse(await readFile(out, "utf8")) as AiGovernanceVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
  });

  it("exits 2 for missing arguments and malformed input", async () => {
    const missingTrust = await evidenceSubcommand.run(["ai", "verify", PACK_GPAI], {
      cwd: directory,
    });
    expect(missingTrust).toBe(2);
    expect(stderrText()).toMatch(/--trust-store/);

    stderr.mockClear();
    const missingPack = await evidenceSubcommand.run(
      ["ai", "verify", "--trust-store", TRUST_STORE],
      { cwd: directory },
    );
    expect(missingPack).toBe(2);
    expect(stderrText()).toMatch(/requires <pack\.json>/);

    stderr.mockClear();
    const malformed = join(directory, "malformed.json");
    await writeFile(malformed, "{not json", "utf8");
    const malformedExit = await evidenceSubcommand.run(verifyArgs(malformed), { cwd: directory });
    expect(malformedExit).toBe(2);
    expect(stderrText()).toMatch(/EVIDENCE_INPUT_INVALID/);

    stderr.mockClear();
    const wrongSchema = join(directory, "wrong-schema.json");
    await writeFile(wrongSchema, JSON.stringify({ schema: "wrong/1" }), "utf8");
    const wrongSchemaExit = await evidenceSubcommand.run(verifyArgs(wrongSchema), {
      cwd: directory,
    });
    expect(wrongSchemaExit).toBe(2);
    expect(stderrText()).toMatch(/EVIDENCE_INPUT_INVALID/);
  });
});

describe("dirgha evidence ai classify", () => {
  it("classifies the GPAI-only deployment input", async () => {
    const exit = await evidenceSubcommand.run(["ai", "classify", CLASSIFY_GPAI], {
      cwd: directory,
    });
    expect(exit).toBe(0);
    const classification = JSON.parse(stdoutText()) as AiSystemClassification;
    expect(classification.decision).toBe("GPAI_ONLY");
    expect(classification.profile).toBe("gpai-only");
    expect(classification.deploymentId).toBe("dep-gpai-assistant-001");
    expect(classification.basis).toBe("deployment");
    expect(classification.applicabilityDate).toBe(AI_ACT_APPLICABILITY_DATES.GPAI);
    expect(classification.obligations).toEqual([...AI_PROFILE_OBLIGATIONS["gpai-only"]]);
    expect(classification.obligations).toEqual(
      expect.arrayContaining([...GPAI_OBLIGATIONS, ...TRANSPARENCY_OBLIGATIONS]),
    );
  });

  it("classifies the Annex III hiring deployment input", async () => {
    const exit = await evidenceSubcommand.run(["ai", "classify", CLASSIFY_HIRING], {
      cwd: directory,
    });
    expect(exit).toBe(0);
    const classification = JSON.parse(stdoutText()) as AiSystemClassification;
    expect(classification.decision).toBe("HIGH_RISK_ANNEX_III");
    expect(classification.profile).toBe("annex-iii-hiring");
    expect(classification.annexIII).toEqual({
      point: 4,
      area: "employment",
      item: "recruitment_or_selection",
    });
    expect(classification.applicabilityDate).toBe("2027-12-02");
    expect(classification.obligations).toEqual([...ANNEX_III_OBLIGATIONS]);
  });

  it("prints escaped classification text with --text", async () => {
    const exit = await evidenceSubcommand.run(["ai", "classify", CLASSIFY_GPAI, "--text"], {
      cwd: directory,
    });
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Decision: GPAI_ONLY");
    expect(text).toContain("Applies from: 2025-08-02");
    expect(text).toContain("Obligations: GPAI_ART_51");
  });

  it("rejects classification by target sector without a deployment", async () => {
    const exit = await evidenceSubcommand.run(["ai", "classify", CLASSIFY_SECTOR_ONLY], {
      cwd: directory,
    });
    expect(exit).toBe(2);
    expect(stderrText()).toMatch(/EVIDENCE_INPUT_INVALID/);
    expect(stderrText()).toMatch(/deploymentId/);
  });

  it("exits 2 when the input file is missing", async () => {
    const exit = await evidenceSubcommand.run(["ai", "classify"], { cwd: directory });
    expect(exit).toBe(2);
    expect(stderrText()).toMatch(/requires <input\.json>/);
  });
});

describe("dirgha evidence ai applicability", () => {
  it("reports GPAI and Art. 50 obligations in force at the verification time", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "ai",
        "applicability",
        "--deployment-profile",
        "gpai-only",
        "--now",
        G9_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const applicability = JSON.parse(stdoutText()) as AiActApplicability;
    expect(applicability.profile).toBe("gpai-only");
    expect(applicability.inForce).toEqual([...AI_PROFILE_OBLIGATIONS["gpai-only"]]);
    expect(applicability.notYetInForce).toEqual([]);
    expect(applicability.legalConformance).toBe("NOT_ASSESSED");
  });

  it("reports Annex III obligations not yet in force before 2 December 2027", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "ai",
        "applicability",
        "--deployment-profile",
        "annex-iii-hiring",
        "--now",
        G9_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const applicability = JSON.parse(stdoutText()) as AiActApplicability;
    expect(applicability.inForce).toEqual([]);
    expect(applicability.notYetInForce).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(applicability.obligations.every((entry) => entry.appliesFrom === "2027-12-02")).toBe(
      true,
    );
  });

  it("reports Annex III obligations in force from 2 December 2027", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "ai",
        "applicability",
        "--deployment-profile",
        "annex-iii-hiring",
        "--now",
        G9_ANNEX_III_IN_FORCE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const applicability = JSON.parse(stdoutText()) as AiActApplicability;
    expect(applicability.inForce).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(applicability.notYetInForce).toEqual([]);
  });

  it("reports Art. 50 transparency in force from 2 August 2026", async () => {
    const exit = await evidenceSubcommand.run(
      [
        "ai",
        "applicability",
        "--deployment-profile",
        "transparency-only",
        "--now",
        "2026-08-02T00:00:00Z",
        "--text",
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const text = stdoutText();
    expect(text).toContain("Profile: transparency-only");
    expect(text).toContain("In force: ART_50_TRANSPARENCY");
    expect(text).toContain("Not yet in force: (none)");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
  });

  it("exits 2 for a missing or unknown deployment profile", async () => {
    const missing = await evidenceSubcommand.run(["ai", "applicability"], { cwd: directory });
    expect(missing).toBe(2);
    expect(stderrText()).toMatch(/--deployment-profile/);

    stderr.mockClear();
    const unknown = await evidenceSubcommand.run(
      ["ai", "applicability", "--deployment-profile", "bogus"],
      { cwd: directory },
    );
    expect(unknown).toBe(2);
    expect(stderrText()).toMatch(/--deployment-profile must be one of/);
  });
});

describe("dirgha evidence ai help and unknown commands", () => {
  it("documents the G9 commands in help", async () => {
    const exit = await evidenceSubcommand.run(["help"], { cwd: directory });
    expect(exit).toBe(0);
    const help = stdoutText();
    expect(help).toContain("ai verify <pack.json>");
    expect(help).toContain("evidence.ai-governance-pack/1");
    expect(help).toContain("ai classify <input.json>");
    expect(help).toContain("ai applicability --deployment-profile <profile>");
    expect(help).toContain("--deployment-profile <profile>");
  });

  it("exits 2 for an unknown ai subcommand", async () => {
    const exit = await evidenceSubcommand.run(["ai", "bogus"], { cwd: directory });
    expect(exit).toBe(2);
    expect(stderrText()).toMatch(/Unknown ai command/);
  });
});
