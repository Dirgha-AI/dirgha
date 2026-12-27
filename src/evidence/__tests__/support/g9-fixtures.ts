/**
 * Deterministic Trace-Safety G9 fixture package for tests and the committed
 * offline fixtures under `src/evidence/fixtures/trace-safety-g9/`.
 *
 * Builds a complete GPAI-only product pack, a complete Annex III hiring pack,
 * an Art. 6(3) exempt pack, a transparency-only pack, a model-change
 * supersession pair (prior record + change + new record), and the negative
 * variants used by the tests. Every key is derived from a fixed test-only
 * 32-byte seed; no private key file is committed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { toPrivateKeyObject } from "../../../receipts/index.js";
import { sha256Hex } from "../../canonical.js";
import {
  classifyAiDeployment,
  createAiChangeRecord,
  createAiGovernancePack,
  createAiSystemRecord,
  createGpaiModelRecord,
  createOversightEvent,
  linkOversightEvent,
  oversightEventDigest,
  recordOversightEvent,
  signAiSystemRecord,
  signGpaiModelRecord,
  signOversightEvent,
  supersedeAiSystemRecord,
  type AiChangeRecord,
  type AiDeploymentClassificationInput,
  type AiEvidenceRef,
  type AiGovernancePack,
  type AiSystemRecord,
  type GpaiModelRecord,
  type OversightEventRecord,
} from "../../ai-governance.js";
import type { ReleaseTrustStore } from "../../release-dossier.js";

export const G9_FIXTURE_NOW = "2026-12-27T10:00:00Z";
export const G9_ANNEX_III_IN_FORCE_NOW = "2027-12-03T00:00:00Z";

export const G9_KEY_IDS = {
  system: "ai-system-2026",
  gpai: "gpai-model-2026",
  operator: "oversight-operator-2026",
  change: "ai-change-2026",
  expired: "ai-expired-2025",
  untrusted: "untrusted-ai-key",
} as const;

export const G9_SEEDS = {
  system: 0x91,
  gpai: 0x92,
  operator: 0x93,
  change: 0x94,
  expired: 0x95,
  untrusted: 0x96,
} as const;

export type G9FixtureKeys = Record<keyof typeof G9_SEEDS, KeyObject>;

export interface G9FixturePackage {
  keys: G9FixtureKeys;
  trustStore: ReleaseTrustStore;
  gpaiOnlyPack: AiGovernancePack;
  annexIiiHiringPack: AiGovernancePack;
  annexIiiExemptPack: AiGovernancePack;
  transparencyPack: AiGovernancePack;
  priorRecord: AiSystemRecord;
  change: AiChangeRecord;
  supersededPack: AiGovernancePack;
  supersededNewPack: AiGovernancePack;
  classificationInputs: {
    gpaiOnly: AiDeploymentClassificationInput;
    annexIiiHiring: AiDeploymentClassificationInput;
    sectorOnly: Record<string, unknown>;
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

function ref(id: string, path: string, content: string, version?: string): AiEvidenceRef {
  return {
    id,
    ref: path,
    digest: digest(content),
    ...(version !== undefined ? { version } : {}),
  };
}

function testRefs(prefix: string, version: string) {
  return {
    risk: [ref(`${prefix}-risk`, `evidence/${prefix}/risk-assessment.md`, `${prefix}-risk-${version}`, version)],
    performance: [
      ref(`${prefix}-performance`, `evidence/${prefix}/performance-tests.json`, `${prefix}-performance-${version}`, version),
    ],
    quality: [ref(`${prefix}-quality`, `evidence/${prefix}/quality-report.md`, `${prefix}-quality-${version}`, version)],
    bias: [ref(`${prefix}-bias`, `evidence/${prefix}/bias-tests.json`, `${prefix}-bias-${version}`, version)],
  };
}

const GPAI_CLASSIFICATION_INPUT: AiDeploymentClassificationInput = {
  deploymentId: "dep-gpai-assistant-001",
  profile: "gpai-only",
  intendedPurpose: "General-purpose text assistant offered as an API product",
  sector: "software",
  decidedAt: "2026-12-20T09:00:00Z",
  decidedBy: "compliance-lead@example.test",
  rationale:
    "GPAI-only product profile: the deployment offers a general-purpose model and has no Annex III intended purpose",
};

const HIRING_CLASSIFICATION_INPUT: AiDeploymentClassificationInput = {
  deploymentId: "dep-hiring-screener-001",
  profile: "annex-iii-hiring",
  intendedPurpose: "Ranks job applicants for interview shortlists",
  sector: "employment",
  decidedAt: "2026-12-20T09:00:00Z",
  decidedBy: "compliance-lead@example.test",
  rationale:
    "Annex III point 4 employment (recruitment or selection): the deployment materially influences hiring decisions",
};

const EXEMPT_CLASSIFICATION_INPUT: AiDeploymentClassificationInput = {
  deploymentId: "dep-annex-iii-exempt-001",
  profile: "annex-iii-exempt",
  intendedPurpose: "Formats candidate interview notes for a human recruiter",
  sector: "employment",
  annexIII: { point: 4, area: "employment", item: "candidate_notes_formatting" },
  exemptionBasis: "NARROW_PROCEDURAL_TASK",
  profiling: false,
  decidedAt: "2026-12-20T09:00:00Z",
  decidedBy: "compliance-lead@example.test",
  rationale:
    "Art. 6(3)(a) narrow procedural task: the system does not materially influence the outcome of decision-making",
};

const TRANSPARENCY_CLASSIFICATION_INPUT: AiDeploymentClassificationInput = {
  deploymentId: "dep-chatbot-001",
  profile: "transparency-only",
  intendedPurpose: "Customer support chatbot that discloses it is an AI system",
  sector: "customer-service",
  decidedAt: "2026-12-20T09:00:00Z",
  decidedBy: "compliance-lead@example.test",
  rationale: "Not an Annex III system; Art. 50 transparency obligations apply from 2 August 2026",
};

const SECTOR_ONLY_INPUT: Record<string, unknown> = {
  profile: "annex-iii-hiring",
  intendedPurpose: "Ranks job applicants for interview shortlists",
  sector: "employment",
  decidedAt: "2026-12-20T09:00:00Z",
  decidedBy: "compliance-lead@example.test",
  rationale: "Classified by target sector only",
};

function buildGpaiOnly(
  keys: G9FixtureKeys,
): { pack: AiGovernancePack; priorRecord: AiSystemRecord; event: OversightEventRecord; gpaiModel: GpaiModelRecord } {
  const classification = classifyAiDeployment(GPAI_CLASSIFICATION_INPUT);
  const model = {
    modelId: "fixture-gpai-model",
    version: "1.0.0",
    digest: digest("fixture-gpai-weights-v1"),
    provider: "Fixture GPAI Provider GmbH",
  };
  const unsigned = createAiSystemRecord({
    recordId: "ai-sys-gpai-assistant-1.0.0",
    systemId: "sys-gpai-assistant",
    name: "Fixture GPAI Assistant",
    version: "1.0.0",
    createdAt: "2026-12-20T11:00:00Z",
    deployment: { deploymentId: "dep-gpai-assistant-001", profile: "gpai-only" },
    roles: { role: "provider", providerIdentity: "Fixture GPAI Provider GmbH" },
    intendedPurpose: {
      summary: "General-purpose text assistant offered as an API product",
      useCases: ["drafting", "summarisation"],
      outOfScopeUses: ["high-risk employment decisions"],
      targetUsers: ["enterprise developers"],
    },
    classification,
    model,
    dataGovernance: {
      summary: "Public and licensed text corpus with deduplication and PII filtering",
      digest: digest("fixture-gpai-data-v1"),
      trainingDataRefs: [
        ref("gpai-training-data", "evidence/gpai/training-data-summary.md", "fixture-gpai-data-v1"),
      ],
      personalData: false,
      specialCategoryData: false,
      dataQualityMeasures: ["deduplication", "language filtering"],
      biasMitigation: ["bias evaluation suite"],
    },
    humanOversight: {
      assignment: {
        assignmentId: "ov-gpai-001",
        operatorId: "operator-anna",
        operatorName: "Anna Operator",
        role: "AI oversight operator",
        assignedAt: "2026-12-20T10:00:00Z",
        assignedBy: "compliance-lead@example.test",
        authorityRef: "authority-grant-001",
      },
      eventLinks: [],
    },
    instructionsForUse: ref(
      "ifu-gpai",
      "docs/instructions/gpai-assistant.md",
      "fixture-gpai-instructions-v1",
      "1.0.0",
    ),
    testRefs: testRefs("gpai", "1.0.0"),
    unknowns: [],
  });
  const signed = signAiSystemRecord(unsigned, keys.system, G9_KEY_IDS.system);
  const recorded = recordOversightEvent(
    signed,
    {
      eventId: "ov-event-gpai-001",
      kind: "block",
      decision: "BLOCK",
      occurredAt: "2026-12-21T12:00:00Z",
      action: {
        actionId: "action-gpai-001",
        actionDigest: digest("action-gpai-001-request"),
        description: "Send marketing email",
      },
      interruptedBeforeSideEffect: true,
      sideEffectObserved: false,
      note: "Blocked before the send side effect",
    },
    keys.operator,
    G9_KEY_IDS.operator,
    keys.system,
    G9_KEY_IDS.system,
  );
  const gpaiModel = signGpaiModelRecord(
    createGpaiModelRecord({
      recordId: "gpai-model-fixture-1.0.0",
      createdAt: "2026-12-20T11:30:00Z",
      model,
      providerRole: { role: "GPAI_PROVIDER", identity: "Fixture GPAI Provider GmbH" },
      annexXiRefs: [
        ref("gpai-annex-xi", "evidence/gpai/annex-xi-technical-documentation.md", "fixture-annex-xi-v1", "1.0.0"),
      ],
      annexXiiRefs: [
        ref("gpai-annex-xii", "evidence/gpai/annex-xii-copyright-policy.md", "fixture-annex-xii-v1", "1.0.0"),
      ],
      copyrightPolicyRef: ref(
        "gpai-copyright-policy",
        "evidence/gpai/copyright-policy.md",
        "fixture-copyright-policy-v1",
        "1.0.0",
      ),
      trainingContentSummaryRef: ref(
        "gpai-training-content-summary",
        "evidence/gpai/training-content-summary.md",
        "fixture-training-content-summary-v1",
        "1.0.0",
      ),
      systemicRisk: {
        classification: "NOT_SYSTEMIC_RISK",
        decidedAt: "2026-12-20T11:45:00Z",
        decidedBy: "compliance-lead@example.test",
        rationale: "Training compute is below the 10^25 FLOP systemic-risk threshold",
        thresholdBasis: "BELOW_THRESHOLD",
      },
      evaluationRefs: [
        ref("gpai-eval", "evidence/gpai/evaluation-report.md", "fixture-gpai-eval-v1", "1.0.0"),
        ref("gpai-adversarial", "evidence/gpai/adversarial-tests.json", "fixture-gpai-adversarial-v1", "1.0.0"),
      ],
      unknowns: [],
    }),
    keys.gpai,
    G9_KEY_IDS.gpai,
  );
  const pack = createAiGovernancePack({
    packId: "pack-gpai-only-001",
    createdAt: "2026-12-21T13:00:00Z",
    deployment: { deploymentId: "dep-gpai-assistant-001", profile: "gpai-only" },
    aiSystem: recorded.record,
    gpaiModel,
    oversightEvents: [recorded.event],
  });
  return { pack, priorRecord: recorded.record, event: recorded.event, gpaiModel };
}

function buildAnnexIiiHiring(keys: G9FixtureKeys): AiGovernancePack {
  const classification = classifyAiDeployment(HIRING_CLASSIFICATION_INPUT);
  const unsigned = createAiSystemRecord({
    recordId: "ai-sys-hiring-screener-2.0.0",
    systemId: "sys-hiring-screener",
    name: "Fixture Hiring Screener",
    version: "2.0.0",
    createdAt: "2026-12-20T11:00:00Z",
    deployment: { deploymentId: "dep-hiring-screener-001", profile: "annex-iii-hiring" },
    roles: {
      role: "both",
      providerIdentity: "Fixture HR Tech GmbH",
      deployerIdentity: "Fixture Customer AG",
    },
    intendedPurpose: {
      summary: "Ranks job applicants for interview shortlists",
      useCases: ["candidate ranking", "shortlist recommendation"],
      outOfScopeUses: ["automatic rejection without human review"],
      targetUsers: ["recruiters"],
    },
    classification,
    model: {
      modelId: "fixture-hiring-model",
      version: "2.0.0",
      digest: digest("fixture-hiring-weights-v2"),
    },
    dataGovernance: {
      summary: "Curated applicant dataset with representativeness review and bias testing",
      digest: digest("fixture-hiring-data-v2"),
      trainingDataRefs: [
        ref("hiring-training-data", "evidence/hiring/training-data-summary.md", "fixture-hiring-data-v2"),
      ],
      personalData: true,
      specialCategoryData: false,
      dataQualityMeasures: ["representativeness review"],
      biasMitigation: ["disparate impact testing"],
    },
    humanOversight: {
      assignment: {
        assignmentId: "ov-hiring-001",
        operatorId: "operator-ben",
        operatorName: "Ben Reviewer",
        role: "Hiring oversight reviewer",
        assignedAt: "2026-12-20T10:00:00Z",
        assignedBy: "dpo@example.test",
      },
      eventLinks: [],
    },
    instructionsForUse: ref(
      "ifu-hiring",
      "docs/instructions/hiring-screener.md",
      "fixture-hiring-instructions-v2",
      "2.0.0",
    ),
    testRefs: testRefs("hiring", "2.0.0"),
    unknowns: [],
  });
  const signed = signAiSystemRecord(unsigned, keys.system, G9_KEY_IDS.system);
  const recorded = recordOversightEvent(
    signed,
    {
      eventId: "ov-event-hiring-001",
      kind: "interrupt",
      decision: "INTERRUPT",
      occurredAt: "2026-12-21T12:00:00Z",
      action: {
        actionId: "action-hiring-001",
        actionDigest: digest("action-hiring-001-request"),
        description: "Reject candidate without review",
      },
      interruptedBeforeSideEffect: true,
      sideEffectObserved: false,
      note: "Operator interrupted before the rejection side effect",
    },
    keys.operator,
    G9_KEY_IDS.operator,
    keys.system,
    G9_KEY_IDS.system,
  );
  return createAiGovernancePack({
    packId: "pack-annex-iii-hiring-001",
    createdAt: "2026-12-21T13:00:00Z",
    deployment: { deploymentId: "dep-hiring-screener-001", profile: "annex-iii-hiring" },
    aiSystem: recorded.record,
    oversightEvents: [recorded.event],
  });
}

function buildExempt(keys: G9FixtureKeys): AiGovernancePack {
  const classification = classifyAiDeployment(EXEMPT_CLASSIFICATION_INPUT);
  const unsigned = createAiSystemRecord({
    recordId: "ai-sys-notes-formatter-1.0.0",
    systemId: "sys-notes-formatter",
    name: "Fixture Notes Formatter",
    version: "1.0.0",
    createdAt: "2026-12-20T11:00:00Z",
    deployment: { deploymentId: "dep-annex-iii-exempt-001", profile: "annex-iii-exempt" },
    roles: { role: "deployer", deployerIdentity: "Fixture Customer AG" },
    intendedPurpose: {
      summary: "Formats candidate interview notes for a human recruiter",
      useCases: ["note formatting"],
    },
    classification,
    model: { modelId: "fixture-notes-model", version: "1.0.0" },
    dataGovernance: {
      summary: "Interview notes supplied by the recruiter; no model training on applicant data",
      digest: digest("fixture-notes-data-v1"),
      personalData: true,
      specialCategoryData: false,
    },
    humanOversight: {
      assignment: {
        assignmentId: "ov-notes-001",
        operatorId: "operator-carla",
        operatorName: "Carla Recruiter",
        role: "Recruiter",
        assignedAt: "2026-12-20T10:00:00Z",
        assignedBy: "dpo@example.test",
      },
      eventLinks: [],
    },
    instructionsForUse: ref(
      "ifu-notes",
      "docs/instructions/notes-formatter.md",
      "fixture-notes-instructions-v1",
      "1.0.0",
    ),
    testRefs: testRefs("notes", "1.0.0"),
    unknowns: [],
  });
  const signed = signAiSystemRecord(unsigned, keys.system, G9_KEY_IDS.system);
  const recorded = recordOversightEvent(
    signed,
    {
      eventId: "ov-event-notes-001",
      kind: "review",
      decision: "ALLOW",
      occurredAt: "2026-12-21T12:00:00Z",
      action: {
        actionId: "action-notes-001",
        actionDigest: digest("action-notes-001-request"),
        description: "Format interview notes",
      },
      interruptedBeforeSideEffect: false,
      sideEffectObserved: true,
    },
    keys.operator,
    G9_KEY_IDS.operator,
    keys.system,
    G9_KEY_IDS.system,
  );
  return createAiGovernancePack({
    packId: "pack-annex-iii-exempt-001",
    createdAt: "2026-12-21T13:00:00Z",
    deployment: { deploymentId: "dep-annex-iii-exempt-001", profile: "annex-iii-exempt" },
    aiSystem: recorded.record,
    oversightEvents: [recorded.event],
  });
}

function buildTransparency(keys: G9FixtureKeys): AiGovernancePack {
  const classification = classifyAiDeployment(TRANSPARENCY_CLASSIFICATION_INPUT);
  const unsigned = createAiSystemRecord({
    recordId: "ai-sys-chatbot-1.0.0",
    systemId: "sys-chatbot",
    name: "Fixture Support Chatbot",
    version: "1.0.0",
    createdAt: "2026-12-20T11:00:00Z",
    deployment: { deploymentId: "dep-chatbot-001", profile: "transparency-only" },
    roles: { role: "deployer", deployerIdentity: "Fixture Customer AG" },
    intendedPurpose: {
      summary: "Customer support chatbot that discloses it is an AI system",
      useCases: ["customer support"],
    },
    classification,
    model: { modelId: "fixture-chat-model", version: "1.0.0" },
    dataGovernance: {
      summary: "Support FAQ corpus; no personal data used for training",
      digest: digest("fixture-chat-data-v1"),
      personalData: false,
      specialCategoryData: false,
    },
    humanOversight: {
      assignment: {
        assignmentId: "ov-chat-001",
        operatorId: "operator-dan",
        operatorName: "Dan Support Lead",
        role: "Support lead",
        assignedAt: "2026-12-20T10:00:00Z",
        assignedBy: "compliance-lead@example.test",
      },
      eventLinks: [],
    },
    instructionsForUse: ref(
      "ifu-chat",
      "docs/instructions/support-chatbot.md",
      "fixture-chat-instructions-v1",
      "1.0.0",
    ),
    testRefs: testRefs("chat", "1.0.0"),
    unknowns: [],
  });
  const signed = signAiSystemRecord(unsigned, keys.system, G9_KEY_IDS.system);
  const recorded = recordOversightEvent(
    signed,
    {
      eventId: "ov-event-chat-001",
      kind: "review",
      decision: "ESCALATE",
      occurredAt: "2026-12-21T12:00:00Z",
      action: {
        actionId: "action-chat-001",
        actionDigest: digest("action-chat-001-request"),
        description: "Escalate a refund request to a human agent",
      },
      interruptedBeforeSideEffect: true,
      sideEffectObserved: false,
    },
    keys.operator,
    G9_KEY_IDS.operator,
    keys.system,
    G9_KEY_IDS.system,
  );
  return createAiGovernancePack({
    packId: "pack-transparency-only-001",
    createdAt: "2026-12-21T13:00:00Z",
    deployment: { deploymentId: "dep-chatbot-001", profile: "transparency-only" },
    aiSystem: recorded.record,
    oversightEvents: [recorded.event],
  });
}

function buildSupersession(
  keys: G9FixtureKeys,
  prior: { pack: AiGovernancePack; priorRecord: AiSystemRecord; event: OversightEventRecord; gpaiModel: GpaiModelRecord },
): { change: AiChangeRecord; supersededPack: AiGovernancePack; supersededNewPack: AiGovernancePack } {
  const priorRecord = prior.priorRecord;
  const change = createAiChangeRecord(
    priorRecord,
    {
      changeId: "change-gpai-model-1.0.0-to-2.0.0",
      kind: "model",
      changedAt: "2026-12-22T09:00:00Z",
      changedBy: "ml-lead@example.test",
      reason: "Model upgraded to 2.0.0; prior test evidence cannot be reused",
      next: {
        recordVersion: "2.0.0",
        model: {
          modelId: "fixture-gpai-model",
          version: "2.0.0",
          digest: digest("fixture-gpai-weights-v2"),
          provider: "Fixture GPAI Provider GmbH",
        },
        dataDigest: priorRecord.dataGovernance.digest,
      },
    },
    keys.change,
    G9_KEY_IDS.change,
  );
  const newRecord = supersedeAiSystemRecord(
    priorRecord,
    change,
    {
      recordId: "ai-sys-gpai-assistant-2.0.0",
      version: "2.0.0",
      createdAt: "2026-12-22T09:30:00Z",
      model: change.next.model,
      dataGovernance: priorRecord.dataGovernance,
      instructionsForUse: ref(
        "ifu-gpai-v2",
        "docs/instructions/gpai-assistant-v2.md",
        "fixture-gpai-instructions-v2",
        "2.0.0",
      ),
      testRefs: testRefs("gpai", "2.0.0"),
    },
    keys.system,
    G9_KEY_IDS.system,
  );
  const newEvent = createOversightEvent(
    newRecord,
    {
      eventId: "ov-event-gpai-002",
      kind: "review",
      decision: "ALLOW",
      occurredAt: "2026-12-22T10:00:00Z",
      action: {
        actionId: "action-gpai-002",
        actionDigest: digest("action-gpai-002-request"),
        description: "Publish model card for 2.0.0",
      },
      interruptedBeforeSideEffect: false,
      sideEffectObserved: true,
    },
    keys.operator,
    G9_KEY_IDS.operator,
  );
  const newRecordLinked = linkOversightEvent(newRecord, newEvent, keys.system, G9_KEY_IDS.system);
  const gpaiV2 = signGpaiModelRecord(
    createGpaiModelRecord({
      recordId: "gpai-model-fixture-2.0.0",
      createdAt: "2026-12-22T09:15:00Z",
      model: change.next.model,
      providerRole: { role: "GPAI_PROVIDER", identity: "Fixture GPAI Provider GmbH" },
      annexXiRefs: [
        ref("gpai-annex-xi-v2", "evidence/gpai/annex-xi-technical-documentation-v2.md", "fixture-annex-xi-v2", "2.0.0"),
      ],
      annexXiiRefs: [
        ref("gpai-annex-xii-v2", "evidence/gpai/annex-xii-copyright-policy-v2.md", "fixture-annex-xii-v2", "2.0.0"),
      ],
      copyrightPolicyRef: ref(
        "gpai-copyright-policy-v2",
        "evidence/gpai/copyright-policy-v2.md",
        "fixture-copyright-policy-v2",
        "2.0.0",
      ),
      trainingContentSummaryRef: ref(
        "gpai-training-content-summary-v2",
        "evidence/gpai/training-content-summary-v2.md",
        "fixture-training-content-summary-v2",
        "2.0.0",
      ),
      systemicRisk: {
        classification: "NOT_SYSTEMIC_RISK",
        decidedAt: "2026-12-22T09:20:00Z",
        decidedBy: "compliance-lead@example.test",
        rationale: "Training compute remains below the 10^25 FLOP systemic-risk threshold",
        thresholdBasis: "BELOW_THRESHOLD",
      },
      evaluationRefs: [
        ref("gpai-eval-v2", "evidence/gpai/evaluation-report-v2.md", "fixture-gpai-eval-v2", "2.0.0"),
        ref("gpai-adversarial-v2", "evidence/gpai/adversarial-tests-v2.json", "fixture-gpai-adversarial-v2", "2.0.0"),
      ],
      unknowns: [],
    }),
    keys.gpai,
    G9_KEY_IDS.gpai,
  );
  const supersededPack = createAiGovernancePack({
    packId: "pack-gpai-only-001-superseded",
    createdAt: "2026-12-22T09:05:00Z",
    deployment: { deploymentId: "dep-gpai-assistant-001", profile: "gpai-only" },
    aiSystem: priorRecord,
    gpaiModel: prior.gpaiModel,
    oversightEvents: [prior.event],
    changes: [change],
  });
  const supersededNewPack = createAiGovernancePack({
    packId: "pack-gpai-only-002",
    createdAt: "2026-12-22T10:30:00Z",
    deployment: { deploymentId: "dep-gpai-assistant-001", profile: "gpai-only" },
    aiSystem: newRecordLinked,
    gpaiModel: gpaiV2,
    oversightEvents: [newEvent],
    changes: [change],
  });
  return { change, supersededPack, supersededNewPack };
}

/** Build the deterministic G9 fixture package in memory. */
export function buildG9FixturePackage(): G9FixturePackage {
  const keys: G9FixtureKeys = {
    system: toPrivateKeyObject(Buffer.alloc(32, G9_SEEDS.system)),
    gpai: toPrivateKeyObject(Buffer.alloc(32, G9_SEEDS.gpai)),
    operator: toPrivateKeyObject(Buffer.alloc(32, G9_SEEDS.operator)),
    change: toPrivateKeyObject(Buffer.alloc(32, G9_SEEDS.change)),
    expired: toPrivateKeyObject(Buffer.alloc(32, G9_SEEDS.expired)),
    untrusted: toPrivateKeyObject(Buffer.alloc(32, G9_SEEDS.untrusted)),
  };
  const trustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: G9_KEY_IDS.system,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.system),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2028-01-01T00:00:00Z",
      },
      {
        keyId: G9_KEY_IDS.gpai,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.gpai),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2028-01-01T00:00:00Z",
      },
      {
        keyId: G9_KEY_IDS.operator,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.operator),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2028-01-01T00:00:00Z",
      },
      {
        keyId: G9_KEY_IDS.change,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.change),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2028-01-01T00:00:00Z",
      },
      {
        keyId: G9_KEY_IDS.expired,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.expired),
        status: "active",
        notBefore: "2025-01-01T00:00:00Z",
        notAfter: "2026-01-01T00:00:00Z",
      },
    ],
  };

  const gpai = buildGpaiOnly(keys);
  const annexIiiHiringPack = buildAnnexIiiHiring(keys);
  const annexIiiExemptPack = buildExempt(keys);
  const transparencyPack = buildTransparency(keys);
  const { change, supersededPack, supersededNewPack } = buildSupersession(keys, gpai);

  const artifacts: Record<string, string> = {};

  // missing required fields: signed record without instructionsForUse and bias test refs
  const { instructionsForUse: _ifu, ...withoutIfu } = gpai.pack.aiSystem;
  const { bias: _bias, ...testRefsWithoutBias } = gpai.pack.aiSystem.testRefs;
  const missingFieldsRecord = signAiSystemRecord(
    { ...withoutIfu, testRefs: testRefsWithoutBias, signature: null },
    keys.system,
    G9_KEY_IDS.system,
  );
  artifacts["pack.missing-fields.json"] = jsonText({
    ...gpai.pack,
    packId: "pack-missing-fields",
    aiSystem: missingFieldsRecord,
  });

  // tampered record: field changed after signing
  artifacts["pack.tampered.json"] = jsonText({
    ...gpai.pack,
    packId: "pack-tampered",
    aiSystem: { ...gpai.pack.aiSystem, name: "Tampered AI System" },
  });

  // cross-inheritance: GPAI-only record claiming an Annex III obligation
  const crossGpaiRecord = signAiSystemRecord(
    {
      ...gpai.pack.aiSystem,
      classification: {
        ...gpai.pack.aiSystem.classification,
        obligations: [...gpai.pack.aiSystem.classification.obligations, "ANNEX_III_ART_9"],
      },
      signature: null,
    },
    keys.system,
    G9_KEY_IDS.system,
  );
  artifacts["pack.cross-inheritance-gpai.json"] = jsonText({
    ...gpai.pack,
    packId: "pack-cross-inheritance-gpai",
    aiSystem: crossGpaiRecord,
  });

  // cross-inheritance: Annex III hiring record claiming a GPAI obligation
  const crossHiringRecord = signAiSystemRecord(
    {
      ...annexIiiHiringPack.aiSystem,
      classification: {
        ...annexIiiHiringPack.aiSystem.classification,
        obligations: [...annexIiiHiringPack.aiSystem.classification.obligations, "GPAI_ART_53"],
      },
      signature: null,
    },
    keys.system,
    G9_KEY_IDS.system,
  );
  artifacts["pack.cross-inheritance-hiring.json"] = jsonText({
    ...annexIiiHiringPack,
    packId: "pack-cross-inheritance-hiring",
    aiSystem: crossHiringRecord,
  });

  // deployment reuse: record classified for one deployment submitted for another
  artifacts["pack.deployment-reuse.json"] = jsonText({
    ...gpai.pack,
    packId: "pack-deployment-reuse",
    deployment: { deploymentId: "dep-other-999", profile: "gpai-only" },
  });

  // oversight mismatch: event operator differs from the assigned operator
  const hiringEvent = annexIiiHiringPack.oversightEvents![0]!;
  const mismatchedEvent = signOversightEvent(
    {
      ...hiringEvent,
      eventId: "ov-event-hiring-mismatch",
      operator: { ...hiringEvent.operator, operatorId: "operator-other" },
      signature: null,
    },
    keys.operator,
    G9_KEY_IDS.operator,
  );
  const mismatchedLink = {
    eventId: mismatchedEvent.eventId,
    eventDigest: oversightEventDigest(mismatchedEvent),
    kind: mismatchedEvent.kind,
    decision: mismatchedEvent.decision,
    occurredAt: mismatchedEvent.occurredAt,
    interruptedBeforeSideEffect: mismatchedEvent.interruptedBeforeSideEffect,
  };
  const mismatchedRecord = signAiSystemRecord(
    {
      ...annexIiiHiringPack.aiSystem,
      humanOversight: {
        assignment: annexIiiHiringPack.aiSystem.humanOversight.assignment,
        eventLinks: [mismatchedLink],
      },
      signature: null,
    },
    keys.system,
    G9_KEY_IDS.system,
  );
  artifacts["pack.oversight-mismatch.json"] = jsonText({
    ...annexIiiHiringPack,
    packId: "pack-oversight-mismatch",
    aiSystem: mismatchedRecord,
    oversightEvents: [mismatchedEvent],
  });

  // oversight invariant: interrupt event claims a side effect was observed
  const sideEffectEvent = signOversightEvent(
    {
      ...hiringEvent,
      eventId: "ov-event-hiring-side-effect",
      sideEffectObserved: true,
      signature: null,
    },
    keys.operator,
    G9_KEY_IDS.operator,
  );
  const sideEffectLink = {
    eventId: sideEffectEvent.eventId,
    eventDigest: oversightEventDigest(sideEffectEvent),
    kind: sideEffectEvent.kind,
    decision: sideEffectEvent.decision,
    occurredAt: sideEffectEvent.occurredAt,
    interruptedBeforeSideEffect: sideEffectEvent.interruptedBeforeSideEffect,
  };
  const sideEffectRecord = signAiSystemRecord(
    {
      ...annexIiiHiringPack.aiSystem,
      humanOversight: {
        assignment: annexIiiHiringPack.aiSystem.humanOversight.assignment,
        eventLinks: [sideEffectLink],
      },
      signature: null,
    },
    keys.system,
    G9_KEY_IDS.system,
  );
  artifacts["pack.oversight-side-effect.json"] = jsonText({
    ...annexIiiHiringPack,
    packId: "pack-oversight-side-effect",
    aiSystem: sideEffectRecord,
    oversightEvents: [sideEffectEvent],
  });

  // explicit unknowns: verified but incomplete
  const unknownsRecord = signAiSystemRecord(
    {
      ...gpai.pack.aiSystem,
      unknowns: [
        {
          field: "dataGovernance.biasMitigation",
          reason: "bias evaluation for the 1.0.0 corpus is still pending",
          owner: "ml-lead@example.test",
        },
      ],
      signature: null,
    },
    keys.system,
    G9_KEY_IDS.system,
  );
  artifacts["pack.unknowns.json"] = jsonText({
    ...gpai.pack,
    packId: "pack-unknowns",
    aiSystem: unknownsRecord,
  });

  // expired signing key
  const expiredRecord = signAiSystemRecord(
    { ...gpai.pack.aiSystem, signature: null },
    keys.expired,
    G9_KEY_IDS.expired,
  );
  artifacts["pack.expired-key.json"] = jsonText({
    ...gpai.pack,
    packId: "pack-expired-key",
    aiSystem: expiredRecord,
  });

  // unsigned record
  artifacts["pack.unsigned.json"] = jsonText({
    ...gpai.pack,
    packId: "pack-unsigned",
    aiSystem: { ...gpai.pack.aiSystem, signature: null },
  });

  return {
    keys,
    trustStore,
    gpaiOnlyPack: gpai.pack,
    annexIiiHiringPack,
    annexIiiExemptPack,
    transparencyPack,
    priorRecord: gpai.priorRecord,
    change,
    supersededPack,
    supersededNewPack,
    classificationInputs: {
      gpaiOnly: GPAI_CLASSIFICATION_INPUT,
      annexIiiHiring: HIRING_CLASSIFICATION_INPUT,
      sectorOnly: SECTOR_ONLY_INPUT,
    },
    artifacts,
  };
}

