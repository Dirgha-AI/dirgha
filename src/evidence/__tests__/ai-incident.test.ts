/**
 * Offline tests for Trace-Safety G13: AI role classification, AI incident
 * record, Art. 73 deadline reuse, notification draft, logging/records adapter
 * with controlled retention and reissue persistence, and offline verification.
 *
 * Every fixture key is a deterministic test-only seed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  G13_FIXTURE_NOW,
  G13_KEY_IDS,
  buildG13FixturePackage,
  writeG13FixtureTree,
  type G13FixturePackage,
} from "./support/g13-fixtures.js";
import { canonicalizeJcs, sha256Hex } from "../canonical.js";
import {
  AI_ACT_ROLES,
  AI_INCIDENT_DRAFT_SCHEMA,
  AI_INCIDENT_SCHEMA,
  AI_INCIDENT_VERIFICATION_SCHEMA,
  AI_LOG_EXPORT_SCHEMA,
  AI_LOG_RECORD_SCHEMA,
  AI_LOG_VERIFICATION_SCHEMA,
  AI_ROLE_CLASSIFICATION_SCHEMA,
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  adaptAiLogRecord,
  aiIncidentDigest,
  aiLogRecordDigest,
  aiLogRetentionStatus,
  buildAiIncidentDraft,
  canDisposeAiLogRecord,
  checkAiLogReissues,
  classifyAiIncidentSeverity,
  computeAiIncidentDeadlines,
  computeAiIncidentMissingFields,
  createAiIncident,
  createAiLogExport,
  createBridgePayload,
  createAiRoleClassification,
  parseAiIncident,
  parseAiIncidentDraft,
  parseAiLogExport,
  parseAiLogRecord,
  parseAiRoleClassification,
  reissueAiLogRecord,
  renderAiIncidentDraftHtml,
  renderAiIncidentDraftText,
  renderAiIncidentVerificationText,
  renderAiLogVerificationText,
  renderAiRoleClassificationText,
  signAiIncident,
  signAiIncidentDraft,
  signAiLogExport,
  signAiRoleClassification,
  verifyAiIncident,
  verifyAiLogExport,
  type AiIncidentRecord,
  type AiIncidentVerificationReport,
} from "../index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "fixtures", "trace-safety-g13");
const FIXTURE: G13FixturePackage = buildG13FixturePackage();
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function resignIncident(
  record: AiIncidentRecord,
  key = FIXTURE.keys.incident,
  keyId: string = G13_KEY_IDS.incident,
): AiIncidentRecord {
  return signAiIncident({ ...record, signature: null }, key, keyId);
}

function verifyIncident(
  record: unknown = FIXTURE.incident,
  options: Parameters<typeof verifyAiIncident>[1] = {},
): AiIncidentVerificationReport {
  return verifyAiIncident(record, {
    now: G13_FIXTURE_NOW,
    trustStore: FIXTURE.trustStore,
    ...options,
  });
}

function failedCheckIds(report: { checks: Array<{ id: string; result: string }> }): string[] {
  return report.checks.filter((check) => check.result === "FAIL").map((check) => check.id);
}

function deadlineFor(
  record: unknown,
  now: string = G13_FIXTURE_NOW,
): ReturnType<typeof computeAiIncidentDeadlines>[number] | undefined {
  return computeAiIncidentDeadlines(record, { now }).find(
    (deadline) => deadline.regime === "AI_ACT",
  );
}

describe("AI role classification", () => {
  it("asserts provider vs deployer per intended purpose for the same system binary", () => {
    expect(FIXTURE.providerRole.schema).toBe(AI_ROLE_CLASSIFICATION_SCHEMA);
    expect(FIXTURE.providerRole.systemId).toBe(FIXTURE.deployerRole.systemId);
    expect(FIXTURE.providerRole.systemName).toBe(FIXTURE.deployerRole.systemName);
    expect(FIXTURE.providerRole.role).toBe("PROVIDER");
    expect(FIXTURE.deployerRole.role).toBe("DEPLOYER");
    expect(FIXTURE.providerRole.intendedPurpose).not.toBe(FIXTURE.deployerRole.intendedPurpose);
    expect(FIXTURE.providerRole.highRisk).toBe(true);
    expect(FIXTURE.providerRole.highRiskBasis).toBe("ANNEX_III");
    expect(FIXTURE.providerRole.annexIIIArea).toBe("employment");
    expect(FIXTURE.providerRole.applicabilityDate).toBe("2027-12-02");
    expect(FIXTURE.providerRole.assertedBy).toBe("compliance-lead@example.test");
    expect(FIXTURE.deployerRole.assertedBy).toBe("dpo@example.test");
    expect(parseAiRoleClassification(FIXTURE.providerRole)).toEqual(FIXTURE.providerRole);
    expect(parseAiRoleClassification(FIXTURE.deployerRole)).toEqual(FIXTURE.deployerRole);
  });

  it("supports a non-high-risk GPAI-only profile without inheriting Annex III obligations", () => {
    const role = FIXTURE.notHighRiskRole;
    expect(role.role).toBe("PROVIDER");
    expect(role.highRisk).toBe(false);
    expect(role.highRiskBasis).toBe("NOT_HIGH_RISK");
    expect(role.annexIIIArea).toBeNull();
    expect(role.applicabilityDate).toBeNull();
    expect(renderAiRoleClassificationText(role)).toContain("High risk: false (NOT_HIGH_RISK)");
  });

  it("rejects inconsistent role, high-risk basis and applicability inputs", () => {
    const base = {
      systemId: "sys-1",
      systemName: "System 1",
      intendedPurpose: "Hiring ranking",
      role: "PROVIDER" as const,
      highRisk: true,
      highRiskBasis: "ANNEX_III" as const,
      annexIIIArea: "employment" as const,
      applicabilityDate: "2027-12-02",
      rationale: "Annex III employment system",
      assertedBy: "compliance@example.test",
      assertedAt: "2026-12-20T09:00:00Z",
    };
    expect(() => createAiRoleClassification({ ...base, role: "AGENT" as never })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      createAiRoleClassification({ ...base, annexIIIArea: null }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      createAiRoleClassification({ ...base, applicabilityDate: null }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      createAiRoleClassification({ ...base, highRisk: false }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      createAiRoleClassification({
        ...base,
        highRisk: false,
        highRiskBasis: "NOT_HIGH_RISK",
        annexIIIArea: null,
        applicabilityDate: null,
      }),
    ).not.toThrow();
    expect(() =>
      createAiRoleClassification({ ...base, applicabilityDate: "2027-02-30" }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      createAiRoleClassification({ ...base, highRiskBasis: "ANNEX_I", annexIIIArea: "employment" }),
    ).toThrow(ReleaseInputError);
    expect(AI_ACT_ROLES).toEqual(["PROVIDER", "DEPLOYER"]);
  });

  it("signs and parses a standalone role classification", () => {
    const unsigned = createAiRoleClassification({
      systemId: "sys-2",
      systemName: "System 2",
      intendedPurpose: "Internal drafting assistance",
      role: "DEPLOYER",
      highRisk: false,
      highRiskBasis: "UNKNOWN",
      rationale: "High-risk applicability not yet determined",
      assertedBy: "dpo@example.test",
      assertedAt: "2026-12-20T09:00:00Z",
    });
    expect(unsigned.signature).toBeNull();
    const signed = signAiRoleClassification(unsigned, FIXTURE.keys.role, G13_KEY_IDS.role);
    expect(signed.signature?.kid).toBe(G13_KEY_IDS.role);
    expect(parseAiRoleClassification(signed)).toEqual(signed);
  });
});

describe("AI incident record", () => {
  it("creates, parses and signs a complete AI incident record", () => {
    const record = FIXTURE.incident;
    expect(record.schema).toBe(AI_INCIDENT_SCHEMA);
    expect(record.incidentId).toBe("AIINC-2026-12-27-001");
    expect(record.role.role).toBe("PROVIDER");
    expect(record.release.releaseDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(record.model.version).toBe("1.0.0");
    expect(record.policy.version).toBe("2.3.0");
    expect(record.trigger.awarenessAt).toBe("2026-12-27T06:10:00Z");
    expect(record.severity.severity).toBe("SERIOUS_INCIDENT");
    expect(record.affectedPersons.count).toBe(412);
    expect(record.reporter.identity).toBe("ai-incident-owner@example.test");
    expect(record.correctiveMeasures.map((measure) => measure.id)).toEqual(["CM-1", "CM-2"]);
    expect(record.deployerContact.email).toBe("deployer.contact@example.test");
    expect(record.authorityCase.reference).toBe("MSA-AI-2026-0001");
    expect(record.authorityCase.state).toBe("FILED_BY_OWNER");
    expect(record.caseRef?.incidentId).toBe("INC-2026-12-27-001");
    expect(record.logRefs).toHaveLength(1);
    expect(parseAiIncident(record)).toEqual(record);
    expect(aiIncidentDigest(record)).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("rejects malformed records and unknown fields", () => {
    expect(() => parseAiIncident({ ...FIXTURE.incident, schema: "evidence.ai-incident/2" })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseAiIncident({ ...FIXTURE.incident, unexpected: true })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      parseAiIncident({
        ...FIXTURE.incident,
        release: { ...FIXTURE.incident.release, releaseDigest: "not-a-digest" },
      }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      parseAiIncident({
        ...FIXTURE.incident,
        logRefs: [
          { id: "log-1", digest: `sha256:${"a".repeat(64)}`, ref: "../escape" },
        ],
      }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      parseAiIncident({
        ...FIXTURE.incident,
        correctiveMeasures: [
          FIXTURE.incident.correctiveMeasures[0]!,
          FIXTURE.incident.correctiveMeasures[0]!,
        ],
      }),
    ).toThrow(ReleaseInputError);
  });

  it("appends severity reclassification history and recomputes the latest decision", () => {
    const reclassified = classifyAiIncidentSeverity(FIXTURE.incident, {
      severity: "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE",
      rationale: "Reclassified after confirming cross-deployment impact",
      classifiedBy: "ai-incident-owner@example.test",
      classifiedAt: "2026-12-27T08:00:00Z",
    });
    expect(reclassified.severity.severity).toBe("WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE");
    expect(reclassified.severityHistory).toHaveLength(2);
    expect(reclassified.severityHistory[0]?.severity).toBe("SERIOUS_INCIDENT");
    expect(reclassified.signature).toBeNull();
  });

  it("computes missing required fields and preserves explicit unknowns", () => {
    expect(computeAiIncidentMissingFields(FIXTURE.incident)).toEqual([]);
    expect(computeAiIncidentMissingFields(FIXTURE.unknownIncident)).toEqual([
      "affectedPersons.count",
      "affectedPersons.description",
      "correctiveMeasures",
      "authorityCase.reference",
    ]);
    expect(FIXTURE.unknownIncident.unknowns.map((unknown) => unknown.field)).toEqual([
      "affectedPersons.count",
      "affectedPersons.description",
      "correctiveMeasures",
      "authorityCase.reference",
    ]);
    expect(computeAiIncidentMissingFields(FIXTURE.notSeriousIncident)).toEqual([]);
  });
});

describe("AI Act Art. 73 deadlines (G4 engine reuse)", () => {
  it("computes 15 days after awareness for a general serious incident", () => {
    const deadline = deadlineFor(FIXTURE.incident);
    expect(deadline).toBeDefined();
    expect(deadline?.id).toBe("AI_ACT:serious_incident_notification");
    expect(deadline?.dueAt).toBe("2027-01-11T06:10:00Z");
    expect(deadline?.citation).toBe("AI Act Art. 73(2)");
    expect(deadline?.status).toBe("MET");
    expect(deadline?.submittedAt).toBe("2026-12-27T09:30:00Z");
  });

  it("computes 2 days for widespread infringement or critical-infrastructure disruption", () => {
    const deadline = deadlineFor(FIXTURE.widespreadIncident);
    expect(deadline?.dueAt).toBe("2026-12-29T06:10:00Z");
    expect(deadline?.citation).toBe("AI Act Art. 73(3)");
    expect(deadline?.rule).toContain("not later than two days");
    expect(deadline?.status).toBe("MET");
  });

  it("computes 10 days for death of a person with the Art. 73(4) wording", () => {
    const deadline = deadlineFor(FIXTURE.deathIncident);
    expect(deadline?.dueAt).toBe("2027-01-06T06:10:00Z");
    expect(deadline?.citation).toBe("AI Act Art. 73(4)");
    expect(deadline?.rule).toContain("not later than 10 days");
    expect(deadline?.status).toBe("MET");
  });

  it("marks a non-serious incident NOT_APPLICABLE and an unclassified incident with no deadline", () => {
    const notSerious = deadlineFor(FIXTURE.notSeriousIncident);
    expect(notSerious?.status).toBe("NOT_APPLICABLE");
    expect(notSerious?.dueAt).toBeNull();

    const unclassified = resignIncident(
      createAiIncident({
        incidentId: "AIINC-UNCLASSIFIED",
        createdAt: "2026-12-27T06:20:00Z",
        recordedAt: "2026-12-27T06:25:00Z",
        title: "Unclassified incident",
        role: FIXTURE.providerRole,
        release: FIXTURE.incident.release,
        model: FIXTURE.incident.model,
        policy: FIXTURE.incident.policy,
        trigger: FIXTURE.incident.trigger,
        reporter: FIXTURE.incident.reporter,
        deployerContact: FIXTURE.incident.deployerContact,
        authorityCase: FIXTURE.incident.authorityCase,
      }),
    );
    expect(computeAiIncidentDeadlines(unclassified, { now: G13_FIXTURE_NOW })).toEqual([]);
  });

  it("leaves the deadline UNKNOWN when awareness is missing and LATE/OVERDUE when missed", () => {
    const noAwareness = resignIncident({
      ...FIXTURE.incident,
      trigger: { ...FIXTURE.incident.trigger, awarenessAt: null },
      authorityCase: { ...FIXTURE.incident.authorityCase, filedAt: null, state: "DRAFT" },
    });
    const unknown = deadlineFor(noAwareness);
    expect(unknown?.dueAt).toBeNull();
    expect(unknown?.status).toBe("UNKNOWN");

    const unfiled = resignIncident({
      ...FIXTURE.incident,
      authorityCase: { ...FIXTURE.incident.authorityCase, filedAt: null, state: "READY_TO_FILE" },
    });
    expect(deadlineFor(unfiled, "2027-01-12T00:00:00Z")?.status).toBe("OVERDUE");

    const late = resignIncident({
      ...FIXTURE.incident,
      authorityCase: {
        ...FIXTURE.incident.authorityCase,
        filedAt: "2027-01-12T00:00:00Z",
      },
    });
    expect(deadlineFor(late, "2027-01-13T00:00:00Z")?.status).toBe("LATE");
  });
});

describe("AI Act notification draft", () => {
  it("builds a signed DRAFT with externalFiling false and legal_conformance NOT_ASSESSED", () => {
    const draft = FIXTURE.draft;
    expect(draft.schema).toBe(AI_INCIDENT_DRAFT_SCHEMA);
    expect(draft.status).toBe("DRAFT");
    expect(draft.externalFiling).toBe(false);
    expect(draft.legal_conformance).toBe(LEGAL_CONFORMANCE);
    expect(draft.complete).toBe(true);
    expect(draft.missingFields).toEqual([]);
    expect(draft.deadline?.dueAt).toBe("2027-01-11T06:10:00Z");
    expect(draft.draftText).toContain("DRAFT — NOT FILED — legal_conformance: NOT_ASSESSED");
    expect(draft.draftText).toContain("External filing: false");
    expect(draft.draftText).toContain("affectedPersons.count");
    expect(draft.draftHtml).toContain("DRAFT — AI Act serious-incident notification");
    expect(parseAiIncidentDraft(draft)).toEqual(draft);
  });

  it("preserves unknowns and marks the draft incomplete when required fields are missing", () => {
    const draft = buildAiIncidentDraft(FIXTURE.unknownIncident, {
      now: G13_FIXTURE_NOW,
      generatedAt: G13_FIXTURE_NOW,
    });
    expect(draft.complete).toBe(false);
    expect(draft.missingFields).toEqual([
      "affectedPersons.count",
      "affectedPersons.description",
      "correctiveMeasures",
      "authorityCase.reference",
    ]);
    expect(draft.unknowns).toHaveLength(4);
    expect(draft.draftText).toContain("affectedPersons.count: affected-person count not yet confirmed");
  });

  it("rejects non-draft, external-filing and legal-conformance tampering", () => {
    expect(() => parseAiIncidentDraft({ ...FIXTURE.draft, status: "FILED" })).toThrow(
      ReleaseInputError,
    );
    expect(() => parseAiIncidentDraft({ ...FIXTURE.draft, externalFiling: true })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      parseAiIncidentDraft({ ...FIXTURE.draft, legal_conformance: "CONFORMANT" }),
    ).toThrow(ReleaseInputError);
  });

  it("escapes hostile values in draft text and HTML", () => {
    const hostile = resignIncident({
      ...FIXTURE.incident,
      title: "<b>title</b>\nnext",
      summary: "<script>alert(1)</script>",
    });
    const draft = signAiIncidentDraft(
      buildAiIncidentDraft(hostile, { now: G13_FIXTURE_NOW, generatedAt: G13_FIXTURE_NOW }),
      FIXTURE.keys.draft,
      G13_KEY_IDS.draft,
    );
    expect(draft.draftText).not.toContain("<b>title</b>");
    expect(draft.draftText).not.toContain("<script>");
    expect(draft.draftHtml).not.toContain("<script>");
    expect(renderAiIncidentDraftText(draft)).toBe(draft.draftText);
    expect(renderAiIncidentDraftHtml(draft)).toBe(draft.draftHtml);
  });
});

describe("logging/records adapter", () => {
  it("preserves required fields from Savvy signed-v1 receipts", () => {
    const record = FIXTURE.logRecords.savvyOriginal;
    expect(record.schema).toBe(AI_LOG_RECORD_SCHEMA);
    expect(record.recordId).toBe("evt-0001");
    expect(record.logicalId).toBe("evt-0001");
    expect(record.revision).toBe(1);
    expect(record.supersedes).toBeNull();
    expect(record.kind).toBe("action.outcome");
    expect(record.occurredAt).toBe("2026-12-27T06:05:00Z");
    expect(record.source.format).toBe("savvy.signed-v1");
    expect(record.source.nativeVerification).toBe("NOT_PERFORMED");
    expect(record.source.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(record.model).toEqual({
      modelId: "dirgha-fixture-model",
      version: "1.0.0",
      digest: FIXTURE.incident.model.digest,
    });
    expect(record.policy?.policyId).toBe("hiring-screening-policy");
    expect(record.release?.releaseDigest).toBe(FIXTURE.incident.release.releaseDigest);
    expect(record.actor?.identity).toBe("screening-service@example.test");
    expect(record.action?.id).toBe("act-rank-0001");
    expect(record.action?.outcome).toBe("completed");
    expect(record.missingFields).toEqual([]);
    expect(Object.values(record.fieldSources).every((source) => source === "source")).toBe(true);
    expect(parseAiLogRecord(record)).toEqual(record);
  });

  it("keeps the Savvy fixture source acceptable to G6 native verification", () => {
    const sourceRecord = FIXTURE.logRecords.savvyOriginal.source.record as Record<string, unknown>;
    const sig = sourceRecord.sig as { alg: string; key_id: string; value: string };
    expect(sig.alg).toBe("Ed25519");
    const publicKey = createPublicKey(FIXTURE.keys.savvy);
    const sourceTrustStore = {
      schema: "evidence.trust-store/1",
      keys: [
        {
          keyId: sig.key_id,
          algorithm: "Ed25519",
          publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
          status: "active",
          notBefore: "2026-01-01T00:00:00Z",
          notAfter: "2027-01-01T00:00:00Z",
        },
      ],
    };
    const payload = createBridgePayload(sourceRecord, {
      sourceTrustStore,
      now: G13_FIXTURE_NOW,
    });
    expect(payload.native.state).toBe("verified");
  });

  it("adapts savvy.legacy-hash-chain records and rejects signed or incomplete legacy shapes", () => {
    const signedSource = FIXTURE.logRecords.savvyOriginal.source.record as Record<string, unknown>;
    const { v: _v, sig: _sig, ...legacySource } = signedSource;
    const legacyRecord = adaptAiLogRecord(legacySource, {
      format: "savvy.legacy-hash-chain",
      logicalId: "evt-legacy-0001",
      retention: { policy: "ART_19_PROVIDER" },
      now: G13_FIXTURE_NOW,
    });
    expect(legacyRecord.source.format).toBe("savvy.legacy-hash-chain");
    expect(legacyRecord.source.nativeVerification).toBe("NOT_PERFORMED");
    expect(legacyRecord.recordId).toBe("evt-0001");
    expect(legacyRecord.kind).toBe("action.outcome");
    expect(legacyRecord.occurredAt).toBe("2026-12-27T06:05:00Z");
    expect(legacyRecord.missingFields).toEqual([]);
    expect(parseAiLogRecord(legacyRecord)).toEqual(legacyRecord);

    const options = {
      format: "savvy.legacy-hash-chain" as const,
      logicalId: "evt-legacy-invalid",
      retention: { policy: "ART_19_PROVIDER" as const },
      now: G13_FIXTURE_NOW,
    };
    expect(() => adaptAiLogRecord({ ...legacySource, v: 1 }, options)).toThrow(ReleaseInputError);
    expect(() =>
      adaptAiLogRecord(
        { ...legacySource, sig: { alg: "Ed25519", key_id: "ed25519:0", value: "00" } },
        options,
      ),
    ).toThrow(ReleaseInputError);
    const { hash: _hash, ...missingHash } = legacySource;
    expect(() => adaptAiLogRecord(missingHash, options)).toThrow(ReleaseInputError);
  });

  it("preserves Dirgha decision receipt fields and fills model/release from the binding", () => {
    const record = FIXTURE.logRecords.decisionReceipt;
    expect(record.kind).toBe("policy.decision");
    expect(record.recordId).toBe("rcpt-0002");
    expect(record.occurredAt).toBe("2026-12-27T06:07:00Z");
    expect(record.policy?.policyId).toBe("hiring-screening-policy");
    expect(record.policy?.version).toBe("2.3.0");
    expect(record.fieldSources["policy.policyId"]).toBe("source");
    expect(record.fieldSources["model.modelId"]).toBe("binding");
    expect(record.fieldSources["release.releaseDigest"]).toBe("binding");
    expect(record.actor?.identity).toMatch(/^key:sha256:/);
    expect(record.action?.outcome).toBe("ALLOW");
    expect(record.missingFields).toEqual([]);
  });

  it("preserves model-version and policy-version records", () => {
    const model = FIXTURE.logRecords.modelVersion;
    expect(model.kind).toBe("model.change");
    expect(model.occurredAt).toBe("2026-12-26T18:00:00Z");
    expect(model.model?.modelId).toBe("dirgha-fixture-model");
    expect(model.fieldSources["model.version"]).toBe("source");
    expect(model.fieldSources["policy.policyId"]).toBe("binding");
    expect(model.actor?.identity).toBe("model-release@example.test");
    expect(model.missingFields).toEqual([]);

    const policy = FIXTURE.logRecords.policyVersion;
    expect(policy.kind).toBe("policy.change");
    expect(policy.occurredAt).toBe("2026-12-26T18:30:00Z");
    expect(policy.policy?.version).toBe("2.3.0");
    expect(policy.fieldSources["policy.version"]).toBe("source");
    expect(policy.fieldSources["model.modelId"]).toBe("binding");
    expect(policy.actor?.identity).toBe("policy-owner@example.test");
    expect(policy.missingFields).toEqual([]);
  });

  it("marks missing required fields and preserves the lossless source record", () => {
    const source = {
      schema: "evidence.ai-model-version/1",
      modelId: "dirgha-fixture-model",
      version: "1.0.0",
      releasedAt: "2026-12-26T18:00:00Z",
      extraUnknownField: { kept: true },
    };
    const record = adaptAiLogRecord(source, {
      format: "model-version-record",
      logicalId: "model-version-missing",
      binding: { policy: FIXTURE.incident.policy },
      retention: { policy: "ART_19_PROVIDER" },
      now: G13_FIXTURE_NOW,
    });
    expect(record.missingFields).toEqual(["release.releaseId", "release.releaseDigest", "actor.identity"]);
    expect(record.fieldSources["actor.identity"]).toBe("missing");
    expect(record.fieldSources["release.releaseId"]).toBe("missing");
    expect(record.source.record.extraUnknownField).toEqual({ kept: true });
    expect(record.source.digest).toBe(`sha256:${sha256Hex(canonicalizeJcs(source))}`);
  });

  it("enforces controlled retention of at least six months for high-risk logs", () => {
    const record = FIXTURE.logRecords.savvyOriginal;
    expect(record.retention.policy).toBe("ART_19_PROVIDER");
    expect(record.retention.minimumMonths).toBe(6);
    expect(record.retention.retainUntil).toBe("2027-06-27T06:05:00Z");
    expect(record.retention.legalHold).toBe(false);
    expect(record.retention.basis).toContain("Art. 19(1)");

    expect(() =>
      adaptAiLogRecord(
        { schema: "evidence.ai-model-version/1", modelId: "m", version: "1", releasedAt: "2026-12-26T18:00:00Z" },
        {
          format: "model-version-record",
          logicalId: "short",
          retention: { policy: "ART_19_PROVIDER", minimumMonths: 3 },
          now: G13_FIXTURE_NOW,
        },
      ),
    ).toThrow(ReleaseInputError);
    expect(() =>
      adaptAiLogRecord(
        { schema: "evidence.ai-model-version/1", modelId: "m", version: "1", releasedAt: "2026-12-26T18:00:00Z" },
        {
          format: "model-version-record",
          logicalId: "short-until",
          retention: { policy: "ART_19_PROVIDER", retainUntil: "2027-01-01T00:00:00Z" },
          now: G13_FIXTURE_NOW,
        },
      ),
    ).toThrow(ReleaseInputError);

    expect(aiLogRetentionStatus(record, "2027-06-27T06:04:59Z")).toMatchObject({
      retained: true,
      disposalEligible: false,
    });
    expect(aiLogRetentionStatus(record, "2027-06-27T06:05:00Z")).toMatchObject({
      retained: false,
      disposalEligible: true,
    });
    expect(canDisposeAiLogRecord(record, "2027-06-27T06:05:00Z")).toBe(true);
    expect(canDisposeAiLogRecord(record, "2027-01-01T00:00:00Z")).toBe(false);

    const held = parseAiLogRecord({
      ...record,
      retention: { ...record.retention, legalHold: true },
    });
    expect(aiLogRetentionStatus(held, "2030-01-01T00:00:00Z")).toMatchObject({
      retained: true,
      legalHold: true,
      disposalEligible: false,
    });
    expect(canDisposeAiLogRecord(held, "2030-01-01T00:00:00Z")).toBe(false);
  });

  it("persists prior revisions across reissued logs and links the superseded digest", () => {
    const original = FIXTURE.logRecords.savvyOriginal;
    const reissued = FIXTURE.logRecords.savvyReissued;
    expect(reissued.logicalId).toBe(original.logicalId);
    expect(reissued.revision).toBe(2);
    expect(reissued.recordId).toBe("evt-0001:r2");
    expect(reissued.supersedes).toBe(aiLogRecordDigest(original));
    expect(reissued.reissueReason).toContain("reissued");
    expect(reissued.reissuedAt).toBe("2026-12-27T08:00:00Z");
    expect(reissued.source.digest).not.toBe(original.source.digest);
    expect(reissued.action?.outcome).toBe("completed_after_review");
    expect(checkAiLogReissues([original, reissued])).toEqual([]);
    expect(checkAiLogReissues([reissued])).not.toEqual([]);
    expect(
      checkAiLogReissues([
        original,
        { ...reissued, supersedes: `sha256:${"0".repeat(64)}` },
      ]),
    ).not.toEqual([]);
    expect(() =>
      reissueAiLogRecord(original, original.source.record, {
        format: "savvy.signed-v1",
        retention: { policy: "ART_19_PROVIDER" },
        reissueReason: "",
        now: G13_FIXTURE_NOW,
      }),
    ).toThrow(ReleaseInputError);
  });

  it("builds and verifies a controlled export with chain, retention and reissue checks", () => {
    const exported = FIXTURE.logExport;
    expect(exported.schema).toBe(AI_LOG_EXPORT_SCHEMA);
    expect(exported.complete).toBe(true);
    expect(exported.missingFields).toEqual([]);
    expect(exported.records).toHaveLength(5);
    expect(exported.chain.count).toBe(5);
    expect(parseAiLogExport(exported)).toEqual(exported);

    const report = verifyAiLogExport(exported, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
      incident: FIXTURE.incident,
    });
    expect(report.schema).toBe(AI_LOG_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe(LEGAL_CONFORMANCE);
    expect(report.externalFiling).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.recordCount).toBe(5);
    expect(report.reissuedLogicalIds).toEqual(["evt-0001"]);
    expect(report.retention).toMatchObject({
      policy: "ART_19_PROVIDER",
      minimumMonths: 6,
      legalHold: false,
      earliestRetainUntil: "2027-06-26T18:00:00Z",
      disposalEligibleCount: 0,
    });
    expect(failedCheckIds(report)).toEqual([]);
  });

  it("reports incomplete exports when a required field is missing", () => {
    const report = verifyAiLogExport(FIXTURE.unknownLogExport, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
      incident: FIXTURE.unknownIncident,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.missingFields).toEqual(["records[1].actor.identity"]);
    expect(report.checks.find((check) => check.id === "logs.fields")?.result).toBe("PASS");
  });

  it("fails verification on tampered source, short retention, dropped reissue and unsigned exports", () => {
    const tampered = structuredClone(FIXTURE.logExport);
    (tampered.records[0]!.source.record.payload as Record<string, unknown>).outcome = "tampered";
    const tamperedReport = verifyAiLogExport(tampered, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
    });
    expect(tamperedReport.verified).toBe(false);
    expect(failedCheckIds(tamperedReport)).toContain("logs.source_digest");
    expect(failedCheckIds(tamperedReport)).toContain("signature.export");

    const shortRetention = structuredClone(FIXTURE.logExport);
    shortRetention.records[0]!.retention.minimumMonths = 3;
    shortRetention.records[0]!.retention.retainUntil = "2027-03-27T06:05:00Z";
    const shortReport = verifyAiLogExport(shortRetention, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
    });
    expect(shortReport.verified).toBe(false);
    expect(failedCheckIds(shortReport)).toContain("logs.retention");

    const dropped = createAiLogExport({
      exportId: "dropped",
      generatedAt: G13_FIXTURE_NOW,
      incidentId: FIXTURE.incident.incidentId,
      release: FIXTURE.incident.release,
      model: FIXTURE.incident.model,
      policy: FIXTURE.incident.policy,
      records: [FIXTURE.logRecords.savvyReissued],
      now: G13_FIXTURE_NOW,
    });
    const droppedSigned = signAiLogExport(dropped, FIXTURE.keys.logExport, G13_KEY_IDS.logExport);
    const droppedReport = verifyAiLogExport(droppedSigned, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
    });
    expect(droppedReport.verified).toBe(false);
    expect(failedCheckIds(droppedReport)).toContain("logs.reissue_persistence");
    expect(droppedReport.complete).toBe(false);

    const unsigned = structuredClone(FIXTURE.logExport);
    unsigned.signature = null;
    const unsignedReport = verifyAiLogExport(unsigned, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
    });
    expect(unsignedReport.verified).toBe(false);
    expect(failedCheckIds(unsignedReport)).toContain("signature.export");
  });

  it("fails the incident binding when the export belongs to another release/model/policy", () => {
    const otherIncident = resignIncident({
      ...FIXTURE.incident,
      model: { ...FIXTURE.incident.model, version: "9.9.9" },
    });
    const report = verifyAiLogExport(FIXTURE.logExport, {
      now: G13_FIXTURE_NOW,
      trustStore: FIXTURE.trustStore,
      incident: otherIncident,
    });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("logs.incident_binding");
  });
});

describe("AI incident offline verification", () => {
  it("verifies and completes the full fixture with case link, log export and draft", () => {
    const report = verifyIncident(FIXTURE.incident, {
      logExport: FIXTURE.logExport,
      case: FIXTURE.g4Case,
      timeline: FIXTURE.g4Timeline,
      draft: FIXTURE.draft,
    });
    expect(report.schema).toBe(AI_INCIDENT_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.legal_conformance).toBe(LEGAL_CONFORMANCE);
    expect(report.externalFiling).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.role).toMatchObject({
      role: "PROVIDER",
      highRisk: true,
      highRiskBasis: "ANNEX_III",
    });
    expect(report.severity).toBe("SERIOUS_INCIDENT");
    expect(report.missingFields).toEqual([]);
    expect(report.deadlines.find((deadline) => deadline.id === "AI_ACT:serious_incident_notification")).toMatchObject({
      dueAt: "2027-01-11T06:10:00Z",
      status: "MET",
    });
    expect(report.logExport).toMatchObject({
      exportId: "ai-log-export-2026-12-27-001",
      verified: true,
      complete: true,
      recordCount: 5,
      reissuedLogicalIds: ["evt-0001"],
    });
    expect(report.draft).toMatchObject({
      status: "DRAFT",
      complete: true,
      missingFields: [],
    });
    expect(report.caseLink).toMatchObject({
      incidentId: "INC-2026-12-27-001",
      verified: true,
    });
    expect(failedCheckIds(report)).toEqual([]);
  });

  it("verifies the fixture without optional inputs and warns about missing links", () => {
    const report = verifyIncident(FIXTURE.incident);
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.logExport).toBeNull();
    expect(report.draft).toBeNull();
    expect(report.caseLink).toMatchObject({ verified: null });
    expect(report.warnings.some((warning) => warning.startsWith("logs.not_supplied"))).toBe(true);
    expect(report.warnings.some((warning) => warning.startsWith("case.not_supplied"))).toBe(true);
  });

  it("keeps verified true and complete false for an unknown-fields incident", () => {
    const report = verifyIncident(FIXTURE.unknownIncident, {
      logExport: FIXTURE.unknownLogExport,
    });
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
    expect(report.warnings.some((warning) => warning.startsWith("incident.missing_fields"))).toBe(
      true,
    );
  });

  it("reports role classification per intended purpose for provider and deployer records", () => {
    const provider = verifyIncident(FIXTURE.incident);
    const deployer = verifyIncident(FIXTURE.deployerIncident);
    expect(provider.verified).toBe(true);
    expect(deployer.verified).toBe(true);
    expect(provider.role.role).toBe("PROVIDER");
    expect(deployer.role.role).toBe("DEPLOYER");
    expect(provider.role.intendedPurpose).not.toBe(deployer.role.intendedPurpose);
    expect(provider.checks.find((check) => check.id === "role.classification")?.detail).toContain(
      "PROVIDER asserted per intended purpose",
    );
    expect(deployer.checks.find((check) => check.id === "role.classification")?.detail).toContain(
      "DEPLOYER asserted per intended purpose",
    );
  });

  it("reports deadlines per severity category", () => {
    const notSerious = verifyIncident(FIXTURE.notSeriousIncident);
    expect(notSerious.verified).toBe(true);
    expect(notSerious.complete).toBe(true);
    expect(
      notSerious.deadlines.find((deadline) => deadline.regime === "AI_ACT")?.status,
    ).toBe("NOT_APPLICABLE");

    const death = verifyIncident(FIXTURE.deathIncident);
    expect(
      death.deadlines.find((deadline) => deadline.id === "AI_ACT:serious_incident_notification")
        ?.dueAt,
    ).toBe("2027-01-06T06:10:00Z");

    const widespread = verifyIncident(FIXTURE.widespreadIncident);
    expect(
      widespread.deadlines.find((deadline) => deadline.id === "AI_ACT:serious_incident_notification")
        ?.dueAt,
    ).toBe("2026-12-29T06:10:00Z");
  });

  it("fails verification on tampered, unsigned, expired-key, unknown-key, future and bad-order records", () => {
    const tampered = structuredClone(FIXTURE.incident);
    tampered.title = "Tampered";
    expect(failedCheckIds(verifyIncident(tampered))).toContain("signature.incident");

    const unsigned = structuredClone(FIXTURE.incident);
    unsigned.signature = null;
    expect(failedCheckIds(verifyIncident(unsigned))).toContain("signature.incident");

    const expired = structuredClone(FIXTURE.incident);
    expired.signature = signAiIncident(
      { ...FIXTURE.incident, signature: null },
      FIXTURE.keys.expired,
      G13_KEY_IDS.expired,
    ).signature;
    const expiredReport = verifyIncident(expired);
    expect(expiredReport.verified).toBe(false);
    expect(failedCheckIds(expiredReport)).toContain("trust.key");

    const unknownKey = structuredClone(FIXTURE.incident);
    unknownKey.signature = signAiIncident(
      { ...FIXTURE.incident, signature: null },
      FIXTURE.keys.untrusted,
      G13_KEY_IDS.untrusted,
    ).signature;
    const unknownKeyReport = verifyIncident(unknownKey);
    expect(unknownKeyReport.verified).toBe(false);
    expect(failedCheckIds(unknownKeyReport)).toContain("signature.incident");

    const future = resignIncident({
      ...FIXTURE.incident,
      createdAt: "2027-01-01T00:00:00Z",
      recordedAt: "2027-01-01T00:00:00Z",
    });
    expect(failedCheckIds(verifyIncident(future))).toContain("time.skew");

    const badOrder = resignIncident({
      ...FIXTURE.incident,
      trigger: { ...FIXTURE.incident.trigger, awarenessAt: "2026-12-27T06:00:00Z" },
    });
    expect(failedCheckIds(verifyIncident(badOrder))).toContain("trigger.order");
  });

  it("fails the G4 case link on digest or AI_ACT classification mismatch", () => {
    const tamperedCase = structuredClone(FIXTURE.g4Case);
    tamperedCase.title = "Tampered G4 case";
    const digestReport = verifyIncident(FIXTURE.incident, { case: tamperedCase });
    expect(digestReport.verified).toBe(false);
    expect(failedCheckIds(digestReport)).toContain("case.link");

    const wrongCategory = structuredClone(FIXTURE.g4Case);
    wrongCategory.classification.regimes.AI_ACT = {
      ...wrongCategory.classification.regimes.AI_ACT!,
      aiActCategory: "DEATH",
    };
    wrongCategory.classification.history = wrongCategory.classification.history.map((entry) =>
      entry.regime === "AI_ACT" ? { ...entry, aiActCategory: "DEATH" } : entry,
    );
    const categoryReport = verifyIncident(FIXTURE.incident, { case: wrongCategory });
    expect(categoryReport.verified).toBe(false);
    expect(failedCheckIds(categoryReport)).toContain("case.link");
  });

  it("fails the log export ref when the export digest is not referenced by the incident", () => {
    const otherExport = signAiLogExport(
      createAiLogExport({
        exportId: "other-export",
        generatedAt: G13_FIXTURE_NOW,
        incidentId: FIXTURE.incident.incidentId,
        release: FIXTURE.incident.release,
        model: FIXTURE.incident.model,
        policy: FIXTURE.incident.policy,
        records: [FIXTURE.logRecords.savvyOriginal],
        now: G13_FIXTURE_NOW,
      }),
      FIXTURE.keys.logExport,
      G13_KEY_IDS.logExport,
    );
    const report = verifyIncident(FIXTURE.incident, { logExport: otherExport });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("logs.export_ref");
  });

  it("fails draft verification on tampered or unsigned drafts", () => {
    const tampered = structuredClone(FIXTURE.draft);
    tampered.draftText = `${tampered.draftText}tampered\n`;
    const tamperedReport = verifyIncident(FIXTURE.incident, { draft: tampered });
    expect(tamperedReport.verified).toBe(false);
    expect(failedCheckIds(tamperedReport)).toContain("draft.text");
    expect(failedCheckIds(tamperedReport)).toContain("signature.draft");

    const unsigned = structuredClone(FIXTURE.draft);
    unsigned.signature = null;
    const unsignedReport = verifyIncident(FIXTURE.incident, { draft: unsigned });
    expect(unsignedReport.verified).toBe(false);
    expect(failedCheckIds(unsignedReport)).toContain("signature.draft");
  });

  it("fails draft verification on expired, revoked, not-yet-valid and unknown keys", () => {
    const expiredDraft = signAiIncidentDraft(
      { ...FIXTURE.draft, signature: null },
      FIXTURE.keys.expired,
      G13_KEY_IDS.expired,
    );
    const expiredReport = verifyIncident(FIXTURE.incident, { draft: expiredDraft });
    expect(expiredReport.verified).toBe(false);
    expect(failedCheckIds(expiredReport)).toContain("trust.key");
    expect(expiredReport.errors.some((error) => error.includes("key_expired"))).toBe(true);
    expect(
      expiredReport.checks.find((check) => check.id === "signature.draft")?.result,
    ).toBe("PASS");

    const revokedTrustStore = structuredClone(FIXTURE.trustStore);
    const revokedKey = revokedTrustStore.keys.find((key) => key.keyId === G13_KEY_IDS.draft)!;
    revokedKey.status = "revoked";
    revokedKey.revokedAt = "2026-06-01T00:00:00Z";
    const revokedReport = verifyIncident(FIXTURE.incident, {
      draft: FIXTURE.draft,
      trustStore: revokedTrustStore,
    });
    expect(revokedReport.verified).toBe(false);
    expect(failedCheckIds(revokedReport)).toContain("trust.key");
    expect(revokedReport.errors.some((error) => error.includes("key_revoked"))).toBe(true);

    const notYetValidTrustStore = structuredClone(FIXTURE.trustStore);
    const notYetValidKey = notYetValidTrustStore.keys.find(
      (key) => key.keyId === G13_KEY_IDS.draft,
    )!;
    notYetValidKey.notBefore = "2026-12-28T00:00:00Z";
    const notYetValidReport = verifyIncident(FIXTURE.incident, {
      draft: FIXTURE.draft,
      trustStore: notYetValidTrustStore,
    });
    expect(notYetValidReport.verified).toBe(false);
    expect(failedCheckIds(notYetValidReport)).toContain("trust.key");
    expect(notYetValidReport.errors.some((error) => error.includes("key_not_yet_valid"))).toBe(
      true,
    );

    const unknownKeyDraft = signAiIncidentDraft(
      { ...FIXTURE.draft, signature: null },
      FIXTURE.keys.untrusted,
      G13_KEY_IDS.untrusted,
    );
    const unknownKeyReport = verifyIncident(FIXTURE.incident, { draft: unknownKeyDraft });
    expect(unknownKeyReport.verified).toBe(false);
    expect(failedCheckIds(unknownKeyReport)).toContain("signature.draft");
    expect(failedCheckIds(unknownKeyReport)).toContain("trust.key");
  });

  it("fails draft verification when generatedAt is in the future of the verification clock", () => {
    const futureGeneratedAt = "2027-01-15T10:00:00Z";
    const futureDraft = signAiIncidentDraft(
      buildAiIncidentDraft(FIXTURE.incident, {
        now: futureGeneratedAt,
        generatedAt: futureGeneratedAt,
      }),
      FIXTURE.keys.draft,
      G13_KEY_IDS.draft,
    );
    const report = verifyIncident(FIXTURE.incident, { draft: futureDraft });
    expect(report.verified).toBe(false);
    expect(failedCheckIds(report)).toContain("draft.time");
  });

  it("rejects malformed verification input", () => {
    expect(() => verifyAiIncident(FIXTURE.incident, { now: G13_FIXTURE_NOW })).toThrow(
      ReleaseInputError,
    );
    expect(() =>
      verifyAiIncident({ ...FIXTURE.incident, schema: "evidence.ai-incident/2" }, {
        now: G13_FIXTURE_NOW,
        trustStore: FIXTURE.trustStore,
      }),
    ).toThrow(ReleaseInputError);
    expect(() =>
      verifyAiIncident(FIXTURE.incident, {
        now: G13_FIXTURE_NOW,
        trustStore: FIXTURE.trustStore,
        draft: { ...FIXTURE.draft, externalFiling: true },
      }),
    ).toThrow(ReleaseInputError);
  });

  it("renders escaped verification text", () => {
    const hostile = resignIncident({
      ...FIXTURE.incident,
      title: "<b>title</b>\nnext",
    });
    const report = verifyIncident(hostile, {
      logExport: FIXTURE.logExport,
      draft: FIXTURE.draft,
    });
    const text = renderAiIncidentVerificationText(report);
    expect(text).toContain("AI incident verification");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("External filing: false");
    expect(text).toContain("Role: PROVIDER");
    expect(text).not.toContain("<b>title</b>");

    const logText = renderAiLogVerificationText(
      verifyAiLogExport(FIXTURE.logExport, {
        now: G13_FIXTURE_NOW,
        trustStore: FIXTURE.trustStore,
      }),
    );
    expect(logText).toContain("AI log export verification");
    expect(logText).toContain("Reissued logical ids: evt-0001");
    expect(logText).toContain("Legal conformance: NOT_ASSESSED");
  });
});

describe("committed G13 fixture regeneration", () => {
  it("writes the G13 fixture tree when DIRGHA_WRITE_G13_FIXTURES=1", async () => {
    if (process.env.DIRGHA_WRITE_G13_FIXTURES !== "1") return;
    await writeG13FixtureTree(FIXTURE_ROOT);
    const written = await readFile(join(FIXTURE_ROOT, "incident.json"), "utf8");
    expect(written).toBe(`${JSON.stringify(FIXTURE.incident, null, 2)}\n`);
  });
});
