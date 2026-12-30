/**
 * Deterministic Trace-Safety G4 fixture package for tests and the committed
 * offline fixtures under `src/evidence/fixtures/trace-safety-g4/`.
 *
 * Builds a complete DORA major ICT incident case (plus GDPR notification
 * clock), an append-only signed timeline, signed initial/intermediate/final
 * DORA report pack drafts, and the negative variants used by the tests. Every
 * key is derived from a fixed test-only 32-byte seed; no private key file is
 * committed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { toPrivateKeyObject } from "../../../receipts/index.js";
import { sha256Hex } from "../../canonical.js";
import {
  appendIncidentTimelineEvent,
  buildIncidentReportPack,
  classifyIncident,
  createIncidentCase,
  signIncidentCase,
  signIncidentReportPack,
  type DoraReportContextInput,
  type IncidentCase,
  type IncidentCaseInput,
  type IncidentClassificationDecision,
  type IncidentEvidenceRef,
  type IncidentReportPack,
  type IncidentTimelineEvent,
  type IncidentTimelineEventInput,
} from "../../incident.js";
import type { ReleaseTrustStore } from "../../release-dossier.js";

export const G4_FIXTURE_NOW = "2026-12-27T10:00:00Z";

export const G4_KEY_IDS = {
  incident: "incident-owner-2026",
  timeline: "incident-timeline-2026",
  report: "incident-report-2026",
  expired: "incident-expired-2025",
  untrusted: "untrusted-incident-key",
} as const;

export const G4_SEEDS = {
  incident: 0x8a,
  timeline: 0x8b,
  report: 0x8c,
  expired: 0x8d,
  untrusted: 0x8e,
} as const;

export type G4FixtureKeys = Record<keyof typeof G4_SEEDS, KeyObject>;

export interface G4FixturePackage {
  keys: G4FixtureKeys;
  trustStore: ReleaseTrustStore;
  reportContext: DoraReportContextInput;
  incident: IncidentCase;
  timeline: IncidentTimelineEvent[];
  packs: Record<"initial" | "intermediate" | "final", IncidentReportPack>;
  unknownIncident: IncidentCase;
  unknownPacks: Record<"initial" | "intermediate" | "final", IncidentReportPack>;
  /** Artifact filename (`case.tampered.json`, ...) -> JSON/JSONL text. */
  artifacts: Record<string, string>;
}

