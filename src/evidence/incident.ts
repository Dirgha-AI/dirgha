/**
 * Trace-Safety G4 — incident case, append-only signed timeline, per-regime
 * classification/deadline engine and escaped DORA report pack drafts.
 *
 * The incident case (`evidence.incident/1`) binds one incident to its release,
 * model, environment, trigger, owner, evidence refs, impact, unknowns, root
 * cause and per-regime classification decisions. Timeline events
 * (`evidence.incident-timeline-event/1`) are separately Ed25519-signed records
 * chained by `previousEventHash`/`eventHash`; the signed case carries a
 * `timelineHead` (count, head digest, chain digest) so truncation or
 * reordering of the timeline fails offline verification.
 *
 * Deadlines are computed per regime from the exact legal anchors rather than
 * one generic flag:
 * - DORA: Regulation (EU) 2022/2554 Arts. 17–23; classification criteria and
 *   materiality thresholds in Delegated Regulation (EU) 2024/1772 Arts. 1–9;
 *   clocks in Delegated Regulation (EU) 2025/301 Art. 5 (initial as early as
 *   possible, no later than 4h after classification as major and no later than
 *   24h after awareness, with the Art. 5(2) 4h rule for later classification;
 *   intermediate within 72h of the initial notification submission; final
 *   within one month of the intermediate or latest updated intermediate
 *   report; delay explanation Art. 5(3); weekend/bank-holiday extension
 *   Art. 5(4)–(6)); forms/templates in Implementing Regulation (EU) 2025/302.
 * - GDPR: Art. 33(1) — without undue delay and where feasible within 72h of
 *   awareness unless unlikely to result in a risk.
 * - NIS2/BSIG: BSIG §32(1) / NIS2 Art. 23(4) — early warning 24h, incident
 *   notification 72h from awareness, final report one month after the
 *   incident notification.
 * - CRA: Regulation (EU) 2024/2847 Art. 14(2)/(4) — early warning 24h and
 *   notification 72h from awareness; vulnerability final report 14 days after
 *   a corrective or mitigating measure is available; severe-incident final
 *   report one month after the 72h incident notification.
 * - AI Act: Regulation (EU) 2024/1689 Art. 73(2)–(4) — 15 days after
 *   awareness normally, 2 days for widespread infringement or serious
 *   critical-infrastructure incidents, 10 days for death of a person.
 *
 * Report pack drafts (`evidence.incident-report-pack/1`) are always
 * `status: "DRAFT"` with `externalFiling: false`; the product never files to
 * an authority. Unknown fields are preserved and prevent `complete: true`.
 * Rendered text and HTML escape every dynamic value. `legal_conformance` is
 * always `NOT_ASSESSED`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPrivateKey,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "./canonical.js";
import { checkpointChainDigest, checkpointHeadDigest } from "./checkpoint.js";
import {
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  checkDigest,
  checkEnum,
  checkFields,
  checkObject,
  checkString,
  checkStringArray,
  checkTimestamp,
  isRecord,
  isSafeReleasePath,
  type ReleaseSignature,
} from "./release-dossier.js";
import { resolveVerificationNow, timestampMs } from "./verify-common.js";

export const INCIDENT_CASE_SCHEMA = "evidence.incident/1" as const;
export const INCIDENT_TIMELINE_EVENT_SCHEMA = "evidence.incident-timeline-event/1" as const;
export const INCIDENT_REPORT_PACK_SCHEMA = "evidence.incident-report-pack/1" as const;
export const INCIDENT_VERIFICATION_SCHEMA = "evidence.incident-verification/1" as const;

export const INCIDENT_REGIMES = ["DORA", "GDPR", "NIS2_BSIG", "CRA", "AI_ACT"] as const;
export type IncidentRegime = (typeof INCIDENT_REGIMES)[number];

export const INCIDENT_SEVERITIES = ["UNCLASSIFIED", "MINOR", "SIGNIFICANT", "MAJOR"] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_CLASSIFICATION_SEVERITIES = ["MINOR", "SIGNIFICANT", "MAJOR"] as const;
export type IncidentClassificationSeverity = (typeof INCIDENT_CLASSIFICATION_SEVERITIES)[number];

export const INCIDENT_REPORT_STAGES = ["initial", "intermediate", "final"] as const;
export type IncidentReportStage = (typeof INCIDENT_REPORT_STAGES)[number];

export const INCIDENT_NOTIFICATION_STAGES: Record<IncidentRegime, readonly string[]> = {
  DORA: ["initial", "intermediate", "updated_intermediate", "final"],
  GDPR: ["authority_notification", "data_subject_notification", "processor_to_controller"],
  NIS2_BSIG: ["early_warning", "notification_72h", "final", "interim"],
  CRA: ["early_warning", "notification_72h", "final"],
  AI_ACT: ["serious_incident_notification", "initial_report", "complete_report"],
};

export const INCIDENT_TIMELINE_KINDS = [
  "detection",
  "awareness",
  "classification",
  "escalation",
  "containment",
  "recovery",
  "notification",
  "evidence",
  "root-cause",
  "prevention-action",
  "update",
  "other",
] as const;
export type IncidentTimelineKind = (typeof INCIDENT_TIMELINE_KINDS)[number];

export const INCIDENT_EVIDENCE_KINDS = [
  "release-dossier",
  "deployment-receipt",
  "rollback-receipt",
  "anchor",
  "ledger",
  "checkpoint",
  "decision-receipt",
  "tool-trace",
  "log",
  "scan",
  "other",
] as const;
export type IncidentEvidenceKind = (typeof INCIDENT_EVIDENCE_KINDS)[number];

export const INCIDENT_TRIGGER_KINDS = ["anomaly", "alert", "report", "audit", "manual", "other"] as const;
export type IncidentTriggerKind = (typeof INCIDENT_TRIGGER_KINDS)[number];

export const CRA_TRACKS = ["VULNERABILITY", "INCIDENT"] as const;
export type CraTrack = (typeof CRA_TRACKS)[number];

export const AI_ACT_CATEGORIES = [
  "SERIOUS_INCIDENT",
  "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE",
  "DEATH",
] as const;
export type AiActCategory = (typeof AI_ACT_CATEGORIES)[number];

export const DORA_CRITERIA = [
  "clients_counterparts_transactions",
  "reputational_impact",
  "duration_service_downtime",
  "geographical_spread",
  "data_losses",
  "critical_services_affected",
  "economic_impact",
] as const;
export type DoraCriterion = (typeof DORA_CRITERIA)[number];

export const PREVENTION_ACTION_STATUSES = ["PLANNED", "IN_PROGRESS", "DONE", "UNKNOWN"] as const;
export type PreventionActionStatus = (typeof PREVENTION_ACTION_STATUSES)[number];

export const ROOT_CAUSE_STATUSES = ["UNKNOWN", "SUSPECTED", "CONFIRMED"] as const;
export type RootCauseStatus = (typeof ROOT_CAUSE_STATUSES)[number];

export const DEADLINE_STATUSES = [
  "NOT_APPLICABLE",
  "UNKNOWN",
  "AWAITING_TRIGGER",
  "PENDING",
  "DUE",
  "OVERDUE",
  "MET",
  "LATE",
] as const;
export type DeadlineStatus = (typeof DEADLINE_STATUSES)[number];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SEVERITY_RANK: Record<IncidentClassificationSeverity, number> = {
  MINOR: 0,
  SIGNIFICANT: 1,
  MAJOR: 2,
};

export interface IncidentReleaseRef {
  releaseId: string;
  releaseDigest: string;
}

export interface IncidentModelRef {
  modelId: string;
  version: string;
  digest?: string;
}

export interface IncidentEnvironmentRef {
  name: string;
  instanceId?: string;
  region?: string;
}

export interface IncidentTrigger {
  kind: IncidentTriggerKind;
  source: string;
  occurredAt: string | null;
  detectedAt: string;
  awarenessAt: string | null;
  description?: string;
}

export interface IncidentActor {
  identity: string;
  role?: string;
  keyId?: string;
}

export interface IncidentEvidenceRef {
  id: string;
  kind: IncidentEvidenceKind;
  digest: string;
  ref?: string;
  description?: string;
}

export interface IncidentUnknown {
  field: string;
  reason: string;
  owner?: string;
  dueAt?: string;
}

export interface IncidentImpact {
  clientsAffected: number | null;
  clientsAffectedPercent: number | null;
  financialCounterpartsAffected: number | null;
  financialCounterpartsAffectedPercent: number | null;
  relevantClientsImpact: string | null;
  transactionsAffected: number | null;
  transactionsAffectedPercent: number | null;
  transactionsValue: number | null;
  impactNumbersEstimated: boolean | null;
  reputationalImpact: boolean | null;
  reputationalContext: string | null;
  durationHours: number | null;
  serviceDowntimeHours: number | null;
  durationIsEstimate: boolean | null;
  memberStatesAffected: string[] | null;
  geographicalSpreadDescription: string | null;
  dataLosses: {
    availability: boolean | null;
    authenticity: boolean | null;
    integrity: boolean | null;
    confidentiality: boolean | null;
    description: string | null;
  };
  criticalServicesAffected: boolean | null;
  criticalServicesDescription: string | null;
  incidentType: string | null;
  threatActorTechniques: string | null;
  affectedFunctionalAreas: string[] | null;
  affectedInfrastructure: string[] | null;
  affectedInfrastructureDescription: string | null;
  clientFinancialImpact: string | null;
  otherAuthorityReporting: string | null;
  indicatorsOfCompromise: string[] | null;
  economicImpact: {
    thresholdMet: boolean | null;
    grossCosts: number | null;
    currency: string | null;
    recoveries: number | null;
  };
  recurring: {
    isRecurring: boolean | null;
    occurrenceDates: string[] | null;
  };
}

export interface IncidentImpactInput {
  clientsAffected?: number | null;
  clientsAffectedPercent?: number | null;
  financialCounterpartsAffected?: number | null;
  financialCounterpartsAffectedPercent?: number | null;
  relevantClientsImpact?: string | null;
  transactionsAffected?: number | null;
  transactionsAffectedPercent?: number | null;
  transactionsValue?: number | null;
  impactNumbersEstimated?: boolean | null;
  reputationalImpact?: boolean | null;
  reputationalContext?: string | null;
  durationHours?: number | null;
  serviceDowntimeHours?: number | null;
  durationIsEstimate?: boolean | null;
  memberStatesAffected?: string[] | null;
  geographicalSpreadDescription?: string | null;
  dataLosses?: {
    availability?: boolean | null;
    authenticity?: boolean | null;
    integrity?: boolean | null;
    confidentiality?: boolean | null;
    description?: string | null;
  };
  criticalServicesAffected?: boolean | null;
  criticalServicesDescription?: string | null;
  incidentType?: string | null;
  threatActorTechniques?: string | null;
  affectedFunctionalAreas?: string[] | null;
  affectedInfrastructure?: string[] | null;
  affectedInfrastructureDescription?: string | null;
  clientFinancialImpact?: string | null;
  otherAuthorityReporting?: string | null;
  indicatorsOfCompromise?: string[] | null;
  economicImpact?: {
    thresholdMet?: boolean | null;
    grossCosts?: number | null;
    currency?: string | null;
    recoveries?: number | null;
  };
  recurring?: {
    isRecurring?: boolean | null;
    occurrenceDates?: string[] | null;
  };
}

export interface IncidentOrigin {
  thirdPartyProvider: boolean | null;
  otherFinancialEntity: boolean | null;
  description: string | null;
}

export interface IncidentContinuity {
  planActivated: boolean | null;
  description: string | null;
}

export interface IncidentRecovery {
  recoveredAt: string | null;
  resolvedAt: string | null;
  rootCauseAddressedAt: string | null;
  resolutionSummary: string | null;
  temporaryMeasures: string | null;
  permanentResolutionDiffers: boolean | null;
  resolutionAuthorityInfo: string | null;
  remedyAvailableAt: string | null;
}

export interface IncidentRootCause {
  status: RootCauseStatus;
  summary: string | null;
  category: string | null;
  detail: string | null;
  determinedAt: string | null;
  evidenceRefs: string[];
}

export interface IncidentPreventionAction {
  id: string;
  description: string;
  owner: string;
  status: PreventionActionStatus;
  dueAt?: string | null;
  completedAt?: string | null;
}

export interface IncidentNotificationRecord {
  id: string;
  regime: IncidentRegime;
  stage: string;
  submittedAt: string | null;
  recipient?: string;
  channel?: string;
  receiptRef?: string;
  receiptDigest?: string | null;
  note?: string;
}

export interface IncidentClassificationDecision {
  regime: IncidentRegime;
  applicable: boolean;
  status: "CLASSIFIED" | "NOT_APPLICABLE";
  severity?: IncidentClassificationSeverity;
  criteria?: DoraCriterion[];
  track?: CraTrack;
  aiActCategory?: AiActCategory;
  rationale: string;
  classifiedBy: string;
  classifiedAt: string;
}

export interface IncidentClassification {
  status: "PENDING" | "CLASSIFIED";
  severity: IncidentSeverity;
  regimes: Partial<Record<IncidentRegime, IncidentClassificationDecision>>;
  history: IncidentClassificationDecision[];
}

export interface IncidentTimelineHead {
  count: number;
  headDigest: string;
  chainDigest: string;
}

export interface IncidentCase {
  schema: typeof INCIDENT_CASE_SCHEMA;
  incidentId: string;
  createdAt: string;
  title: string;
  summary: string | null;
  release: IncidentReleaseRef;
  model: IncidentModelRef | null;
  environment: IncidentEnvironmentRef;
  trigger: IncidentTrigger;
  owner: IncidentActor;
  evidenceRefs: IncidentEvidenceRef[];
  impact: IncidentImpact;
  origin: IncidentOrigin;
  continuity: IncidentContinuity;
  recovery: IncidentRecovery;
  rootCause: IncidentRootCause;
  preventionActions: IncidentPreventionAction[];
  unknowns: IncidentUnknown[];
  notifications: IncidentNotificationRecord[];
  classification: IncidentClassification;
  timelineHead: IncidentTimelineHead;
  signature: ReleaseSignature | null;
}

export interface IncidentCaseInput {
  incidentId: string;
  createdAt?: string;
  title: string;
  summary?: string | null;
  release: IncidentReleaseRef;
  model?: IncidentModelRef | null;
  environment: IncidentEnvironmentRef;
  trigger: IncidentTrigger;
  owner: IncidentActor;
  evidenceRefs?: IncidentEvidenceRef[];
  impact?: IncidentImpactInput;
  origin?: Partial<IncidentOrigin>;
  continuity?: Partial<IncidentContinuity>;
  recovery?: Partial<IncidentRecovery>;
  rootCause?: Partial<IncidentRootCause>;
  preventionActions?: IncidentPreventionAction[];
  unknowns?: IncidentUnknown[];
  notifications?: IncidentNotificationRecord[];
  classification?: IncidentClassification;
  timelineHead?: IncidentTimelineHead;
}

export interface IncidentTimelineEvent {
  schema: typeof INCIDENT_TIMELINE_EVENT_SCHEMA;
  incidentId: string;
  seq: number;
  at: string;
  recordedAt: string;
  kind: IncidentTimelineKind;
  actor: IncidentActor;
  summary: string;
  evidenceRefs: string[];
  previousEventHash: string | null;
  eventHash: string;
  signature: ReleaseSignature | null;
}

export interface IncidentTimelineEventInput {
  incidentId: string;
  at: string;
  recordedAt?: string;
  kind: IncidentTimelineKind;
  actor: IncidentActor;
  summary: string;
  evidenceRefs?: string[];
}

export interface IncidentDeadline {
  id: string;
  regime: IncidentRegime;
  stage: string;
  label: string;
  citation: string;
  rule: string;
  anchor: string;
  anchorAt: string | null;
  dueAt: string | null;
  extendedDueAt: string | null;
  warningAt: string | null;
  submittedAt: string | null;
  status: DeadlineStatus;
  remainingMs: number | null;
  note?: string;
}

export interface DoraExtensionEligibility {
  initial?: boolean;
  intermediate?: boolean;
  final?: boolean;
}

export interface DoraExtensionOptions {
  /**
   * Whether the reporting entity may use RTS 2025/301 Art. 5(4)–(6). A
   * boolean applies to every stage; an object sets eligibility per stage
   * (`initial`, `intermediate` — including updated intermediate — and
   * `final`), so Art. 5(5)/(6) carve-outs (for example credit institutions
   * excluded from the extension for initial and intermediate reports but not
   * the final report) are representable. Missing object keys default false.
   */
  eligible: boolean | DoraExtensionEligibility;
  /** Stages excluded from the extension (Art. 5(5)/(6)); overrides `eligible`. */
  excludedStages?: IncidentReportStage[];
  /** YYYY-MM-DD bank holidays in the reporting entity's Member State. */
  holidays?: string[];
  /**
   * Reporting entity's fixed UTC offset in minutes (e.g. 60 for CET); default
   * 0. A single offset cannot represent a DST transition across the weekend;
   * supply the offset applicable to the next working day's noon.
   */
  utcOffsetMinutes?: number;
}

