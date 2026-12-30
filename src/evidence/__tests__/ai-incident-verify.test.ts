/**
 * Direct contract tests for the AI incident verifiers
 * (`src/evidence/ai-incident-verify.ts`): full incident verification with
 * optional links, controlled log export verification, tamper refusal and the
 * text renderers.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  renderAiIncidentVerificationText,
  renderAiLogVerificationText,
  verifyAiIncident,
  verifyAiLogExport,
} from "../ai-incident-verify.js";
import { AI_INCIDENT_VERIFICATION_SCHEMA, AI_LOG_VERIFICATION_SCHEMA } from "../ai-incident.js";
import { ReleaseInputError } from "../release-dossier.js";
import { G13_FIXTURE_NOW, buildG13FixturePackage } from "./support/g13-fixtures.js";

const FIXTURE = buildG13FixturePackage();

function verifyIncident(
  record: unknown = FIXTURE.incident,
  options: Parameters<typeof verifyAiIncident>[1] = {},
) {
  return verifyAiIncident(record, {
    now: G13_FIXTURE_NOW,
    trustStore: FIXTURE.trustStore,
    ...options,
  });
}

function failedCheckIds(report: { checks: Array<{ id: string; result: string }> }): string[] {
  return report.checks.filter((check) => check.result === "FAIL").map((check) => check.id);
}

describe("verifyAiIncident", () => {
  it("verifies and completes the fixture with case link, log export and draft", () => {
    const report = verifyIncident(FIXTURE.incident, {
      logExport: FIXTURE.logExport,
      case: FIXTURE.g4Case,
      timeline: FIXTURE.g4Timeline,
      draft: FIXTURE.draft,
    });
    expect(report.schema).toBe(AI_INCIDENT_VERIFICATION_SCHEMA);
    expect(report.incidentId).toBe(FIXTURE.incident.incidentId);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.externalFiling).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.role).toMatchObject({ role: "PROVIDER", highRisk: true });
    expect(report.severity).toBe("SERIOUS_INCIDENT");
    expect(report.missingFields).toEqual([]);
    expect(report.logExport).toMatchObject({ verified: true, complete: true, recordCount: 5 });
    expect(report.draft).toMatchObject({ status: "DRAFT", complete: true });
    expect(report.caseLink).toMatchObject({ incidentId: "INC-2026-12-27-001", verified: true });
    expect(failedCheckIds(report)).toEqual([]);
  });

  it("warns about missing optional links when only the incident is supplied", () => {
    const report = verifyIncident(FIXTURE.incident);
    expect(report.verified).toBe(true);
    expect(report.logExport).toBeNull();
    expect(report.draft).toBeNull();
    expect(report.caseLink).toMatchObject({ verified: null });
    expect(report.warnings.some((warning) => warning.startsWith("logs.not_supplied"))).toBe(true);
  });

  it("fails verification on a tampered or unsigned incident", () => {
    const tampered = structuredClone(FIXTURE.incident);
    tampered.title = "Tampered";
    expect(failedCheckIds(verifyIncident(tampered))).toContain("signature.incident");

    const unsigned = structuredClone(FIXTURE.incident);
    unsigned.signature = null;
    expect(failedCheckIds(verifyIncident(unsigned))).toContain("signature.incident");
  });

  it("rejects malformed input and bad clocks", () => {
    expect(() => verifyAiIncident(FIXTURE.incident, { now: "not-a-time" })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      verifyAiIncident({ ...FIXTURE.incident, schema: "evidence.ai-incident/2" }, {
        now: G13_FIXTURE_NOW,
        trustStore: FIXTURE.trustStore,
      }),
    ).toThrow(ReleaseInputError);
  });
});

describe("verifyAiLogExport", () => {
  it("verifies a controlled export bound to its incident", () => {
    const report = verifyAiLogExport(FIXTURE.logExport, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
      incident: FIXTURE.incident,
    });
    expect(report.schema).toBe(AI_LOG_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.externalFiling).toBe(false);
    expect(report.recordCount).toBe(5);
    expect(report.reissuedLogicalIds).toEqual(["evt-0001"]);
    expect(failedCheckIds(report)).toEqual([]);
  });

  it("reports an export bound to a different incident as unverified", () => {
    const report = verifyAiLogExport(FIXTURE.logExport, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
      incident: FIXTURE.unknownIncident,
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("logs.incident_binding");
  });

  it("reports incomplete exports when a required field is missing", () => {
    const report = verifyAiLogExport(FIXTURE.unknownLogExport, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
      incident: FIXTURE.unknownIncident,
    });
    expect(report.complete).toBe(false);
    expect(report.missingFields).toEqual(["records[1].actor.identity"]);
  });

  it("flags a tampered record in the export chain", () => {
    const tampered = structuredClone(FIXTURE.logExport);
    tampered.records[0] = { ...tampered.records[0]!, logicalId: "tampered-logical-id" };
    const report = verifyAiLogExport(tampered, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
      incident: FIXTURE.incident,
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report).length).toBeGreaterThan(0);
  });
});

describe("AI incident text renderers", () => {
  it("renders the incident verification with trust caveats", () => {
    const text = renderAiIncidentVerificationText(verifyIncident(FIXTURE.incident));
    expect(text).toContain(FIXTURE.incident.incidentId);
    expect(text).toContain("Trusted time: false");
  });

  it("renders the log export verification", () => {
    const report = verifyAiLogExport(FIXTURE.logExport, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
      incident: FIXTURE.incident,
    });
    const text = renderAiLogVerificationText(report);
    expect(text).toContain("Trusted time: false");
    expect(text.length).toBeGreaterThan(40);
  });
});
