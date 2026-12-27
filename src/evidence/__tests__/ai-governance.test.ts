/**
 * Offline tests for Trace-Safety G9: AI system record, GPAI model record,
 * per-deployment classification rules, applicability dates, change binding,
 * human oversight assignment/events and the offline governance pack verifier.
 *
 * Every fixture key is a deterministic test-only seed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  G9_ANNEX_III_IN_FORCE_NOW,
  G9_FIXTURE_NOW,
  G9_KEY_IDS,
  buildG9FixturePackage,
  writeG9FixtureTree,
  type G9FixturePackage,
} from "./support/g9-fixtures.js";
import {
  AI_ACT_APPLICABILITY_DATES,
  AI_GOVERNANCE_PACK_SCHEMA,
  AI_GOVERNANCE_VERIFICATION_SCHEMA,
  AI_PROFILE_OBLIGATIONS,
  ANNEX_III_OBLIGATIONS,
  GPAI_OBLIGATIONS,
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  TRANSPARENCY_OBLIGATIONS,
  aiActApplicability,
  aiChangeIssues,
  aiClassificationIssues,
  aiSystemRecordDigest,
  classifyAiDeployment,
  createAiChangeRecord,
  createAiGovernancePack,
  createOversightEvent,
  linkOversightEvent,
  oversightEventDigest,
  parseAiSystemRecord,
  releaseKeyValidityError,
  renderAiGovernanceReportText,
  signAiSystemRecord,
  signGpaiModelRecord,
  signOversightEvent,
  supersedeAiSystemRecord,
  verifyAiGovernancePack,
  type AiGovernanceVerificationReport,
  type AiSystemRecord,
} from "../index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "fixtures", "trace-safety-g9");
const FIXTURE: G9FixturePackage = buildG9FixturePackage();
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function verify(
  pack: unknown,
  options: Parameters<typeof verifyAiGovernancePack>[2] = { now: G9_FIXTURE_NOW },
): AiGovernanceVerificationReport {
  return verifyAiGovernancePack(pack, FIXTURE.trustStore, options);
}

function failedCheckIds(report: AiGovernanceVerificationReport): string[] {
  return report.checks.filter((check) => check.result === "FAIL").map((check) => check.id);
}

function passedCheckIds(report: AiGovernanceVerificationReport): string[] {
  return report.checks.filter((check) => check.result === "PASS").map((check) => check.id);
}

function warningCheckIds(report: AiGovernanceVerificationReport): string[] {
  return report.checks.filter((check) => check.result === "WARN").map((check) => check.id);
}

function resignRecord(
  record: AiSystemRecord,
  overrides: Partial<AiSystemRecord> = {},
): AiSystemRecord {
  return signAiSystemRecord(
    { ...record, ...overrides, signature: null },
    FIXTURE.keys.system,
    G9_KEY_IDS.system,
  );
}

describe("G9 classification rules", () => {
  it("classifies a GPAI-only product profile per deployment with GPAI obligations", () => {
    const classification = classifyAiDeployment(FIXTURE.classificationInputs.gpaiOnly);
    expect(classification.decision).toBe("GPAI_ONLY");
    expect(classification.profile).toBe("gpai-only");
    expect(classification.deploymentId).toBe("dep-gpai-assistant-001");
    expect(classification.basis).toBe("deployment");
    expect(classification.applicabilityDate).toBe(AI_ACT_APPLICABILITY_DATES.GPAI);
    expect(classification.obligations).toEqual([...AI_PROFILE_OBLIGATIONS["gpai-only"]]);
    expect(classification.obligations).toEqual(
      expect.arrayContaining([...GPAI_OBLIGATIONS, ...TRANSPARENCY_OBLIGATIONS]),
    );
    expect(classification.obligations.some((entry) => entry.startsWith("ANNEX_III_"))).toBe(false);
    expect(classification.annexIII).toBeUndefined();
    expect(classification.exemptionBasis).toBeUndefined();
    expect(classification.sectorContext).toBe("software");
    expect(classification.decidedAt).toBe("2026-12-20T09:00:00Z");
    expect(classification.rationale).toContain("GPAI-only");
  });

  it("classifies an Annex III hiring product profile as high-risk from 2 December 2027", () => {
    const classification = classifyAiDeployment(FIXTURE.classificationInputs.annexIiiHiring);
    expect(classification.decision).toBe("HIGH_RISK_ANNEX_III");
    expect(classification.profile).toBe("annex-iii-hiring");
    expect(classification.deploymentId).toBe("dep-hiring-screener-001");
    expect(classification.basis).toBe("deployment");
    expect(classification.applicabilityDate).toBe(AI_ACT_APPLICABILITY_DATES.ANNEX_III_HIGH_RISK);
    expect(classification.applicabilityDate).toBe("2027-12-02");
    expect(classification.annexIII).toEqual({
      point: 4,
      area: "employment",
      item: "recruitment_or_selection",
    });
    expect(classification.obligations).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(classification.obligations.some((entry) => entry.startsWith("GPAI_"))).toBe(false);
    expect(classification.exemptionBasis).toBeUndefined();
  });

  it("refuses to classify by target sector without a real deployment", () => {
    expect(() =>
      classifyAiDeployment(FIXTURE.classificationInputs.sectorOnly as never),
    ).toThrowError(ReleaseInputError);
    expect(() =>
      classifyAiDeployment(FIXTURE.classificationInputs.sectorOnly as never),
    ).toThrow(/deploymentId/);
  });

  it("keeps the GPAI-only and Annex III hiring obligation sets disjoint", () => {
    const gpai = new Set<string>(AI_PROFILE_OBLIGATIONS["gpai-only"]);
    const hiring = new Set<string>(AI_PROFILE_OBLIGATIONS["annex-iii-hiring"]);
    for (const obligation of hiring) expect(gpai.has(obligation)).toBe(false);
    for (const obligation of gpai) expect(hiring.has(obligation)).toBe(false);
  });

  it("supports the Art. 6(3) exemption and rejects it for profiling", () => {
    const exempt = classifyAiDeployment({
      deploymentId: "dep-exempt-001",
      profile: "annex-iii-exempt",
      intendedPurpose: "Formats candidate notes for a human recruiter",
      annexIII: { point: 4, area: "employment", item: "notes_formatting" },
      exemptionBasis: "NARROW_PROCEDURAL_TASK",
      profiling: false,
      decidedAt: "2026-12-20T09:00:00Z",
      decidedBy: "compliance-lead@example.test",
      rationale: "Art. 6(3)(a) narrow procedural task",
    });
    expect(exempt.decision).toBe("NOT_HIGH_RISK");
    expect(exempt.exemptionBasis).toBe("NARROW_PROCEDURAL_TASK");
    expect(exempt.obligations).toEqual([...TRANSPARENCY_OBLIGATIONS]);
    expect(exempt.applicabilityDate).toBe(AI_ACT_APPLICABILITY_DATES.TRANSPARENCY_ART_50);

    expect(() =>
      classifyAiDeployment({
        deploymentId: "dep-exempt-002",
        profile: "annex-iii-exempt",
        intendedPurpose: "Profiles candidates",
        annexIII: { point: 4, area: "employment" },
        exemptionBasis: "NARROW_PROCEDURAL_TASK",
        profiling: true,
        decidedAt: "2026-12-20T09:00:00Z",
        decidedBy: "compliance-lead@example.test",
        rationale: "claims exemption while profiling",
      }),
    ).toThrow(/profiling/);
  });

  it("classifies a transparency-only product profile under Art. 50 from 2 August 2026", () => {
    const classification = classifyAiDeployment({
      deploymentId: "dep-chatbot-001",
      profile: "transparency-only",
      intendedPurpose: "Customer support chatbot that discloses it is an AI system",
      decidedAt: "2026-12-20T09:00:00Z",
      decidedBy: "compliance-lead@example.test",
      rationale: "Not an Annex III system",
    });
    expect(classification.decision).toBe("NOT_HIGH_RISK");
    expect(classification.exemptionBasis).toBe("NOT_ANNEX_III");
    expect(classification.obligations).toEqual([...TRANSPARENCY_OBLIGATIONS]);
    expect(classification.applicabilityDate).toBe("2026-08-02");
  });

  it("rejects cross-profile classification inputs", () => {
    expect(() =>
      classifyAiDeployment({
        ...FIXTURE.classificationInputs.gpaiOnly,
        annexIII: { point: 4, area: "employment" },
      }),
    ).toThrow(/gpai-only profile must not carry/);
    expect(() =>
      classifyAiDeployment({
        ...FIXTURE.classificationInputs.annexIiiHiring,
        exemptionBasis: "NARROW_PROCEDURAL_TASK",
      }),
    ).toThrow(/exemption requires the annex-iii-exempt profile/);
    expect(() =>
      classifyAiDeployment({
        ...FIXTURE.classificationInputs.annexIiiHiring,
        annexIII: { point: 1, area: "biometrics" },
      }),
    ).toThrow(/point 4/);
  });

  it("computes applicability dates for GPAI, Art. 50 transparency and Annex III high-risk", () => {
    const beforeGpai = aiActApplicability("gpai-only", "2025-07-01T00:00:00Z");
    expect(beforeGpai.inForce).toEqual([]);
    expect(beforeGpai.notYetInForce).toEqual([...AI_PROFILE_OBLIGATIONS["gpai-only"]]);
    expect(beforeGpai.legalConformance).toBe(LEGAL_CONFORMANCE);

    const afterGpai = aiActApplicability("gpai-only", "2025-08-02T00:00:00Z");
    expect(afterGpai.inForce).toEqual([...GPAI_OBLIGATIONS]);
    expect(afterGpai.notYetInForce).toEqual([...TRANSPARENCY_OBLIGATIONS]);

    const afterTransparency = aiActApplicability("transparency-only", "2026-08-02T00:00:00Z");
    expect(afterTransparency.inForce).toEqual([...TRANSPARENCY_OBLIGATIONS]);
    expect(afterTransparency.notYetInForce).toEqual([]);

    const beforeAnnexIii = aiActApplicability("annex-iii-hiring", "2027-12-01T23:59:59Z");
    expect(beforeAnnexIii.inForce).toEqual([]);
    expect(beforeAnnexIii.notYetInForce).toEqual([...ANNEX_III_OBLIGATIONS]);

    const afterAnnexIii = aiActApplicability("annex-iii-hiring", "2027-12-02T00:00:00Z");
    expect(afterAnnexIii.inForce).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(afterAnnexIii.notYetInForce).toEqual([]);
    expect(afterAnnexIii.obligations.every((entry) => entry.appliesFrom === "2027-12-02")).toBe(true);
  });

  it("flags cross-inherited obligations in a classification object", () => {
    const gpaiIssues = aiClassificationIssues(
      {
        ...FIXTURE.gpaiOnlyPack.aiSystem.classification,
        obligations: [...FIXTURE.gpaiOnlyPack.aiSystem.classification.obligations, "ANNEX_III_ART_9"],
      },
      { deploymentId: "dep-gpai-assistant-001", profile: "gpai-only" },
    );
    expect(gpaiIssues.map((issue) => issue.id)).toContain("classification.cross_inheritance");

    const hiringIssues = aiClassificationIssues(
      {
        ...FIXTURE.annexIiiHiringPack.aiSystem.classification,
        obligations: [...FIXTURE.annexIiiHiringPack.aiSystem.classification.obligations, "GPAI_ART_53"],
      },
      { deploymentId: "dep-hiring-screener-001", profile: "annex-iii-hiring" },
    );
    expect(hiringIssues.map((issue) => issue.id)).toContain("classification.cross_inheritance");
  });
});

describe("G9 GPAI-only product profile", () => {
  it("verifies and completes the GPAI-only pack", () => {
    const report = verify(FIXTURE.gpaiOnlyPack);
    expect(report.schema).toBe(AI_GOVERNANCE_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.deployment).toEqual({
      deploymentId: "dep-gpai-assistant-001",
      profile: "gpai-only",
    });
    expect(report.classification.decision).toBe("GPAI_ONLY");
    expect(report.classification.profile).toBe("gpai-only");
    expect(report.classification.applicabilityDate).toBe("2025-08-02");
    expect(report.classification.obligations).toEqual([...AI_PROFILE_OBLIGATIONS["gpai-only"]]);
    expect(report.classification.inForce).toEqual([...AI_PROFILE_OBLIGATIONS["gpai-only"]]);
    expect(report.classification.notYetInForce).toEqual([]);
    expect(report.missingFields).toEqual([]);
    expect(report.unknowns).toEqual([]);
    expect(report.oversight).toMatchObject({
      assignmentId: "ov-gpai-001",
      operatorId: "operator-anna",
      operatorName: "Anna Operator",
      role: "AI oversight operator",
      linkedEvents: 1,
      verifiedEvents: 1,
    });
    expect(report.changeBinding).toEqual({
      supersedes: null,
      changes: 0,
      authorizationBroken: false,
    });
    expect(failedCheckIds(report)).toEqual([]);
    expect(passedCheckIds(report)).toEqual(
      expect.arrayContaining([
        "signature.ai_system",
        "signature.gpai_model",
        "signature.oversight_event.ov-event-gpai-001",
        "classification.consistency",
        "gpai_model.binding",
        "gpai_model.systemic_risk",
        "oversight.linked",
        "change.binding",
        "fields.required",
      ]),
    );
    expect(report.warnings.some((warning) => warning.startsWith("time.trusted"))).toBe(true);
  });

  it("requires a GPAI model record for the GPAI-only profile", () => {
    const { gpaiModel: _gpaiModel, ...withoutGpai } = FIXTURE.gpaiOnlyPack;
    const report = verify(withoutGpai);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.missingFields).toContain("gpaiModel");
    expect(failedCheckIds(report)).toEqual(
      expect.arrayContaining(["gpai_model.required", "fields.required"]),
    );
  });

  it("rejects a GPAI model record that does not bind the AI system model", () => {
    const gpaiModel = signGpaiModelRecord(
      {
        ...FIXTURE.gpaiOnlyPack.gpaiModel!,
        model: { ...FIXTURE.gpaiOnlyPack.gpaiModel!.model, version: "9.9.9" },
        signature: null,
      },
      FIXTURE.keys.gpai,
      G9_KEY_IDS.gpai,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, gpaiModel });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("gpai_model.binding");
  });

  it("requires the GPAI provider role for a GPAI-only profile", () => {
    const gpaiModel = signGpaiModelRecord(
      {
        ...FIXTURE.gpaiOnlyPack.gpaiModel!,
        providerRole: { role: "DOWNSTREAM_PROVIDER", identity: "Fixture GPAI Provider GmbH" },
        signature: null,
      },
      FIXTURE.keys.gpai,
      G9_KEY_IDS.gpai,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, gpaiModel });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("gpai_model.provider_role");
  });

  it("rejects a GPAI model record carrying AI system classification or obligations", () => {
    const gpaiModel = signGpaiModelRecord(
      {
        ...FIXTURE.gpaiOnlyPack.gpaiModel!,
        obligations: [...ANNEX_III_OBLIGATIONS],
        signature: null,
      },
      FIXTURE.keys.gpai,
      G9_KEY_IDS.gpai,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, gpaiModel });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("gpai_model.cross_inheritance");
  });

  it("treats an UNKNOWN systemic-risk classification as incomplete", () => {
    const gpaiModel = signGpaiModelRecord(
      {
        ...FIXTURE.gpaiOnlyPack.gpaiModel!,
        systemicRisk: {
          classification: "UNKNOWN",
          decidedAt: "2026-12-20T11:45:00Z",
          decidedBy: "compliance-lead@example.test",
          rationale: "Compute estimate pending",
        },
        signature: null,
      },
      FIXTURE.keys.gpai,
      G9_KEY_IDS.gpai,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, gpaiModel });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(failedCheckIds(report)).toContain("gpai_model.systemic_risk");
  });

  it("accepts a SYSTEMIC_RISK classification with a compute threshold basis", () => {
    const gpaiModel = signGpaiModelRecord(
      {
        ...FIXTURE.gpaiOnlyPack.gpaiModel!,
        systemicRisk: {
          classification: "SYSTEMIC_RISK",
          decidedAt: "2026-12-20T11:45:00Z",
          decidedBy: "compliance-lead@example.test",
          rationale: "Cumulative training compute exceeds 10^25 FLOP",
          thresholdBasis: "COMPUTE_GT_1E25_FLOP",
        },
        signature: null,
      },
      FIXTURE.keys.gpai,
      G9_KEY_IDS.gpai,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, gpaiModel });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(passedCheckIds(report)).toContain("gpai_model.systemic_risk");
  });
});

describe("G9 Annex III hiring product profile", () => {
  it("verifies and completes the Annex III hiring pack", () => {
    const report = verify(FIXTURE.annexIiiHiringPack);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.deployment).toEqual({
      deploymentId: "dep-hiring-screener-001",
      profile: "annex-iii-hiring",
    });
    expect(report.classification.decision).toBe("HIGH_RISK_ANNEX_III");
    expect(report.classification.profile).toBe("annex-iii-hiring");
    expect(report.classification.applicabilityDate).toBe("2027-12-02");
    expect(report.classification.obligations).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(report.classification.inForce).toEqual([]);
    expect(report.classification.notYetInForce).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(warningCheckIds(report)).toContain("applicability.in_force");
    expect(report.oversight).toMatchObject({
      assignmentId: "ov-hiring-001",
      operatorId: "operator-ben",
      operatorName: "Ben Reviewer",
      role: "Hiring oversight reviewer",
      linkedEvents: 1,
      verifiedEvents: 1,
    });
    expect(failedCheckIds(report)).toEqual([]);
  });

  it("reports Annex III obligations in force from 2 December 2027", () => {
    const report = verify(FIXTURE.annexIiiHiringPack, { now: G9_ANNEX_III_IN_FORCE_NOW });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.classification.inForce).toEqual([...ANNEX_III_OBLIGATIONS]);
    expect(report.classification.notYetInForce).toEqual([]);
    expect(warningCheckIds(report)).not.toContain("applicability.in_force");
  });

  it("verifies the Art. 6(3) exempt and transparency-only packs", () => {
    const exempt = verify(FIXTURE.annexIiiExemptPack);
    expect(exempt.verified).toBe(true);
    expect(exempt.complete).toBe(true);
    expect(exempt.classification.decision).toBe("NOT_HIGH_RISK");
    expect(exempt.classification.applicabilityDate).toBe("2026-08-02");
    expect(exempt.classification.obligations).toEqual([...TRANSPARENCY_OBLIGATIONS]);

    const transparency = verify(FIXTURE.transparencyPack);
    expect(transparency.verified).toBe(true);
    expect(transparency.complete).toBe(true);
    expect(transparency.classification.decision).toBe("NOT_HIGH_RISK");
    expect(transparency.classification.inForce).toEqual([...TRANSPARENCY_OBLIGATIONS]);
  });
});

describe("G9 cross-inheritance prevention", () => {
  it("fails a GPAI-only record that claims an Annex III obligation", () => {
    const record = resignRecord(FIXTURE.gpaiOnlyPack.aiSystem, {
      classification: {
        ...FIXTURE.gpaiOnlyPack.aiSystem.classification,
        obligations: [...FIXTURE.gpaiOnlyPack.aiSystem.classification.obligations, "ANNEX_III_ART_9"],
      },
    });
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(failedCheckIds(report)).toContain("classification.cross_inheritance");
  });

  it("fails an Annex III hiring record that claims a GPAI obligation", () => {
    const record = resignRecord(FIXTURE.annexIiiHiringPack.aiSystem, {
      classification: {
        ...FIXTURE.annexIiiHiringPack.aiSystem.classification,
        obligations: [...FIXTURE.annexIiiHiringPack.aiSystem.classification.obligations, "GPAI_ART_53"],
      },
    });
    const report = verify({ ...FIXTURE.annexIiiHiringPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("classification.cross_inheritance");
  });

  it("fails a GPAI-only record that carries an Annex III classification", () => {
    const record = resignRecord(FIXTURE.gpaiOnlyPack.aiSystem, {
      classification: {
        ...FIXTURE.gpaiOnlyPack.aiSystem.classification,
        annexIII: { point: 4, area: "employment" },
      },
    });
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("classification.cross_inheritance");
  });

  it("fails a record reused for another deployment", () => {
    const report = verify({
      ...FIXTURE.gpaiOnlyPack,
      deployment: { deploymentId: "dep-other-999", profile: "gpai-only" },
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("deployment.binding");
  });

  it("fails a record reused for another deployment profile", () => {
    const report = verify({
      ...FIXTURE.gpaiOnlyPack,
      deployment: { deploymentId: "dep-gpai-assistant-001", profile: "annex-iii-hiring" },
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("deployment.profile");
  });

  it("fails a record whose classification deployment differs from its deployment", () => {
    const record = resignRecord(FIXTURE.gpaiOnlyPack.aiSystem, {
      classification: {
        ...FIXTURE.gpaiOnlyPack.aiSystem.classification,
        deploymentId: "dep-other-999",
      },
    });
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("classification.deployment");
  });
});

describe("G9 model and data change binding", () => {
  it("breaks prior evidence authorization when a model change supersedes the record", () => {
    const report = verify(FIXTURE.supersededPack);
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.changeBinding.authorizationBroken).toBe(true);
    expect(report.changeBinding.changes).toBe(1);
    expect(report.changeBinding.supersedes).toBeNull();
    expect(failedCheckIds(report)).toContain("change.authorization");
    expect(report.errors.join("\n")).toMatch(/prior evidence cannot be reused/);
  });

  it("verifies the new record bound to its change record", () => {
    const report = verify(FIXTURE.supersededNewPack);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.changeBinding.authorizationBroken).toBe(false);
    expect(report.changeBinding.changes).toBe(1);
    expect(report.changeBinding.supersedes).toBe(aiSystemRecordDigest(FIXTURE.priorRecord));
    expect(passedCheckIds(report)).toContain("change.binding");
    expect(report.oversight.verifiedEvents).toBe(1);
  });

  it("fails a superseding record when the change record is missing", () => {
    const { changes: _changes, ...withoutChanges } = FIXTURE.supersededNewPack;
    const report = verify(withoutChanges);
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("change.binding");
    expect(report.errors.join("\n")).toMatch(/no matching change record/);
  });

  it("fails a superseding record whose model does not match the change next state", () => {
    const record = resignRecord(FIXTURE.supersededNewPack.aiSystem, {
      model: { ...FIXTURE.supersededNewPack.aiSystem.model, version: "2.0.1" },
    });
    const report = verify({ ...FIXTURE.supersededNewPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("change.binding");
  });

  it("fails a new record that does not declare supersedes", () => {
    const { supersedes: _supersedes, ...withoutSupersedes } = FIXTURE.supersededNewPack.aiSystem;
    const record = resignRecord(withoutSupersedes as AiSystemRecord);
    const report = verify({ ...FIXTURE.supersededNewPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("change.binding");
    expect(report.errors.join("\n")).toMatch(/must declare supersedes/);
  });

  it("requires a new record version and an actual model or data change", () => {
    const prior = FIXTURE.priorRecord;
    expect(() =>
      createAiChangeRecord(
        prior,
        {
          changeId: "change-noop-version",
          kind: "model",
          changedAt: "2026-12-22T09:00:00Z",
          changedBy: "ml-lead@example.test",
          reason: "no version bump",
          next: {
            recordVersion: prior.version,
            model: { ...prior.model, version: "2.0.0" },
            dataDigest: prior.dataGovernance.digest,
          },
        },
        FIXTURE.keys.change,
        G9_KEY_IDS.change,
      ),
    ).toThrow(/new record version/);
    expect(() =>
      createAiChangeRecord(
        prior,
        {
          changeId: "change-noop-model",
          kind: "model",
          changedAt: "2026-12-22T09:00:00Z",
          changedBy: "ml-lead@example.test",
          reason: "same model",
          next: {
            recordVersion: "2.0.0",
            model: prior.model,
            dataDigest: prior.dataGovernance.digest,
          },
        },
        FIXTURE.keys.change,
        G9_KEY_IDS.change,
      ),
    ).toThrow(/does not change the model/);
    expect(() =>
      createAiChangeRecord(
        prior,
        {
          changeId: "change-noop-data",
          kind: "data",
          changedAt: "2026-12-22T09:00:00Z",
          changedBy: "ml-lead@example.test",
          reason: "same data",
          next: {
            recordVersion: "2.0.0",
            model: prior.model,
            dataDigest: prior.dataGovernance.digest,
          },
        },
        FIXTURE.keys.change,
        G9_KEY_IDS.change,
      ),
    ).toThrow(/does not change the data governance digest/);
  });

  it("binds a data change to a new data governance digest", () => {
    const prior = FIXTURE.priorRecord;
    const newDataDigest = `sha256:${"a".repeat(64)}`;
    const change = createAiChangeRecord(
      prior,
      {
        changeId: "change-data-001",
        kind: "data",
        changedAt: "2026-12-22T09:00:00Z",
        changedBy: "data-lead@example.test",
        reason: "Training corpus refreshed",
        next: {
          recordVersion: "1.1.0",
          model: prior.model,
          dataDigest: newDataDigest,
        },
      },
      FIXTURE.keys.change,
      G9_KEY_IDS.change,
    );
    expect(change.previous.dataDigest).toBe(prior.dataGovernance.digest);
    expect(change.next.dataDigest).toBe(newDataDigest);
    expect(aiChangeIssues(change)).toEqual([]);

    const newRecord = supersedeAiSystemRecord(
      prior,
      change,
      {
        recordId: "ai-sys-gpai-assistant-1.1.0",
        version: "1.1.0",
        createdAt: "2026-12-22T09:30:00Z",
        model: prior.model,
        dataGovernance: { ...prior.dataGovernance, digest: newDataDigest },
        instructionsForUse: prior.instructionsForUse,
        testRefs: prior.testRefs,
      },
      FIXTURE.keys.system,
      G9_KEY_IDS.system,
    );
    expect(newRecord.supersedes).toBe(aiSystemRecordDigest(prior));
    expect(newRecord.dataGovernance.digest).toBe(newDataDigest);
    expect(newRecord.humanOversight.eventLinks).toEqual([]);
  });

  it("does not inherit prior test refs, instructions or oversight links on supersession", () => {
    const prior = FIXTURE.priorRecord;
    const change = createAiChangeRecord(
      prior,
      {
        changeId: "change-model-002",
        kind: "model",
        changedAt: "2026-12-22T09:00:00Z",
        changedBy: "ml-lead@example.test",
        reason: "Model refresh",
        next: {
          recordVersion: "3.0.0",
          model: { ...prior.model, version: "3.0.0" },
          dataDigest: prior.dataGovernance.digest,
        },
      },
      FIXTURE.keys.change,
      G9_KEY_IDS.change,
    );
    expect(() =>
      supersedeAiSystemRecord(
        prior,
        change,
        {
          recordId: "ai-sys-gpai-assistant-3.0.0",
          version: "3.0.0",
          createdAt: "2026-12-22T09:30:00Z",
          model: change.next.model,
          dataGovernance: prior.dataGovernance,
          instructionsForUse: prior.instructionsForUse,
          testRefs: undefined as never,
        },
        FIXTURE.keys.system,
        G9_KEY_IDS.system,
      ),
    ).toThrowError(ReleaseInputError);
    expect(() =>
      supersedeAiSystemRecord(
        prior,
        change,
        {
          recordId: prior.recordId,
          version: "3.0.0",
          createdAt: "2026-12-22T09:30:00Z",
          model: change.next.model,
          dataGovernance: prior.dataGovernance,
          instructionsForUse: prior.instructionsForUse,
          testRefs: prior.testRefs,
        },
        FIXTURE.keys.system,
        G9_KEY_IDS.system,
      ),
    ).toThrow(/new recordId/);
  });
});

describe("G9 human oversight assignment and events", () => {
  it("records a named operator block event that interrupts before a side effect", () => {
    const record = FIXTURE.gpaiOnlyPack.aiSystem;
    const event = FIXTURE.gpaiOnlyPack.oversightEvents![0]!;
    expect(record.humanOversight.assignment.operatorName).toBe("Anna Operator");
    expect(record.humanOversight.eventLinks).toHaveLength(1);
    expect(record.humanOversight.eventLinks[0]).toMatchObject({
      eventId: "ov-event-gpai-001",
      kind: "block",
      decision: "BLOCK",
      interruptedBeforeSideEffect: true,
    });
    expect(record.humanOversight.eventLinks[0]!.eventDigest).toBe(oversightEventDigest(event));
    expect(event.operator).toEqual({
      operatorId: "operator-anna",
      operatorName: "Anna Operator",
      role: "AI oversight operator",
    });
    expect(event.interruptedBeforeSideEffect).toBe(true);
    expect(event.sideEffectObserved).toBe(false);
  });

  it("records an interrupt event for the Annex III hiring operator", () => {
    const record = FIXTURE.annexIiiHiringPack.aiSystem;
    const event = FIXTURE.annexIiiHiringPack.oversightEvents![0]!;
    expect(record.humanOversight.assignment.operatorId).toBe("operator-ben");
    expect(event.kind).toBe("interrupt");
    expect(event.decision).toBe("INTERRUPT");
    expect(event.interruptedBeforeSideEffect).toBe(true);
    expect(event.sideEffectObserved).toBe(false);
  });

  it("rejects oversight events that violate interruption semantics", () => {
    const record = FIXTURE.gpaiOnlyPack.aiSystem;
    expect(() =>
      createOversightEvent(
        record,
        {
          eventId: "ov-event-bad-1",
          kind: "block",
          decision: "BLOCK",
          occurredAt: "2026-12-21T12:00:00Z",
          action: { actionId: "a-1", actionDigest: `sha256:${"b".repeat(64)}` },
          interruptedBeforeSideEffect: true,
          sideEffectObserved: true,
        },
        FIXTURE.keys.operator,
        G9_KEY_IDS.operator,
      ),
    ).toThrow(/sideEffectObserved: false/);
    expect(() =>
      createOversightEvent(
        record,
        {
          eventId: "ov-event-bad-2",
          kind: "block",
          decision: "BLOCK",
          occurredAt: "2026-12-21T12:00:00Z",
          action: { actionId: "a-2", actionDigest: `sha256:${"b".repeat(64)}` },
          interruptedBeforeSideEffect: false,
          sideEffectObserved: false,
        },
        FIXTURE.keys.operator,
        G9_KEY_IDS.operator,
      ),
    ).toThrow(/interruptedBeforeSideEffect: true/);
    expect(() =>
      createOversightEvent(
        record,
        {
          eventId: "ov-event-bad-3",
          kind: "review",
          decision: "INTERRUPT",
          occurredAt: "2026-12-21T12:00:00Z",
          action: { actionId: "a-3", actionDigest: `sha256:${"b".repeat(64)}` },
          interruptedBeforeSideEffect: true,
          sideEffectObserved: false,
        },
        FIXTURE.keys.operator,
        G9_KEY_IDS.operator,
      ),
    ).toThrow(/review event requires decision/);
  });

  it("rejects an oversight event before the operator assignment", () => {
    const record = FIXTURE.gpaiOnlyPack.aiSystem;
    expect(() =>
      createOversightEvent(
        record,
        {
          eventId: "ov-event-early",
          kind: "block",
          decision: "BLOCK",
          occurredAt: "2026-12-19T12:00:00Z",
          action: { actionId: "a-4", actionDigest: `sha256:${"b".repeat(64)}` },
          interruptedBeforeSideEffect: true,
          sideEffectObserved: false,
        },
        FIXTURE.keys.operator,
        G9_KEY_IDS.operator,
      ),
    ).toThrow(/cannot precede the operator assignment/);
  });

  it("rejects linking an event for a different operator or assignment", () => {
    const record = FIXTURE.gpaiOnlyPack.aiSystem;
    const event = FIXTURE.gpaiOnlyPack.oversightEvents![0]!;
    const otherOperatorEvent = signOversightEvent(
      {
        ...event,
        eventId: "ov-event-other-operator",
        operator: { ...event.operator, operatorId: "operator-other" },
        signature: null,
      },
      FIXTURE.keys.operator,
      G9_KEY_IDS.operator,
    );
    expect(() =>
      linkOversightEvent(record, otherOperatorEvent, FIXTURE.keys.system, G9_KEY_IDS.system),
    ).toThrow(/operator does not match/);
    expect(() =>
      linkOversightEvent(record, event, FIXTURE.keys.system, G9_KEY_IDS.system),
    ).toThrow(/already linked/);
  });

  it("fails verification when the event operator differs from the assignment", () => {
    const event = FIXTURE.annexIiiHiringPack.oversightEvents![0]!;
    const mismatched = signOversightEvent(
      {
        ...event,
        eventId: "ov-event-mismatch",
        operator: { ...event.operator, operatorId: "operator-other" },
        signature: null,
      },
      FIXTURE.keys.operator,
      G9_KEY_IDS.operator,
    );
    const link = {
      eventId: mismatched.eventId,
      eventDigest: oversightEventDigest(mismatched),
      kind: mismatched.kind,
      decision: mismatched.decision,
      occurredAt: mismatched.occurredAt,
      interruptedBeforeSideEffect: mismatched.interruptedBeforeSideEffect,
    };
    const record = resignRecord(FIXTURE.annexIiiHiringPack.aiSystem, {
      humanOversight: {
        assignment: FIXTURE.annexIiiHiringPack.aiSystem.humanOversight.assignment,
        eventLinks: [link],
      },
    });
    const report = verify({
      ...FIXTURE.annexIiiHiringPack,
      aiSystem: record,
      oversightEvents: [mismatched],
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("oversight.operator");
  });

  it("fails verification when a block event claims a side effect occurred", () => {
    const event = FIXTURE.annexIiiHiringPack.oversightEvents![0]!;
    const sideEffect = signOversightEvent(
      {
        ...event,
        eventId: "ov-event-side-effect",
        sideEffectObserved: true,
        signature: null,
      },
      FIXTURE.keys.operator,
      G9_KEY_IDS.operator,
    );
    const link = {
      eventId: sideEffect.eventId,
      eventDigest: oversightEventDigest(sideEffect),
      kind: sideEffect.kind,
      decision: sideEffect.decision,
      occurredAt: sideEffect.occurredAt,
      interruptedBeforeSideEffect: sideEffect.interruptedBeforeSideEffect,
    };
    const record = resignRecord(FIXTURE.annexIiiHiringPack.aiSystem, {
      humanOversight: {
        assignment: FIXTURE.annexIiiHiringPack.aiSystem.humanOversight.assignment,
        eventLinks: [link],
      },
    });
    const report = verify({
      ...FIXTURE.annexIiiHiringPack,
      aiSystem: record,
      oversightEvents: [sideEffect],
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("oversight.interruption");
  });

  it("fails completeness when the linked oversight event is not supplied", () => {
    const report = verify({ ...FIXTURE.gpaiOnlyPack, oversightEvents: [] });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(failedCheckIds(report)).toEqual(
      expect.arrayContaining(["oversight.event", "oversight.linked"]),
    );
    expect(report.oversight.verifiedEvents).toBe(0);
  });

  it("fails verification when a linked event digest does not match", () => {
    const record = resignRecord(FIXTURE.gpaiOnlyPack.aiSystem, {
      humanOversight: {
        assignment: FIXTURE.gpaiOnlyPack.aiSystem.humanOversight.assignment,
        eventLinks: [
          {
            ...FIXTURE.gpaiOnlyPack.aiSystem.humanOversight.eventLinks[0]!,
            eventDigest: `sha256:${"c".repeat(64)}`,
          },
        ],
      },
    });
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("oversight.event_digest");
  });

  it("fails verification when an event precedes the operator assignment", () => {
    const event = FIXTURE.gpaiOnlyPack.oversightEvents![0]!;
    const early = signOversightEvent(
      {
        ...event,
        eventId: "ov-event-early",
        occurredAt: "2026-12-19T12:00:00Z",
        signature: null,
      },
      FIXTURE.keys.operator,
      G9_KEY_IDS.operator,
    );
    const link = {
      eventId: early.eventId,
      eventDigest: oversightEventDigest(early),
      kind: early.kind,
      decision: early.decision,
      occurredAt: early.occurredAt,
      interruptedBeforeSideEffect: early.interruptedBeforeSideEffect,
    };
    const record = resignRecord(FIXTURE.gpaiOnlyPack.aiSystem, {
      humanOversight: {
        assignment: FIXTURE.gpaiOnlyPack.aiSystem.humanOversight.assignment,
        eventLinks: [link],
      },
    });
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record, oversightEvents: [early] });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("oversight.assignment_order");
  });
});

describe("G9 missing fields, unknowns and integrity", () => {
  it("reports missing required fields as incomplete while keeping a valid signature verified", () => {
    const { instructionsForUse: _ifu, ...withoutIfu } = FIXTURE.gpaiOnlyPack.aiSystem;
    const { bias: _bias, ...testRefsWithoutBias } = FIXTURE.gpaiOnlyPack.aiSystem.testRefs;
    const record = signAiSystemRecord(
      { ...withoutIfu, testRefs: testRefsWithoutBias, signature: null },
      FIXTURE.keys.system,
      G9_KEY_IDS.system,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.missingFields).toEqual(
      expect.arrayContaining(["aiSystem.instructionsForUse", "aiSystem.testRefs.bias"]),
    );
    expect(failedCheckIds(report)).toEqual(
      expect.arrayContaining([
        "field.aiSystem.instructionsForUse",
        "field.aiSystem.testRefs.bias",
        "fields.required",
      ]),
    );
  });

  it("reports explicit unknowns as incomplete", () => {
    const record = resignRecord(FIXTURE.gpaiOnlyPack.aiSystem, {
      unknowns: [
        {
          field: "dataGovernance.biasMitigation",
          reason: "bias evaluation pending",
          owner: "ml-lead@example.test",
        },
      ],
    });
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.unknowns).toHaveLength(1);
    expect(report.unknowns[0]!.field).toBe("dataGovernance.biasMitigation");
    expect(failedCheckIds(report)).toContain("unknowns");
  });

  it("reports a missing GPAI documentation reference as incomplete", () => {
    const { copyrightPolicyRef: _copyright, ...gpaiWithoutCopyright } =
      FIXTURE.gpaiOnlyPack.gpaiModel!;
    const gpaiModel = signGpaiModelRecord(
      { ...gpaiWithoutCopyright, signature: null },
      FIXTURE.keys.gpai,
      G9_KEY_IDS.gpai,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, gpaiModel });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.missingFields).toContain("gpaiModel.copyrightPolicyRef");
  });

  it("reports a missing AI system record as unverified and incomplete", () => {
    const { aiSystem: _aiSystem, ...withoutAiSystem } = FIXTURE.gpaiOnlyPack;
    const report = verify(withoutAiSystem);
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.missingFields).toContain("aiSystem");
    expect(failedCheckIds(report)).toContain("ai_system.present");
  });

  it("fails verification on a tampered record", () => {
    const report = verify({
      ...FIXTURE.gpaiOnlyPack,
      aiSystem: { ...FIXTURE.gpaiOnlyPack.aiSystem, name: "Tampered AI System" },
    });
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(failedCheckIds(report)).toContain("signature.ai_system");
  });

  it("fails verification on an unsigned record", () => {
    const report = verify({
      ...FIXTURE.gpaiOnlyPack,
      aiSystem: { ...FIXTURE.gpaiOnlyPack.aiSystem, signature: null },
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("signature.ai_system");
  });

  it("fails verification on an expired signing key", () => {
    const record = signAiSystemRecord(
      { ...FIXTURE.gpaiOnlyPack.aiSystem, signature: null },
      FIXTURE.keys.expired,
      G9_KEY_IDS.expired,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("trust.key.ai_system");
    expect(report.errors.join("\n")).toMatch(/key_expired/);
  });

  it("fails verification on an unknown signing key", () => {
    const record = signAiSystemRecord(
      { ...FIXTURE.gpaiOnlyPack.aiSystem, signature: null },
      FIXTURE.keys.untrusted,
      G9_KEY_IDS.untrusted,
    );
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("trust.key.ai_system");
    expect(report.errors.join("\n")).toMatch(/unknown key/);
  });

  it("fails verification on a future-dated record", () => {
    const record = resignRecord(FIXTURE.gpaiOnlyPack.aiSystem, {
      createdAt: "2027-06-01T00:00:00Z",
    });
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("time.skew");
  });

  it("supports historical key validity at signing time", () => {
    const revokedStore = {
      ...FIXTURE.trustStore,
      keys: FIXTURE.trustStore.keys.map((key) =>
        key.keyId === G9_KEY_IDS.system
          ? { ...key, status: "revoked" as const, revokedAt: "2026-12-26T00:00:00Z" }
          : key,
      ),
    };
    const current = verifyAiGovernancePack(FIXTURE.gpaiOnlyPack, revokedStore, {
      now: G9_FIXTURE_NOW,
    });
    expect(current.verified).toBe(false);
    expect(failedCheckIds(current)).toContain("trust.key.ai_system");

    const historical = verifyAiGovernancePack(FIXTURE.gpaiOnlyPack, revokedStore, {
      now: G9_FIXTURE_NOW,
      keyValidityAt: (key, signedAt) =>
        releaseKeyValidityError(key, Math.floor(Date.parse(signedAt) * 1000)),
    });
    expect(historical.verified).toBe(true);
    expect(historical.complete).toBe(true);
  });

  it("rejects malformed input with ReleaseInputError", () => {
    expect(() => verifyAiGovernancePack(null, FIXTURE.trustStore)).toThrowError(ReleaseInputError);
    expect(() =>
      verifyAiGovernancePack({ ...FIXTURE.gpaiOnlyPack, schema: "wrong/1" }, FIXTURE.trustStore),
    ).toThrowError(ReleaseInputError);
    expect(() =>
      verifyAiGovernancePack(FIXTURE.gpaiOnlyPack, { schema: "wrong/1", keys: [] }),
    ).toThrowError(ReleaseInputError);
    expect(() =>
      verifyAiGovernancePack(FIXTURE.gpaiOnlyPack, FIXTURE.trustStore, { now: "not-a-time" }),
    ).toThrowError(ReleaseInputError);
    expect(() =>
      verifyAiGovernancePack(FIXTURE.gpaiOnlyPack, FIXTURE.trustStore, {
        keyValidityAt: "not-a-function" as never,
      }),
    ).toThrowError(ReleaseInputError);
  });

  it("parses and validates a strict AI system record", () => {
    const parsed = parseAiSystemRecord(FIXTURE.gpaiOnlyPack.aiSystem);
    expect(parsed.schema).toBe("evidence.ai-system/1");
    expect(parsed.recordId).toBe("ai-sys-gpai-assistant-1.0.0");
    expect(() =>
      parseAiSystemRecord({ ...FIXTURE.gpaiOnlyPack.aiSystem, schema: "wrong/1" }),
    ).toThrowError(ReleaseInputError);
    expect(() =>
      parseAiSystemRecord({ ...FIXTURE.gpaiOnlyPack.aiSystem, testRefs: {} }),
    ).toThrowError(ReleaseInputError);
  });

  it("renders escaped verification text", () => {
    const record = resignRecord(FIXTURE.gpaiOnlyPack.aiSystem, {
      name: "<b>hostile</b>\nnext",
    });
    const report = verify({ ...FIXTURE.gpaiOnlyPack, aiSystem: record });
    const text = renderAiGovernanceReportText(report);
    expect(text).toContain("AI governance pack verification");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("trustedTime: false");
    expect(text).not.toContain("<b>hostile</b>");
  });

  it("builds a pack and rejects a deployment mismatch", () => {
    const pack = createAiGovernancePack({
      packId: "pack-copy",
      createdAt: "2026-12-21T13:00:00Z",
      deployment: { deploymentId: "dep-gpai-assistant-001", profile: "gpai-only" },
      aiSystem: FIXTURE.gpaiOnlyPack.aiSystem,
      gpaiModel: FIXTURE.gpaiOnlyPack.gpaiModel,
      oversightEvents: FIXTURE.gpaiOnlyPack.oversightEvents,
    });
    expect(pack.schema).toBe(AI_GOVERNANCE_PACK_SCHEMA);
    expect(() =>
      createAiGovernancePack({
        packId: "pack-wrong-deployment",
        createdAt: "2026-12-21T13:00:00Z",
        deployment: { deploymentId: "dep-other-999", profile: "gpai-only" },
        aiSystem: FIXTURE.gpaiOnlyPack.aiSystem,
      }),
    ).toThrow(/cannot be reused across deployments/);
  });
});

describe("committed G9 fixture regeneration", () => {
  it("writes the G9 fixture tree when DIRGHA_WRITE_G9_FIXTURES=1", async () => {
    if (process.env.DIRGHA_WRITE_G9_FIXTURES !== "1") return;
    await writeG9FixtureTree(FIXTURE_ROOT);
    const written = await readFile(join(FIXTURE_ROOT, "pack.gpai-only.json"), "utf8");
    expect(written).toBe(`${JSON.stringify(FIXTURE.gpaiOnlyPack, null, 2)}\n`);
  });
});