export interface IncidentDeadlineOptions {
  now?: string | Date;
  doraExtension?: DoraExtensionOptions;
}

export interface DoraContact {
  name: string | null;
  email: string | null;
  phone: string | null;
}

export interface DoraReportContext {
  submittingEntityName: string | null;
  submittingEntityCode: string | null;
  entityName: string | null;
  entityLei: string | null;
  entityType: string | null;
  primaryContact: DoraContact;
  secondaryContact: DoraContact;
  parentUndertaking: { name: string | null; lei: string | null };
  reportingCurrency: string | null;
  authorityIncidentReference: string | null;
  competentAuthority: string | null;
}

export interface DoraReportContextInput {
  submittingEntityName?: string | null;
  submittingEntityCode?: string | null;
  entityName?: string | null;
  entityLei?: string | null;
  entityType?: string | null;
  primaryContact?: Partial<DoraContact>;
  secondaryContact?: Partial<DoraContact>;
  parentUndertaking?: { name?: string | null; lei?: string | null };
  reportingCurrency?: string | null;
  authorityIncidentReference?: string | null;
  competentAuthority?: string | null;
}

export interface IncidentReportField {
  id: string;
  label: string;
  path: string;
  value: string | number | boolean | string[] | null;
  required: boolean;
  unknownReason?: string;
}

export interface IncidentReportPack {
  schema: typeof INCIDENT_REPORT_PACK_SCHEMA;
  incidentId: string;
  stage: IncidentReportStage;
  generatedAt: string;
  status: "DRAFT";
  externalFiling: false;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  reportContext: DoraReportContext;
  doraExtension: DoraExtensionOptions | null;
  deadline: IncidentDeadline | null;
  fields: IncidentReportField[];
  unknowns: IncidentUnknown[];
  missingFields: string[];
  complete: boolean;
  draftText: string;
  draftHtml: string;
  signature: ReleaseSignature | null;
}

export interface IncidentReportPackOptions {
  stage: IncidentReportStage;
  reportContext?: unknown;
  generatedAt?: string;
  now?: string | Date;
  doraExtension?: DoraExtensionOptions;
}

function checkNullableString(value: unknown, locator: string): string | null {
  if (value === null) return null;
  return checkString(value, locator);
}

function checkNullableTimestamp(value: unknown, locator: string): string | null {
  if (value === null) return null;
  return checkTimestamp(value, locator);
}

function checkNullableNumber(value: unknown, locator: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ReleaseInputError(`${locator} must be a non-negative number or null`);
  }
  return value;
}

function checkNullableBoolean(value: unknown, locator: string): boolean | null {
  if (value === null) return null;
  if (typeof value !== "boolean") {
    throw new ReleaseInputError(`${locator} must be a boolean or null`);
  }
  return value;
}

function checkNullableStringArray(value: unknown, locator: string): string[] | null {
  if (value === null) return null;
  return checkStringArray(value, locator);
}

function checkBoolean(value: unknown, locator: string): boolean {
  if (typeof value !== "boolean") throw new ReleaseInputError(`${locator} must be a boolean`);
  return value;
}

function checkSignature(value: unknown, locator: string): ReleaseSignature | null {
  if (value === null) return null;
  const sig = checkObject(value, locator);
  checkFields(sig, ["alg", "kid", "value"], [], locator);
  if (sig.alg !== "Ed25519") throw new ReleaseInputError(`${locator}.alg must be Ed25519`);
  checkString(sig.kid, `${locator}.kid`);
  checkString(sig.value, `${locator}.value`);
  return sig as unknown as ReleaseSignature;
}

function nullable(obj: Record<string, unknown>, key: string): unknown {
  return obj[key] === undefined ? null : obj[key];
}

function normalizeImpact(value: unknown, locator: string): IncidentImpact {
  const obj = value === undefined ? {} : checkObject(value, locator);
  checkFields(
    obj,
    [],
    [
      "clientsAffected",
      "clientsAffectedPercent",
      "financialCounterpartsAffected",
      "financialCounterpartsAffectedPercent",
      "relevantClientsImpact",
      "transactionsAffected",
      "transactionsAffectedPercent",
      "transactionsValue",
      "impactNumbersEstimated",
      "reputationalImpact",
      "reputationalContext",
      "durationHours",
      "serviceDowntimeHours",
      "durationIsEstimate",
      "memberStatesAffected",
      "geographicalSpreadDescription",
      "dataLosses",
      "criticalServicesAffected",
      "criticalServicesDescription",
      "incidentType",
      "threatActorTechniques",
      "affectedFunctionalAreas",
      "affectedInfrastructure",
      "affectedInfrastructureDescription",
      "clientFinancialImpact",
      "otherAuthorityReporting",
      "indicatorsOfCompromise",
      "economicImpact",
      "recurring",
    ],
    locator,
  );
  const dataLossesObj =
    obj.dataLosses === undefined ? {} : checkObject(obj.dataLosses, `${locator}.dataLosses`);
  checkFields(
    dataLossesObj,
    [],
    ["availability", "authenticity", "integrity", "confidentiality", "description"],
    `${locator}.dataLosses`,
  );
  const economicObj =
    obj.economicImpact === undefined
      ? {}
      : checkObject(obj.economicImpact, `${locator}.economicImpact`);
  checkFields(
    economicObj,
    [],
    ["thresholdMet", "grossCosts", "currency", "recoveries"],
    `${locator}.economicImpact`,
  );
  const recurringObj =
    obj.recurring === undefined ? {} : checkObject(obj.recurring, `${locator}.recurring`);
  checkFields(recurringObj, [], ["isRecurring", "occurrenceDates"], `${locator}.recurring`);
  return {
    clientsAffected: checkNullableNumber(nullable(obj, "clientsAffected"), `${locator}.clientsAffected`),
    clientsAffectedPercent: checkNullableNumber(
      nullable(obj, "clientsAffectedPercent"),
      `${locator}.clientsAffectedPercent`,
    ),
    financialCounterpartsAffected: checkNullableNumber(
      nullable(obj, "financialCounterpartsAffected"),
      `${locator}.financialCounterpartsAffected`,
    ),
    financialCounterpartsAffectedPercent: checkNullableNumber(
      nullable(obj, "financialCounterpartsAffectedPercent"),
      `${locator}.financialCounterpartsAffectedPercent`,
    ),
    relevantClientsImpact: checkNullableString(
      nullable(obj, "relevantClientsImpact"),
      `${locator}.relevantClientsImpact`,
    ),
    transactionsAffected: checkNullableNumber(
      nullable(obj, "transactionsAffected"),
      `${locator}.transactionsAffected`,
    ),
    transactionsAffectedPercent: checkNullableNumber(
      nullable(obj, "transactionsAffectedPercent"),
      `${locator}.transactionsAffectedPercent`,
    ),
    transactionsValue: checkNullableNumber(
      nullable(obj, "transactionsValue"),
      `${locator}.transactionsValue`,
    ),
    impactNumbersEstimated: checkNullableBoolean(
      nullable(obj, "impactNumbersEstimated"),
      `${locator}.impactNumbersEstimated`,
    ),
    reputationalImpact: checkNullableBoolean(
      nullable(obj, "reputationalImpact"),
      `${locator}.reputationalImpact`,
    ),
    reputationalContext: checkNullableString(
      nullable(obj, "reputationalContext"),
      `${locator}.reputationalContext`,
    ),
    durationHours: checkNullableNumber(nullable(obj, "durationHours"), `${locator}.durationHours`),
    serviceDowntimeHours: checkNullableNumber(
      nullable(obj, "serviceDowntimeHours"),
      `${locator}.serviceDowntimeHours`,
    ),
    durationIsEstimate: checkNullableBoolean(
      nullable(obj, "durationIsEstimate"),
      `${locator}.durationIsEstimate`,
    ),
    memberStatesAffected: checkNullableStringArray(
      nullable(obj, "memberStatesAffected"),
      `${locator}.memberStatesAffected`,
    ),
    geographicalSpreadDescription: checkNullableString(
      nullable(obj, "geographicalSpreadDescription"),
      `${locator}.geographicalSpreadDescription`,
    ),
    dataLosses: {
      availability: checkNullableBoolean(
        nullable(dataLossesObj, "availability"),
        `${locator}.dataLosses.availability`,
      ),
      authenticity: checkNullableBoolean(
        nullable(dataLossesObj, "authenticity"),
        `${locator}.dataLosses.authenticity`,
      ),
      integrity: checkNullableBoolean(
        nullable(dataLossesObj, "integrity"),
        `${locator}.dataLosses.integrity`,
      ),
      confidentiality: checkNullableBoolean(
        nullable(dataLossesObj, "confidentiality"),
        `${locator}.dataLosses.confidentiality`,
      ),
      description: checkNullableString(
        nullable(dataLossesObj, "description"),
        `${locator}.dataLosses.description`,
      ),
    },
    criticalServicesAffected: checkNullableBoolean(
      nullable(obj, "criticalServicesAffected"),
      `${locator}.criticalServicesAffected`,
    ),
    criticalServicesDescription: checkNullableString(
      nullable(obj, "criticalServicesDescription"),
      `${locator}.criticalServicesDescription`,
    ),
    incidentType: checkNullableString(nullable(obj, "incidentType"), `${locator}.incidentType`),
    threatActorTechniques: checkNullableString(
      nullable(obj, "threatActorTechniques"),
      `${locator}.threatActorTechniques`,
    ),
    affectedFunctionalAreas: checkNullableStringArray(
      nullable(obj, "affectedFunctionalAreas"),
      `${locator}.affectedFunctionalAreas`,
    ),
    affectedInfrastructure: checkNullableStringArray(
      nullable(obj, "affectedInfrastructure"),
      `${locator}.affectedInfrastructure`,
    ),
    affectedInfrastructureDescription: checkNullableString(
      nullable(obj, "affectedInfrastructureDescription"),
      `${locator}.affectedInfrastructureDescription`,
    ),
    clientFinancialImpact: checkNullableString(
      nullable(obj, "clientFinancialImpact"),
      `${locator}.clientFinancialImpact`,
    ),
    otherAuthorityReporting: checkNullableString(
      nullable(obj, "otherAuthorityReporting"),
      `${locator}.otherAuthorityReporting`,
    ),
    indicatorsOfCompromise: checkNullableStringArray(
      nullable(obj, "indicatorsOfCompromise"),
      `${locator}.indicatorsOfCompromise`,
    ),
    economicImpact: {
      thresholdMet: checkNullableBoolean(
        nullable(economicObj, "thresholdMet"),
        `${locator}.economicImpact.thresholdMet`,
      ),
      grossCosts: checkNullableNumber(
        nullable(economicObj, "grossCosts"),
        `${locator}.economicImpact.grossCosts`,
      ),
      currency: checkNullableString(
        nullable(economicObj, "currency"),
        `${locator}.economicImpact.currency`,
      ),
      recoveries: checkNullableNumber(
        nullable(economicObj, "recoveries"),
        `${locator}.economicImpact.recoveries`,
      ),
    },
    recurring: {
      isRecurring: checkNullableBoolean(
        nullable(recurringObj, "isRecurring"),
        `${locator}.recurring.isRecurring`,
      ),
      occurrenceDates: checkNullableStringArray(
        nullable(recurringObj, "occurrenceDates"),
        `${locator}.recurring.occurrenceDates`,
      ),
    },
  };
}

function normalizeOrigin(value: unknown, locator: string): IncidentOrigin {
  const obj = value === undefined ? {} : checkObject(value, locator);
  checkFields(obj, [], ["thirdPartyProvider", "otherFinancialEntity", "description"], locator);
  return {
    thirdPartyProvider: checkNullableBoolean(
      nullable(obj, "thirdPartyProvider"),
      `${locator}.thirdPartyProvider`,
    ),
    otherFinancialEntity: checkNullableBoolean(
      nullable(obj, "otherFinancialEntity"),
      `${locator}.otherFinancialEntity`,
    ),
    description: checkNullableString(nullable(obj, "description"), `${locator}.description`),
  };
}