/** Write the complete committed G9 fixture tree. */
export async function writeG9FixtureTree(root: string): Promise<G9FixturePackage> {
  const fixture = buildG9FixturePackage();
  await mkdir(root, { recursive: true });
  const write = async (relativePath: string, content: string): Promise<void> => {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  };
  await write("trust-store.json", jsonText(fixture.trustStore));
  await write("pack.gpai-only.json", jsonText(fixture.gpaiOnlyPack));
  await write("pack.annex-iii-hiring.json", jsonText(fixture.annexIiiHiringPack));
  await write("pack.annex-iii-exempt.json", jsonText(fixture.annexIiiExemptPack));
  await write("pack.transparency-only.json", jsonText(fixture.transparencyPack));
  await write("pack.gpai-only-superseded.json", jsonText(fixture.supersededPack));
  await write("pack.gpai-only-v2.json", jsonText(fixture.supersededNewPack));
  await write("classification-gpai-only.json", jsonText(fixture.classificationInputs.gpaiOnly));
  await write("classification-annex-iii-hiring.json", jsonText(fixture.classificationInputs.annexIiiHiring));
  await write("classification-sector-only.json", jsonText(fixture.classificationInputs.sectorOnly));
  for (const [name, content] of Object.entries(fixture.artifacts)) {
    await write(name, content);
  }
  return fixture;
}
