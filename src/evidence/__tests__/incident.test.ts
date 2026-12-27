/**
 * Offline tests for Trace-Safety G4: incident case model, append-only signed
 * timeline, per-regime classification/deadline engine, escaped DORA report
 * pack drafts and offline verification.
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
  G4_FIXTURE_NOW,
  G4_KEY_IDS,
  buildG4FixturePackage,
  writeG4FixtureTree,
  type G4FixturePackage,
} from "./support/g4-fixtures.js";
import {
  INCIDENT_CASE_SCHEMA,
  INCIDENT_NOTIFICATION_STAGES,
  INCIDENT_REPORT_PACK_SCHEMA,
  INCIDENT_TIMELINE_EVENT_SCHEMA,
  INCIDENT_VERIFICATION_SCHEMA,
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  addMonthsUtc,
  appendIncidentTimelineEvent,
  buildIncidentReportPack,
  classificationSummary,
  classifyIncident,
  computeIncidentDeadlines,
  createIncidentCase,
  createIncidentTimelineEvent,
  escapeIncidentReportText,
  parseDoraExtensionOptions,
  parseIncidentCase,
  parseIncidentReportPack,
  parseIncidentTimelineInput,
  releaseKeyValidityError,
  renderIncidentVerificationText,
  signIncidentCase,
  signIncidentReportPack,
  signIncidentTimelineEvent,
  timelineHeadFor,
  timestampMs,
  verifyIncidentCase,
  type IncidentCase,
  type IncidentCaseInput,
  type IncidentClassificationDecision,
  type IncidentVerificationReport,
} from "../index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "fixtures", "trace-safety-g4");
const FIXTURE: G4FixturePackage = buildG4FixturePackage();
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function doraDecision(
  overrides: Partial<IncidentClassificationDecision> = {},
): IncidentClassificationDecision {
  return {
    regime: "DORA",
    applicable: true,
    status: "CLASSIFIED",
    severity: "MAJOR",
    criteria: ["critical_services_affected"],
    rationale: "major ICT incident under 2024/1772 criteria",
    classifiedBy: "incident-owner@example.test",
    classifiedAt: "2026-12-27T07:00:00Z",
    ...overrides,
  };
}

function gdprDecision(
  overrides: Partial<IncidentClassificationDecision> = {},
): IncidentClassificationDecision {
  return {
    regime: "GDPR",
    applicable: true,
    status: "CLASSIFIED",
    severity: "SIGNIFICANT",
    rationale: "personal data breach with risk to rights and freedoms",
    classifiedBy: "dpo@example.test",
    classifiedAt: "2026-12-27T07:15:00Z",
    ...overrides,
  };
}

function nis2Decision(
  overrides: Partial<IncidentClassificationDecision> = {},
): IncidentClassificationDecision {
  return {
    regime: "NIS2_BSIG",
    applicable: true,
    status: "CLASSIFIED",
    severity: "SIGNIFICANT",
    rationale: "significant incident for a covered BSIG entity",
    classifiedBy: "incident-owner@example.test",
    classifiedAt: "2026-12-27T07:20:00Z",
    ...overrides,
  };
}

function craDecision(
  overrides: Partial<IncidentClassificationDecision> = {},
): IncidentClassificationDecision {
  return {
    regime: "CRA",
    applicable: true,
    status: "CLASSIFIED",
    severity: "SIGNIFICANT",
    track: "VULNERABILITY",
    rationale: "actively exploited vulnerability in a product with digital elements",
    classifiedBy: "psirt@example.test",
    classifiedAt: "2026-12-27T07:25:00Z",
    ...overrides,
  };
}

function aiActDecision(
  overrides: Partial<IncidentClassificationDecision> = {},
): IncidentClassificationDecision {
  return {
    regime: "AI_ACT",
    applicable: true,
    status: "CLASSIFIED",
    severity: "MAJOR",
    aiActCategory: "SERIOUS_INCIDENT",
    rationale: "serious incident of a high-risk AI system",
    classifiedBy: "ai-owner@example.test",
    classifiedAt: "2026-12-27T07:30:00Z",
    ...overrides,
  };
}

function makeCase(
  overrides: Partial<IncidentCaseInput> = {},
  decisions: IncidentClassificationDecision[] = [doraDecision()],
): IncidentCase {
  const base = structuredClone(FIXTURE.incident);
  let incident = createIncidentCase({
    incidentId: base.incidentId,
    createdAt: base.createdAt,
    title: base.title,
    summary: base.summary,
    release: base.release,
    model: base.model,
    environment: base.environment,
    trigger: base.trigger,
    owner: base.owner,
    evidenceRefs: base.evidenceRefs,
    impact: base.impact,
    origin: base.origin,
    continuity: base.continuity,
    recovery: base.recovery,
    rootCause: base.rootCause,
    preventionActions: base.preventionActions,
    unknowns: base.unknowns,
    notifications: base.notifications,
    ...overrides,
  });
  for (const decision of decisions) incident = classifyIncident(incident, decision);
  return incident;
}

function deadlineFor(
  incident: IncidentCase,
  id: string,
  now: string = G4_FIXTURE_NOW,
  doraExtension?: Parameters<typeof computeIncidentDeadlines>[1] extends infer O
    ? O extends { doraExtension?: infer E }
      ? E
      : never
    : never,
) {
  const deadlines = computeIncidentDeadlines(incident, { now, doraExtension });
  const found = deadlines.find((deadline) => deadline.id === id);
  if (!found) throw new Error(`deadline not found: ${id}`);
  return found;
}

function verify(
  incident: IncidentCase = FIXTURE.incident,
  timeline: unknown = FIXTURE.timeline,
  options: Parameters<typeof verifyIncidentCase>[3] = {},
): IncidentVerificationReport {
  return verifyIncidentCase(incident, timeline, FIXTURE.trustStore, {
    now: G4_FIXTURE_NOW,
    ...options,
  });
}

function failedCheckIds(report: IncidentVerificationReport): string[] {
  return report.checks.filter((check) => check.result === "FAIL").map((check) => check.id);
}

describe("incident case model", () => {
  it("creates, parses, signs and verifies a complete incident case", () => {
    const incident = FIXTURE.incident;
    expect(incident.schema).toBe(INCIDENT_CASE_SCHEMA);
    expect(incident.release.releaseId).toBe("rel-fixture-2026-12-26");
    expect(incident.model?.modelId).toBe("dirgha-fixture-model");
    expect(incident.environment.instanceId).toBe("inst-fixture-prod-01");
    expect(incident.trigger.kind).toBe("anomaly");
    expect(incident.owner.identity).toBe("incident-owner@example.test");
    expect(incident.evidenceRefs.map((ref) => ref.kind)).toContain("tool-trace");
    expect(incident.rootCause.status).toBe("CONFIRMED");
    expect(incident.classification.status).toBe("CLASSIFIED");
    expect(incident.classification.severity).toBe("MAJOR");
    expect(incident.timelineHead.count).toBe(FIXTURE.timeline.length);
    expect(parseIncidentCase(incident)).toEqual(incident);
  });

  it("rejects malformed cases, unknown fields and unsafe evidence paths", () => {
    expect(() => parseIncidentCase({ ...FIXTURE.incident, schema: "evidence.incident/2" })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseIncidentCase({ ...FIXTURE.incident, unexpected: true })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      parseIncidentCase({
        ...FIXTURE.incident,
        release: { releaseId: "rel", releaseDigest: "not-a-digest" },
      }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      parseIncidentCase({
        ...FIXTURE.incident,
        evidenceRefs: [
          { id: "ev-a", kind: "log", digest: `sha256:${"a".repeat(64)}`, ref: "../escape" },
        ],
      }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      parseIncidentCase({
        ...FIXTURE.incident,
        evidenceRefs: [
          { id: "ev-a", kind: "log", digest: `sha256:${"a".repeat(64)}` },
          { id: "ev-a", kind: "log", digest: `sha256:${"b".repeat(64)}` },
        ],
      }),
    ).toThrow(ReleaseInputError);
  });

  it("preserves explicit unknowns and root-cause evidence refs", () => {
    const incident = FIXTURE.unknownIncident;
    expect(incident.unknowns.map((unknown) => unknown.field)).toEqual([
      "2.9",
      "impact.clientsAffected",
      "impact.serviceDowntimeHours",
      "rootCause.summary",
      "preventionActions",
    ]);
    expect(incident.impact.clientsAffected).toBeNull();
    expect(incident.rootCause.status).toBe("SUSPECTED");
    expect(incident.rootCause.evidenceRefs).toEqual(["ev-tool-trace", "ev-decision-receipt"]);
  });
});

describe("classification workflow", () => {
  it("starts pending and moves to classified with the highest applicable severity", () => {
    const pending = makeCase({}, []);
    expect(pending.classification.status).toBe("PENDING");
    expect(pending.classification.severity).toBe("UNCLASSIFIED");
    expect(classificationSummary(pending.classification)).toEqual({
      status: "PENDING",
      severity: "UNCLASSIFIED",
    });

    const dora = classifyIncident(pending, doraDecision());
    expect(dora.classification.status).toBe("CLASSIFIED");
    expect(dora.classification.severity).toBe("MAJOR");
    expect(dora.classification.history).toHaveLength(1);

    const gdpr = classifyIncident(dora, gdprDecision());
    expect(gdpr.classification.severity).toBe("MAJOR");
    expect(gdpr.classification.history).toHaveLength(2);
    expect(gdpr.classification.regimes.DORA?.severity).toBe("MAJOR");
    expect(gdpr.classification.regimes.GDPR?.severity).toBe("SIGNIFICANT");
  });

  it("appends reclassification history and recomputes severity", () => {
    const dora = classifyIncident(makeCase({}, []), doraDecision());
    const reclassified = classifyIncident(
      dora,
      doraDecision({
        severity: "SIGNIFICANT",
        criteria: ["duration_service_downtime"],
        rationale: "reclassified after impact reassessment",
        classifiedAt: "2026-12-27T09:00:00Z",
      }),
    );
    expect(reclassified.classification.history).toHaveLength(2);
    expect(reclassified.classification.regimes.DORA?.severity).toBe("SIGNIFICANT");
    expect(reclassified.classification.severity).toBe("SIGNIFICANT");
    expect(reclassified.classification.history[0]?.severity).toBe("MAJOR");
  });

  it("treats all-not-applicable decisions as classified MINOR", () => {
    const incident = makeCase({}, [
      {
        regime: "DORA",
        applicable: false,
        status: "NOT_APPLICABLE",
        rationale: "not a major incident",
        classifiedBy: "incident-owner@example.test",
        classifiedAt: "2026-12-27T07:00:00Z",
      },
    ]);
    expect(incident.classification.status).toBe("CLASSIFIED");
    expect(incident.classification.severity).toBe("MINOR");
  });

  it("enforces regime-specific classification requirements", () => {
    const pending = makeCase({}, []);
    expect(() =>
      classifyIncident(pending, doraDecision({ criteria: undefined })),
    ).toThrow(ReleaseInputError);
    expect(() =>
      classifyIncident(pending, craDecision({ track: undefined })),
    ).toThrow(ReleaseInputError);
    expect(() =>
      classifyIncident(pending, aiActDecision({ aiActCategory: undefined })),
    ).toThrow(ReleaseInputError);
    expect(() =>
      classifyIncident(
        pending,
        doraDecision({ applicable: false, status: "NOT_APPLICABLE", severity: "MAJOR" }),
      ),
    ).toThrow(ReleaseInputError);
    expect(() =>
      classifyIncident(
        pending,
        doraDecision({ applicable: true, status: "NOT_APPLICABLE" }),
      ),
    ).toThrow(ReleaseInputError);
    expect(() =>
      classifyIncident(pending, gdprDecision({ criteria: ["data_losses"] })),
    ).toThrow(ReleaseInputError);
  });
});

describe("deadline engine", () => {
  it("computes the DORA initial deadline as min(awareness+24h, classification+4h)", () => {
    const incident = makeCase({
      trigger: {
        kind: "anomaly",
        source: "tool-trace",
        occurredAt: "2026-12-27T06:00:00Z",
        detectedAt: "2026-12-27T06:05:00Z",
        awarenessAt: "2026-12-27T06:10:00Z",
      },
      notifications: [],
    });
    const initial = deadlineFor(incident, "DORA:initial", "2026-12-27T09:00:00Z");
    expect(initial.dueAt).toBe("2026-12-27T11:00:00Z");
    expect(initial.status).toBe("PENDING");
    expect(initial.citation).toContain("2025/301");
    expect(initial.warningAt).toBe("2026-12-27T09:47:30Z");

    const due = deadlineFor(incident, "DORA:initial", "2026-12-27T10:30:00Z");
    expect(due.status).toBe("DUE");
    const overdue = deadlineFor(incident, "DORA:initial", "2026-12-27T11:00:01Z");
    expect(overdue.status).toBe("OVERDUE");
  });

  it("caps the DORA initial deadline at 24h after awareness when classification is within 24h", () => {
    const incident = makeCase({
      trigger: {
        kind: "anomaly",
        source: "tool-trace",
        occurredAt: "2026-12-27T06:00:00Z",
        detectedAt: "2026-12-27T06:05:00Z",
        awarenessAt: "2026-12-27T06:10:00Z",
      },
      notifications: [],
    }, [doraDecision({ classifiedAt: "2026-12-28T05:00:00Z" })]);
    const initial = deadlineFor(incident, "DORA:initial", "2026-12-28T05:30:00Z");
    expect(initial.dueAt).toBe("2026-12-28T06:10:00Z");
  });

  it("applies the Art. 5(2) four-hour rule when classification happens after 24h", () => {
    const incident = makeCase({
      trigger: {
        kind: "anomaly",
        source: "tool-trace",
        occurredAt: "2026-12-27T06:00:00Z",
        detectedAt: "2026-12-27T06:05:00Z",
        awarenessAt: "2026-12-27T06:10:00Z",
      },
      notifications: [],
    }, [doraDecision({ classifiedAt: "2026-12-28T07:00:00Z" })]);
    const initial = deadlineFor(incident, "DORA:initial", "2026-12-28T08:00:00Z");
    expect(initial.dueAt).toBe("2026-12-28T11:00:00Z");
    expect(initial.note).toContain("Art. 5(2)");
  });

  it("computes DORA intermediate 72h after initial submission and final one month after the latest intermediate", () => {
    const incident = makeCase({
      recovery: {
        ...FIXTURE.incident.recovery,
        recoveredAt: "2026-12-29T11:00:00Z",
      },
      notifications: [
        {
          id: "notif-dora-initial",
          regime: "DORA",
          stage: "initial",
          submittedAt: "2026-12-27T09:30:00Z",
        },
        {
          id: "notif-dora-intermediate",
          regime: "DORA",
          stage: "intermediate",
          submittedAt: "2026-12-29T12:00:00Z",
        },
        {
          id: "notif-dora-updated",
          regime: "DORA",
          stage: "updated_intermediate",
          submittedAt: "2026-12-30T08:00:00Z",
        },
      ],
    });
    const intermediate = deadlineFor(incident, "DORA:intermediate", "2026-12-29T13:00:00Z");
    expect(intermediate.dueAt).toBe("2026-12-30T09:30:00Z");
    expect(intermediate.status).toBe("MET");
    expect(intermediate.submittedAt).toBe("2026-12-29T12:00:00Z");

    const updated = deadlineFor(incident, "DORA:updated_intermediate", "2026-12-30T09:00:00Z");
    expect(updated.dueAt).toBe("2026-12-29T11:00:00Z");
    expect(updated.status).toBe("LATE");

    const final = deadlineFor(incident, "DORA:final", "2026-12-30T09:00:00Z");
    expect(final.anchorAt).toBe("2026-12-30T08:00:00Z");
    expect(final.dueAt).toBe("2027-01-30T08:00:00Z");
    expect(final.status).toBe("PENDING");
  });

  it("marks DORA intermediate and final as awaiting trigger before submissions", () => {
    const incident = makeCase({ notifications: [] });
    const intermediate = deadlineFor(incident, "DORA:intermediate");
    expect(intermediate.dueAt).toBeNull();
    expect(intermediate.status).toBe("AWAITING_TRIGGER");
    const final = deadlineFor(incident, "DORA:final");
    expect(final.dueAt).toBeNull();
    expect(final.status).toBe("AWAITING_TRIGGER");
  });

  it("leaves the DORA initial deadline unknown when awareness is unknown", () => {
    const incident = makeCase({
      trigger: {
        kind: "anomaly",
        source: "tool-trace",
        occurredAt: null,
        detectedAt: "2026-12-27T06:05:00Z",
        awarenessAt: null,
      },
      notifications: [],
    });
    const initial = deadlineFor(incident, "DORA:initial");
    expect(initial.dueAt).toBeNull();
    expect(initial.status).toBe("UNKNOWN");
    expect(initial.note).toBe("awareness time unknown");
  });

  it("marks a late submission as LATE", () => {
    const incident = makeCase({
      notifications: [
        {
          id: "notif-dora-initial",
          regime: "DORA",
          stage: "initial",
          submittedAt: "2026-12-27T12:00:00Z",
        },
      ],
    });
    const initial = deadlineFor(incident, "DORA:initial", "2026-12-27T13:00:00Z");
    expect(initial.status).toBe("LATE");
  });

  it("computes the DORA Art. 5(4) weekend/bank-holiday extension when eligible", () => {
    const incident = makeCase({ notifications: [] });
    const noExtension = deadlineFor(incident, "DORA:initial", G4_FIXTURE_NOW, {
      eligible: false,
    });
    expect(noExtension.extendedDueAt).toBeNull();

    const extended = deadlineFor(incident, "DORA:initial", G4_FIXTURE_NOW, {
      eligible: true,
      utcOffsetMinutes: 60,
    });
    expect(extended.dueAt).toBe("2026-12-27T11:00:00Z");
    expect(extended.extendedDueAt).toBe("2026-12-28T11:00:00Z");

    const holiday = deadlineFor(incident, "DORA:initial", G4_FIXTURE_NOW, {
      eligible: true,
      utcOffsetMinutes: 60,
      holidays: ["2026-12-28"],
    });
    expect(holiday.extendedDueAt).toBe("2026-12-29T11:00:00Z");
  });

  it("applies the Art. 5(4) extension to operative status, warnings and draft deadline lines", () => {
    const extension = { eligible: true, utcOffsetMinutes: 60 };
    const incident = makeCase({ notifications: [] });
    const due = deadlineFor(incident, "DORA:initial", "2026-12-28T08:00:00Z", extension);
    expect(due.dueAt).toBe("2026-12-27T11:00:00Z");
    expect(due.extendedDueAt).toBe("2026-12-28T11:00:00Z");
    expect(due.status).toBe("DUE");
    expect(deadlineFor(incident, "DORA:initial", "2026-12-28T02:00:00Z", extension).status).toBe(
      "PENDING",
    );
    expect(deadlineFor(incident, "DORA:initial", "2026-12-28T12:00:00Z", extension).status).toBe(
      "OVERDUE",
    );

    const submitted = makeCase({
      notifications: [
        {
          id: "notif-dora-initial",
          regime: "DORA",
          stage: "initial",
          submittedAt: "2026-12-28T10:00:00Z",
        },
      ],
    });
    const met = deadlineFor(submitted, "DORA:initial", "2026-12-28T10:30:00Z", extension);
    expect(met.status).toBe("MET");
    expect(met.extendedDueAt).toBe("2026-12-28T11:00:00Z");

    const pack = buildIncidentReportPack(incident, {
      stage: "initial",
      reportContext: FIXTURE.reportContext,
      now: "2026-12-28T08:00:00Z",
      doraExtension: extension,
    });
    expect(pack.deadline?.status).toBe("DUE");
    expect(pack.deadline?.extendedDueAt).toBe("2026-12-28T11:00:00Z");
    expect(pack.draftText).toContain("(extended: 2026-12-28T11:00:00Z)");
    expect(pack.draftHtml).toContain("(extended: 2026-12-28T11:00:00Z)");

    const signed = signIncidentCase(incident, FIXTURE.keys.incident, G4_KEY_IDS.incident);
    const dueReport = verify(signed, [], { now: "2026-12-28T08:00:00Z", doraExtension: extension });
    expect(dueReport.verified).toBe(true);
    expect(dueReport.deadlineWarnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "DORA:initial", status: "DUE" })]),
    );
    const pendingReport = verify(signed, [], {
      now: "2026-12-28T02:00:00Z",
      doraExtension: extension,
    });
    expect(pendingReport.deadlineWarnings.some((warning) => warning.id === "DORA:initial")).toBe(
      false,
    );
    const overdueReport = verify(signed, [], {
      now: "2026-12-28T12:00:00Z",
      doraExtension: extension,
    });
    expect(overdueReport.deadlineWarnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "DORA:initial", status: "OVERDUE" })]),
    );
  });

  it("applies Art. 5(5)/(6) per-stage eligibility and excluded stages", () => {
    const incident = makeCase({
      notifications: [
        {
          id: "notif-dora-initial",
          regime: "DORA",
          stage: "initial",
          submittedAt: "2026-12-27T09:30:00Z",
        },
        {
          id: "notif-dora-intermediate",
          regime: "DORA",
          stage: "intermediate",
          submittedAt: "2026-12-30T09:30:00Z",
        },
      ],
    });
    const perStage = {
      eligible: { initial: false, intermediate: false, final: true },
      utcOffsetMinutes: 60,
    };
    const initial = deadlineFor(incident, "DORA:initial", G4_FIXTURE_NOW, perStage);
    expect(initial.extendedDueAt).toBeNull();
    expect(initial.dueAt).toBe("2026-12-27T11:00:00Z");
    const intermediate = deadlineFor(incident, "DORA:intermediate", G4_FIXTURE_NOW, perStage);
    expect(intermediate.extendedDueAt).toBeNull();
    const final = deadlineFor(incident, "DORA:final", G4_FIXTURE_NOW, perStage);
    expect(final.dueAt).toBe("2027-01-30T09:30:00Z");
    expect(final.extendedDueAt).toBe("2027-02-01T11:00:00Z");

    const excluded = {
      eligible: true,
      excludedStages: ["initial", "intermediate"],
      utcOffsetMinutes: 60,
    };
    expect(deadlineFor(incident, "DORA:initial", G4_FIXTURE_NOW, excluded).extendedDueAt).toBeNull();
    expect(
      deadlineFor(incident, "DORA:intermediate", G4_FIXTURE_NOW, excluded).extendedDueAt,
    ).toBeNull();
    expect(deadlineFor(incident, "DORA:final", G4_FIXTURE_NOW, excluded).extendedDueAt).toBe(
      "2027-02-01T11:00:00Z",
    );

    expect(() => parseDoraExtensionOptions({ eligible: true, excludedStages: ["bogus"] })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseDoraExtensionOptions({ eligible: { initial: true, bogus: true } })).toThrow(
      ReleaseInputError,
    );
  });

  it("computes the GDPR 72h clock and not-applicable MINOR classification", () => {
    const incident = makeCase({ notifications: [] }, [gdprDecision()]);
    const gdpr = deadlineFor(incident, "GDPR:authority_notification", "2026-12-27T09:00:00Z");
    expect(gdpr.dueAt).toBe("2026-12-30T06:10:00Z");
    expect(gdpr.citation).toBe("GDPR Art. 33(1)");
    expect(gdpr.status).toBe("PENDING");

    const minor = makeCase({}, [gdprDecision({ severity: "MINOR" })]);
    const notApplicable = deadlineFor(minor, "GDPR:authority_notification");
    expect(notApplicable.status).toBe("NOT_APPLICABLE");
    expect(notApplicable.dueAt).toBeNull();
  });

  it("computes NIS2/BSIG 24h, 72h and one-month clocks", () => {
    const incident = makeCase(
      {
        notifications: [
          {
            id: "notif-nis2-72h",
            regime: "NIS2_BSIG",
            stage: "notification_72h",
            submittedAt: "2026-12-29T10:00:00Z",
          },
        ],
      },
      [nis2Decision()],
    );
    const early = deadlineFor(incident, "NIS2_BSIG:early_warning", "2026-12-27T09:00:00Z");
    expect(early.dueAt).toBe("2026-12-28T06:10:00Z");
    const notification = deadlineFor(
      incident,
      "NIS2_BSIG:notification_72h",
      "2026-12-27T09:00:00Z",
    );
    expect(notification.dueAt).toBe("2026-12-30T06:10:00Z");
    expect(notification.status).toBe("MET");
    const final = deadlineFor(incident, "NIS2_BSIG:final", "2026-12-29T11:00:00Z");
    expect(final.dueAt).toBe("2027-01-29T10:00:00Z");
    expect(final.status).toBe("PENDING");
  });

  it("computes CRA 24h/72h and the vulnerability 14-day final after a remedy is available", () => {
    const incident = makeCase(
      {
        recovery: { ...FIXTURE.incident.recovery, remedyAvailableAt: "2026-12-27T08:20:00Z" },
        notifications: [],
      },
      [craDecision({ track: "VULNERABILITY" })],
    );
    const early = deadlineFor(incident, "CRA:early_warning", "2026-12-27T09:00:00Z");
    expect(early.dueAt).toBe("2026-12-28T06:10:00Z");
    const notification = deadlineFor(incident, "CRA:notification_72h", "2026-12-27T09:00:00Z");
    expect(notification.dueAt).toBe("2026-12-30T06:10:00Z");
    const final = deadlineFor(incident, "CRA:final", "2026-12-27T09:00:00Z");
    expect(final.dueAt).toBe("2027-01-10T08:20:00Z");
    expect(final.citation).toBe("CRA Art. 14(2)(c)");
  });

  it("computes the CRA severe-incident final one month after the 72h notification", () => {
    const incident = makeCase(
      {
        notifications: [
          {
            id: "notif-cra-72h",
            regime: "CRA",
            stage: "notification_72h",
            submittedAt: "2026-12-28T10:00:00Z",
          },
        ],
      },
      [craDecision({ track: "INCIDENT" })],
    );
    const final = deadlineFor(incident, "CRA:final", "2026-12-28T11:00:00Z");
    expect(final.dueAt).toBe("2027-01-28T10:00:00Z");
    expect(final.citation).toBe("CRA Art. 14(4)(c)");
  });

  it("computes AI Act 15-day, 2-day and 10-day clocks by category", () => {
    const serious = makeCase({ notifications: [] }, [
      aiActDecision({ aiActCategory: "SERIOUS_INCIDENT" }),
    ]);
    expect(deadlineFor(serious, "AI_ACT:serious_incident_notification").dueAt).toBe(
      "2027-01-11T06:10:00Z",
    );
    const widespread = makeCase({ notifications: [] }, [
      aiActDecision({ aiActCategory: "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE" }),
    ]);
    expect(deadlineFor(widespread, "AI_ACT:serious_incident_notification").dueAt).toBe(
      "2026-12-29T06:10:00Z",
    );
    const death = makeCase({ notifications: [] }, [
      aiActDecision({ aiActCategory: "DEATH" }),
    ]);
    expect(deadlineFor(death, "AI_ACT:serious_incident_notification").dueAt).toBe(
      "2027-01-06T06:10:00Z",
    );
  });

  it("adds calendar months in UTC with month-end clamping", () => {
    expect(addMonthsUtc("2026-01-31T10:00:00Z", 1)).toBe("2026-02-28T10:00:00Z");
    expect(addMonthsUtc("2028-01-31T10:00:00Z", 1)).toBe("2028-02-29T10:00:00Z");
    expect(addMonthsUtc("2026-12-31T23:30:00Z", 1)).toBe("2027-01-31T23:30:00Z");
    expect(addMonthsUtc("2026-12-27T10:00:00Z", 1)).toBe("2027-01-27T10:00:00Z");
  });

  it("emits one NOT_APPLICABLE entry for a non-applicable regime", () => {
    const incident = makeCase({}, [
      {
        regime: "CRA",
        applicable: false,
        status: "NOT_APPLICABLE",
        rationale: "not in CRA scope",
        classifiedBy: "psirt@example.test",
        classifiedAt: "2026-12-27T07:25:00Z",
      },
    ]);
    const cra = deadlineFor(incident, "CRA:not_applicable");
    expect(cra.status).toBe("NOT_APPLICABLE");
    expect(cra.dueAt).toBeNull();
  });
});

describe("timeline integrity", () => {
  it("chains signed events and binds the head into the signed case", () => {
    const first = createIncidentTimelineEvent(
      {
        incidentId: FIXTURE.incident.incidentId,
        at: "2026-12-27T06:05:00Z",
        recordedAt: "2026-12-27T06:06:00Z",
        kind: "detection",
        actor: { identity: "monitor@example.test", keyId: G4_KEY_IDS.timeline },
        summary: "Anomaly detected",
        evidenceRefs: ["ev-tool-trace"],
      },
      null,
    );
    expect(first.schema).toBe(INCIDENT_TIMELINE_EVENT_SCHEMA);
    expect(first.seq).toBe(0);
    expect(first.previousEventHash).toBeNull();
    expect(first.eventHash).toMatch(/^sha256:[a-f0-9]{64}$/);

    const signedFirst = signIncidentTimelineEvent(
      first,
      FIXTURE.keys.timeline,
      G4_KEY_IDS.timeline,
    );
    const second = createIncidentTimelineEvent(
      {
        incidentId: FIXTURE.incident.incidentId,
        at: "2026-12-27T06:10:00Z",
        recordedAt: "2026-12-27T06:11:00Z",
        kind: "awareness",
        actor: { identity: "incident-owner@example.test", keyId: G4_KEY_IDS.timeline },
        summary: "Owner became aware",
        evidenceRefs: ["ev-tool-trace"],
      },
      signedFirst,
    );
    expect(second.seq).toBe(1);
    expect(second.previousEventHash).toBe(signedFirst.eventHash);
    expect(timelineHeadFor([signedFirst, second]).count).toBe(2);
  });

  it("appends events, updates timelineHead and re-signs the case", () => {
    const base = makeCase({}, [doraDecision()]);
    const appended = appendIncidentTimelineEvent(
      base,
      [],
      {
        at: "2026-12-27T06:05:00Z",
        recordedAt: "2026-12-27T06:06:00Z",
        kind: "detection",
        actor: { identity: "monitor@example.test", keyId: G4_KEY_IDS.timeline },
        summary: "Anomaly detected",
        evidenceRefs: ["ev-tool-trace"],
      },
      FIXTURE.keys.timeline,
      G4_KEY_IDS.timeline,
      FIXTURE.keys.incident,
      G4_KEY_IDS.incident,
    );
    expect(appended.case.timelineHead.count).toBe(1);
    expect(appended.case.signature?.kid).toBe(G4_KEY_IDS.incident);
    expect(appended.event.seq).toBe(0);
    const report = verify(appended.case, [appended.event]);
    expect(report.verified).toBe(true);
  });

  it("rejects appending an event that references an unknown evidence ref", () => {
    expect(() =>
      appendIncidentTimelineEvent(
        makeCase({}, [doraDecision()]),
        [],
        {
          at: "2026-12-27T06:05:00Z",
          recordedAt: "2026-12-27T06:06:00Z",
          kind: "detection",
          actor: { identity: "monitor@example.test" },
          summary: "Anomaly detected",
          evidenceRefs: ["ev-missing"],
        },
        FIXTURE.keys.timeline,
        G4_KEY_IDS.timeline,
        FIXTURE.keys.incident,
        G4_KEY_IDS.incident,
      ),
    ).toThrow(ReleaseInputError);
  });

  it("verifies the committed timeline and fails truncation, reorder and tamper", () => {
    expect(verify().verified).toBe(true);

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

  it("fails an event bound to another incident, recorded before it occurred, or unsigned", () => {
    const otherIncident = structuredClone(FIXTURE.timeline);
    otherIncident[0]!.incidentId = "INC-OTHER-001";
    const otherReport = verify(FIXTURE.incident, otherIncident);
    expect(failedCheckIds(otherReport)).toContain("timeline.incident");

    const badOrder = structuredClone(FIXTURE.timeline);
    badOrder[0]!.recordedAt = "2026-12-27T06:00:00Z";
    const orderReport = verify(FIXTURE.incident, badOrder);
    expect(failedCheckIds(orderReport)).toContain("timeline.recorded_order");

    const unsigned = structuredClone(FIXTURE.timeline);
    unsigned[0]!.signature = null;
    const unsignedReport = verify(FIXTURE.incident, unsigned);
    expect(failedCheckIds(unsignedReport)).toContain("signature.timeline");
  });

  it("warns when an event actor keyId differs from the signature kid", () => {
    const events = structuredClone(FIXTURE.timeline);
    events[0]!.actor.keyId = "different-key";
    const report = verify(FIXTURE.incident, events);
    expect(report.warnings).toContainEqual(expect.stringContaining("timeline.actor_keys"));
  });

  it("parses timeline JSON arrays and JSONL text", () => {
    expect(parseIncidentTimelineInput(FIXTURE.timeline)).toHaveLength(FIXTURE.timeline.length);
    const jsonl = FIXTURE.timeline.map((event) => JSON.stringify(event)).join("\n");
    expect(parseIncidentTimelineInput(jsonl)).toHaveLength(FIXTURE.timeline.length);
    expect(parseIncidentTimelineInput(JSON.stringify(FIXTURE.timeline))).toHaveLength(
      FIXTURE.timeline.length,
    );
    expect(() => parseIncidentTimelineInput("{not json")).toThrow(ReleaseInputError);
  });
});

describe("report pack drafts", () => {
  it("builds complete escaped DRAFT packs for initial, intermediate and final", () => {
    for (const stage of ["initial", "intermediate", "final"] as const) {
      const pack = FIXTURE.packs[stage];
      expect(pack.schema).toBe(INCIDENT_REPORT_PACK_SCHEMA);
      expect(pack.stage).toBe(stage);
      expect(pack.status).toBe("DRAFT");
      expect(pack.externalFiling).toBe(false);
      expect(pack.legal_conformance).toBe(LEGAL_CONFORMANCE);
      expect(pack.complete).toBe(true);
      expect(pack.missingFields).toEqual([]);
      expect(pack.draftText).toContain("DRAFT — NOT FILED — legal_conformance: NOT_ASSESSED");
      expect(pack.draftText).toContain("External filing: false");
      expect(pack.draftHtml).toContain("<!doctype html>");
      expect(pack.draftHtml).toContain("DRAFT");
      expect(pack.deadline?.regime).toBe("DORA");
      expect(pack.deadline?.stage).toBe(stage);
      expect(parseIncidentReportPack(pack)).toEqual(pack);
    }
  });

  it("preserves unknowns and prevents complete for each stage", () => {
    const initial = FIXTURE.unknownPacks.initial;
    expect(initial.complete).toBe(false);
    expect(initial.missingFields).toEqual(["2.9"]);
    expect(initial.unknowns).toHaveLength(5);
    expect(initial.draftText).toContain("[UNKNOWN: continuity plan activation not yet confirmed]");

    const intermediate = FIXTURE.unknownPacks.intermediate;
    expect(intermediate.complete).toBe(false);
    expect(intermediate.missingFields).toEqual(["3.4", "3.16"]);
    expect(intermediate.draftText).toContain("[UNKNOWN: client count not yet confirmed]");
    expect(intermediate.draftText).toContain("[UNKNOWN: downtime measurement pending]");

    const final = FIXTURE.unknownPacks.final;
    expect(final.complete).toBe(false);
    expect(final.missingFields).toEqual(["4.0", "4.5", "prevention_actions"]);
    expect(final.draftText).toContain("[UNKNOWN: root cause analysis in progress]");
    expect(final.draftText).toContain("[UNKNOWN: prevention actions not yet agreed]");
    expect(final.draftText).toContain("SUSPECTED [UNKNOWN: root cause not confirmed]");
  });

  it("requires confirmed root cause and prevention actions for a complete final report", () => {
    const suspected = makeCase({
      rootCause: { ...FIXTURE.incident.rootCause, status: "SUSPECTED" },
    });
    const suspectedPack = buildIncidentReportPack(suspected, {
      stage: "final",
      reportContext: FIXTURE.reportContext,
      now: G4_FIXTURE_NOW,
    });
    expect(suspectedPack.complete).toBe(false);
    expect(suspectedPack.missingFields).toContain("4.0");

    const noActions = makeCase({ preventionActions: [] });
    const noActionsPack = buildIncidentReportPack(noActions, {
      stage: "final",
      reportContext: FIXTURE.reportContext,
      now: G4_FIXTURE_NOW,
    });
    expect(noActionsPack.complete).toBe(false);
    expect(noActionsPack.missingFields).toContain("prevention_actions");
  });

  it("escapes HTML-significant characters and control characters in draft text and HTML", () => {
    const hostile = '<script>alert("x")</script>\nline2 & \'q\'';
    const incident = makeCase({
      title: hostile,
      summary: hostile,
      unknowns: [{ field: "2.10", reason: hostile }],
    });
    const pack = buildIncidentReportPack(incident, {
      stage: "initial",
      reportContext: FIXTURE.reportContext,
      now: G4_FIXTURE_NOW,
    });
    expect(pack.draftText).not.toContain("<script>");
    expect(pack.draftHtml).not.toContain("<script>");
    expect(pack.draftText).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(pack.draftText).toContain("\\u000a");
    expect(pack.draftText).toContain("&amp;");
    expect(pack.draftText).toContain("&#39;q&#39;");
    expect(pack.draftHtml).toContain("&lt;script&gt;");
    expect(pack.draftHtml).toContain("\\u000a");
    expect(escapeIncidentReportText("a\u0000b\u001fc\u007f")).toBe("a\\u0000b\\u001fc\\u007f");
  });

  it("rejects a pack that is not a draft, claims external filing or legal conformance", () => {
    const base = structuredClone(FIXTURE.packs.initial) as unknown as Record<string, unknown>;
    expect(() => parseIncidentReportPack({ ...base, status: "FILED" })).toThrow(ReleaseInputError);
    expect(() => parseIncidentReportPack({ ...base, externalFiling: true })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseIncidentReportPack({ ...base, legal_conformance: "CONFORMANT" })).toThrow(
      ReleaseInputError,
    );
  });

  it("signs and verifies report packs against the case", () => {
    const report = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: FIXTURE.packs.initial,
      stage: "initial",
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.reportPack.stage).toBe("initial");
    expect(report.reportPack.status).toBe("DRAFT");
    expect(report.reportPack.complete).toBe(true);
    expect(report.reportPack.missingFields).toEqual([]);
  });

  it("fails tampered, unsigned, wrong-incident, wrong-stage and mismatched packs", () => {
    const tampered = structuredClone(FIXTURE.packs.initial);
    tampered.draftText = `${tampered.draftText}tampered\n`;
    const tamperedReport = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: tampered,
    });
    expect(tamperedReport.verified).toBe(false);
    expect(failedCheckIds(tamperedReport)).toEqual(
      expect.arrayContaining(["signature.report", "report.draft_text"]),
    );

    const unsigned = structuredClone(FIXTURE.packs.initial);
    unsigned.signature = null;
    const unsignedReport = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: unsigned,
    });
    expect(failedCheckIds(unsignedReport)).toContain("signature.report");

    const wrongIncident = structuredClone(FIXTURE.packs.initial);
    wrongIncident.incidentId = "INC-OTHER-001";
    const wrongIncidentReport = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: signIncidentReportPack(wrongIncident, FIXTURE.keys.report, G4_KEY_IDS.report),
    });
    expect(failedCheckIds(wrongIncidentReport)).toContain("report.incident");

    const wrongStage = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: FIXTURE.packs.initial,
      stage: "final",
    });
    expect(failedCheckIds(wrongStage)).toContain("report.stage");

    const wrongFields = structuredClone(FIXTURE.packs.initial);
    wrongFields.fields[0]!.value = "Tampered submission type";
    const wrongFieldsReport = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: signIncidentReportPack(wrongFields, FIXTURE.keys.report, G4_KEY_IDS.report),
    });
    expect(failedCheckIds(wrongFieldsReport)).toContain("report.fields");

    const wrongUnknowns = structuredClone(FIXTURE.packs.initial);
    wrongUnknowns.unknowns = [{ field: "2.10", reason: "invented unknown" }];
    const wrongUnknownsReport = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: signIncidentReportPack(wrongUnknowns, FIXTURE.keys.report, G4_KEY_IDS.report),
    });
    expect(failedCheckIds(wrongUnknownsReport)).toContain("report.unknowns");

    const wrongCompleteness = structuredClone(FIXTURE.packs.initial);
    wrongCompleteness.complete = false;
    const wrongCompletenessReport = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: signIncidentReportPack(
        wrongCompleteness,
        FIXTURE.keys.report,
        G4_KEY_IDS.report,
      ),
    });
    expect(failedCheckIds(wrongCompletenessReport)).toContain("report.completeness");

    const wrongDeadline = structuredClone(FIXTURE.packs.initial);
    wrongDeadline.deadline = { ...wrongDeadline.deadline!, dueAt: "2026-12-27T12:00:00Z" };
    const wrongDeadlineReport = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: signIncidentReportPack(wrongDeadline, FIXTURE.keys.report, G4_KEY_IDS.report),
    });
    expect(failedCheckIds(wrongDeadlineReport)).toContain("report.deadline");

    const wrongHtml = structuredClone(FIXTURE.packs.initial);
    wrongHtml.draftHtml = `${wrongHtml.draftHtml}<!-- tampered -->`;
    const wrongHtmlReport = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: signIncidentReportPack(wrongHtml, FIXTURE.keys.report, G4_KEY_IDS.report),
    });
    expect(failedCheckIds(wrongHtmlReport)).toContain("report.draft_html");
  });

  it("binds DORA extension inputs into the signed pack and verifies them", () => {
    const extension = { eligible: true, utcOffsetMinutes: 60 };
    const incident = signIncidentCase(
      makeCase({ notifications: [] }),
      FIXTURE.keys.incident,
      G4_KEY_IDS.incident,
    );
    const unsigned = buildIncidentReportPack(incident, {
      stage: "initial",
      reportContext: FIXTURE.reportContext,
      now: G4_FIXTURE_NOW,
      doraExtension: extension,
    });
    expect(unsigned.doraExtension).toEqual(extension);
    expect(unsigned.deadline?.extendedDueAt).toBe("2026-12-28T11:00:00Z");
    const pack = signIncidentReportPack(unsigned, FIXTURE.keys.report, G4_KEY_IDS.report);

    const recorded = verify(incident, [], { reportPack: pack, stage: "initial" });
    expect(recorded.verified).toBe(true);
    expect(recorded.checks.find((check) => check.id === "report.dora_extension")?.result).toBe(
      "PASS",
    );
    const initial = recorded.deadlines.find((deadline) => deadline.id === "DORA:initial");
    expect(initial?.extendedDueAt).toBe("2026-12-28T11:00:00Z");
    expect(initial?.status).toBe("PENDING");

    const matching = verify(incident, [], {
      reportPack: pack,
      stage: "initial",
      doraExtension: extension,
    });
    expect(matching.verified).toBe(true);

    const mismatched = verify(incident, [], {
      reportPack: pack,
      stage: "initial",
      doraExtension: { eligible: false },
    });
    expect(mismatched.verified).toBe(false);
    expect(failedCheckIds(mismatched)).toContain("report.dora_extension");
    expect(
      mismatched.deadlines.find((deadline) => deadline.id === "DORA:initial")?.extendedDueAt,
    ).toBe("2026-12-28T11:00:00Z");
  });

  it("compares a supplied report context against the signed pack", () => {
    const matching = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: FIXTURE.packs.initial,
      stage: "initial",
      reportContext: FIXTURE.reportContext,
    });
    expect(matching.verified).toBe(true);
    expect(matching.checks.find((check) => check.id === "report.context")?.result).toBe("PASS");

    const mismatched = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: FIXTURE.packs.initial,
      stage: "initial",
      reportContext: { ...FIXTURE.reportContext, entityName: "Other Bank AG" },
    });
    expect(mismatched.verified).toBe(false);
    expect(failedCheckIds(mismatched)).toContain("report.context");
  });

  it("derives a pack when none is supplied and reports stage completeness", () => {
    const initial = verify(FIXTURE.incident, FIXTURE.timeline, {
      stage: "initial",
      reportContext: FIXTURE.reportContext,
    });
    expect(initial.verified).toBe(true);
    expect(initial.complete).toBe(true);
    expect(initial.reportPack.stage).toBe("initial");

    const unknownFinal = verify(FIXTURE.unknownIncident, FIXTURE.timeline, {
      stage: "final",
      reportContext: FIXTURE.reportContext,
    });
    expect(unknownFinal.verified).toBe(true);
    expect(unknownFinal.complete).toBe(false);
    expect(unknownFinal.reportPack.missingFields).toEqual(["4.0", "4.5", "prevention_actions"]);
    expect(unknownFinal.reportPack.unknowns).toHaveLength(5);
  });
});

describe("incident verification", () => {
  it("verifies and completes the committed fixture with per-regime deadlines", () => {
    const report = verify(FIXTURE.incident, FIXTURE.timeline, {
      reportPack: FIXTURE.packs.final,
      stage: "final",
    });
    expect(report.schema).toBe(INCIDENT_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.externalFiling).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.classification).toEqual({
      status: "CLASSIFIED",
      severity: "MAJOR",
      regimes: ["DORA", "GDPR", "NIS2_BSIG", "CRA", "AI_ACT"],
    });
    const byId = new Map(report.deadlines.map((deadline) => [deadline.id, deadline]));
    expect(byId.get("DORA:initial")).toMatchObject({
      dueAt: "2026-12-27T11:00:00Z",
      status: "MET",
      submittedAt: "2026-12-27T09:30:00Z",
    });
    expect(byId.get("DORA:intermediate")).toMatchObject({
      dueAt: "2026-12-30T09:30:00Z",
      status: "PENDING",
    });
    expect(byId.get("DORA:final")).toMatchObject({
      dueAt: null,
      status: "AWAITING_TRIGGER",
    });
    expect(byId.get("GDPR:authority_notification")).toMatchObject({
      dueAt: "2026-12-30T06:10:00Z",
      status: "PENDING",
    });
    expect(byId.get("NIS2_BSIG:not_applicable")?.status).toBe("NOT_APPLICABLE");
    expect(byId.get("CRA:not_applicable")?.status).toBe("NOT_APPLICABLE");
    expect(byId.get("AI_ACT:not_applicable")?.status).toBe("NOT_APPLICABLE");
  });

  it("fails a tampered or unsigned case signature", () => {
    const tampered = structuredClone(FIXTURE.incident);
    tampered.title = "Tampered title";
    const tamperedReport = verify(tampered);
    expect(tamperedReport.verified).toBe(false);
    expect(failedCheckIds(tamperedReport)).toContain("signature.case");

    const unsigned = structuredClone(FIXTURE.incident);
    unsigned.signature = null;
    const unsignedReport = verify(unsigned);
    expect(failedCheckIds(unsignedReport)).toContain("signature.case");
  });

  it("fails expired and unknown signing keys", () => {
    const expired = structuredClone(FIXTURE.incident);
    expired.signature = signIncidentCase(
      { ...FIXTURE.incident, signature: null },
      FIXTURE.keys.expired,
      G4_KEY_IDS.expired,
    ).signature;
    const expiredReport = verify(expired);
    expect(expiredReport.verified).toBe(false);
    expect(failedCheckIds(expiredReport)).toContain("trust.key");
    expect(expiredReport.errors.join(" ")).toContain("key_expired");

    const unknown = structuredClone(FIXTURE.incident);
    unknown.signature = signIncidentCase(
      { ...FIXTURE.incident, signature: null },
      FIXTURE.keys.untrusted,
      G4_KEY_IDS.untrusted,
    ).signature;
    const unknownReport = verify(unknown);
    expect(failedCheckIds(unknownReport)).toContain("trust.key");
    expect(unknownReport.errors.join(" ")).toContain("unknown key");
  });

  it("fails future-dated records and out-of-order trigger timestamps", () => {
    const future = structuredClone(FIXTURE.incident);
    future.createdAt = "2027-01-01T00:00:00Z";
    const futureReport = verify(signIncidentCase(future, FIXTURE.keys.incident, G4_KEY_IDS.incident));
    expect(failedCheckIds(futureReport)).toContain("time.skew");

    const badOrder = structuredClone(FIXTURE.incident);
    badOrder.trigger.awarenessAt = "2026-12-27T06:00:00Z";
    const badOrderReport = verify(
      signIncidentCase(badOrder, FIXTURE.keys.incident, G4_KEY_IDS.incident),
    );
    expect(failedCheckIds(badOrderReport)).toContain("trigger.order");
  });

  it("fails inconsistent classification state and unknown root-cause evidence refs", () => {
    const inconsistent = structuredClone(FIXTURE.incident);
    inconsistent.classification.severity = "SIGNIFICANT";
    const inconsistentReport = verify(
      signIncidentCase(inconsistent, FIXTURE.keys.incident, G4_KEY_IDS.incident),
    );
    expect(failedCheckIds(inconsistentReport)).toContain("classification.consistency");

    const badRootRef = structuredClone(FIXTURE.incident);
    badRootRef.rootCause.evidenceRefs = ["ev-missing"];
    const badRootRefReport = verify(
      signIncidentCase(badRootRef, FIXTURE.keys.incident, G4_KEY_IDS.incident),
    );
    expect(failedCheckIds(badRootRefReport)).toContain("root_cause.evidence_refs");
  });

  it("reports deadline warnings for DUE and OVERDUE clocks", () => {
    const noSubmission = makeCase({ notifications: [] });
    const signed = signIncidentCase(noSubmission, FIXTURE.keys.incident, G4_KEY_IDS.incident);
    const due = verify(signed, [], { now: "2026-12-27T10:30:00Z" });
    expect(due.verified).toBe(true);
    expect(due.deadlineWarnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "DORA:initial", status: "DUE" }),
      ]),
    );
    expect(due.warnings).toContainEqual(expect.stringContaining("deadline.due: DORA:initial"));

    const overdue = verify(signed, [], { now: "2026-12-27T11:00:01Z" });
    expect(overdue.deadlineWarnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "DORA:initial", status: "OVERDUE" }),
      ]),
    );
  });

  it("validates notification stages and ordering against awareness and prior stages", () => {
    expect(() =>
      makeCase({
        notifications: [
          {
            id: "notif-bogus",
            regime: "DORA",
            stage: "notification_72h",
            submittedAt: "2026-12-27T09:30:00Z",
          },
        ],
      }),
    ).toThrow(ReleaseInputError);
    expect(INCIDENT_NOTIFICATION_STAGES.DORA).toContain("updated_intermediate");

    const beforeAwareness = signIncidentCase(
      makeCase({
        notifications: [
          {
            id: "notif-dora-initial",
            regime: "DORA",
            stage: "initial",
            submittedAt: "2026-12-27T05:00:00Z",
          },
        ],
      }),
      FIXTURE.keys.incident,
      G4_KEY_IDS.incident,
    );
    expect(failedCheckIds(verify(beforeAwareness, []))).toContain("notifications.order");

    const intermediateBeforeInitial = signIncidentCase(
      makeCase({
        notifications: [
          {
            id: "notif-dora-initial",
            regime: "DORA",
            stage: "initial",
            submittedAt: "2026-12-27T09:30:00Z",
          },
          {
            id: "notif-dora-intermediate",
            regime: "DORA",
            stage: "intermediate",
            submittedAt: "2026-12-27T08:00:00Z",
          },
        ],
      }),
      FIXTURE.keys.incident,
      G4_KEY_IDS.incident,
    );
    expect(failedCheckIds(verify(intermediateBeforeInitial, []))).toContain("notifications.order");

    const finalBeforeIntermediate = signIncidentCase(
      makeCase({
        notifications: [
          {
            id: "notif-dora-initial",
            regime: "DORA",
            stage: "initial",
            submittedAt: "2026-12-27T09:30:00Z",
          },
          {
            id: "notif-dora-intermediate",
            regime: "DORA",
            stage: "intermediate",
            submittedAt: "2026-12-30T09:30:00Z",
          },
          {
            id: "notif-dora-final",
            regime: "DORA",
            stage: "final",
            submittedAt: "2026-12-29T09:30:00Z",
          },
        ],
      }),
      FIXTURE.keys.incident,
      G4_KEY_IDS.incident,
    );
    expect(failedCheckIds(verify(finalBeforeIntermediate, []))).toContain("notifications.order");
  });

  it("uses the AI Act Art. 73(4) immediate notification wording for death", () => {
    const death = makeCase({ notifications: [] }, [aiActDecision({ aiActCategory: "DEATH" })]);
    const deadline = deadlineFor(death, "AI_ACT:serious_incident_notification");
    expect(deadline.citation).toBe("AI Act Art. 73(4)");
    expect(deadline.rule).toContain(
      "Immediately after the provider or deployer has established, or as soon as it suspects, a causal relationship",
    );
    expect(deadline.rule).toContain("not later than 10 days");
  });

  it("evaluates signing keys at signing time with a historical resolver", () => {
    const at2027 = verify(FIXTURE.incident, FIXTURE.timeline, {
      now: "2027-06-01T00:00:00Z",
      reportPack: FIXTURE.packs.initial,
      stage: "initial",
    });
    expect(at2027.verified).toBe(false);
    expect(failedCheckIds(at2027)).toContain("trust.key");

    const historical = verify(FIXTURE.incident, FIXTURE.timeline, {
      now: "2027-06-01T00:00:00Z",
      reportPack: FIXTURE.packs.initial,
      stage: "initial",
      keyValidityAt: (key, signedAt) => releaseKeyValidityError(key, timestampMs(signedAt) * 1000),
    });
    expect(historical.verified).toBe(true);
    expect(failedCheckIds(historical)).toEqual([]);
  });

  it("renders escaped verification text", () => {
    const hostile = makeCase({ title: "<b>title</b>\nnext" });
    const signed = signIncidentCase(hostile, FIXTURE.keys.incident, G4_KEY_IDS.incident);
    const report = verify(signed, []);
    const text = renderIncidentVerificationText(report);
    expect(text).toContain("Incident verification");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("External filing: false");
    expect(text).not.toContain("<b>title</b>");
  });
});

describe("committed G4 fixture regeneration", () => {
  it("writes the G4 fixture tree when DIRGHA_WRITE_G4_FIXTURES=1", async () => {
    if (process.env.DIRGHA_WRITE_G4_FIXTURES !== "1") return;
    await writeG4FixtureTree(FIXTURE_ROOT);
    const written = await readFile(join(FIXTURE_ROOT, "case.json"), "utf8");
    expect(written).toBe(`${JSON.stringify(FIXTURE.incident, null, 2)}\n`);
  });
});