function normalizeContinuity(value: unknown, locator: string): IncidentContinuity {
  const obj = value === undefined ? {} : checkObject(value, locator);
  checkFields(obj, [], ["planActivated", "description"], locator);
  return {
    planActivated: checkNullableBoolean(
      nullable(obj, "planActivated"),
      `${locator}.planActivated`,
    ),
    description: checkNullableString(nullable(obj, "description"), `${locator}.description`),
  };
}

function normalizeRecovery(value: unknown, locator: string): IncidentRecovery {
  const obj = value === undefined ? {} : checkObject(value, locator);
  checkFields(
    obj,
    [],
    [
      "recoveredAt",
      "resolvedAt",
      "rootCauseAddressedAt",
      "resolutionSummary",
      "temporaryMeasures",
      "permanentResolutionDiffers",
      "resolutionAuthorityInfo",
      "remedyAvailableAt",
    ],
    locator,
  );
  return {
    recoveredAt: checkNullableTimestamp(nullable(obj, "recoveredAt"), `${locator}.recoveredAt`),
    resolvedAt: checkNullableTimestamp(nullable(obj, "resolvedAt"), `${locator}.resolvedAt`),
    rootCauseAddressedAt: checkNullableTimestamp(
      nullable(obj, "rootCauseAddressedAt"),
      `${locator}.rootCauseAddressedAt`,
    ),
    resolutionSummary: checkNullableString(
      nullable(obj, "resolutionSummary"),
      `${locator}.resolutionSummary`,
    ),
    temporaryMeasures: checkNullableString(
      nullable(obj, "temporaryMeasures"),
      `${locator}.temporaryMeasures`,
    ),
    permanentResolutionDiffers: checkNullableBoolean(
      nullable(obj, "permanentResolutionDiffers"),
      `${locator}.permanentResolutionDiffers`,
    ),
    resolutionAuthorityInfo: checkNullableString(
      nullable(obj, "resolutionAuthorityInfo"),
      `${locator}.resolutionAuthorityInfo`,
    ),
    remedyAvailableAt: checkNullableTimestamp(
      nullable(obj, "remedyAvailableAt"),
      `${locator}.remedyAvailableAt`,
    ),
  };
}

function normalizeRootCause(value: unknown, locator: string): IncidentRootCause {
  const obj = value === undefined ? {} : checkObject(value, locator);
  checkFields(
    obj,
    [],
    ["status", "summary", "category", "detail", "determinedAt", "evidenceRefs"],
    locator,
  );
  const status =
    obj.status === undefined
      ? "UNKNOWN"
      : checkEnum(obj.status, ROOT_CAUSE_STATUSES, `${locator}.status`);
  const evidenceRefs =
    obj.evidenceRefs === undefined
      ? []
      : checkStringArray(obj.evidenceRefs, `${locator}.evidenceRefs`);
  return {
    status,
    summary: checkNullableString(nullable(obj, "summary"), `${locator}.summary`),
    category: checkNullableString(nullable(obj, "category"), `${locator}.category`),
    detail: checkNullableString(nullable(obj, "detail"), `${locator}.detail`),
    determinedAt: checkNullableTimestamp(
      nullable(obj, "determinedAt"),
      `${locator}.determinedAt`,
    ),
    evidenceRefs,
  };
}

function normalizeUnknowns(value: unknown, locator: string): IncidentUnknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  return value.map((entry, index) => {
    const itemLocator = `${locator}[${index}]`;
    const obj = checkObject(entry, itemLocator);
    checkFields(obj, ["field", "reason"], ["owner", "dueAt"], itemLocator);
    const unknown: IncidentUnknown = {
      field: checkString(obj.field, `${itemLocator}.field`),
      reason: checkString(obj.reason, `${itemLocator}.reason`),
    };
    if ("owner" in obj && obj.owner !== undefined) {
      unknown.owner = checkString(obj.owner, `${itemLocator}.owner`);
    }
    if ("dueAt" in obj && obj.dueAt !== undefined) {
      unknown.dueAt = checkTimestamp(obj.dueAt, `${itemLocator}.dueAt`);
    }
    return unknown;
  });
}

function normalizeEvidenceRefs(value: unknown, locator: string): IncidentEvidenceRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const itemLocator = `${locator}[${index}]`;
    const obj = checkObject(entry, itemLocator);
    checkFields(obj, ["id", "kind", "digest"], ["ref", "description"], itemLocator);
    const id = checkString(obj.id, `${itemLocator}.id`);
    if (seen.has(id)) throw new ReleaseInputError(`duplicate evidence ref id: ${id}`);
    seen.add(id);
    const ref: IncidentEvidenceRef = {
      id,
      kind: checkEnum(obj.kind, INCIDENT_EVIDENCE_KINDS, `${itemLocator}.kind`),
      digest: checkDigest(obj.digest, `${itemLocator}.digest`),
    };
    if ("ref" in obj && obj.ref !== undefined) {
      if (!isSafeReleasePath(obj.ref)) {
        throw new ReleaseInputError(`${itemLocator}.ref must be a safe relative path`);
      }
      ref.ref = obj.ref;
    }
    if ("description" in obj && obj.description !== undefined) {
      ref.description = checkString(obj.description, `${itemLocator}.description`);
    }
    return ref;
  });
}

function normalizeNotifications(value: unknown, locator: string): IncidentNotificationRecord[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const itemLocator = `${locator}[${index}]`;
    const obj = checkObject(entry, itemLocator);
    checkFields(
      obj,
      ["id", "regime", "stage", "submittedAt"],
      ["recipient", "channel", "receiptRef", "receiptDigest", "note"],
      itemLocator,
    );
    const id = checkString(obj.id, `${itemLocator}.id`);
    if (seen.has(id)) throw new ReleaseInputError(`duplicate notification id: ${id}`);
    seen.add(id);
    const regime = checkEnum(obj.regime, INCIDENT_REGIMES, `${itemLocator}.regime`);
    const stage = checkString(obj.stage, `${itemLocator}.stage`);
    if (!INCIDENT_NOTIFICATION_STAGES[regime].includes(stage)) {
      throw new ReleaseInputError(
        `${itemLocator}.stage must be one of ${INCIDENT_NOTIFICATION_STAGES[regime].join(", ")} for ${regime}`,
      );
    }
    const record: IncidentNotificationRecord = {
      id,
      regime,
      stage,
      submittedAt: checkNullableTimestamp(obj.submittedAt, `${itemLocator}.submittedAt`),
    };
    if ("recipient" in obj && obj.recipient !== undefined) {
      record.recipient = checkString(obj.recipient, `${itemLocator}.recipient`);
    }
    if ("channel" in obj && obj.channel !== undefined) {
      record.channel = checkString(obj.channel, `${itemLocator}.channel`);
    }
    if ("receiptRef" in obj && obj.receiptRef !== undefined) {
      if (!isSafeReleasePath(obj.receiptRef)) {
        throw new ReleaseInputError(`${itemLocator}.receiptRef must be a safe relative path`);
      }
      record.receiptRef = obj.receiptRef;
    }
    if ("receiptDigest" in obj && obj.receiptDigest !== undefined) {
      record.receiptDigest =
        obj.receiptDigest === null
          ? null
          : checkDigest(obj.receiptDigest, `${itemLocator}.receiptDigest`);
    }
    if ("note" in obj && obj.note !== undefined) {
      record.note = checkString(obj.note, `${itemLocator}.note`);
    }
    return record;
  });
}

function normalizePreventionActions(value: unknown, locator: string): IncidentPreventionAction[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ReleaseInputError(`${locator} must be an array`);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const itemLocator = `${locator}[${index}]`;
    const obj = checkObject(entry, itemLocator);
    checkFields(
      obj,
      ["id", "description", "owner", "status"],
      ["dueAt", "completedAt"],
      itemLocator,
    );
    const id = checkString(obj.id, `${itemLocator}.id`);
    if (seen.has(id)) throw new ReleaseInputError(`duplicate prevention action id: ${id}`);
    seen.add(id);
    const action: IncidentPreventionAction = {
      id,
      description: checkString(obj.description, `${itemLocator}.description`),
      owner: checkString(obj.owner, `${itemLocator}.owner`),
      status: checkEnum(obj.status, PREVENTION_ACTION_STATUSES, `${itemLocator}.status`),
    };
    if ("dueAt" in obj && obj.dueAt !== undefined) {
      action.dueAt = checkNullableTimestamp(obj.dueAt, `${itemLocator}.dueAt`);
    }
    if ("completedAt" in obj && obj.completedAt !== undefined) {
      action.completedAt = checkNullableTimestamp(obj.completedAt, `${itemLocator}.completedAt`);
    }
    return action;
  });
}

export function parseClassificationDecision(
  value: unknown,
  locator = "classification decision",
): IncidentClassificationDecision {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    ["regime", "applicable", "status", "rationale", "classifiedBy", "classifiedAt"],
    ["severity", "criteria", "track", "aiActCategory"],
    locator,
  );
  const regime = checkEnum(obj.regime, INCIDENT_REGIMES, `${locator}.regime`);
  const applicable = checkBoolean(obj.applicable, `${locator}.applicable`);
  const status = checkEnum(
    obj.status,
    ["CLASSIFIED", "NOT_APPLICABLE"] as const,
    `${locator}.status`,
  );
  const rationale = checkString(obj.rationale, `${locator}.rationale`);
  const classifiedBy = checkString(obj.classifiedBy, `${locator}.classifiedBy`);
  const classifiedAt = checkTimestamp(obj.classifiedAt, `${locator}.classifiedAt`);
  const decision: IncidentClassificationDecision = {
    regime,
    applicable,
    status,
    rationale,
    classifiedBy,
    classifiedAt,
  };
  if (applicable) {
    if (status !== "CLASSIFIED") {
      throw new ReleaseInputError(`${locator}.status must be CLASSIFIED when applicable is true`);
    }
    decision.severity = checkEnum(
      obj.severity,
      INCIDENT_CLASSIFICATION_SEVERITIES,
      `${locator}.severity`,
    );
    if (regime === "DORA") {
      if (decision.severity === "MAJOR") {
        if (!Array.isArray(obj.criteria) || obj.criteria.length === 0) {
          throw new ReleaseInputError(
            `${locator}.criteria must list at least one DORA 2024/1772 criterion for a major incident`,
          );
        }
      }
      if (obj.criteria !== undefined) {
        const criteria = checkStringArray(obj.criteria, `${locator}.criteria`);
        for (const criterion of criteria) {
          if (!(DORA_CRITERIA as readonly string[]).includes(criterion)) {
            throw new ReleaseInputError(
              `${locator}.criteria contains unsupported DORA criterion: ${criterion}`,
            );
          }
        }
        decision.criteria = criteria as DoraCriterion[];
      }
    } else if (obj.criteria !== undefined) {
      throw new ReleaseInputError(`${locator}.criteria is only allowed for the DORA regime`);
    }
    if (regime === "CRA") {
      decision.track = checkEnum(obj.track, CRA_TRACKS, `${locator}.track`);
    } else if (obj.track !== undefined) {
      throw new ReleaseInputError(`${locator}.track is only allowed for the CRA regime`);
    }
    if (regime === "AI_ACT") {
      decision.aiActCategory = checkEnum(
        obj.aiActCategory,
        AI_ACT_CATEGORIES,
        `${locator}.aiActCategory`,
      );
    } else if (obj.aiActCategory !== undefined) {
      throw new ReleaseInputError(`${locator}.aiActCategory is only allowed for the AI_ACT regime`);
    }
  } else {
    if (status !== "NOT_APPLICABLE") {
      throw new ReleaseInputError(
        `${locator}.status must be NOT_APPLICABLE when applicable is false`,
      );
    }
    for (const key of ["severity", "criteria", "track", "aiActCategory"] as const) {
      if (obj[key] !== undefined && obj[key] !== null) {
        throw new ReleaseInputError(`${locator}.${key} must be absent when applicable is false`);
      }
    }
  }
  return decision;
}

function normalizeClassification(value: unknown, locator: string): IncidentClassification {
  if (value === undefined) {
    return { status: "PENDING", severity: "UNCLASSIFIED", regimes: {}, history: [] };
  }
  const obj = checkObject(value, locator);
  checkFields(obj, ["status", "severity", "regimes", "history"], [], locator);
  const status = checkEnum(obj.status, ["PENDING", "CLASSIFIED"] as const, `${locator}.status`);
  const severity = checkEnum(obj.severity, INCIDENT_SEVERITIES, `${locator}.severity`);
  const regimesObj = checkObject(obj.regimes, `${locator}.regimes`);
  const regimes: Partial<Record<IncidentRegime, IncidentClassificationDecision>> = {};
  for (const key of Object.keys(regimesObj)) {
    if (!(INCIDENT_REGIMES as readonly string[]).includes(key)) {
      throw new ReleaseInputError(`${locator}.regimes.${key} is not a supported regime`);
    }
    regimes[key as IncidentRegime] = parseClassificationDecision(
      regimesObj[key],
      `${locator}.regimes.${key}`,
    );
  }
  if (!Array.isArray(obj.history)) {
    throw new ReleaseInputError(`${locator}.history must be an array`);
  }
  const history = obj.history.map((entry, index) =>
    parseClassificationDecision(entry, `${locator}.history[${index}]`),
  );
  return { status, severity, regimes, history };
}

function normalizeTimelineHead(value: unknown, locator: string): IncidentTimelineHead {
  if (value === undefined) return timelineHeadFor([]);
  const obj = checkObject(value, locator);
  checkFields(obj, ["count", "headDigest", "chainDigest"], [], locator);
  if (typeof obj.count !== "number" || !Number.isSafeInteger(obj.count) || obj.count < 0) {
    throw new ReleaseInputError(`${locator}.count must be a non-negative integer`);
  }
  return {
    count: obj.count,
    headDigest: checkDigest(obj.headDigest, `${locator}.headDigest`),
    chainDigest: checkDigest(obj.chainDigest, `${locator}.chainDigest`),
  };
}