function publicKeyPem(key: KeyObject): string {
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function digest(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function jsonlText(values: readonly unknown[]): string {
  return `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
}

const EVIDENCE_REFS: IncidentEvidenceRef[] = [
  {
    id: "ev-release-dossier",
    kind: "release-dossier",
    digest: digest("fixture-release-dossier"),
    ref: "evidence/release-dossier.json",
  },
  {
    id: "ev-deployment-receipt",
    kind: "deployment-receipt",
    digest: digest("fixture-deployment-receipt"),
    ref: "evidence/deployment-receipt.json",
  },
  {
    id: "ev-rollback-receipt",
    kind: "rollback-receipt",
    digest: digest("fixture-rollback-receipt"),
    ref: "evidence/rollback-receipt.json",
  },
  {
    id: "ev-anchor",
    kind: "anchor",
    digest: digest("fixture-anchor"),
    ref: "evidence/anchor.json",
  },
  {
    id: "ev-ledger",
    kind: "ledger",
    digest: digest("fixture-ledger"),
    ref: "evidence/ledger.jsonl",
  },
  {
    id: "ev-checkpoint",
    kind: "checkpoint",
    digest: digest("fixture-checkpoint"),
    ref: "evidence/checkpoint.json",
  },
  {
    id: "ev-decision-receipt",
    kind: "decision-receipt",
    digest: digest("fixture-decision-receipt"),
    ref: "evidence/decision-receipt.json",
  },
  {
    id: "ev-tool-trace",
    kind: "tool-trace",
    digest: digest("fixture-tool-trace"),
    ref: "evidence/tool-trace.jsonl",
  },
  {
    id: "ev-notification-receipt",
    kind: "other",
    digest: digest("fixture-notification-receipt"),
    ref: "evidence/notification-receipt.json",
  },
];

const REPORT_CONTEXT: DoraReportContextInput = {
  submittingEntityName: "Fixture Bank AG",
  submittingEntityCode: "LEI-FIXTURE-000000000001",
  entityName: "Fixture Bank AG",
  entityLei: "LEI-FIXTURE-000000000001",
  entityType: "credit institution",
  primaryContact: {
    name: "Fixture Primary Contact",
    email: "primary.contact@example.test",
    phone: "+49 30 0000001",
  },
  secondaryContact: {
    name: "Fixture Secondary Contact",
    email: "secondary.contact@example.test",
    phone: "+49 30 0000002",
  },
  parentUndertaking: {
    name: "Fixture Group AG",
    lei: "LEI-FIXTURE-GROUP-0000001",
  },
  reportingCurrency: "EUR",
  authorityIncidentReference: null,
  competentAuthority: "BaFin (fixture)",
};

const CLASSIFICATION_DECISIONS: IncidentClassificationDecision[] = [
  {
    regime: "DORA",
    applicable: true,
    status: "CLASSIFIED",
    severity: "MAJOR",
    criteria: ["critical_services_affected", "duration_service_downtime"],
    rationale:
      "Critical or important function affected with service downtime above the 2024/1772 Art. 9(3)(b) threshold",
    classifiedBy: "incident-owner@example.test",
    classifiedAt: "2026-12-27T07:00:00Z",
  },
  {
    regime: "GDPR",
    applicable: true,
    status: "CLASSIFIED",
    severity: "SIGNIFICANT",
    rationale: "Personal data exposure risk assessed as requiring Art. 33 notification",
    classifiedBy: "dpo@example.test",
    classifiedAt: "2026-12-27T07:15:00Z",
  },
  {
    regime: "NIS2_BSIG",
    applicable: false,
    status: "NOT_APPLICABLE",
    rationale: "Entity is not a covered BSIG entity for this incident",
    classifiedBy: "incident-owner@example.test",
    classifiedAt: "2026-12-27T07:20:00Z",
  },
  {
    regime: "CRA",
    applicable: false,
    status: "NOT_APPLICABLE",
    rationale: "Incident does not concern a product with digital elements placed on the market",
    classifiedBy: "incident-owner@example.test",
    classifiedAt: "2026-12-27T07:25:00Z",
  },
  {
    regime: "AI_ACT",
    applicable: false,
    status: "NOT_APPLICABLE",
    rationale: "System is not a high-risk AI system under the AI Act",
    classifiedBy: "incident-owner@example.test",
    classifiedAt: "2026-12-27T07:30:00Z",
  },
];

const TIMELINE_INPUTS: Array<Omit<IncidentTimelineEventInput, "incidentId">> = [
  {
    at: "2026-12-27T06:05:00Z",
    recordedAt: "2026-12-27T06:06:00Z",
    kind: "detection",
    actor: { identity: "monitor@example.test", role: "monitoring", keyId: G4_KEY_IDS.timeline },
    summary: "Anomaly detected in tool trace: unexpected policy bypass attempt on release pipeline",
    evidenceRefs: ["ev-tool-trace"],
  },
  {
    at: "2026-12-27T06:10:00Z",
    recordedAt: "2026-12-27T06:11:00Z",
    kind: "awareness",
    actor: { identity: "incident-owner@example.test", role: "incident_owner", keyId: G4_KEY_IDS.timeline },
    summary: "Incident owner became aware and started escalation",
    evidenceRefs: ["ev-tool-trace", "ev-decision-receipt"],
  },
  {
    at: "2026-12-27T07:00:00Z",
    recordedAt: "2026-12-27T07:01:00Z",
    kind: "classification",
    actor: { identity: "incident-owner@example.test", role: "incident_owner", keyId: G4_KEY_IDS.timeline },
    summary: "Classified as a major ICT incident under DORA Art. 18 and 2024/1772 criteria",
    evidenceRefs: ["ev-release-dossier", "ev-decision-receipt"],
  },
  {
    at: "2026-12-27T07:30:00Z",
    recordedAt: "2026-12-27T07:31:00Z",
    kind: "containment",
    actor: { identity: "release-engineering@example.test", role: "deployer", keyId: G4_KEY_IDS.timeline },
    summary: "Rolled back the affected deployment instance",
    evidenceRefs: ["ev-rollback-receipt", "ev-deployment-receipt"],
  },
  {
    at: "2026-12-27T08:30:00Z",
    recordedAt: "2026-12-27T08:31:00Z",
    kind: "recovery",
    actor: { identity: "incident-owner@example.test", role: "incident_owner", keyId: G4_KEY_IDS.timeline },
    summary: "Regular activities recovered after rollback",
    evidenceRefs: ["ev-deployment-receipt", "ev-anchor"],
  },
  {
    at: "2026-12-27T09:30:00Z",
    recordedAt: "2026-12-27T09:31:00Z",
    kind: "notification",
    actor: { identity: "incident-owner@example.test", role: "incident_owner", keyId: G4_KEY_IDS.timeline },
    summary: "Initial notification submitted manually through the competent authority channel",
    evidenceRefs: ["ev-notification-receipt"],
  },
];

function baseCaseInput(): IncidentCaseInput {
  return {
    incidentId: "INC-2026-12-27-001",
    createdAt: "2026-12-27T06:15:00Z",
    title: "Unexpected policy bypass attempt in release pipeline",
    summary:
      "Synthetic anomaly linked a tool trace to a release pipeline change; classified as a major ICT incident under DORA Art. 18 and 2024/1772 criteria.",
    release: {
      releaseId: "rel-fixture-2026-12-26",
      releaseDigest: digest("fixture-release-dossier"),
    },
    model: {
      modelId: "dirgha-fixture-model",
      version: "1.0.0",
      digest: digest("fixture-model"),
    },
    environment: {
      name: "fixture-prod",
      instanceId: "inst-fixture-prod-01",
      region: "eu-central-1",
    },
    trigger: {
      kind: "anomaly",
      source: "tool-trace",
      occurredAt: "2026-12-27T06:00:00Z",
      detectedAt: "2026-12-27T06:05:00Z",
      awarenessAt: "2026-12-27T06:10:00Z",
      description: "Anomaly detected in tool trace during release pipeline execution",
    },
    owner: {
      identity: "incident-owner@example.test",
      role: "incident_owner",
      keyId: G4_KEY_IDS.incident,
    },
    evidenceRefs: EVIDENCE_REFS,
    impact: {
      clientsAffected: 1200,
      clientsAffectedPercent: 4.5,
      financialCounterpartsAffected: 3,
      financialCounterpartsAffectedPercent: 2,
      relevantClientsImpact:
        "No material impact on relevant clients; service restored within the same business day",
      transactionsAffected: 450,
      transactionsAffectedPercent: 3.2,
      transactionsValue: 250000,
      impactNumbersEstimated: false,
      reputationalImpact: false,
      reputationalContext: null,
      durationHours: 2.5,
      serviceDowntimeHours: 1.5,
      durationIsEstimate: false,
      memberStatesAffected: ["DE"],
      geographicalSpreadDescription:
        "Impact confined to Germany; no cross-border impact identified",
      dataLosses: {
        availability: true,
        authenticity: false,
        integrity: false,
        confidentiality: false,
        description:
          "Temporary unavailability of the affected release service; no data modification or disclosure identified",
      },
      criticalServicesAffected: true,
      criticalServicesDescription:
        "Release pipeline supporting a critical or important function was unavailable during the incident",
      incidentType: "availability_incident",
      threatActorTechniques: "No threat actor identified; misconfiguration",
      affectedFunctionalAreas: ["release pipeline", "deployment automation"],
      affectedInfrastructure: ["ci-runner-01", "deployment-controller"],
      affectedInfrastructureDescription:
        "Release runner and deployment controller in the fixture production environment",
      clientFinancialImpact: "No direct financial impact on clients identified",
      otherAuthorityReporting:
        "No other authority reporting identified at the time of this draft",
      indicatorsOfCompromise: [],
      economicImpact: {
        thresholdMet: true,
        grossCosts: 125000,
        currency: "EUR",
        recoveries: 25000,
      },
      recurring: { isRecurring: false, occurrenceDates: [] },
    },
    origin: {
      thirdPartyProvider: false,
      otherFinancialEntity: false,
      description: "Internal release pipeline",
    },
    continuity: {
      planActivated: true,
      description: "Business continuity plan activated for the affected service",
    },
    recovery: {
      recoveredAt: "2026-12-27T08:30:00Z",
      resolvedAt: "2026-12-27T08:45:00Z",
      rootCauseAddressedAt: "2026-12-27T08:40:00Z",
      resolutionSummary:
        "Rolled back the affected deployment and rotated the exposed credential",
      temporaryMeasures:
        "Disabled the affected pipeline step and rolled back to the previous release",
      permanentResolutionDiffers: false,
      resolutionAuthorityInfo: "Not applicable to resolution authorities",
      remedyAvailableAt: "2026-12-27T08:20:00Z",
    },
    rootCause: {
      status: "CONFIRMED",
      summary:
        "A misconfigured policy exception allowed an unexpected tool action during release",
      category: "configuration_error",
      detail: "Policy exception scope was broader than intended",
      determinedAt: "2026-12-27T08:40:00Z",
      evidenceRefs: ["ev-tool-trace", "ev-decision-receipt"],
    },
    preventionActions: [
      {
        id: "PA-1",
        description: "Narrow the policy exception scope and add a regression test",
        owner: "release-engineering@example.test",
        status: "IN_PROGRESS",
        dueAt: "2027-01-15T00:00:00Z",
        completedAt: null,
      },
      {
        id: "PA-2",
        description: "Add an alert on unexpected policy exception matches",
        owner: "security-ops@example.test",
        status: "DONE",
        dueAt: "2027-01-05T00:00:00Z",
        completedAt: "2026-12-27T09:00:00Z",
      },
    ],
    unknowns: [],
    notifications: [
      {
        id: "notif-dora-initial",
        regime: "DORA",
        stage: "initial",
        submittedAt: "2026-12-27T09:30:00Z",
        recipient: "competent authority (fixture)",
        channel: "manual portal (fixture)",
        receiptRef: "evidence/notification-receipt.json",
        receiptDigest: digest("fixture-notification-receipt"),
      },
      { id: "notif-dora-intermediate", regime: "DORA", stage: "intermediate", submittedAt: null },
      { id: "notif-dora-final", regime: "DORA", stage: "final", submittedAt: null },
      {
        id: "notif-gdpr-authority",
        regime: "GDPR",
        stage: "authority_notification",
        submittedAt: null,
      },
    ],
  };
}

function buildSignedCase(
  input: IncidentCaseInput,
  keys: G4FixtureKeys,
  caseKey: KeyObject = keys.incident,
  caseKeyId: string = G4_KEY_IDS.incident,
): { incident: IncidentCase; timeline: IncidentTimelineEvent[] } {
  let incident = createIncidentCase(input);
  for (const decision of CLASSIFICATION_DECISIONS) {
    incident = classifyIncident(incident, decision);
  }
  let timeline: IncidentTimelineEvent[] = [];
  for (const eventInput of TIMELINE_INPUTS) {
    const appended = appendIncidentTimelineEvent(
      incident,
      timeline,
      eventInput,
      keys.timeline,
      G4_KEY_IDS.timeline,
      caseKey,
      caseKeyId,
    );
    incident = appended.case;
    timeline = [...timeline, appended.event];
  }
  return { incident, timeline };
}

function buildPacks(
  incident: IncidentCase,
  keys: G4FixtureKeys,
): Record<"initial" | "intermediate" | "final", IncidentReportPack> {
  const packs = {} as Record<"initial" | "intermediate" | "final", IncidentReportPack>;
  for (const stage of ["initial", "intermediate", "final"] as const) {
    const unsigned = buildIncidentReportPack(incident, {
      stage,
      reportContext: REPORT_CONTEXT,
      generatedAt: G4_FIXTURE_NOW,
      now: G4_FIXTURE_NOW,
    });
    packs[stage] = signIncidentReportPack(unsigned, keys.report, G4_KEY_IDS.report);
  }
  return packs;
}

/** Build the deterministic G4 fixture package in memory. */
export function buildG4FixturePackage(): G4FixturePackage {
  const keys: G4FixtureKeys = {
    incident: toPrivateKeyObject(Buffer.alloc(32, G4_SEEDS.incident)),
    timeline: toPrivateKeyObject(Buffer.alloc(32, G4_SEEDS.timeline)),
    report: toPrivateKeyObject(Buffer.alloc(32, G4_SEEDS.report)),
    expired: toPrivateKeyObject(Buffer.alloc(32, G4_SEEDS.expired)),
    untrusted: toPrivateKeyObject(Buffer.alloc(32, G4_SEEDS.untrusted)),
  };
  const trustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: G4_KEY_IDS.incident,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.incident),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G4_KEY_IDS.timeline,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.timeline),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G4_KEY_IDS.report,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.report),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G4_KEY_IDS.expired,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.expired),
        status: "active",
        notBefore: "2025-01-01T00:00:00Z",
        notAfter: "2026-01-01T00:00:00Z",
      },
    ],
  };

  const { incident, timeline } = buildSignedCase(baseCaseInput(), keys);
  const packs = buildPacks(incident, keys);

  const unknownInput = baseCaseInput();
  unknownInput.impact = {
    ...unknownInput.impact,
    clientsAffected: null,
    serviceDowntimeHours: null,
  };
  unknownInput.continuity = { planActivated: null, description: null };
  unknownInput.rootCause = {
    ...unknownInput.rootCause,
    status: "SUSPECTED",
    summary: null,
  };
  unknownInput.preventionActions = [];
  unknownInput.unknowns = [
    {
      field: "2.9",
      reason: "continuity plan activation not yet confirmed",
      owner: "incident-owner@example.test",
    },
    {
      field: "impact.clientsAffected",
      reason: "client count not yet confirmed",
      owner: "incident-owner@example.test",
    },
    {
      field: "impact.serviceDowntimeHours",
      reason: "downtime measurement pending",
      owner: "sre@example.test",
    },
    {
      field: "rootCause.summary",
      reason: "root cause analysis in progress",
      owner: "incident-owner@example.test",
    },
    {
      field: "preventionActions",
      reason: "prevention actions not yet agreed",
      owner: "incident-owner@example.test",
    },
  ];
  const { incident: unknownIncident } = buildSignedCase(unknownInput, keys);
  const unknownPacks = buildPacks(unknownIncident, keys);

  const artifacts: Record<string, string> = {};

  const tampered = structuredClone(incident);
  tampered.title = "Tampered incident title";
  artifacts["case.tampered.json"] = jsonText(tampered);

  const unsigned = structuredClone(incident);
  unsigned.signature = null;
  artifacts["case.unsigned.json"] = jsonText(unsigned);

  const expired = structuredClone(incident);
  expired.signature = signIncidentCase(
    { ...incident, signature: null },
    keys.expired,
    G4_KEY_IDS.expired,
  ).signature;
  artifacts["case.expired-key.json"] = jsonText(expired);

  const unknownKey = structuredClone(incident);
  unknownKey.signature = signIncidentCase(
    { ...incident, signature: null },
    keys.untrusted,
    G4_KEY_IDS.untrusted,
  ).signature;
  artifacts["case.unknown-key.json"] = jsonText(unknownKey);

  const future = structuredClone(incident);
  future.createdAt = "2027-01-01T00:00:00Z";
  artifacts["case.future.json"] = jsonText(
    signIncidentCase(future, keys.incident, G4_KEY_IDS.incident),
  );

  const badOrder = structuredClone(incident);
  badOrder.trigger.awarenessAt = "2026-12-27T06:00:00Z";
  artifacts["case.bad-order.json"] = jsonText(
    signIncidentCase(badOrder, keys.incident, G4_KEY_IDS.incident),
  );

  artifacts["case.unknowns.json"] = jsonText(unknownIncident);

  artifacts["timeline.truncated.jsonl"] = jsonlText(timeline.slice(0, -1));

  const reordered = [...timeline];
  const second = reordered[1]!;
  reordered[1] = reordered[2]!;
  reordered[2] = second;
  artifacts["timeline.reordered.jsonl"] = jsonlText(reordered);

  const tamperedTimeline = structuredClone(timeline);
  tamperedTimeline[0]!.summary = "Tampered timeline summary";
  artifacts["timeline.tampered.jsonl"] = jsonlText(tamperedTimeline);

  const tamperedPack = structuredClone(packs.initial);
  tamperedPack.draftText = `${tamperedPack.draftText}tampered\n`;
  artifacts["report.initial.tampered.json"] = jsonText(tamperedPack);

  const unsignedPack = structuredClone(packs.initial);
  unsignedPack.signature = null;
  artifacts["report.initial.unsigned.json"] = jsonText(unsignedPack);

  const wrongIncidentPack = structuredClone(packs.initial);
  wrongIncidentPack.incidentId = "INC-OTHER-001";
  artifacts["report.initial.wrong-incident.json"] = jsonText(
    signIncidentReportPack(wrongIncidentPack, keys.report, G4_KEY_IDS.report),
  );

  const externalFilingPack = structuredClone(packs.initial) as unknown as Record<string, unknown>;
  externalFilingPack.externalFiling = true;
  artifacts["report.initial.external-filing.json"] = jsonText(externalFilingPack);

  artifacts["report.initial.unknown.json"] = jsonText(unknownPacks.initial);
  artifacts["report.intermediate.unknown.json"] = jsonText(unknownPacks.intermediate);
  artifacts["report.final.unknown.json"] = jsonText(unknownPacks.final);

  return {
    keys,
    trustStore,
    reportContext: REPORT_CONTEXT,
    incident,
    timeline,
    packs,
    unknownIncident,
    unknownPacks,
    artifacts,
  };
}

/** Write the complete committed G4 fixture tree. */
export async function writeG4FixtureTree(root: string): Promise<G4FixturePackage> {
  const fixture = buildG4FixturePackage();
  await mkdir(root, { recursive: true });
  const write = async (relativePath: string, content: string): Promise<void> => {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  };
  await write("trust-store.json", jsonText(fixture.trustStore));
  await write("report-context.json", jsonText(fixture.reportContext));
  await write("case.json", jsonText(fixture.incident));
  await write("timeline.jsonl", jsonlText(fixture.timeline));
  await write("report-initial.json", jsonText(fixture.packs.initial));
  await write("report-intermediate.json", jsonText(fixture.packs.intermediate));
  await write("report-final.json", jsonText(fixture.packs.final));
  for (const [name, content] of Object.entries(fixture.artifacts)) {
    await write(join("artifacts", name), content);
  }
  return fixture;
}
