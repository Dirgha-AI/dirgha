/**
 * Direct contract tests for the AI governance pack verifier
 * (`src/evidence/ai-governance-verify.ts`): valid pack, unsigned record,
 * missing required GPAI record, input validation and the text renderer.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  renderAiGovernanceReportText,
  verifyAiGovernancePack,
} from "../ai-governance-verify.js";
import { AI_GOVERNANCE_VERIFICATION_SCHEMA } from "../ai-governance.js";
import { ReleaseInputError } from "../release-dossier.js";
import { G9_FIXTURE_NOW, buildG9FixturePackage } from "./support/g9-fixtures.js";

const FIXTURE = buildG9FixturePackage();

function verify(pack: unknown, options: Parameters<typeof verifyAiGovernancePack>[2] = {}) {
  return verifyAiGovernancePack(pack, FIXTURE.trustStore, {
    now: G9_FIXTURE_NOW,
    ...options,
  });
}

function failedCheckIds(report: { checks: Array<{ id: string; result: string }> }): string[] {
  return report.checks.filter((check) => check.result === "FAIL").map((check) => check.id);
}

describe("verifyAiGovernancePack", () => {
  it("verifies and completes the GPAI-only fixture pack", () => {
    const report = verify(FIXTURE.gpaiOnlyPack);
    expect(report.schema).toBe(AI_GOVERNANCE_VERIFICATION_SCHEMA);
    expect(report.packId).toBe(FIXTURE.gpaiOnlyPack.packId);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.deployment).toEqual({
      deploymentId: "dep-gpai-assistant-001",
      profile: "gpai-only",
    });
    expect(report.classification.decision).toBe("GPAI_ONLY");
    expect(report.missingFields).toEqual([]);
    expect(failedCheckIds(report)).toEqual([]);
    expect(report.checks.some((check) => check.id === "signature.ai_system" && check.result === "PASS"))
      .toBe(true);
    expect(report.limitations.length).toBeGreaterThan(0);
  });

  it("fails verification for an unsigned AI system record", () => {
    const unsigned = {
      ...FIXTURE.gpaiOnlyPack,
      aiSystem: { ...FIXTURE.gpaiOnlyPack.aiSystem, signature: null },
    };
    const report = verify(unsigned);
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("signature.ai_system");
  });

  it("reports an incomplete pack when the required GPAI model record is missing", () => {
    const { gpaiModel: _gpaiModel, ...withoutGpai } = FIXTURE.gpaiOnlyPack;
    const report = verify(withoutGpai);
    expect(report.complete).toBe(false);
    expect(report.missingFields).toContain("gpaiModel");
    expect(failedCheckIds(report)).toContain("gpai_model.required");
  });

  it("rejects malformed input instead of returning a report", () => {
    expect(() => verify(null)).toThrow(ReleaseInputError);
    expect(() => verify({ ...FIXTURE.gpaiOnlyPack, schema: "wrong/1" })).toThrow(ReleaseInputError);
    expect(() => verify(FIXTURE.gpaiOnlyPack, { now: "not-a-time" })).toThrow(ReleaseInputError);
    expect(() =>
      verifyAiGovernancePack(FIXTURE.gpaiOnlyPack, { schema: "wrong/1", keys: [] }),
    ).toThrow(ReleaseInputError);
  });

  it("does not verify a pack whose deployment differs from the signed record", () => {
    const mismatched = {
      ...FIXTURE.gpaiOnlyPack,
      deployment: { deploymentId: "dep-other-001", profile: "gpai-only" as const },
    };
    const report = verify(mismatched);
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report).length).toBeGreaterThan(0);
  });
});

describe("renderAiGovernanceReportText", () => {
  it("renders the schema, pack id, legal conformance and trust caveats", () => {
    const report = verify(FIXTURE.gpaiOnlyPack);
    const text = renderAiGovernanceReportText(report);
    expect(text).toContain("AI governance pack verification");
    expect(text).toContain(FIXTURE.gpaiOnlyPack.packId);
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("trustedTime: false");
  });
});