/** Validate and normalize an `evidence.incident/1` incident case. */
export function parseIncidentCase(data: unknown): IncidentCase {
  const obj = checkObject(data, "incident");
  checkFields(
    obj,
    ["schema", "incidentId", "createdAt", "title", "release", "environment", "trigger", "owner", "signature"],
    [
      "summary",
      "model",
      "evidenceRefs",
      "impact",
      "origin",
      "continuity",
      "recovery",
      "rootCause",
      "preventionActions",
      "unknowns",
      "notifications",
      "classification",
      "timelineHead",
    ],
    "incident",
  );
  if (obj.schema !== INCIDENT_CASE_SCHEMA) {
    throw new ReleaseInputError(`unsupported incident schema: ${String(obj.schema)}`);
  }
  const incidentId = checkString(obj.incidentId, "incidentId");
  const createdAt = checkTimestamp(obj.createdAt, "createdAt");
  const title = checkString(obj.title, "title");
  const summary = checkNullableString(nullable(obj, "summary"), "summary");

  const releaseObj = checkObject(obj.release, "release");
  checkFields(releaseObj, ["releaseId", "releaseDigest"], [], "release");
  const release: IncidentReleaseRef = {
    releaseId: checkString(releaseObj.releaseId, "release.releaseId"),
    releaseDigest: checkDigest(releaseObj.releaseDigest, "release.releaseDigest"),
  };

  let model: IncidentModelRef | null = null;
  if (obj.model !== undefined && obj.model !== null) {
    const modelObj = checkObject(obj.model, "model");
    checkFields(modelObj, ["modelId", "version"], ["digest"], "model");
    model = {
      modelId: checkString(modelObj.modelId, "model.modelId"),
      version: checkString(modelObj.version, "model.version"),
    };
    if ("digest" in modelObj && modelObj.digest !== undefined) {
      model.digest = checkDigest(modelObj.digest, "model.digest");
    }
  }

  const environmentObj = checkObject(obj.environment, "environment");
  checkFields(environmentObj, ["name"], ["instanceId", "region"], "environment");
  const environment: IncidentEnvironmentRef = {
    name: checkString(environmentObj.name, "environment.name"),
  };
  if ("instanceId" in environmentObj && environmentObj.instanceId !== undefined) {
    environment.instanceId = checkString(environmentObj.instanceId, "environment.instanceId");
  }
  if ("region" in environmentObj && environmentObj.region !== undefined) {
    environment.region = checkString(environmentObj.region, "environment.region");
  }

  const triggerObj = checkObject(obj.trigger, "trigger");
  checkFields(
    triggerObj,
    ["kind", "source", "occurredAt", "detectedAt", "awarenessAt"],
    ["description"],
    "trigger",
  );
  const trigger: IncidentTrigger = {
    kind: checkEnum(triggerObj.kind, INCIDENT_TRIGGER_KINDS, "trigger.kind"),
    source: checkString(triggerObj.source, "trigger.source"),
    occurredAt: checkNullableTimestamp(triggerObj.occurredAt, "trigger.occurredAt"),
    detectedAt: checkTimestamp(triggerObj.detectedAt, "trigger.detectedAt"),
    awarenessAt: checkNullableTimestamp(triggerObj.awarenessAt, "trigger.awarenessAt"),
  };
  if ("description" in triggerObj && triggerObj.description !== undefined) {
    trigger.description = checkString(triggerObj.description, "trigger.description");
  }

  const ownerObj = checkObject(obj.owner, "owner");
  checkFields(ownerObj, ["identity"], ["role", "keyId"], "owner");
  const owner: IncidentActor = {
    identity: checkString(ownerObj.identity, "owner.identity"),
  };
  if ("role" in ownerObj && ownerObj.role !== undefined) {
    owner.role = checkString(ownerObj.role, "owner.role");
  }
  if ("keyId" in ownerObj && ownerObj.keyId !== undefined) {
    owner.keyId = checkString(ownerObj.keyId, "owner.keyId");
  }

  return {
    schema: INCIDENT_CASE_SCHEMA,
    incidentId,
    createdAt,
    title,
    summary,
    release,
    model,
    environment,
    trigger,
    owner,
    evidenceRefs: normalizeEvidenceRefs(obj.evidenceRefs, "evidenceRefs"),
    impact: normalizeImpact(obj.impact, "impact"),
    origin: normalizeOrigin(obj.origin, "origin"),
    continuity: normalizeContinuity(obj.continuity, "continuity"),
    recovery: normalizeRecovery(obj.recovery, "recovery"),
    rootCause: normalizeRootCause(obj.rootCause, "rootCause"),
    preventionActions: normalizePreventionActions(obj.preventionActions, "preventionActions"),
    unknowns: normalizeUnknowns(obj.unknowns, "unknowns"),
    notifications: normalizeNotifications(obj.notifications, "notifications"),
    classification: normalizeClassification(obj.classification, "classification"),
    timelineHead: normalizeTimelineHead(obj.timelineHead, "timelineHead"),
    signature: checkSignature(obj.signature, "signature"),
  };
}

/** Build an unsigned `evidence.incident/1` case with normalized defaults. */
export function createIncidentCase(input: IncidentCaseInput): IncidentCase {
  if (!isRecord(input)) throw new ReleaseInputError("incident case input must be an object");
  const caseObject: Record<string, unknown> = {
    schema: INCIDENT_CASE_SCHEMA,
    incidentId: input.incidentId,
    createdAt: input.createdAt ?? new Date().toISOString(),
    title: input.title,
    summary: input.summary ?? null,
    release: input.release,
    model: input.model ?? null,
    environment: input.environment,
    trigger: input.trigger,
    owner: input.owner,
    evidenceRefs: input.evidenceRefs ?? [],
    impact: input.impact ?? {},
    origin: input.origin ?? {},
    continuity: input.continuity ?? {},
    recovery: input.recovery ?? {},
    rootCause: input.rootCause ?? {},
    preventionActions: input.preventionActions ?? [],
    unknowns: input.unknowns ?? [],
    notifications: input.notifications ?? [],
    classification: input.classification,
    timelineHead: input.timelineHead,
    signature: null,
  };
  return parseIncidentCase(caseObject);
}

/** `sha256:<hex>` over the canonical JSON of the incident case without `signature`. */
export function incidentCaseDigest(incident: IncidentCase | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = incident as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical incident case payload (everything except `signature`). */
export function signIncidentCase(
  incident: IncidentCase,
  privateKey: string | KeyObject,
  keyId: string,
): IncidentCase {
  const parsed = parseIncidentCase(incident);
  const { signature: _signature, ...payload } = parsed;
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...parsed, signature: { alg: "Ed25519", kid: keyId, value } };
}

/** Summary recomputed from classification history/regimes. */
export function classificationSummary(classification: IncidentClassification): {
  status: "PENDING" | "CLASSIFIED";
  severity: IncidentSeverity;
} {
  if (classification.history.length === 0) {
    return { status: "PENDING", severity: "UNCLASSIFIED" };
  }
  const applicable = Object.values(classification.regimes).filter(
    (entry): entry is IncidentClassificationDecision => entry !== undefined && entry.applicable,
  );
  if (applicable.length === 0) return { status: "CLASSIFIED", severity: "MINOR" };
  let max: IncidentClassificationSeverity = "MINOR";
  for (const decision of applicable) {
    const severity = decision.severity ?? "MINOR";
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[max]) max = severity;
  }
  return { status: "CLASSIFIED", severity: max };
}

/**
 * Apply one classification decision (append-only history) and return a new
 * unsigned case. Reclassifying a regime appends a new decision; prior
 * decisions remain in `classification.history`.
 */
export function classifyIncident(
  incidentInput: IncidentCase,
  decisionInput: IncidentClassificationDecision,
): IncidentCase {
  const incident = parseIncidentCase(incidentInput);
  const decision = parseClassificationDecision(decisionInput);
  const history = [...incident.classification.history, decision];
  const regimes = { ...incident.classification.regimes, [decision.regime]: decision };
  const summary = classificationSummary({ status: "CLASSIFIED", severity: "MINOR", regimes, history });
  return parseIncidentCase({
    ...incident,
    classification: {
      status: summary.status,
      severity: summary.severity,
      regimes,
      history,
    },
    signature: null,
  });
}

/** `sha256:<hex>` over the canonical timeline event without `eventHash` and `signature`. */
export function incidentTimelineEventDigest(event: IncidentTimelineEvent | Record<string, unknown>): string {
  const { eventHash: _eventHash, signature: _signature, ...payload } =
    event as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Validate and normalize an `evidence.incident-timeline-event/1` event. */
export function parseIncidentTimelineEvent(
  data: unknown,
  locator = "timeline event",
): IncidentTimelineEvent {
  const obj = checkObject(data, locator);
  checkFields(
    obj,
    [
      "schema",
      "incidentId",
      "seq",
      "at",
      "recordedAt",
      "kind",
      "actor",
      "summary",
      "evidenceRefs",
      "previousEventHash",
      "eventHash",
      "signature",
    ],
    [],
    locator,
  );
  if (obj.schema !== INCIDENT_TIMELINE_EVENT_SCHEMA) {
    throw new ReleaseInputError(`unsupported timeline event schema: ${String(obj.schema)}`);
  }
  if (typeof obj.seq !== "number" || !Number.isSafeInteger(obj.seq) || obj.seq < 0) {
    throw new ReleaseInputError(`${locator}.seq must be a non-negative integer`);
  }
  const actorObj = checkObject(obj.actor, `${locator}.actor`);
  checkFields(actorObj, ["identity"], ["role", "keyId"], `${locator}.actor`);
  const actor: IncidentActor = {
    identity: checkString(actorObj.identity, `${locator}.actor.identity`),
  };
  if ("role" in actorObj && actorObj.role !== undefined) {
    actor.role = checkString(actorObj.role, `${locator}.actor.role`);
  }
  if ("keyId" in actorObj && actorObj.keyId !== undefined) {
    actor.keyId = checkString(actorObj.keyId, `${locator}.actor.keyId`);
  }
  const previousEventHash =
    obj.previousEventHash === null
      ? null
      : checkDigest(obj.previousEventHash, `${locator}.previousEventHash`);
  return {
    schema: INCIDENT_TIMELINE_EVENT_SCHEMA,
    incidentId: checkString(obj.incidentId, `${locator}.incidentId`),
    seq: obj.seq,
    at: checkTimestamp(obj.at, `${locator}.at`),
    recordedAt: checkTimestamp(obj.recordedAt, `${locator}.recordedAt`),
    kind: checkEnum(obj.kind, INCIDENT_TIMELINE_KINDS, `${locator}.kind`),
    actor,
    summary: checkString(obj.summary, `${locator}.summary`),
    evidenceRefs: checkStringArray(obj.evidenceRefs, `${locator}.evidenceRefs`),
    previousEventHash,
    eventHash: checkDigest(obj.eventHash, `${locator}.eventHash`),
    signature: checkSignature(obj.signature, `${locator}.signature`),
  };
}

/** Parse a timeline from an array, a JSON array string or JSONL text. */
export function parseIncidentTimelineInput(input: unknown): IncidentTimelineEvent[] {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.length === 0) return [];
    if (trimmed.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        throw new ReleaseInputError("malformed incident timeline JSON");
      }
      if (!Array.isArray(parsed)) {
        throw new ReleaseInputError("incident timeline must be an array or JSONL");
      }
      return parsed.map((entry, index) =>
        parseIncidentTimelineEvent(entry, `timeline[${index}]`),
      );
    }
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
    return lines.map((line, index) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        throw new ReleaseInputError(`malformed incident timeline JSONL at line ${index + 1}`);
      }
      return parseIncidentTimelineEvent(parsed, `timeline[${index}]`);
    });
  }
  if (Array.isArray(input)) {
    return input.map((entry, index) => parseIncidentTimelineEvent(entry, `timeline[${index}]`));
  }
  throw new ReleaseInputError("incident timeline must be an array or JSONL string");
}

