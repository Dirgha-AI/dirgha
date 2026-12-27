/**
 * Deterministic Trace-Safety G13 fixture package for tests and the committed
 * offline fixtures under `src/evidence/fixtures/trace-safety-g13/`.
 *
 * Builds a provider-side AI Act serious-incident record linked to a G4
 * incident case/timeline and a controlled log export (Savvy signed-v1
 * receipts including a reissued log, a Dirgha decision receipt, model-version
 * and policy-version records), a signed Art. 73 notification draft, role
 * classifications for the same system binary under different intended
 * purposes, and the negative variants used by the tests. Every key is derived
 * from a fixed test-only 32-byte seed; no private key file is committed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, sign as cryptoSign, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { toPrivateKeyObject } from "../../../receipts/index.js";
import { canonicalizeJcs, sha256Hex } from "../../canonical.js";
import {
  adaptAiLogRecord,
  aiLogExportDigest,
  buildAiIncidentDraft,
  createAiIncident,
  createAiLogExport,
  createAiRoleClassification,
  reissueAiLogRecord,
  signAiIncident,
  signAiIncidentDraft,
  signAiLogExport,
  signAiRoleClassification,
  type AiIncidentDraft,
  type AiIncidentRecord,
  type AiLogExport,
  type AiLogRecord,
  type AiRoleClassification,
} from "../../ai-incident.js";
import {
  addMonthsUtc,
  appendIncidentTimelineEvent,
  classifyIncident,
  createIncidentCase,
  incidentCaseDigest,
  type IncidentCase,
  type IncidentCaseInput,
  type IncidentTimelineEvent,
  type IncidentTimelineEventInput,
} from "../../incident.js";
import type { ReleaseTrustStore } from "../../release-dossier.js";

export const G13_FIXTURE_NOW = "2026-12-27T10:00:00Z";

export const G13_KEY_IDS = {
  incident: "ai-incident-2026",
  role: "ai-role-2026",
  logExport: "ai-log-export-2026",
  draft: "ai-incident-draft-2026",
  g4Case: "ai-g4-case-2026",
  g4Timeline: "ai-g4-timeline-2026",
  expired: "ai-expired-2025",
  untrusted: "untrusted-ai-key",
} as const;

export const G13_SEEDS = {
  incident: 0x9a,
  role: 0x9b,
  logExport: 0x9c,
  draft: 0x9d,
  g4Case: 0x9e,
  g4Timeline: 0x9f,
  expired: 0xa0,
  untrusted: 0xa1,
  savvy: 0xa2,
  decision: 0xa3,
} as const;

export type G13FixtureKeys = Record<keyof typeof G13_SEEDS, KeyObject>;

export interface G13FixturePackage {
  keys: G13FixtureKeys;
  trustStore: ReleaseTrustStore;
  providerRole: AiRoleClassification;
  deployerRole: AiRoleClassification;
  notHighRiskRole: AiRoleClassification;
  incident: AiIncidentRecord;
  unknownIncident: AiIncidentRecord;
  deployerIncident: AiIncidentRecord;
  notSeriousIncident: AiIncidentRecord;
  deathIncident: AiIncidentRecord;
  widespreadIncident: AiIncidentRecord;
  g4Case: IncidentCase;
  g4Timeline: IncidentTimelineEvent[];
  logRecords: {
    savvyOriginal: AiLogRecord;
    decisionReceipt: AiLogRecord;
    modelVersion: AiLogRecord;
    policyVersion: AiLogRecord;
    savvyReissued: AiLogRecord;
  };
  logExport: AiLogExport;
  unknownLogExport: AiLogExport;
  draft: AiIncidentDraft;
  sources: {
    savvyOriginal: Record<string, unknown>;
    savvyReissued: Record<string, unknown>;
    decisionReceipt: Record<string, unknown>;
    modelVersion: Record<string, unknown>;
    policyVersion: Record<string, unknown>;
  };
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

const RELEASE = {
  releaseId: "rel-fixture-2026-12-26",
  releaseDigest: digest("fixture-release-dossier"),
  deploymentId: "deploy-fixture-2026-12-26",
  environment: "fixture-prod",
  instanceId: "inst-fixture-prod-01",
  region: "eu-central-1",
} as const;

const MODEL = {
  modelId: "dirgha-fixture-model",
  version: "1.0.0",
  digest: digest("fixture-model"),
} as const;

const POLICY = {
  policyId: "hiring-screening-policy",
  version: "2.3.0",
  digest: digest("fixture-policy"),
} as const;

const TRIGGER = {
  kind: "report" as const,
  source: "applicant-complaint",
  occurredAt: "2026-12-27T06:00:00Z",
  detectedAt: "2026-12-27T06:05:00Z",
  awarenessAt: "2026-12-27T06:10:00Z",
  description:
    "Applicant complaint and monitoring alert linked the ranking anomaly to the affected release",
};

const AUTHORITY_RECEIPT_DIGEST = digest("fixture-authority-receipt");

const PROVIDER_ROLE_INPUT = {
  systemId: "sys-hiring-screener-01",
  systemName: "Hiring Screener (fixture)",
  intendedPurpose:
    "Automated ranking of job applicants for an employer's hiring decisions, placed on the market under the provider's own name",
  role: "PROVIDER" as const,
  highRisk: true,
  highRiskBasis: "ANNEX_III" as const,
  annexIIIArea: "employment" as const,
  applicabilityDate: "2027-12-02",
  rationale:
    "Provider places a high-risk Annex III employment AI system on the market under its own name",
  assertedBy: "compliance-lead@example.test",
  assertedAt: "2026-12-20T09:00:00Z",
};

const DEPLOYER_ROLE_INPUT = {
  systemId: "sys-hiring-screener-01",
  systemName: "Hiring Screener (fixture)",
  intendedPurpose:
    "Internal HR screening assistance used by a bank to rank applicants for its own vacancies",
  role: "DEPLOYER" as const,
  highRisk: true,
  highRiskBasis: "ANNEX_III" as const,
  annexIIIArea: "employment" as const,
  applicabilityDate: "2027-12-02",
  rationale:
    "Deployer uses the same high-risk Annex III employment system under its own authority for its own hiring",
  assertedBy: "dpo@example.test",
  assertedAt: "2026-12-20T09:05:00Z",
};

const NOT_HIGH_RISK_ROLE_INPUT = {
  systemId: "sys-support-assistant-02",
  systemName: "Support Assistant (fixture)",
  intendedPurpose: "Drafting internal support replies for human review",
  role: "PROVIDER" as const,
  highRisk: false,
  highRiskBasis: "NOT_HIGH_RISK" as const,
  applicabilityDate: null,
  rationale:
    "General-purpose assistant not intended for an Annex I or Annex III high-risk purpose",
  assertedBy: "compliance-lead@example.test",
  assertedAt: "2026-12-20T09:10:00Z",
};

function signSavvyRecord(
  key: KeyObject,
  input: { seq: number; prev: string; kind: string; payload: Record<string, unknown> },
): Record<string, unknown> {
  const body = {
    v: 1,
    seq: input.seq,
    prev: input.prev,
    kind: input.kind,
    payload: input.payload,
  };
  const hash = sha256Hex(canonicalizeJcs(body));
  const rawPublicKey = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
  const keyId = `ed25519:${sha256Hex(rawPublicKey)}`;
  const preimage = Buffer.concat([
    Buffer.from("savvy-receipt-v1\0", "utf8"),
    Buffer.from(canonicalizeJcs({ ...body, hash }), "utf8"),
  ]);
  const value = cryptoSign(null, preimage, key).toString("hex");
  return {
    ...body,
    hash,
    sig: { alg: "ed25519", key_id: keyId, value },
  };
}

function signDecisionReceipt(
  key: KeyObject,
  keyId: string,
  receipt: Record<string, unknown>,
): Record<string, unknown> {
  const { signature: _signature, ...payload } = receipt;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    key,
  ).toString("base64url");
  return { ...payload, signature: { alg: "Ed25519", kid: keyId, value } };
}

function baseIncidentInput(role: AiRoleClassification): Record<string, unknown> {
  return {
    incidentId: "AIINC-2026-12-27-001",
    createdAt: "2026-12-27T06:20:00Z",
    recordedAt: "2026-12-27T06:25:00Z",
    title: "Hiring screener ranked protected-category applicants incorrectly",
    summary:
      "Synthetic serious-incident fixture: the affected model/policy release caused the hiring screener to down-rank applicants in a protected group; the provider opened an Art. 73 authority case.",
    role,
    release: RELEASE,
    model: MODEL,
    policy: POLICY,
    trigger: TRIGGER,
    severity: {
      severity: "SERIOUS_INCIDENT",
      rationale:
        "Serious incident under AI Act Art. 73(2): the high-risk system's output caused discriminatory ranking affecting applicants",
      classifiedBy: "ai-incident-owner@example.test",
      classifiedAt: "2026-12-27T07:00:00Z",
    },
    affectedPersons: {
      count: 412,
      categories: ["job_applicants"],
      description: "412 applicants ranked by the affected release in Germany",
      vulnerableGroups: [],
      memberStates: ["DE"],
    },
    reporter: {
      identity: "ai-incident-owner@example.test",
      role: "incident_owner",
      organization: "Fixture Provider GmbH",
      email: "incident-owner@example.test",
      phone: null,
      keyId: G13_KEY_IDS.incident,
    },
    correctiveMeasures: [
      {
        id: "CM-1",
        type: "STOP",
        description:
          "Suspended the affected release and rolled back to the previous model/policy version",
        owner: "release-engineering@example.test",
        status: "DONE",
        dueAt: "2026-12-27T09:00:00Z",
        completedAt: "2026-12-27T08:30:00Z",
      },
      {
        id: "CM-2",
        type: "CORRECTION",
        description:
          "Re-scored affected applications with the corrected policy and notified the deployer",
        owner: "ai-incident-owner@example.test",
        status: "IN_PROGRESS",
        dueAt: "2027-01-10T00:00:00Z",
        completedAt: null,
      },
    ],
    deployerContact: {
      name: "Fixture Deployer Contact",
      organization: "Fixture Bank AG",
      role: "AI deployment owner",
      email: "deployer.contact@example.test",
      phone: "+49 30 0000003",
    },
    authorityCase: {
      reference: "MSA-AI-2026-0001",
      authority: "Market surveillance authority (fixture)",
      state: "FILED_BY_OWNER",
      openedAt: "2026-12-27T07:30:00Z",
      filedAt: "2026-12-27T09:30:00Z",
      receiptRef: "evidence/authority-receipt.json",
      receiptDigest: AUTHORITY_RECEIPT_DIGEST,
      note: "Filed manually by the accountable owner through the authority channel; no automatic filing.",
    },
    caseRef: null,
    logRefs: [],
    unknowns: [],
  };
}

function buildG4Case(
  keys: G13FixtureKeys,
  logExportDigest: string,
): { g4Case: IncidentCase; g4Timeline: IncidentTimelineEvent[] } {
  const input: IncidentCaseInput = {
    incidentId: "INC-2026-12-27-001",
    createdAt: "2026-12-27T06:20:00Z",
    title: "AI Act serious incident case for AIINC-2026-12-27-001",
    summary:
      "Synthetic G4 incident case linked from the G13 AI incident record; classified as an AI Act serious incident.",
    release: { releaseId: RELEASE.releaseId, releaseDigest: RELEASE.releaseDigest },
    model: MODEL,
    environment: {
      name: RELEASE.environment,
      instanceId: RELEASE.instanceId,
      region: RELEASE.region,
    },
    trigger: TRIGGER,
    owner: {
      identity: "ai-incident-owner@example.test",
      role: "incident_owner",
      keyId: G13_KEY_IDS.g4Case,
    },
    evidenceRefs: [
      {
        id: "ev-ai-log-export",
        kind: "log",
        digest: logExportDigest,
        ref: "evidence/ai-log-export.json",
      },
    ],
    notifications: [
      {
        id: "notif-ai-act",
        regime: "AI_ACT",
        stage: "serious_incident_notification",
        submittedAt: "2026-12-27T09:30:00Z",
        recipient: "Market surveillance authority (fixture)",
        channel: "manual portal (fixture)",
        receiptRef: "evidence/authority-receipt.json",
        receiptDigest: AUTHORITY_RECEIPT_DIGEST,
      },
    ],
  };
  let g4Case = createIncidentCase(input);
  g4Case = classifyIncident(g4Case, {
    regime: "AI_ACT",
    applicable: true,
    status: "CLASSIFIED",
    severity: "MAJOR",
    aiActCategory: "SERIOUS_INCIDENT",
    rationale:
      "Serious incident under AI Act Art. 73(2): the high-risk system's output caused discriminatory ranking affecting applicants",
    classifiedBy: "ai-incident-owner@example.test",
    classifiedAt: "2026-12-27T07:00:00Z",
  });
  const timelineInputs: Array<Omit<IncidentTimelineEventInput, "incidentId">> = [
    {
      at: "2026-12-27T06:05:00Z",
      recordedAt: "2026-12-27T06:06:00Z",
      kind: "detection",
      actor: {
        identity: "monitor@example.test",
        role: "monitoring",
        keyId: G13_KEY_IDS.g4Timeline,
      },
      summary: "Monitoring alert linked the ranking anomaly to the affected release",
      evidenceRefs: ["ev-ai-log-export"],
    },
    {
      at: "2026-12-27T06:10:00Z",
      recordedAt: "2026-12-27T06:11:00Z",
      kind: "awareness",
      actor: {
        identity: "ai-incident-owner@example.test",
        role: "incident_owner",
        keyId: G13_KEY_IDS.g4Timeline,
      },
      summary: "Incident owner became aware and started escalation",
      evidenceRefs: ["ev-ai-log-export"],
    },
    {
      at: "2026-12-27T07:00:00Z",
      recordedAt: "2026-12-27T07:01:00Z",
      kind: "classification",
      actor: {
        identity: "ai-incident-owner@example.test",
        role: "incident_owner",
        keyId: G13_KEY_IDS.g4Timeline,
      },
      summary: "Classified as a serious incident under AI Act Art. 73(2)",
      evidenceRefs: ["ev-ai-log-export"],
    },
    {
      at: "2026-12-27T09:30:00Z",
      recordedAt: "2026-12-27T09:31:00Z",
      kind: "notification",
      actor: {
        identity: "ai-incident-owner@example.test",
        role: "incident_owner",
        keyId: G13_KEY_IDS.g4Timeline,
      },
      summary: "Serious-incident notification filed manually by the accountable owner",
      evidenceRefs: ["ev-ai-log-export"],
    },
  ];
  let g4Timeline: IncidentTimelineEvent[] = [];
  for (const eventInput of timelineInputs) {
    const appended = appendIncidentTimelineEvent(
      g4Case,
      g4Timeline,
      eventInput,
      keys.g4Timeline,
      G13_KEY_IDS.g4Timeline,
      keys.g4Case,
      G13_KEY_IDS.g4Case,
    );
    g4Case = appended.case;
    g4Timeline = [...g4Timeline, appended.event];
  }
  return { g4Case, g4Timeline };
}

/** Build the deterministic G13 fixture package in memory. */
export function buildG13FixturePackage(): G13FixturePackage {
  const keys: G13FixtureKeys = {
    incident: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.incident)),
    role: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.role)),
    logExport: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.logExport)),
    draft: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.draft)),
    g4Case: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.g4Case)),
    g4Timeline: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.g4Timeline)),
    expired: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.expired)),
    untrusted: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.untrusted)),
    savvy: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.savvy)),
    decision: toPrivateKeyObject(Buffer.alloc(32, G13_SEEDS.decision)),
  };
  const trustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: G13_KEY_IDS.incident,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.incident),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G13_KEY_IDS.role,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.role),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G13_KEY_IDS.logExport,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.logExport),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G13_KEY_IDS.draft,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.draft),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G13_KEY_IDS.g4Case,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.g4Case),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G13_KEY_IDS.g4Timeline,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.g4Timeline),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G13_KEY_IDS.expired,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.expired),
        status: "active",
        notBefore: "2025-01-01T00:00:00Z",
        notAfter: "2026-01-01T00:00:00Z",
      },
    ],
  };

  const providerRole = signAiRoleClassification(
    createAiRoleClassification(PROVIDER_ROLE_INPUT),
    keys.role,
    G13_KEY_IDS.role,
  );
  const deployerRole = signAiRoleClassification(
    createAiRoleClassification(DEPLOYER_ROLE_INPUT),
    keys.role,
    G13_KEY_IDS.role,
  );
  const notHighRiskRole = signAiRoleClassification(
    createAiRoleClassification(NOT_HIGH_RISK_ROLE_INPUT),
    keys.role,
    G13_KEY_IDS.role,
  );

  const binding = { model: MODEL, policy: POLICY, release: RELEASE };
  const savvyPayload = {
    record_id: "evt-0001",
    timestamp: "2026-12-27T06:05:00Z",
    actor: "screening-service@example.test",
    action_id: "act-rank-0001",
    action_digest: digest("fixture-action-0001"),
    outcome: "completed",
    model: MODEL,
    policy: POLICY,
    release: RELEASE,
  };
  const savvySource = signSavvyRecord(keys.savvy, {
    seq: 1,
    prev: "GENESIS",
    kind: "action",
    payload: savvyPayload,
  });
  const savvyOriginal = adaptAiLogRecord(savvySource, {
    format: "savvy.signed-v1",
    logicalId: "evt-0001",
    binding,
    retention: { policy: "ART_19_PROVIDER" },
    now: G13_FIXTURE_NOW,
  });
  const savvyReissuedSource = signSavvyRecord(keys.savvy, {
    seq: 2,
    prev: savvySource.hash as string,
    kind: "action",
    payload: {
      ...savvyPayload,
      outcome: "completed_after_review",
      correction_note: "Outcome corrected after review",
    },
  });
  const savvyReissued = reissueAiLogRecord(savvyOriginal, savvyReissuedSource, {
    format: "savvy.signed-v1",
    binding,
    retention: { policy: "ART_19_PROVIDER" },
    reissueReason: "Source log reissued after correcting the recorded outcome",
    reissuedAt: "2026-12-27T08:00:00Z",
    now: G13_FIXTURE_NOW,
  });

  const decisionSource = signDecisionReceipt(keys.decision, "policy-engine-2026", {
    schema: "dirgha.decision-receipt/1",
    receiptId: "rcpt-0002",
    actionId: "act-rank-0002",
    actionDigest: digest("fixture-action-0002"),
    decision: "ALLOW",
    reasonCode: "POLICY_ALLOW",
    policy: POLICY,
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt: "2026-12-27T06:07:00Z",
    issuer: `key:sha256:${sha256Hex("fixture-policy-engine-key")}`,
    signature: null,
  });
  const decisionReceipt = adaptAiLogRecord(decisionSource, {
    format: "dirgha.decision-receipt",
    logicalId: "rcpt-0002",
    binding: { model: MODEL, release: RELEASE },
    retention: { policy: "ART_19_PROVIDER" },
    now: G13_FIXTURE_NOW,
  });

  const modelVersionSource = {
    schema: "evidence.ai-model-version/1",
    modelId: MODEL.modelId,
    version: MODEL.version,
    digest: MODEL.digest,
    releasedAt: "2026-12-26T18:00:00Z",
    releasedBy: "model-release@example.test",
    release: RELEASE,
  };
  const modelVersion = adaptAiLogRecord(modelVersionSource, {
    format: "model-version-record",
    logicalId: "model-version-1",
    binding: { policy: POLICY },
    retention: { policy: "ART_19_PROVIDER" },
    now: G13_FIXTURE_NOW,
  });

  const policyVersionSource = {
    schema: "evidence.ai-policy-version/1",
    policyId: POLICY.policyId,
    version: POLICY.version,
    digest: POLICY.digest,
    effectiveAt: "2026-12-26T18:30:00Z",
    publishedBy: "policy-owner@example.test",
    release: RELEASE,
  };
  const policyVersion = adaptAiLogRecord(policyVersionSource, {
    format: "policy-version-record",
    logicalId: "policy-version-1",
    binding: { model: MODEL },
    retention: { policy: "ART_19_PROVIDER" },
    now: G13_FIXTURE_NOW,
  });

  const logRecords = {
    savvyOriginal,
    decisionReceipt,
    modelVersion,
    policyVersion,
    savvyReissued,
  };
  const logExport = signAiLogExport(
    createAiLogExport({
      exportId: "ai-log-export-2026-12-27-001",
      generatedAt: G13_FIXTURE_NOW,
      incidentId: "AIINC-2026-12-27-001",
      release: RELEASE,
      model: MODEL,
      policy: POLICY,
      records: [
        savvyOriginal,
        decisionReceipt,
        modelVersion,
        policyVersion,
        savvyReissued,
      ],
      now: G13_FIXTURE_NOW,
    }),
    keys.logExport,
    G13_KEY_IDS.logExport,
  );

  const modelVersionMissingActorSource = {
    schema: "evidence.ai-model-version/1",
    modelId: MODEL.modelId,
    version: MODEL.version,
    digest: MODEL.digest,
    releasedAt: "2026-12-26T18:00:00Z",
    release: RELEASE,
  };
  const modelVersionMissingActor = adaptAiLogRecord(modelVersionMissingActorSource, {
    format: "model-version-record",
    logicalId: "model-version-2",
    binding: { policy: POLICY },
    retention: { policy: "ART_19_PROVIDER" },
    now: G13_FIXTURE_NOW,
  });
  const unknownLogExport = signAiLogExport(
    createAiLogExport({
      exportId: "ai-log-export-2026-12-27-unknown",
      generatedAt: G13_FIXTURE_NOW,
      incidentId: "AIINC-2026-12-27-002",
      release: RELEASE,
      model: MODEL,
      policy: POLICY,
      records: [savvyOriginal, modelVersionMissingActor],
      now: G13_FIXTURE_NOW,
    }),
    keys.logExport,
    G13_KEY_IDS.logExport,
  );

  const { g4Case, g4Timeline } = buildG4Case(keys, aiLogExportDigest(logExport));

  const incident = signAiIncident(
    createAiIncident({
      ...(baseIncidentInput(providerRole) as Parameters<typeof createAiIncident>[0]),
      caseRef: {
        incidentId: g4Case.incidentId,
        caseDigest: incidentCaseDigest(g4Case),
      },
      logRefs: [
        {
          id: "log-export-1",
          digest: aiLogExportDigest(logExport),
          ref: "evidence/ai-log-export.json",
          description:
            "Controlled AI log export with original and reissued Savvy/Dirgha receipts and model/policy version records",
        },
      ],
    }),
    keys.incident,
    G13_KEY_IDS.incident,
  );

  const unknownIncident = signAiIncident(
    createAiIncident({
      ...(baseIncidentInput(providerRole) as Parameters<typeof createAiIncident>[0]),
      incidentId: "AIINC-2026-12-27-002",
      title: "Hiring screener incident with open unknowns",
      affectedPersons: {
        count: null,
        categories: ["job_applicants"],
        description: null,
        vulnerableGroups: null,
        memberStates: ["DE"],
      },
      correctiveMeasures: [],
      authorityCase: {
        reference: null,
        authority: "Market surveillance authority (fixture)",
        state: "DRAFT",
        openedAt: "2026-12-27T07:30:00Z",
        filedAt: null,
        receiptRef: null,
        receiptDigest: null,
        note: "Draft authority case; reference not yet assigned.",
      },
      caseRef: null,
      logRefs: [
        {
          id: "log-export-unknown",
          digest: aiLogExportDigest(unknownLogExport),
          ref: "evidence/ai-log-export.unknown.json",
        },
      ],
      unknowns: [
        {
          field: "affectedPersons.count",
          reason: "affected-person count not yet confirmed",
          owner: "ai-incident-owner@example.test",
        },
        {
          field: "affectedPersons.description",
          reason: "affected-person scope under review",
          owner: "ai-incident-owner@example.test",
        },
        {
          field: "correctiveMeasures",
          reason: "corrective measures not yet agreed",
          owner: "ai-incident-owner@example.test",
        },
        {
          field: "authorityCase.reference",
          reason: "authority case reference not yet assigned",
          owner: "ai-incident-owner@example.test",
        },
      ],
    }),
    keys.incident,
    G13_KEY_IDS.incident,
  );

  const deployerIncident = signAiIncident(
    createAiIncident({
      ...(baseIncidentInput(deployerRole) as Parameters<typeof createAiIncident>[0]),
      incidentId: "AIINC-2026-12-27-003",
      title: "Deployer-side record for the same hiring screener binary",
      reporter: {
        identity: "bank-incident-owner@example.test",
        role: "deployer_incident_owner",
        organization: "Fixture Bank AG",
        email: "bank-incident-owner@example.test",
        phone: null,
        keyId: G13_KEY_IDS.incident,
      },
      caseRef: null,
      logRefs: [],
    }),
    keys.incident,
    G13_KEY_IDS.incident,
  );

  const notSeriousIncident = signAiIncident(
    createAiIncident({
      ...(baseIncidentInput(providerRole) as Parameters<typeof createAiIncident>[0]),
      incidentId: "AIINC-2026-12-27-004",
      title: "Minor ranking anomaly classified as not serious",
      severity: {
        severity: "NOT_SERIOUS",
        rationale:
          "The anomaly affected a single internal test applicant and did not cause harm or a serious incident under Art. 73",
        classifiedBy: "ai-incident-owner@example.test",
        classifiedAt: "2026-12-27T07:00:00Z",
      },
      authorityCase: {
        reference: null,
        authority: null,
        state: "NOT_OPENED",
        openedAt: null,
        filedAt: null,
        receiptRef: null,
        receiptDigest: null,
        note: "No authority case opened for a non-serious incident.",
      },
      caseRef: null,
      logRefs: [],
    }),
    keys.incident,
    G13_KEY_IDS.incident,
  );

  const deathIncident = signAiIncident(
    createAiIncident({
      ...(baseIncidentInput(providerRole) as Parameters<typeof createAiIncident>[0]),
      incidentId: "AIINC-2026-12-27-005",
      title: "Synthetic death-category serious incident",
      severity: {
        severity: "DEATH",
        rationale:
          "Synthetic fixture: a causal relationship with the death of a person is suspected under AI Act Art. 73(4)",
        classifiedBy: "ai-incident-owner@example.test",
        classifiedAt: "2026-12-27T07:00:00Z",
      },
      authorityCase: {
        reference: "MSA-AI-2026-0005",
        authority: "Market surveillance authority (fixture)",
        state: "FILED_BY_OWNER",
        openedAt: "2026-12-27T07:30:00Z",
        filedAt: "2026-12-27T09:30:00Z",
        receiptRef: "evidence/authority-receipt.json",
        receiptDigest: AUTHORITY_RECEIPT_DIGEST,
        note: "Filed manually by the accountable owner.",
      },
      caseRef: null,
      logRefs: [],
    }),
    keys.incident,
    G13_KEY_IDS.incident,
  );

  const widespreadIncident = signAiIncident(
    createAiIncident({
      ...(baseIncidentInput(providerRole) as Parameters<typeof createAiIncident>[0]),
      incidentId: "AIINC-2026-12-27-006",
      title: "Synthetic widespread-infringement serious incident",
      severity: {
        severity: "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE",
        rationale:
          "Synthetic fixture: widespread infringement affecting applicants across multiple deployments under AI Act Art. 73(3)",
        classifiedBy: "ai-incident-owner@example.test",
        classifiedAt: "2026-12-27T07:00:00Z",
      },
      authorityCase: {
        reference: "MSA-AI-2026-0006",
        authority: "Market surveillance authority (fixture)",
        state: "FILED_BY_OWNER",
        openedAt: "2026-12-27T07:30:00Z",
        filedAt: "2026-12-27T09:30:00Z",
        receiptRef: "evidence/authority-receipt.json",
        receiptDigest: AUTHORITY_RECEIPT_DIGEST,
        note: "Filed manually by the accountable owner.",
      },
      caseRef: null,
      logRefs: [],
    }),
    keys.incident,
    G13_KEY_IDS.incident,
  );

  const draft = signAiIncidentDraft(
    buildAiIncidentDraft(incident, {
      now: G13_FIXTURE_NOW,
      generatedAt: G13_FIXTURE_NOW,
    }),
    keys.draft,
    G13_KEY_IDS.draft,
  );

  const artifacts: Record<string, string> = {};

  const tampered = structuredClone(incident);
  tampered.title = "Tampered AI incident title";
  artifacts["incident.tampered.json"] = jsonText(tampered);

  const unsigned = structuredClone(incident);
  unsigned.signature = null;
  artifacts["incident.unsigned.json"] = jsonText(unsigned);

  const expired = structuredClone(incident);
  expired.signature = signAiIncident(
    { ...incident, signature: null },
    keys.expired,
    G13_KEY_IDS.expired,
  ).signature;
  artifacts["incident.expired-key.json"] = jsonText(expired);

  const unknownKey = structuredClone(incident);
  unknownKey.signature = signAiIncident(
    { ...incident, signature: null },
    keys.untrusted,
    G13_KEY_IDS.untrusted,
  ).signature;
  artifacts["incident.unknown-key.json"] = jsonText(unknownKey);

  const future = structuredClone(incident);
  future.createdAt = "2027-01-01T00:00:00Z";
  future.recordedAt = "2027-01-01T00:00:00Z";
  artifacts["incident.future.json"] = jsonText(
    signAiIncident(future, keys.incident, G13_KEY_IDS.incident),
  );

  const badOrder = structuredClone(incident);
  badOrder.trigger.awarenessAt = "2026-12-27T06:00:00Z";
  artifacts["incident.bad-order.json"] = jsonText(
    signAiIncident(badOrder, keys.incident, G13_KEY_IDS.incident),
  );

  artifacts["incident.unknowns.json"] = jsonText(unknownIncident);
  artifacts["incident.deployer-role.json"] = jsonText(deployerIncident);
  artifacts["incident.not-serious.json"] = jsonText(notSeriousIncident);
  artifacts["incident.death.json"] = jsonText(deathIncident);
  artifacts["incident.widespread.json"] = jsonText(widespreadIncident);

  const tamperedExport = structuredClone(logExport);
  const tamperedPayload = tamperedExport.records[0]!.source.record.payload as Record<
    string,
    unknown
  >;
  tamperedPayload.outcome = "tampered";
  artifacts["log-export.tampered.json"] = jsonText(tamperedExport);

  const shortRetentionRecords = logExport.records.map((record, index) =>
    index === 0
      ? {
          ...record,
          retention: {
            ...record.retention,
            minimumMonths: 3,
            retainUntil: addMonthsUtc(record.occurredAt ?? record.recordedAt, 3),
          },
        }
      : record,
  );
  const shortRetentionExport = signAiLogExport(
    createAiLogExport({
      exportId: logExport.exportId,
      generatedAt: logExport.generatedAt,
      incidentId: logExport.incidentId,
      release: RELEASE,
      model: MODEL,
      policy: POLICY,
      records: shortRetentionRecords,
      now: G13_FIXTURE_NOW,
    }),
    keys.logExport,
    G13_KEY_IDS.logExport,
  );
  artifacts["log-export.short-retention.json"] = jsonText(shortRetentionExport);

  const droppedReissueExport = signAiLogExport(
    createAiLogExport({
      exportId: logExport.exportId,
      generatedAt: logExport.generatedAt,
      incidentId: logExport.incidentId,
      release: RELEASE,
      model: MODEL,
      policy: POLICY,
      records: [decisionReceipt, modelVersion, policyVersion, savvyReissued],
      now: G13_FIXTURE_NOW,
    }),
    keys.logExport,
    G13_KEY_IDS.logExport,
  );
  artifacts["log-export.reissue-dropped.json"] = jsonText(droppedReissueExport);

  const tamperedReissueRecords = logExport.records.map((record) =>
    record.revision > 1
      ? { ...record, supersedes: `sha256:${"0".repeat(64)}` }
      : record,
  );
  const tamperedReissueExport = signAiLogExport(
    createAiLogExport({
      exportId: logExport.exportId,
      generatedAt: logExport.generatedAt,
      incidentId: logExport.incidentId,
      release: RELEASE,
      model: MODEL,
      policy: POLICY,
      records: tamperedReissueRecords,
      now: G13_FIXTURE_NOW,
    }),
    keys.logExport,
    G13_KEY_IDS.logExport,
  );
  artifacts["log-export.reissue-tampered.json"] = jsonText(tamperedReissueExport);

  const unsignedExport = structuredClone(logExport);
  unsignedExport.signature = null;
  artifacts["log-export.unsigned.json"] = jsonText(unsignedExport);

  artifacts["log-export.missing-fields.json"] = jsonText(unknownLogExport);

  const tamperedDraft = structuredClone(draft);
  tamperedDraft.draftText = `${tamperedDraft.draftText}tampered\n`;
  artifacts["draft.tampered.json"] = jsonText(tamperedDraft);

  const unsignedDraft = structuredClone(draft);
  unsignedDraft.signature = null;
  artifacts["draft.unsigned.json"] = jsonText(unsignedDraft);

  const externalFilingDraft = structuredClone(draft) as unknown as Record<string, unknown>;
  externalFilingDraft.externalFiling = true;
  artifacts["draft.external-filing.json"] = jsonText(externalFilingDraft);

  return {
    keys,
    trustStore,
    providerRole,
    deployerRole,
    notHighRiskRole,
    incident,
    unknownIncident,
    deployerIncident,
    notSeriousIncident,
    deathIncident,
    widespreadIncident,
    g4Case,
    g4Timeline,
    logRecords,
    logExport,
    unknownLogExport,
    draft,
    sources: {
      savvyOriginal: savvySource,
      savvyReissued: savvyReissuedSource,
      decisionReceipt: decisionSource,
      modelVersion: modelVersionSource,
      policyVersion: policyVersionSource,
    },
    artifacts,
  };
}

