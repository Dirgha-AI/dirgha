/**
 * Direct contract tests for the incident case verifier
 * (`src/evidence/incident-verify.ts`): full case + timeline verification,
 * truncation/reorder/tamper refusal, optional report stage and the text
 * renderers.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  renderIncidentDeadlinesText,
  renderIncidentVerificationText,
  verifyIncidentCase,
} from "../incident-verify.js";
import { INCIDENT_VERIFICATION_SCHEMA } from "../incident.js";
import { ReleaseInputError } from "../release-dossier.js";
import { G4_FIXTURE_NOW, buildG4FixturePackage } from "./support/g4-fixtures.js";

const FIXTURE = buildG4FixturePackage();

function verify(
  incident: unknown = FIXTURE.incident,
  timeline: unknown = FIXTURE.timeline,
  options: Parameters<typeof verifyIncidentCase>[3] = {},
) {
  return verifyIncidentCase(incident, timeline, FIXTURE.trustStore, {
    now: G4_FIXTURE_NOW,
    ...options,
  });
}

function failedCheckIds(report: { checks: Array<{ id: string; result: string }> }): string[] {
  return report.checks.filter((check) => check.result === "FAIL").map((check) => check.id);
}

describe("verifyIncidentCase", () => {
  it("verifies and completes the committed incident case and timeline", () => {
    const report = verify();
    expect(report.schema).toBe(INCIDENT_VERIFICATION_SCHEMA);
    expect(report.incidentId).toBe(FIXTURE.incident.incidentId);
    expect(report.verified).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.externalFiling).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.classification.status).toBe("CLASSIFIED");
    expect(report.deadlines.length).toBeGreaterThan(0);
    expect(failedCheckIds(report)).toEqual([]);
  });

  it("fails verification on a truncated, reordered or tampered timeline", () => {
    const truncated = verify(FIXTURE.incident, FIXTURE.timeline.slice(0, -1));
    expect(truncated.verified).toBe(false);
    expect(failedCheckIds(truncated)).toContain("timeline.head");

    const reordered = [...FIXTURE.timeline];
    const second = reordered[1]!;
    reordered[1] = reordered[2]!;
    reordered[2] = second;
    const reorderedReport = verify(FIXTURE.incident, reordered);
    expect(reorderedReport.verified).toBe(false);
    expect(failedCheckIds(reorderedReport)).toEqual(
      expect.arrayContaining(["timeline.sequence", "timeline.link", "timeline.head"]),
    );

    const tampered = structuredClone(FIXTURE.timeline);
    tampered[0]!.summary = "Tampered summary";
    const tamperedReport = verify(FIXTURE.incident, tampered);
    expect(tamperedReport.verified).toBe(false);
    expect(failedCheckIds(tamperedReport)).toEqual(
      expect.arrayContaining(["timeline.hash", "signature.timeline", "timeline.head"]),
    );
  });

  it("fails verification for an unsigned incident or an unsigned timeline event", () => {
    const unsigned = structuredClone(FIXTURE.incident);
    unsigned.signature = null;
    expect(failedCheckIds(verify(unsigned))).toContain("signature.case");

    const unsignedEvent = structuredClone(FIXTURE.timeline);
    unsignedEvent[0]!.signature = null;
    expect(failedCheckIds(verify(FIXTURE.incident, unsignedEvent))).toContain(
      "signature.timeline",
    );
  });

  it("rejects malformed input and bad clocks", () => {
    expect(() => verify(FIXTURE.incident, FIXTURE.timeline, { now: "not-a-time" })).toThrow(
      ReleaseInputError,
    );
    expect(() => verify({ ...FIXTURE.incident, schema: "evidence.incident/2" })).toThrow(
      ReleaseInputError,
    );
  });
});

describe("incident text renderers", () => {
  it("renders the verification report and deadlines text", () => {
    const report = verify();
    const text = renderIncidentVerificationText(report);
    expect(text).toContain(FIXTURE.incident.incidentId);
    expect(text).toContain("Trusted time: false");
    const deadlines = renderIncidentDeadlinesText(report.deadlines);
    expect(deadlines.length).toBeGreaterThan(0);
  });
});