/** Build an unsigned timeline event chained to `previousEvent` (or the first event). */
export function createIncidentTimelineEvent(
  input: IncidentTimelineEventInput,
  previousEvent?: IncidentTimelineEvent | null,
): IncidentTimelineEvent {
  if (!isRecord(input)) throw new ReleaseInputError("timeline event input must be an object");
  const previous = previousEvent ? parseIncidentTimelineEvent(previousEvent) : null;
  const payload: Record<string, unknown> = {
    schema: INCIDENT_TIMELINE_EVENT_SCHEMA,
    incidentId: input.incidentId,
    seq: previous ? previous.seq + 1 : 0,
    at: input.at,
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    kind: input.kind,
    actor: input.actor,
    summary: input.summary,
    evidenceRefs: input.evidenceRefs ?? [],
    previousEventHash: previous ? previous.eventHash : null,
  };
  const eventHash = `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
  return parseIncidentTimelineEvent({ ...payload, eventHash, signature: null });
}

/** Sign a timeline event (everything except `signature`, including `eventHash`). */
export function signIncidentTimelineEvent(
  event: IncidentTimelineEvent,
  privateKey: string | KeyObject,
  keyId: string,
): IncidentTimelineEvent {
  const parsed = parseIncidentTimelineEvent(event);
  const { signature: _signature, ...payload } = parsed;
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...parsed, signature: { alg: "Ed25519", kid: keyId, value } };
}

/** Head binding over a timeline prefix (count, head digest, chain digest). */
export function timelineHeadFor(events: readonly IncidentTimelineEvent[]): IncidentTimelineHead {
  return {
    count: events.length,
    headDigest: checkpointHeadDigest(events),
    chainDigest: checkpointChainDigest(events),
  };
}

/**
 * Append one signed timeline event to a case: creates and signs the event,
 * updates the case `timelineHead`, and re-signs the case. The previous case
 * version remains verifiable against the previous timeline prefix.
 */
export function appendIncidentTimelineEvent(
  incidentInput: IncidentCase,
  eventsInput: readonly IncidentTimelineEvent[],
  input: Omit<IncidentTimelineEventInput, "incidentId">,
  eventPrivateKey: string | KeyObject,
  eventKeyId: string,
  casePrivateKey: string | KeyObject = eventPrivateKey,
  caseKeyId: string = eventKeyId,
): { case: IncidentCase; event: IncidentTimelineEvent } {
  const incident = parseIncidentCase(incidentInput);
  const events = eventsInput.map((entry, index) =>
    parseIncidentTimelineEvent(entry, `timeline[${index}]`),
  );
  const head = timelineHeadFor(events);
  if (
    head.count !== incident.timelineHead.count ||
    head.headDigest !== incident.timelineHead.headDigest ||
    head.chainDigest !== incident.timelineHead.chainDigest
  ) {
    throw new ReleaseInputError("timeline does not match the incident case timelineHead");
  }
  for (const event of events) {
    if (event.incidentId !== incident.incidentId) {
      throw new ReleaseInputError("timeline event incidentId does not match the incident case");
    }
  }
  const evidenceIds = new Set(incident.evidenceRefs.map((ref) => ref.id));
  for (const ref of input.evidenceRefs ?? []) {
    if (!evidenceIds.has(ref)) {
      throw new ReleaseInputError(`timeline event references unknown evidence ref: ${ref}`);
    }
  }
  const previous = events.length > 0 ? events[events.length - 1]! : null;
  const event = signIncidentTimelineEvent(
    createIncidentTimelineEvent({ ...input, incidentId: incident.incidentId }, previous),
    eventPrivateKey,
    eventKeyId,
  );
  const nextEvents = [...events, event];
  const nextCase = signIncidentCase(
    { ...incident, timelineHead: timelineHeadFor(nextEvents), signature: null },
    casePrivateKey,
    caseKeyId,
  );
  return { case: nextCase, event };
}

function formatInstant(ms: number): string {
  const iso = new Date(ms).toISOString();
  return ms % 1000 === 0 ? iso.replace(".000Z", "Z") : iso;
}

/** Format epoch milliseconds as an RFC 3339 UTC instant without a `.000` fraction. */
export function formatIncidentInstant(ms: number): string {
  return formatInstant(ms);
}

function addMs(iso: string, ms: number): string {
  return formatInstant(timestampMs(iso) + ms);
}

/** Add calendar months in UTC, clamping the day to the target month's last day. */
export function addMonthsUtc(iso: string, months: number): string {
  const ms = timestampMs(iso);
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const targetMonthIndex = month + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDay);
  const result = Date.UTC(
    targetYear,
    targetMonth,
    clampedDay,
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds(),
  );
  return formatInstant(result);
}

/** Validate and normalize DORA extension options (RTS 2025/301 Art. 5(4)–(6)). */
export function parseDoraExtensionOptions(
  value: unknown,
  locator = "doraExtension",
): DoraExtensionOptions {
  const obj = checkObject(value, locator);
  checkFields(obj, ["eligible"], ["excludedStages", "holidays", "utcOffsetMinutes"], locator);
  let eligible: boolean | DoraExtensionEligibility;
  if (typeof obj.eligible === "boolean") {
    eligible = obj.eligible;
  } else {
    const eligibility = checkObject(obj.eligible, `${locator}.eligible`);
    checkFields(eligibility, [], ["initial", "intermediate", "final"], `${locator}.eligible`);
    eligible = {
      initial:
        eligibility.initial === undefined
          ? false
          : checkBoolean(eligibility.initial, `${locator}.eligible.initial`),
      intermediate:
        eligibility.intermediate === undefined
          ? false
          : checkBoolean(eligibility.intermediate, `${locator}.eligible.intermediate`),
      final:
        eligibility.final === undefined
          ? false
          : checkBoolean(eligibility.final, `${locator}.eligible.final`),
    };
  }
  const extension: DoraExtensionOptions = { eligible };
  if ("excludedStages" in obj && obj.excludedStages !== undefined) {
    if (!Array.isArray(obj.excludedStages)) {
      throw new ReleaseInputError(`${locator}.excludedStages must be an array`);
    }
    const stages = checkStringArray(obj.excludedStages, `${locator}.excludedStages`);
    for (const stage of stages) {
      if (!(INCIDENT_REPORT_STAGES as readonly string[]).includes(stage)) {
        throw new ReleaseInputError(
          `${locator}.excludedStages contains unsupported stage: ${stage}`,
        );
      }
    }
    extension.excludedStages = stages as IncidentReportStage[];
  }
  if ("holidays" in obj && obj.holidays !== undefined) {
    if (!Array.isArray(obj.holidays)) {
      throw new ReleaseInputError(`${locator}.holidays must be an array`);
    }
    const holidays = obj.holidays.map((entry, index) => {
      const day = checkString(entry, `${locator}.holidays[${index}]`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new ReleaseInputError(`${locator}.holidays[${index}] must be a YYYY-MM-DD date`);
      }
      return day;
    });
    extension.holidays = holidays;
  }
  if ("utcOffsetMinutes" in obj && obj.utcOffsetMinutes !== undefined) {
    if (
      typeof obj.utcOffsetMinutes !== "number" ||
      !Number.isSafeInteger(obj.utcOffsetMinutes) ||
      obj.utcOffsetMinutes < -720 ||
      obj.utcOffsetMinutes > 840
    ) {
      throw new ReleaseInputError(
        `${locator}.utcOffsetMinutes must be an integer between -720 and 840`,
      );
    }
    extension.utcOffsetMinutes = obj.utcOffsetMinutes;
  }
  return extension;
}

function validateDoraExtension(value: unknown): DoraExtensionOptions | undefined {
  if (value === undefined) return undefined;
  return parseDoraExtensionOptions(value);
}

function doraExtensionStage(stage: string): IncidentReportStage | null {
  if (stage === "initial") return "initial";
  if (stage === "intermediate" || stage === "updated_intermediate") return "intermediate";
  if (stage === "final") return "final";
  return null;
}

function doraStageEligible(extension: DoraExtensionOptions, stage: string): boolean {
  const mapped = doraExtensionStage(stage);
  if (mapped === null) return false;
  if (extension.excludedStages?.includes(mapped)) return false;
  if (typeof extension.eligible === "boolean") return extension.eligible;
  return extension.eligible[mapped] === true;
}

function doraExtendedDueAt(dueAt: string, extension: DoraExtensionOptions): string | null {
  const offsetMs = (extension.utcOffsetMinutes ?? 0) * 60_000;
  const localMs = timestampMs(dueAt) + offsetMs;
  const local = new Date(localMs);
  const holidays = new Set(extension.holidays ?? []);
  const dateKey = (date: Date): string => date.toISOString().slice(0, 10);
  let cursor = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
  const isWorkingDay = (date: Date): boolean => {
    const day = date.getUTCDay();
    return day !== 0 && day !== 6 && !holidays.has(dateKey(date));
  };
  if (isWorkingDay(cursor)) return null;
  do {
    cursor = new Date(cursor.getTime() + DAY_MS);
  } while (!isWorkingDay(cursor));
  const noonLocalMs =
    Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), 12, 0, 0) -
    offsetMs;
  return formatInstant(noonLocalMs);
}

interface DeadlineSpec {
  regime: IncidentRegime;
  stage: string;
  label: string;
  citation: string;
  rule: string;
  anchor: string;
  anchorAt: string | null;
  dueAt: string | null;
  submittedAt: string | null;
  applicable?: boolean;
  awaitingTrigger?: boolean;
  note?: string;
}

function buildDeadline(
  spec: DeadlineSpec,
  nowMs: number,
  doraExtension?: DoraExtensionOptions,
): IncidentDeadline {
  const applicable = spec.applicable !== false;
  let status: DeadlineStatus;
  let warningAt: string | null = null;
  let remainingMs: number | null = null;
  let extendedDueAt: string | null = null;
  if (!applicable) {
    status = "NOT_APPLICABLE";
  } else if (spec.dueAt === null) {
    status = spec.awaitingTrigger ? "AWAITING_TRIGGER" : "UNKNOWN";
  } else {
    if (
      spec.regime === "DORA" &&
      doraExtension !== undefined &&
      doraStageEligible(doraExtension, spec.stage)
    ) {
      extendedDueAt = doraExtendedDueAt(spec.dueAt, doraExtension);
    }
    const effectiveDueAt = extendedDueAt ?? spec.dueAt;
    const dueMs = timestampMs(effectiveDueAt);
    const anchorMs = spec.anchorAt ? timestampMs(spec.anchorAt) : dueMs;
    const windowMs = Math.max(0, dueMs - anchorMs);
    const leadMs = Math.min(24 * HOUR_MS, Math.max(HOUR_MS, Math.floor(windowMs / 4)));
    const warningMs = dueMs - leadMs;
    warningAt = formatInstant(warningMs);
    remainingMs = dueMs - nowMs;
    if (spec.submittedAt !== null) {
      status = timestampMs(spec.submittedAt) <= dueMs ? "MET" : "LATE";
    } else if (nowMs > dueMs) {
      status = "OVERDUE";
    } else if (nowMs >= warningMs) {
      status = "DUE";
    } else {
      status = "PENDING";
    }
  }
  return {
    id: `${spec.regime}:${spec.stage}`,
    regime: spec.regime,
    stage: spec.stage,
    label: spec.label,
    citation: spec.citation,
    rule: spec.rule,
    anchor: spec.anchor,
    anchorAt: spec.anchorAt,
    dueAt: spec.dueAt,
    extendedDueAt,
    warningAt,
    submittedAt: spec.submittedAt,
    status,
    remainingMs,
    ...(spec.note ? { note: spec.note } : {}),
  };
}

function firstSubmission(
  incident: IncidentCase,
  regime: IncidentRegime,
  stage: string,
): string | null {
  let earliest: string | null = null;
  for (const record of incident.notifications) {
    if (record.regime !== regime || record.stage !== stage || record.submittedAt === null) continue;
    if (earliest === null || timestampMs(record.submittedAt) < timestampMs(earliest)) {
      earliest = record.submittedAt;
    }
  }
  return earliest;
}

function latestSubmission(
  incident: IncidentCase,
  regime: IncidentRegime,
  stages: readonly string[],
): string | null {
  let latest: string | null = null;
  for (const record of incident.notifications) {
    if (record.regime !== regime || !stages.includes(record.stage) || record.submittedAt === null) {
      continue;
    }
    if (latest === null || timestampMs(record.submittedAt) > timestampMs(latest)) {
      latest = record.submittedAt;
    }
  }
  return latest;
}

/**
 * Compute per-regime incident deadlines from the case classification and
 * notification records. Regimes without a classification decision produce no
 * deadlines; a decision with `applicable: false` produces one
 * `NOT_APPLICABLE` entry. Missing anchors yield `dueAt: null` with status
 * `UNKNOWN` (missing fact) or `AWAITING_TRIGGER` (clock starts on a later
 * submission).
 */
export function computeIncidentDeadlines(
  incidentInput: unknown,
  options: IncidentDeadlineOptions = {},
): IncidentDeadline[] {
  const incident = parseIncidentCase(incidentInput);
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new ReleaseInputError("deadline options must be an object");
  }
  const nowMs = resolveVerificationNow(options.now);
  const doraExtension = validateDoraExtension(options.doraExtension);
  const decisions = incident.classification.regimes;
  const deadlines: IncidentDeadline[] = [];
  const push = (spec: DeadlineSpec): void => {
    deadlines.push(buildDeadline(spec, nowMs, doraExtension));
  };

  const dora = decisions.DORA;
  if (dora) {
    if (!dora.applicable || dora.severity !== "MAJOR") {
      push({
        regime: "DORA",
        stage: "not_applicable",
        label: "DORA major ICT incident reporting",
        citation: "DORA Arts. 17–23; RTS (EU) 2025/301 Art. 5; RTS (EU) 2024/1772",
        rule: dora.applicable
          ? "Incident classified below the major-incident threshold; no Art. 19 report clock."
          : "Regime classified not applicable.",
        anchor: "classification",
        anchorAt: dora.classifiedAt,
        dueAt: null,
        submittedAt: null,
        applicable: false,
      });
    } else {
      const awareness = incident.trigger.awarenessAt;
      const classifiedAt = dora.classifiedAt;
      let initialDue: string | null = null;
      let initialNote: string | undefined;
      if (awareness === null) {
        initialDue = null;
        initialNote = "awareness time unknown";
      } else if (classifiedAt === null) {
        initialDue = addMs(awareness, 24 * HOUR_MS);
        initialNote = "classification time unknown; 24h outer bound from awareness applies";
      } else {
        const awarenessMs = timestampMs(awareness);
        const classifiedMs = timestampMs(classifiedAt);
        if (classifiedMs > awarenessMs + 24 * HOUR_MS) {
          initialDue = addMs(classifiedAt, 4 * HOUR_MS);
          initialNote = "classified more than 24h after awareness; 4h from classification (Art. 5(2))";
        } else {
          initialDue = formatInstant(
            Math.min(awarenessMs + 24 * HOUR_MS, classifiedMs + 4 * HOUR_MS),
          );
        }
      }
      const initialSubmitted = firstSubmission(incident, "DORA", "initial");
      push({
        regime: "DORA",
        stage: "initial",
        label: "DORA initial notification",
        citation: "RTS (EU) 2025/301 Art. 5(1)(a), Art. 5(2)",
        rule: "As early as possible; no later than 4h after classification as major and no later than 24h after awareness; if classified later than 24h after awareness, within 4h of classification.",
        anchor: "awareness/classification",
        anchorAt: awareness ?? classifiedAt,
        dueAt: initialDue,
        submittedAt: initialSubmitted,
        ...(initialNote ? { note: initialNote } : {}),
      });

      const intermediateSubmitted = firstSubmission(incident, "DORA", "intermediate");
      const intermediateDue = initialSubmitted ? addMs(initialSubmitted, 72 * HOUR_MS) : null;
      push({
        regime: "DORA",
        stage: "intermediate",
        label: "DORA intermediate report",
        citation: "RTS (EU) 2025/301 Art. 5(1)(b)",
        rule: "At the latest within 72h from the submission of the initial notification; updated intermediate report without undue delay and in any case when regular activities are recovered.",
        anchor: "initial_submission",
        anchorAt: initialSubmitted,
        dueAt: intermediateDue,
        submittedAt: intermediateSubmitted,
        awaitingTrigger: initialSubmitted === null,
      });

      const recoveredAt = incident.recovery.recoveredAt;
      if (
        recoveredAt !== null &&
        initialSubmitted !== null &&
        timestampMs(recoveredAt) >= timestampMs(initialSubmitted)
      ) {
        const updatedSubmitted = firstSubmission(incident, "DORA", "updated_intermediate");
        push({
          regime: "DORA",
          stage: "updated_intermediate",
          label: "DORA updated intermediate report",
          citation: "RTS (EU) 2025/301 Art. 5(1)(b)",
          rule: "Updated intermediate report without undue delay, and in any case when regular activities have been recovered.",
          anchor: "recovery",
          anchorAt: recoveredAt,
          dueAt: recoveredAt,
          submittedAt: updatedSubmitted,
        });
      }

      const finalAnchor = latestSubmission(incident, "DORA", [
        "intermediate",
        "updated_intermediate",
      ]);
      const finalDue = finalAnchor ? addMonthsUtc(finalAnchor, 1) : null;
      const finalSubmitted = firstSubmission(incident, "DORA", "final");
      push({
        regime: "DORA",
        stage: "final",
        label: "DORA final report",
        citation: "RTS (EU) 2025/301 Art. 5(1)(c)",
        rule: "No later than one month after submission of the intermediate report or, where applicable, the latest updated intermediate report.",
        anchor: "intermediate_submission",
        anchorAt: finalAnchor,
        dueAt: finalDue,
        submittedAt: finalSubmitted,
        awaitingTrigger: finalAnchor === null,
      });
    }
  }

  const gdpr = decisions.GDPR;
  if (gdpr) {
    if (!gdpr.applicable || gdpr.severity === "MINOR") {
      push({
        regime: "GDPR",
        stage: "authority_notification",
        label: "GDPR supervisory authority notification",
        citation: "GDPR Art. 33(1), Art. 33(5)",
        rule: gdpr.applicable
          ? "No risk to rights and freedoms classified; Art. 33 notification not required (document in the Art. 33(5) record)."
          : "Regime classified not applicable.",
        anchor: "awareness",
        anchorAt: incident.trigger.awarenessAt,
        dueAt: null,
        submittedAt: null,
        applicable: false,
      });
    } else {
      const awareness = incident.trigger.awarenessAt;
      const due = awareness ? addMs(awareness, 72 * HOUR_MS) : null;
      const submitted = firstSubmission(incident, "GDPR", "authority_notification");
      push({
        regime: "GDPR",
        stage: "authority_notification",
        label: "GDPR supervisory authority notification",
        citation: "GDPR Art. 33(1)",
        rule: "Without undue delay and where feasible within 72 hours after becoming aware, unless unlikely to result in a risk to the rights and freedoms of natural persons.",
        anchor: "awareness",
        anchorAt: awareness,
        dueAt: due,
        submittedAt: submitted,
      });
    }
  }

  const nis2 = decisions.NIS2_BSIG;
  if (nis2) {
    if (!nis2.applicable || nis2.severity === "MINOR") {
      push({
        regime: "NIS2_BSIG",
        stage: "not_applicable",
        label: "BSIG/NIS2 incident reporting",
        citation: "BSIG §32(1); NIS2 Art. 23(4)",
        rule: nis2.applicable
          ? "Incident classified below the reportable threshold; no BSIG/NIS2 notification clock."
          : "Regime classified not applicable.",
        anchor: "classification",
        anchorAt: nis2.classifiedAt,
        dueAt: null,
        submittedAt: null,
        applicable: false,
      });
    } else {
      const awareness = incident.trigger.awarenessAt;
      const earlyDue = awareness ? addMs(awareness, 24 * HOUR_MS) : null;
      const earlySubmitted = firstSubmission(incident, "NIS2_BSIG", "early_warning");
      push({
        regime: "NIS2_BSIG",
        stage: "early_warning",
        label: "BSIG/NIS2 early warning",
        citation: "BSIG §32(1); NIS2 Art. 23(4)(a)",
        rule: "Early warning within 24 hours of becoming aware.",
        anchor: "awareness",
        anchorAt: awareness,
        dueAt: earlyDue,
        submittedAt: earlySubmitted,
      });
      const notificationDue = awareness ? addMs(awareness, 72 * HOUR_MS) : null;
      const notificationSubmitted = firstSubmission(incident, "NIS2_BSIG", "notification_72h");
      push({
        regime: "NIS2_BSIG",
        stage: "notification_72h",
        label: "BSIG/NIS2 incident notification",
        citation: "BSIG §32(1); NIS2 Art. 23(4)(b)",
        rule: "Incident notification within 72 hours of becoming aware (not after the early warning).",
        anchor: "awareness",
        anchorAt: awareness,
        dueAt: notificationDue,
        submittedAt: notificationSubmitted,
      });
      const finalDue = notificationSubmitted ? addMonthsUtc(notificationSubmitted, 1) : null;
      const finalSubmitted = firstSubmission(incident, "NIS2_BSIG", "final");
      push({
        regime: "NIS2_BSIG",
        stage: "final",
        label: "BSIG/NIS2 final report",
        citation: "BSIG §32(1); NIS2 Art. 23(4)(d)",
        rule: "Final report within one month after the incident notification; interim report until closure.",
        anchor: "notification_72h_submission",
        anchorAt: notificationSubmitted,
        dueAt: finalDue,
        submittedAt: finalSubmitted,
        awaitingTrigger: notificationSubmitted === null,
      });
    }
  }

  const cra = decisions.CRA;
  if (cra) {
    if (!cra.applicable) {
      push({
        regime: "CRA",
        stage: "not_applicable",
        label: "CRA vulnerability and incident reporting",
        citation: "CRA Art. 14(2), Art. 14(4)",
        rule: "Regime classified not applicable.",
        anchor: "classification",
        anchorAt: cra.classifiedAt,
        dueAt: null,
        submittedAt: null,
        applicable: false,
      });
    } else {
      const awareness = incident.trigger.awarenessAt;
      const earlyDue = awareness ? addMs(awareness, 24 * HOUR_MS) : null;
      const earlySubmitted = firstSubmission(incident, "CRA", "early_warning");
      push({
        regime: "CRA",
        stage: "early_warning",
        label: "CRA early warning",
        citation: "CRA Art. 14(2)(a), Art. 14(4)(a)",
        rule: "Early warning without undue delay and in any event within 24 hours of becoming aware.",
        anchor: "awareness",
        anchorAt: awareness,
        dueAt: earlyDue,
        submittedAt: earlySubmitted,
      });
      const notificationDue = awareness ? addMs(awareness, 72 * HOUR_MS) : null;
      const notificationSubmitted = firstSubmission(incident, "CRA", "notification_72h");
      push({
        regime: "CRA",
        stage: "notification_72h",
        label: "CRA vulnerability/incident notification",
        citation: "CRA Art. 14(2)(b), Art. 14(4)(b)",
        rule: "Notification without undue delay and in any event within 72 hours of becoming aware.",
        anchor: "awareness",
        anchorAt: awareness,
        dueAt: notificationDue,
        submittedAt: notificationSubmitted,
      });
      const finalSubmitted = firstSubmission(incident, "CRA", "final");
      if (cra.track === "VULNERABILITY") {
        const remedyAt = incident.recovery.remedyAvailableAt;
        const finalDue = remedyAt ? addMs(remedyAt, 14 * DAY_MS) : null;
        push({
          regime: "CRA",
          stage: "final",
          label: "CRA vulnerability final report",
          citation: "CRA Art. 14(2)(c)",
          rule: "Final report no later than 14 days after a corrective or mitigating measure is available.",
          anchor: "remedy_available",
          anchorAt: remedyAt,
          dueAt: finalDue,
          submittedAt: finalSubmitted,
        });
      } else if (cra.track === "INCIDENT") {
        const finalDue = notificationSubmitted ? addMonthsUtc(notificationSubmitted, 1) : null;
        push({
          regime: "CRA",
          stage: "final",
          label: "CRA incident final report",
          citation: "CRA Art. 14(4)(c)",
          rule: "Final report within one month after the submission of the incident notification under Art. 14(4)(b).",
          anchor: "notification_72h_submission",
          anchorAt: notificationSubmitted,
          dueAt: finalDue,
          submittedAt: finalSubmitted,
          awaitingTrigger: notificationSubmitted === null,
        });
      } else {
        push({
          regime: "CRA",
          stage: "final",
          label: "CRA final report",
          citation: "CRA Art. 14(2)(c), Art. 14(4)(c)",
          rule: "Final report clock depends on the CRA track (vulnerability: 14 days after a remedy is available; incident: one month after the 72h notification).",
          anchor: "track",
          anchorAt: null,
          dueAt: null,
          submittedAt: finalSubmitted,
        });
      }
    }
  }

  const aiAct = decisions.AI_ACT;
  if (aiAct) {
    if (!aiAct.applicable) {
      push({
        regime: "AI_ACT",
        stage: "not_applicable",
        label: "AI Act serious incident reporting",
        citation: "AI Act Art. 73",
        rule: "Regime classified not applicable.",
        anchor: "classification",
        anchorAt: aiAct.classifiedAt,
        dueAt: null,
        submittedAt: null,
        applicable: false,
      });
    } else {
      const awareness = incident.trigger.awarenessAt;
      const category = aiAct.aiActCategory ?? "SERIOUS_INCIDENT";
      const days =
        category === "DEATH" ? 10 : category === "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE" ? 2 : 15;
      const due = awareness ? addMs(awareness, days * DAY_MS) : null;
      const submitted = firstSubmission(incident, "AI_ACT", "serious_incident_notification");
      push({
        regime: "AI_ACT",
        stage: "serious_incident_notification",
        label: "AI Act serious incident notification",
        citation:
          category === "DEATH"
            ? "AI Act Art. 73(4)"
            : category === "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE"
              ? "AI Act Art. 73(3)"
              : "AI Act Art. 73(2)",
        rule:
          category === "DEATH"
            ? "Immediately after the provider or deployer has established, or as soon as it suspects, a causal relationship between the high-risk AI system and the serious incident, and in any event not later than 10 days after becoming aware of the serious incident (death of a person)."
            : category === "WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE"
              ? "Immediately and not later than two days after becoming aware (widespread infringement or serious incident affecting critical infrastructure)."
              : "Immediately after establishing a causal link or reasonable likelihood, and in any event not later than 15 days after becoming aware.",
        anchor: "awareness",
        anchorAt: awareness,
        dueAt: due,
        submittedAt: submitted,
      });
    }
  }

  return deadlines;
}

function normalizeContact(value: unknown, locator: string): DoraContact {
  const obj = value === undefined ? {} : checkObject(value, locator);
  checkFields(obj, [], ["name", "email", "phone"], locator);
  return {
    name: checkNullableString(nullable(obj, "name"), `${locator}.name`),
    email: checkNullableString(nullable(obj, "email"), `${locator}.email`),
    phone: checkNullableString(nullable(obj, "phone"), `${locator}.phone`),
  };
}

/** Validate and normalize customer-supplied DORA report context. */
export function parseDoraReportContext(
  value: unknown,
  locator = "reportContext",
): DoraReportContext {
  const obj = value === undefined ? {} : checkObject(value, locator);
  checkFields(
    obj,
    [],
    [
      "submittingEntityName",
      "submittingEntityCode",
      "entityName",
      "entityLei",
      "entityType",
      "primaryContact",
      "secondaryContact",
      "parentUndertaking",
      "reportingCurrency",
      "authorityIncidentReference",
      "competentAuthority",
    ],
    locator,
  );
  const parentObj =
    obj.parentUndertaking === undefined
      ? {}
      : checkObject(obj.parentUndertaking, `${locator}.parentUndertaking`);
  checkFields(parentObj, [], ["name", "lei"], `${locator}.parentUndertaking`);
  return {
    submittingEntityName: checkNullableString(
      nullable(obj, "submittingEntityName"),
      `${locator}.submittingEntityName`,
    ),
    submittingEntityCode: checkNullableString(
      nullable(obj, "submittingEntityCode"),
      `${locator}.submittingEntityCode`,
    ),
    entityName: checkNullableString(nullable(obj, "entityName"), `${locator}.entityName`),
    entityLei: checkNullableString(nullable(obj, "entityLei"), `${locator}.entityLei`),
    entityType: checkNullableString(nullable(obj, "entityType"), `${locator}.entityType`),
    primaryContact: normalizeContact(obj.primaryContact, `${locator}.primaryContact`),
    secondaryContact: normalizeContact(obj.secondaryContact, `${locator}.secondaryContact`),
    parentUndertaking: {
      name: checkNullableString(
        nullable(parentObj, "name"),
        `${locator}.parentUndertaking.name`,
      ),
      lei: checkNullableString(nullable(parentObj, "lei"), `${locator}.parentUndertaking.lei`),
    },
    reportingCurrency: checkNullableString(
      nullable(obj, "reportingCurrency"),
      `${locator}.reportingCurrency`,
    ),
    authorityIncidentReference: checkNullableString(
      nullable(obj, "authorityIncidentReference"),
      `${locator}.authorityIncidentReference`,
    ),
    competentAuthority: checkNullableString(
      nullable(obj, "competentAuthority"),
      `${locator}.competentAuthority`,
    ),
  };
}

function triState(value: boolean | null): string {
  return value === null ? "unknown" : value ? "yes" : "no";
}

function reportField(
  id: string,
  label: string,
  path: string,
  value: IncidentReportField["value"],
  required: boolean,
): IncidentReportField {
  return { id, label, path, value, required };
}

function generalReportFields(
  stage: IncidentReportStage,
  context: DoraReportContext,
): IncidentReportField[] {
  const stageLabel =
    stage === "initial"
      ? "Initial notification"
      : stage === "intermediate"
        ? "Intermediate report"
        : "Final report";
  return [
    reportField("1.1", "Type of submission", "stage", stageLabel, true),
    reportField(
      "1.2",
      "Name of the entity submitting the report",
      "reportContext.submittingEntityName",
      context.submittingEntityName,
      true,
    ),
    reportField(
      "1.3",
      "Identification code of the entity submitting the report",
      "reportContext.submittingEntityCode",
      context.submittingEntityCode,
      true,
    ),
    reportField(
      "1.4",
      "Type of the affected financial entity",
      "reportContext.entityType",
      context.entityType,
      true,
    ),
    reportField(
      "1.5",
      "Name of the financial entity affected (if different from submitting entity)",
      "reportContext.entityName",
      context.entityName,
      false,
    ),
    reportField(
      "1.6",
      "LEI code of the financial entity affected (if different from submitting entity)",
      "reportContext.entityLei",
      context.entityLei,
      false,
    ),
    reportField(
      "1.7",
      "Primary contact person name",
      "reportContext.primaryContact.name",
      context.primaryContact.name,
      true,
    ),
    reportField(
      "1.8",
      "Primary contact person email",
      "reportContext.primaryContact.email",
      context.primaryContact.email,
      true,
    ),
    reportField(
      "1.9",
      "Primary contact person telephone",
      "reportContext.primaryContact.phone",
      context.primaryContact.phone,
      true,
    ),
    reportField(
      "1.10",
      "Second contact person name",
      "reportContext.secondaryContact.name",
      context.secondaryContact.name,
      true,
    ),
    reportField(
      "1.11",
      "Second contact person email",
      "reportContext.secondaryContact.email",
      context.secondaryContact.email,
      true,
    ),
    reportField(
      "1.12",
      "Second contact person telephone",
      "reportContext.secondaryContact.phone",
      context.secondaryContact.phone,
      true,
    ),
    reportField(
      "1.13",
      "Name of the ultimate parent undertaking (where applicable)",
      "reportContext.parentUndertaking.name",
      context.parentUndertaking.name,
      false,
    ),
    reportField(
      "1.14",
      "LEI code of the ultimate parent undertaking (where applicable)",
      "reportContext.parentUndertaking.lei",
      context.parentUndertaking.lei,
      false,
    ),
    reportField(
      "1.15",
      "Reporting currency",
      "reportContext.reportingCurrency",
      context.reportingCurrency,
      true,
    ),
  ];
}

function initialReportFields(incident: IncidentCase): IncidentReportField[] {
  const dora = incident.classification.regimes.DORA;
  const origin = incident.origin;
  const originKnown = origin.thirdPartyProvider !== null || origin.otherFinancialEntity !== null;
  const originValue = originKnown
    ? `third-party provider: ${triState(origin.thirdPartyProvider)}; other financial entity: ${triState(origin.otherFinancialEntity)}${origin.description ? ` — ${origin.description}` : ""}`
    : null;
  const geoValue =
    incident.impact.geographicalSpreadDescription ??
    (incident.impact.memberStatesAffected !== null
      ? incident.impact.memberStatesAffected.length === 0
        ? "none"
        : incident.impact.memberStatesAffected.join(", ")
      : null);
  return [
    reportField(
      "2.1",
      "Incident reference code assigned by the financial entity",
      "incidentId",
      incident.incidentId,
      true,
    ),
    reportField(
      "2.2",
      "Date and time of detection of the major ICT-related incident",
      "trigger.detectedAt",
      incident.trigger.detectedAt,
      true,
    ),
    reportField(
      "2.3",
      "Date and time of classification of the incident as major",
      "classification.regimes.DORA.classifiedAt",
      dora?.classifiedAt ?? null,
      true,
    ),
    reportField(
      "2.4",
      "Description of the major ICT-related incident",
      "summary",
      incident.summary ?? incident.title,
      true,
    ),
    reportField(
      "2.5",
      "Classification criteria that triggered the incident report",
      "classification.regimes.DORA.criteria",
      dora?.criteria ?? null,
      true,
    ),
    reportField(
      "2.5.rationale",
      "Classification rationale",
      "classification.regimes.DORA.rationale",
      dora?.rationale ?? null,
      true,
    ),
    reportField(
      "2.6",
      "Materiality thresholds for the classification criterion 'Geographical spread'",
      "impact.geographicalSpreadDescription",
      geoValue,
      true,
    ),
    reportField(
      "2.7",
      "Discovery of the major ICT-related incident",
      "trigger.source",
      incident.trigger.description ?? incident.trigger.source,
      true,
    ),
    reportField(
      "2.8",
      "Indication whether the incident originates from a third-party provider or another financial entity",
      "origin",
      originValue,
      true,
    ),
    reportField(
      "2.9",
      "Activation of business continuity plan",
      "continuity.planActivated",
      incident.continuity.planActivated,
      true,
    ),
    reportField(
      "2.9.description",
      "Description of business continuity plan activation",
      "continuity.description",
      incident.continuity.description,
      false,
    ),
    reportField("2.10", "Other relevant information", "summary", incident.summary, false),
  ];
}

function intermediateReportFields(
  incident: IncidentCase,
  context: DoraReportContext,
): IncidentReportField[] {
  const impact = incident.impact;
  const dl = impact.dataLosses;
  const dataLossFlags = [dl.availability, dl.authenticity, dl.integrity, dl.confidentiality];
  const dataLossSummary = dataLossFlags.every((value) => value === null)
    ? null
    : `availability: ${triState(dl.availability)}; authenticity: ${triState(dl.authenticity)}; integrity: ${triState(dl.integrity)}; confidentiality: ${triState(dl.confidentiality)}`;
  return [
    reportField(
      "3.1",
      "Incident reference code provided by the competent authority (where applicable)",
      "reportContext.authorityIncidentReference",
      context.authorityIncidentReference,
      false,
    ),
    reportField(
      "3.2",
      "Date and time of occurrence of the major ICT-related incident",
      "trigger.occurredAt",
      incident.trigger.occurredAt,
      true,
    ),
    reportField(
      "3.3",
      "Date and time when services, activities or operations have been recovered",
      "recovery.recoveredAt",
      incident.recovery.recoveredAt,
      true,
    ),
    reportField("3.4", "Number of clients affected", "impact.clientsAffected", impact.clientsAffected, true),
    reportField(
      "3.5",
      "Percentage of clients affected",
      "impact.clientsAffectedPercent",
      impact.clientsAffectedPercent,
      true,
    ),
    reportField(
      "3.6",
      "Number of financial counterparts affected",
      "impact.financialCounterpartsAffected",
      impact.financialCounterpartsAffected,
      true,
    ),
    reportField(
      "3.7",
      "Percentage of financial counterparts affected",
      "impact.financialCounterpartsAffectedPercent",
      impact.financialCounterpartsAffectedPercent,
      true,
    ),
    reportField(
      "3.8",
      "Impact on relevant clients or financial counterparts",
      "impact.relevantClientsImpact",
      impact.relevantClientsImpact,
      true,
    ),
    reportField(
      "3.9",
      "Number of affected transactions",
      "impact.transactionsAffected",
      impact.transactionsAffected,
      true,
    ),
    reportField(
      "3.10",
      "Percentage of affected transactions",
      "impact.transactionsAffectedPercent",
      impact.transactionsAffectedPercent,
      true,
    ),
    reportField(
      "3.11",
      "Value of affected transactions",
      "impact.transactionsValue",
      impact.transactionsValue,
      true,
    ),
    reportField(
      "3.12",
      "Information on whether the numbers are actual or estimates, or whether there has not been any impact",
      "impact.impactNumbersEstimated",
      impact.impactNumbersEstimated,
      true,
    ),
    reportField(
      "3.13",
      "Reputational impact",
      "impact.reputationalImpact",
      impact.reputationalImpact,
      true,
    ),
    reportField(
      "3.14",
      "Contextual information about the reputational impact",
      "impact.reputationalContext",
      impact.reputationalContext,
      impact.reputationalImpact === true,
    ),
    reportField(
      "3.15",
      "Duration of the major ICT-related incident (hours)",
      "impact.durationHours",
      impact.durationHours,
      true,
    ),
    reportField(
      "3.16",
      "Service downtime (hours)",
      "impact.serviceDowntimeHours",
      impact.serviceDowntimeHours,
      true,
    ),
    reportField(
      "3.17",
      "Information on whether the numbers for duration and service downtime are actual or estimates",
      "impact.durationIsEstimate",
      impact.durationIsEstimate,
      true,
    ),
    reportField(
      "3.18",
      "Types of impact in the Member States",
      "impact.memberStatesAffected",
      impact.memberStatesAffected,
      true,
    ),
    reportField(
      "3.19",
      "Description of how the incident has an impact in other Member States",
      "impact.geographicalSpreadDescription",
      impact.geographicalSpreadDescription,
      true,
    ),
    reportField(
      "3.20",
      "Materiality thresholds for the classification criterion 'Data losses'",
      "impact.dataLosses",
      dataLossSummary,
      true,
    ),
    reportField(
      "3.21",
      "Description of the data losses",
      "impact.dataLosses.description",
      dl.description,
      true,
    ),
    reportField(
      "3.22",
      "Classification criterion 'Critical services affected'",
      "impact.criticalServicesAffected",
      impact.criticalServicesAffected,
      true,
    ),
    reportField(
      "3.22.description",
      "Description of affected critical services",
      "impact.criticalServicesDescription",
      impact.criticalServicesDescription,
      impact.criticalServicesAffected === true,
    ),
    reportField(
      "3.23",
      "Type of the major ICT-related incident",
      "impact.incidentType",
      impact.incidentType,
      true,
    ),
    reportField(
      "3.25",
      "Threats and techniques used by the threat actor (where applicable)",
      "impact.threatActorTechniques",
      impact.threatActorTechniques,
      false,
    ),
    reportField(
      "3.27",
      "Information about affected functional areas and business processes",
      "impact.affectedFunctionalAreas",
      impact.affectedFunctionalAreas,
      true,
    ),
    reportField(
      "3.28",
      "Affected infrastructure components supporting business processes",
      "impact.affectedInfrastructure",
      impact.affectedInfrastructure,
      true,
    ),
    reportField(
      "3.29",
      "Information about affected infrastructure components supporting business processes",
      "impact.affectedInfrastructureDescription",
      impact.affectedInfrastructureDescription,
      false,
    ),
    reportField(
      "3.30",
      "Impact on the financial interest of clients",
      "impact.clientFinancialImpact",
      impact.clientFinancialImpact,
      true,
    ),
    reportField(
      "3.31",
      "Reporting to other authorities (where applicable)",
      "impact.otherAuthorityReporting",
      impact.otherAuthorityReporting,
      false,
    ),
    reportField(
      "3.33",
      "Temporary actions/measures taken or planned to be taken to recover from the incident",
      "recovery.temporaryMeasures",
      incident.recovery.temporaryMeasures,
      true,
    ),
    reportField(
      "3.35",
      "Indicators of compromise (where applicable)",
      "impact.indicatorsOfCompromise",
      impact.indicatorsOfCompromise,
      true,
    ),
  ];
}

function finalReportFields(incident: IncidentCase): IncidentReportField[] {
  const root = incident.rootCause;
  const recovery = incident.recovery;
  const impact = incident.impact;
  const econ = impact.economicImpact;
  const recurring = impact.recurring;
  const prevention =
    incident.preventionActions.length === 0
      ? null
      : incident.preventionActions.map(
          (action) =>
            `${action.id}: ${action.description} (owner: ${action.owner}; status: ${action.status}${action.dueAt ? `; due: ${action.dueAt}` : ""}${action.completedAt ? `; completed: ${action.completedAt}` : ""})`,
        );
  return [
    reportField(
      "4.0",
      "Root cause determination status",
      "rootCause.status",
      root.status,
      true,
    ),
    reportField(
      "4.1",
      "High-level classification of root causes of the incident",
      "rootCause.category",
      root.category,
      true,
    ),
    reportField(
      "4.2",
      "Detailed classification of root causes of the incident",
      "rootCause.detail",
      root.detail,
      false,
    ),
    reportField(
      "4.5",
      "Information about the root causes of the incident",
      "rootCause.summary",
      root.summary,
      true,
    ),
    reportField(
      "4.6",
      "Incident resolution summary",
      "recovery.resolutionSummary",
      recovery.resolutionSummary,
      true,
    ),
    reportField(
      "4.7",
      "Date and time when the incident root cause was addressed",
      "recovery.rootCauseAddressedAt",
      recovery.rootCauseAddressedAt,
      true,
    ),
    reportField(
      "4.8",
      "Date and time when the incident was resolved",
      "recovery.resolvedAt",
      recovery.resolvedAt,
      true,
    ),
    reportField(
      "4.9",
      "Information if the permanent resolution date of the incident differs from the initially planned implementation date",
      "recovery.permanentResolutionDiffers",
      recovery.permanentResolutionDiffers,
      true,
    ),
    reportField(
      "4.11",
      "Information relevant for resolution authorities (where applicable)",
      "recovery.resolutionAuthorityInfo",
      recovery.resolutionAuthorityInfo,
      false,
    ),
    reportField(
      "4.12",
      "Materiality threshold for the classification criterion 'Economic impact'",
      "impact.economicImpact.thresholdMet",
      econ.thresholdMet,
      true,
    ),
    reportField(
      "4.13",
      "Amount of gross direct and indirect costs and losses",
      "impact.economicImpact.grossCosts",
      econ.grossCosts,
      true,
    ),
    reportField(
      "4.14",
      "Amount of financial recoveries",
      "impact.economicImpact.recoveries",
      econ.recoveries,
      true,
    ),
    reportField(
      "4.15",
      "Information on whether the non-major incidents have been recurring",
      "impact.recurring.isRecurring",
      recurring.isRecurring,
      true,
    ),
    reportField(
      "4.16",
      "Date and time of occurrence of recurring incidents",
      "impact.recurring.occurrenceDates",
      recurring.occurrenceDates,
      recurring.isRecurring === true,
    ),
    reportField(
      "prevention_actions",
      "Actions taken or planned to avoid repetition (prevention actions)",
      "preventionActions",
      prevention,
      true,
    ),
  ];
}

function isEmptyValue(value: IncidentReportField["value"]): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  return false;
}

/**
 * Derive the DORA report pack fields for one stage, annotating explicit
 * unknowns from the case. Unknowns match a field by ITS field id or case path.
 */
export function deriveDoraReportFields(
  incidentInput: unknown,
  stage: IncidentReportStage,
  contextInput?: unknown,
): IncidentReportField[] {
  const incident = parseIncidentCase(incidentInput);
  const stageValue = checkEnum(stage, INCIDENT_REPORT_STAGES, "stage");
  const context = parseDoraReportContext(contextInput);
  const general = generalReportFields(stageValue, context);
  const specific =
    stageValue === "initial"
      ? initialReportFields(incident)
      : stageValue === "intermediate"
        ? intermediateReportFields(incident, context)
        : finalReportFields(incident);
  return [...general, ...specific].map((entry) => {
    const unknown = incident.unknowns.find(
      (item) => item.field === entry.id || item.field === entry.path,
    );
    if (unknown) return { ...entry, unknownReason: unknown.reason };
    if (entry.id === "4.0" && entry.value !== "CONFIRMED") {
      return { ...entry, unknownReason: "root cause not confirmed" };
    }
    return entry;
  });
}

/** Required field ids that are missing or explicitly unknown. */
export function computeMissingReportFields(fields: readonly IncidentReportField[]): string[] {
  const missing: string[] = [];
  for (const field of fields) {
    if (!field.required) continue;
    if (isEmptyValue(field.value)) {
      missing.push(field.id);
      continue;
    }
    if (field.unknownReason !== undefined) {
      missing.push(field.id);
      continue;
    }
    if (field.id === "4.0" && field.value !== "CONFIRMED") {
      missing.push(field.id);
    }
  }
  return missing;
}

/**
 * Escape a dynamic value for report text/HTML: HTML-significant characters
 * and all C0/DEL control characters (including newlines) are escaped so a
 * case string cannot forge report lines or markup.
 */
export function escapeIncidentReportText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/[\u0000-\u001f\u007f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function formatFieldValue(field: IncidentReportField): string {
  if (field.value === null || field.value === undefined) {
    return field.unknownReason
      ? `[UNKNOWN: ${escapeIncidentReportText(field.unknownReason)}]`
      : "[MISSING]";
  }
  const rendered = Array.isArray(field.value) ? field.value.join(", ") : String(field.value);
  const escaped = escapeIncidentReportText(rendered);
  if (field.unknownReason) {
    return `${escaped} [UNKNOWN: ${escapeIncidentReportText(field.unknownReason)}]`;
  }
  if (field.id === "4.0" && field.value !== "CONFIRMED") {
    return `${escaped} [NOT CONFIRMED]`;
  }
  return escaped;
}

function stageLabel(stage: IncidentReportStage): string {
  return stage === "initial"
    ? "Initial notification"
    : stage === "intermediate"
      ? "Intermediate report"
      : "Final report";
}

function formatDeadlineLine(deadline: IncidentDeadline | null): string {
  if (deadline === null) return "not applicable / not computed";
  const due = deadline.dueAt ? escapeIncidentReportText(deadline.dueAt) : "unknown";
  const extended = deadline.extendedDueAt
    ? ` (extended: ${escapeIncidentReportText(deadline.extendedDueAt)})`
    : "";
  return `${escapeIncidentReportText(deadline.label)} — due ${due}${extended} (${deadline.status}; ${escapeIncidentReportText(deadline.citation)})`;
}

/** Render the escaped plain-text draft report. Every dynamic value is escaped. */
export function renderIncidentReportDraftText(pack: IncidentReportPack): string {
  const deadlineLine = formatDeadlineLine(pack.deadline);
  const lines = [
    "DRAFT — NOT FILED — legal_conformance: NOT_ASSESSED",
    `DORA major ICT incident report pack — ${stageLabel(pack.stage)}`,
    `Incident: ${escapeIncidentReportText(pack.incidentId)}`,
    `Stage: ${pack.stage}`,
    `Status: ${pack.status}`,
    `External filing: ${pack.externalFiling ? "true" : "false"} (no automatic filing; the accountable owner files manually through the competent authority's channel)`,
    `Generated at: ${escapeIncidentReportText(pack.generatedAt)}`,
    `Deadline: ${deadlineLine}`,
    `Complete: ${pack.complete ? "true" : "false"}`,
    `Missing required fields: ${pack.missingFields.length === 0 ? "(none)" : pack.missingFields.map(escapeIncidentReportText).join(", ")}`,
    "",
    "Fields:",
    ...pack.fields.map(
      (field) =>
        `  [${escapeIncidentReportText(field.id)}] ${escapeIncidentReportText(field.label)}: ${formatFieldValue(field)}`,
    ),
    "",
    "Unknowns:",
    ...(pack.unknowns.length === 0
      ? ["  (none)"]
      : pack.unknowns.map(
          (unknown) =>
            `  - ${escapeIncidentReportText(unknown.field)}: ${escapeIncidentReportText(unknown.reason)}${unknown.owner ? ` (owner: ${escapeIncidentReportText(unknown.owner)})` : ""}${unknown.dueAt ? ` (due: ${escapeIncidentReportText(unknown.dueAt)})` : ""}`,
        )),
    "",
    "Limitations:",
    "  - Draft content only; no external filing, no legal conformance or certification claim.",
    "  - Unknown fields are preserved and prevent complete=true until supplied.",
    "  - Field numbering follows Commission Implementing Regulation (EU) 2025/302 Annex I where applicable; this pack is not a claim of full ITS schema validation.",
  ];
  return `${lines.join("\n")}\n`;
}