/** Write the complete committed G13 fixture tree. */
export async function writeG13FixtureTree(root: string): Promise<G13FixturePackage> {
  const fixture = buildG13FixturePackage();
  await mkdir(root, { recursive: true });
  const write = async (relativePath: string, content: string): Promise<void> => {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  };
  await write("trust-store.json", jsonText(fixture.trustStore));
  await write("role.provider.json", jsonText(fixture.providerRole));
  await write("role.deployer.json", jsonText(fixture.deployerRole));
  await write("role.not-high-risk.json", jsonText(fixture.notHighRiskRole));
  await write("incident.json", jsonText(fixture.incident));
  await write("g4-case.json", jsonText(fixture.g4Case));
  await write("g4-timeline.jsonl", jsonlText(fixture.g4Timeline));
  await write("log-export.json", jsonText(fixture.logExport));
  await write("log-export.unknown.json", jsonText(fixture.unknownLogExport));
  await write("draft.json", jsonText(fixture.draft));
  await write("sources/savvy-original.json", jsonText(fixture.sources.savvyOriginal));
  await write("sources/savvy-reissued.json", jsonText(fixture.sources.savvyReissued));
  await write(
    "sources/dirgha-decision-receipt.json",
    jsonText(fixture.sources.decisionReceipt),
  );
  await write("sources/model-version.json", jsonText(fixture.sources.modelVersion));
  await write("sources/policy-version.json", jsonText(fixture.sources.policyVersion));
  for (const [name, content] of Object.entries(fixture.artifacts)) {
    await write(join("artifacts", name), content);
  }
  return fixture;
}