/** Render the escaped HTML draft report. Every dynamic value is escaped. */
export function renderIncidentReportDraftHtml(pack: IncidentReportPack): string {
  const e = escapeIncidentReportText;
  const rows = pack.fields
    .map(
      (field) =>
        `<tr><td>${e(field.id)}</td><td>${e(field.label)}</td><td>${formatFieldValue(field)}</td><td>${field.required ? "required" : "optional"}</td></tr>`,
    )
    .join("\n");
  const unknowns =
    pack.unknowns.length === 0
      ? "<li>(none)</li>"
      : pack.unknowns
          .map(
            (unknown) =>
              `<li>${e(unknown.field)}: ${e(unknown.reason)}${unknown.owner ? ` (owner: ${e(unknown.owner)})` : ""}${unknown.dueAt ? ` (due: ${e(unknown.dueAt)})` : ""}</li>`,
          )
          .join("\n");
  const deadline = formatDeadlineLine(pack.deadline);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>DRAFT — DORA major ICT incident report pack — ${e(stageLabel(pack.stage))}</title>
</head>
<body>
<h1>DRAFT — DORA major ICT incident report pack — ${e(stageLabel(pack.stage))}</h1>
<p><strong>Status:</strong> ${e(pack.status)} — not filed. External filing: ${pack.externalFiling ? "true" : "false"}. Legal conformance: ${e(pack.legal_conformance)}.</p>
<p><strong>Incident:</strong> ${e(pack.incidentId)} · <strong>Stage:</strong> ${e(pack.stage)} · <strong>Generated at:</strong> ${e(pack.generatedAt)}</p>
<p><strong>Deadline:</strong> ${deadline}</p>
<p><strong>Complete:</strong> ${pack.complete ? "true" : "false"} · <strong>Missing required fields:</strong> ${pack.missingFields.length === 0 ? "(none)" : pack.missingFields.map(e).join(", ")}</p>
<table>
<thead><tr><th>Field</th><th>Label</th><th>Value</th><th>Requirement</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<h2>Unknowns</h2>
<ul>
${unknowns}
</ul>
<p>Draft content only; no external filing, no legal conformance or certification claim.</p>
</body>
</html>
`;
}

function parseReportField(value: unknown, locator: string): IncidentReportField {
  const obj = checkObject(value, locator);
  checkFields(obj, ["id", "label", "path", "value", "required"], ["unknownReason"], locator);
  const fieldValue = obj.value;
  const validValue =
    fieldValue === null ||
    typeof fieldValue === "string" ||
    typeof fieldValue === "number" ||
    typeof fieldValue === "boolean" ||
    (Array.isArray(fieldValue) && fieldValue.every((entry) => typeof entry === "string"));
  if (!validValue) {
    throw new ReleaseInputError(
      `${locator}.value must be a string, number, boolean, string array or null`,
    );
  }
  if (typeof fieldValue === "number" && !Number.isFinite(fieldValue)) {
    throw new ReleaseInputError(`${locator}.value must be a finite number`);
  }
  const field: IncidentReportField = {
    id: checkString(obj.id, `${locator}.id`),
    label: checkString(obj.label, `${locator}.label`),
    path: checkString(obj.path, `${locator}.path`),
    value: fieldValue as IncidentReportField["value"],
    required: checkBoolean(obj.required, `${locator}.required`),
  };
  if ("unknownReason" in obj && obj.unknownReason !== undefined) {
    field.unknownReason = checkString(obj.unknownReason, `${locator}.unknownReason`);
  }
  return field;
}

function parseDeadline(value: unknown, locator: string): IncidentDeadline {
  const obj = checkObject(value, locator);
  checkFields(
    obj,
    [
      "id",
      "regime",
      "stage",
      "label",
      "citation",
      "rule",
      "anchor",
      "anchorAt",
      "dueAt",
      "extendedDueAt",
      "warningAt",
      "submittedAt",
      "status",
      "remainingMs",
    ],
    ["note"],
    locator,
  );
  const deadline: IncidentDeadline = {
    id: checkString(obj.id, `${locator}.id`),
    regime: checkEnum(obj.regime, INCIDENT_REGIMES, `${locator}.regime`),
    stage: checkString(obj.stage, `${locator}.stage`),
    label: checkString(obj.label, `${locator}.label`),
    citation: checkString(obj.citation, `${locator}.citation`),
    rule: checkString(obj.rule, `${locator}.rule`),
    anchor: checkString(obj.anchor, `${locator}.anchor`),
    anchorAt: checkNullableTimestamp(obj.anchorAt, `${locator}.anchorAt`),
    dueAt: checkNullableTimestamp(obj.dueAt, `${locator}.dueAt`),
    extendedDueAt: checkNullableTimestamp(obj.extendedDueAt, `${locator}.extendedDueAt`),
    warningAt: checkNullableTimestamp(obj.warningAt, `${locator}.warningAt`),
    submittedAt: checkNullableTimestamp(obj.submittedAt, `${locator}.submittedAt`),
    status: checkEnum(obj.status, DEADLINE_STATUSES, `${locator}.status`),
    remainingMs:
      obj.remainingMs === null
        ? null
        : typeof obj.remainingMs === "number" && Number.isFinite(obj.remainingMs)
          ? obj.remainingMs
          : (() => {
              throw new ReleaseInputError(`${locator}.remainingMs must be a finite number or null`);
            })(),
  };
  if ("note" in obj && obj.note !== undefined) {
    deadline.note = checkString(obj.note, `${locator}.note`);
  }
  return deadline;
}

/** Validate and normalize an `evidence.incident-report-pack/1` draft pack. */
export function parseIncidentReportPack(data: unknown): IncidentReportPack {
  const obj = checkObject(data, "report pack");
  checkFields(
    obj,
    [
      "schema",
      "incidentId",
      "stage",
      "generatedAt",
      "status",
      "externalFiling",
      "legal_conformance",
      "reportContext",
      "doraExtension",
      "deadline",
      "fields",
      "unknowns",
      "missingFields",
      "complete",
      "draftText",
      "draftHtml",
      "signature",
    ],
    [],
    "report pack",
  );
  if (obj.schema !== INCIDENT_REPORT_PACK_SCHEMA) {
    throw new ReleaseInputError(`unsupported report pack schema: ${String(obj.schema)}`);
  }
  if (obj.status !== "DRAFT") {
    throw new ReleaseInputError("report pack status must be DRAFT");
  }
  if (obj.externalFiling !== false) {
    throw new ReleaseInputError("report pack externalFiling must be false");
  }
  if (obj.legal_conformance !== LEGAL_CONFORMANCE) {
    throw new ReleaseInputError(`report pack legal_conformance must be ${LEGAL_CONFORMANCE}`);
  }
  if (!Array.isArray(obj.fields)) {
    throw new ReleaseInputError("report pack.fields must be an array");
  }
  return {
    schema: INCIDENT_REPORT_PACK_SCHEMA,
    incidentId: checkString(obj.incidentId, "report pack.incidentId"),
    stage: checkEnum(obj.stage, INCIDENT_REPORT_STAGES, "report pack.stage"),
    generatedAt: checkTimestamp(obj.generatedAt, "report pack.generatedAt"),
    status: "DRAFT",
    externalFiling: false,
    legal_conformance: LEGAL_CONFORMANCE,
    reportContext: parseDoraReportContext(obj.reportContext, "report pack.reportContext"),
    doraExtension:
      obj.doraExtension === null
        ? null
        : parseDoraExtensionOptions(obj.doraExtension, "report pack.doraExtension"),
    deadline:
      obj.deadline === null ? null : parseDeadline(obj.deadline, "report pack.deadline"),
    fields: obj.fields.map((entry, index) =>
      parseReportField(entry, `report pack.fields[${index}]`),
    ),
    unknowns: normalizeUnknowns(obj.unknowns, "report pack.unknowns"),
    missingFields: checkStringArray(obj.missingFields, "report pack.missingFields"),
    complete: checkBoolean(obj.complete, "report pack.complete"),
    draftText: checkString(obj.draftText, "report pack.draftText"),
    draftHtml: checkString(obj.draftHtml, "report pack.draftHtml"),
    signature: checkSignature(obj.signature, "report pack.signature"),
  };
}

/** Build an unsigned DORA report pack draft for one stage. */
export function buildIncidentReportPack(
  incidentInput: unknown,
  options: IncidentReportPackOptions,
): IncidentReportPack {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new ReleaseInputError("report pack options must be an object");
  }
  const incident = parseIncidentCase(incidentInput);
  const stage = checkEnum(options.stage, INCIDENT_REPORT_STAGES, "stage");
  const context = parseDoraReportContext(options.reportContext);
  const nowMs = resolveVerificationNow(options.now);
  const generatedAt = checkTimestamp(
    options.generatedAt ?? formatInstant(nowMs),
    "generatedAt",
  );
  const doraExtension =
    options.doraExtension === undefined
      ? undefined
      : parseDoraExtensionOptions(options.doraExtension);
  const deadlines = computeIncidentDeadlines(incident, {
    now: options.now,
    doraExtension,
  });
  const deadline = deadlines.find((entry) => entry.regime === "DORA" && entry.stage === stage) ?? null;
  const fields = deriveDoraReportFields(incident, stage, context);
  const missingFields = computeMissingReportFields(fields);
  const base: IncidentReportPack = {
    schema: INCIDENT_REPORT_PACK_SCHEMA,
    incidentId: incident.incidentId,
    stage,
    generatedAt,
    status: "DRAFT",
    externalFiling: false,
    legal_conformance: LEGAL_CONFORMANCE,
    reportContext: context,
    doraExtension: doraExtension ?? null,
    deadline,
    fields,
    unknowns: structuredClone(incident.unknowns),
    missingFields,
    complete: missingFields.length === 0,
    draftText: "draft",
    draftHtml: "draft",
    signature: null,
  };
  const draftText = renderIncidentReportDraftText(base);
  const draftHtml = renderIncidentReportDraftHtml(base);
  return parseIncidentReportPack({ ...base, draftText, draftHtml });
}

/** `sha256:<hex>` over the canonical report pack without `signature`. */
export function incidentReportPackDigest(pack: IncidentReportPack | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = pack as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Sign the canonical report pack payload (everything except `signature`). */
export function signIncidentReportPack(
  pack: IncidentReportPack,
  privateKey: string | KeyObject,
  keyId: string,
): IncidentReportPack {
  const parsed = parseIncidentReportPack(pack);
  const { signature: _signature, ...payload } = parsed;
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...parsed, signature: { alg: "Ed25519", kid: keyId, value } };
}
