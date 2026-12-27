/**
 * Offline verifier for Trace-Safety G4 incident cases, append-only timelines
 * and DORA report pack drafts.
 *
 * `verified` and `complete` are separate:
 * - `verified` is true when every integrity check passes: the incident case
 *   signature under a trusted key valid at the verification time, the
 *   timeline hash chain and signatures, the signed `timelineHead` binding,
 *   classification consistency, trigger ordering, and (when supplied) the
 *   report pack signature, field derivation, unknown preservation, escaped
 *   draft rendering and deadline binding.
 * - `complete` is true only when `verified` is true and the report pack for
 *   the requested stage has no missing or explicitly unknown required fields.
 *
 * `legal_conformance` is always `NOT_ASSESSED`, `externalFiling` is always
 * `false`, and `trustedTime` is always `false`. Verification is offline and
 * makes no network calls.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "./canonical.js";
import {
  INCIDENT_REGIMES,
  INCIDENT_REPORT_STAGES,
  INCIDENT_VERIFICATION_SCHEMA,
  buildIncidentReportPack,
  classificationSummary,
  computeIncidentDeadlines,
  computeMissingReportFields,
  deriveDoraReportFields,
  escapeIncidentReportText,
  formatIncidentInstant,
  incidentTimelineEventDigest,
  parseDoraExtensionOptions,
  parseDoraReportContext,
  parseIncidentCase,
  parseIncidentReportPack,
  parseIncidentTimelineInput,
  renderIncidentReportDraftHtml,
  renderIncidentReportDraftText,
  timelineHeadFor,
  type DeadlineStatus,
  type DoraExtensionOptions,
  type IncidentCase,
  type IncidentDeadline,
  type IncidentRegime,
  type IncidentReportPack,
  type IncidentReportStage,
  type IncidentSeverity,
  type IncidentUnknown,
} from "./incident.js";
import {
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  checkEnum,
  parseReleaseTrustStore,
  releaseKeyValidityError,
  type ReleaseSignature,
  type ReleaseTrustKey,
  type ReleaseTrustStore,
} from "./release-dossier.js";
import {
  CheckCollector,
  decodeBase64UrlSignature,
  resolveVerificationNow,
  timestampMs,
  type EvidenceCheck,
} from "./verify-common.js";

export interface IncidentDeadlineWarning {
  id: string;
  regime: IncidentRegime;
  stage: string;
  status: DeadlineStatus;
  dueAt: string | null;
  remainingMs: number | null;
}

export interface IncidentReportPackSummary {
  stage: IncidentReportStage;
  status: "DRAFT";
  complete: boolean;
  missingFields: string[];
  unknowns: IncidentUnknown[];
  draftDigest: string;
  deadline: IncidentDeadline | null;
}

export interface IncidentVerificationReport {
  schema: typeof INCIDENT_VERIFICATION_SCHEMA;
  incidentId: string;
  verified: boolean;
  complete: boolean;
  stage: IncidentReportStage;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  externalFiling: false;
  trustedTime: false;
  checkedAt: string;
  classification: {
    status: "PENDING" | "CLASSIFIED";
    severity: IncidentSeverity;
    regimes: IncidentRegime[];
  };
  deadlines: IncidentDeadline[];
  deadlineWarnings: IncidentDeadlineWarning[];
  reportPack: IncidentReportPackSummary;
  checks: EvidenceCheck[];
  errors: string[];
  warnings: string[];
  limitations: string[];
}

export interface IncidentVerifyOptions {
  /** Verification clock (RFC 3339 string or Date); defaults to the system clock. */
  now?: string | Date;
  /** Report stage to evaluate; defaults to the supplied pack stage or `final`. */
  stage?: IncidentReportStage;
  /** Customer-supplied DORA report context used when deriving a pack. */
  reportContext?: unknown;
  /** Optional signed `evidence.incident-report-pack/1` to verify against the case. */
  reportPack?: unknown;
  /** Optional DORA RTS 2025/301 Art. 5(4)–(6) weekend/bank-holiday extension. */
  doraExtension?: DoraExtensionOptions;
  /** Maximum allowed future skew for record timestamps in milliseconds (default 120000). */
  maxFutureSkewMs?: number;
  /** Optional historical key-validity resolver (signing time instead of verification time). */
  keyValidityAt?: (key: ReleaseTrustKey, signedAt: string) => string | null;
}

const LIMITATIONS = [
  "Offline verification checks incident case, timeline and report pack integrity and completeness only; it does not establish legal conformance, certification, factual truth, or that a notification was filed.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time.",
  "Deadlines are computed from the times and classification recorded in the case; a missing awareness, classification, remedy or submission time leaves the clock unknown or awaiting trigger.",
  "No external filing is performed or claimed: externalFiling is always false and report packs are always DRAFT.",
  "A valid signature proves integrity and key possession, not that the signer was authorized for the role or that the classification is legally correct.",
] as const;

function verifyEd25519(
  signature: ReleaseSignature,
  payload: unknown,
  publicKeyPem: string,
): boolean {
  const signatureBytes = decodeBase64UrlSignature(signature.value);
  if (signatureBytes === null) return false;
  try {
    return cryptoVerify(
      null,
      Buffer.from(canonicalizeJcs(payload), "utf8"),
      createPublicKey(publicKeyPem),
      signatureBytes,
    );
  } catch {
    return false;
  }
}

function deadlineBinding(deadline: IncidentDeadline | null): Record<string, unknown> | null {
  if (deadline === null) return null;
  return {
    id: deadline.id,
    regime: deadline.regime,
    stage: deadline.stage,
    label: deadline.label,
    citation: deadline.citation,
    rule: deadline.rule,
    anchor: deadline.anchor,
    anchorAt: deadline.anchorAt,
    dueAt: deadline.dueAt,
    extendedDueAt: deadline.extendedDueAt,
    submittedAt: deadline.submittedAt,
  };
}

/**
 * Verify an incident case, its append-only timeline and (optionally) a signed
 * DORA report pack draft offline. Throws `ReleaseInputError` for malformed
 * input (CLI exit 2); verification and completeness failures are reported in
 * the returned report (CLI exit 1).
 */
export function verifyIncidentCase(
  caseInput: unknown,
  timelineInput: unknown,
  trustStoreInput: unknown,
  options: IncidentVerifyOptions = {},
): IncidentVerificationReport {
  const incident: IncidentCase = parseIncidentCase(caseInput);
  const events = parseIncidentTimelineInput(timelineInput);
  const trustStore: ReleaseTrustStore = parseReleaseTrustStore(trustStoreInput);
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new ReleaseInputError("verification options must be an object");
  }
  const requestedStage =
    options.stage === undefined
      ? undefined
      : checkEnum(options.stage, INCIDENT_REPORT_STAGES, "stage");
  if (
    options.maxFutureSkewMs !== undefined &&
    (typeof options.maxFutureSkewMs !== "number" ||
      !Number.isFinite(options.maxFutureSkewMs) ||
      options.maxFutureSkewMs < 0)
  ) {
    throw new ReleaseInputError("maxFutureSkewMs must be a non-negative number");
  }
  if (options.keyValidityAt !== undefined && typeof options.keyValidityAt !== "function") {
    throw new ReleaseInputError("keyValidityAt must be a function");
  }
  const nowMs = resolveVerificationNow(options.now);
  const nowMicros = nowMs * 1000;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  const checks = new CheckCollector();

  let suppliedPack: IncidentReportPack | null = null;
  if (options.reportPack !== undefined) {
    suppliedPack = parseIncidentReportPack(options.reportPack);
  }
  const suppliedExtension =
    options.doraExtension === undefined
      ? undefined
      : parseDoraExtensionOptions(options.doraExtension);
  const recordedExtension: DoraExtensionOptions | undefined =
    suppliedPack?.doraExtension ?? undefined;
  const effectiveExtension = suppliedPack ? recordedExtension : suppliedExtension;

  // --- time ---------------------------------------------------------------
  checks.warn(
    "time.trusted",
    "verification time is caller-supplied or the local system clock; not independently trusted time",
  );
  if (timestampMs(incident.createdAt) > nowMs + maxFutureSkewMs) {
    checks.fail("time.skew", "incident createdAt is in the future of the verification clock");
  } else {
    checks.pass("time.skew", "incident createdAt is not in the future of the verification clock");
  }
  const recordTimes: Array<{ label: string; value: string }> = [];
  if (incident.trigger.occurredAt) {
    recordTimes.push({ label: "trigger.occurredAt", value: incident.trigger.occurredAt });
  }
  recordTimes.push({ label: "trigger.detectedAt", value: incident.trigger.detectedAt });
  if (incident.trigger.awarenessAt) {
    recordTimes.push({ label: "trigger.awarenessAt", value: incident.trigger.awarenessAt });
  }
  incident.classification.history.forEach((decision, index) => {
    recordTimes.push({
      label: `classification.history[${index}].classifiedAt`,
      value: decision.classifiedAt,
    });
  });
  for (const key of ["recoveredAt", "resolvedAt", "rootCauseAddressedAt", "remedyAvailableAt"] as const) {
    const value = incident.recovery[key];
    if (value) recordTimes.push({ label: `recovery.${key}`, value });
  }
  if (incident.rootCause.determinedAt) {
    recordTimes.push({ label: "rootCause.determinedAt", value: incident.rootCause.determinedAt });
  }
  incident.notifications.forEach((record, index) => {
    if (record.submittedAt) {
      recordTimes.push({ label: `notifications[${index}].submittedAt`, value: record.submittedAt });
    }
  });
  incident.preventionActions.forEach((action, index) => {
    if (action.completedAt) {
      recordTimes.push({
        label: `preventionActions[${index}].completedAt`,
        value: action.completedAt,
      });
    }
  });
  events.forEach((event, index) => {
    recordTimes.push({ label: `timeline[${index}].at`, value: event.at });
    recordTimes.push({ label: `timeline[${index}].recordedAt`, value: event.recordedAt });
  });
  if (suppliedPack) {
    recordTimes.push({ label: "reportPack.generatedAt", value: suppliedPack.generatedAt });
  }
  const futureRecords = recordTimes.filter(
    ({ value }) => timestampMs(value) > nowMs + maxFutureSkewMs,
  );
  if (futureRecords.length > 0) {
    checks.fail(
      "time.records",
      `future-dated record timestamp(s): ${futureRecords.map((record) => record.label).join(", ")}`,
    );
  } else {
    checks.pass("time.records", "record timestamps are not in the future of the verification clock");
  }

  // --- trigger ordering ---------------------------------------------------
  const orderErrors: string[] = [];
  if (
    incident.trigger.occurredAt &&
    timestampMs(incident.trigger.occurredAt) > timestampMs(incident.trigger.detectedAt)
  ) {
    orderErrors.push("occurredAt is after detectedAt");
  }
  if (
    incident.trigger.awarenessAt &&
    timestampMs(incident.trigger.awarenessAt) < timestampMs(incident.trigger.detectedAt)
  ) {
    orderErrors.push("awarenessAt is before detectedAt");
  }
  if (
    incident.trigger.occurredAt &&
    incident.trigger.awarenessAt &&
    timestampMs(incident.trigger.occurredAt) > timestampMs(incident.trigger.awarenessAt)
  ) {
    orderErrors.push("occurredAt is after awarenessAt");
  }
  if (orderErrors.length > 0) {
    checks.fail("trigger.order", orderErrors.join("; "));
  } else {
    checks.pass("trigger.order", "trigger timestamps are ordered occurredAt <= detectedAt <= awarenessAt");
  }

  // --- signatures ---------------------------------------------------------
  const keyErrors: string[] = [];
  const keyValidity = (key: ReleaseTrustKey, signedAt: string): string | null =>
    options.keyValidityAt
      ? options.keyValidityAt(key, signedAt)
      : releaseKeyValidityError(key, nowMicros);
  const verifySigned = (
    signature: ReleaseSignature | null,
    payload: unknown,
    signedAt: string,
    checkId: string,
  ): boolean => {
    if (signature === null) {
      checks.fail(checkId, "unsigned");
      return false;
    }
    const key = trustStore.keys.find((entry) => entry.keyId === signature.kid);
    if (!key) {
      keyErrors.push(`unknown key: ${signature.kid}`);
      checks.fail(checkId, `cannot verify signature: unknown key ${signature.kid}`);
      return false;
    }
    const keyError = keyValidity(key, signedAt);
    if (keyError) keyErrors.push(`${keyError}: ${key.keyId}`);
    const ok = verifyEd25519(signature, payload, key.publicKeyPem);
    checks.add(
      checkId,
      "integrity",
      ok,
      ok
        ? `Ed25519 signature verified with key ${key.keyId}`
        : "signature verification failed",
    );
    return ok;
  };

  const { signature: _caseSignature, ...casePayload } = incident;
  verifySigned(incident.signature, casePayload, incident.createdAt, "signature.case");

  const timelineSignatureErrors: string[] = [];
  events.forEach((event, index) => {
    if (event.signature === null) {
      timelineSignatureErrors.push(`timeline[${index}]: unsigned`);
      return;
    }
    const key = trustStore.keys.find((entry) => entry.keyId === event.signature!.kid);
    if (!key) {
      keyErrors.push(`unknown key: ${event.signature.kid}`);
      timelineSignatureErrors.push(`timeline[${index}]: unknown key ${event.signature.kid}`);
      return;
    }
    const keyError = keyValidity(key, event.recordedAt);
    if (keyError) keyErrors.push(`${keyError}: ${key.keyId}`);
    const { signature: _eventSignature, ...eventPayload } = event;
    if (!verifyEd25519(event.signature, eventPayload, key.publicKeyPem)) {
      timelineSignatureErrors.push(`timeline[${index}]: signature verification failed`);
    }
  });
  if (events.length === 0) {
    checks.pass("signature.timeline", "no timeline events to verify");
  } else {
    checks.add(
      "signature.timeline",
      "integrity",
      timelineSignatureErrors.length === 0,
      timelineSignatureErrors.length === 0
        ? `${events.length} timeline event signature(s) verified`
        : timelineSignatureErrors.join("; "),
    );
  }

  if (suppliedPack) {
    const { signature: _packSignature, ...packPayload } = suppliedPack;
    verifySigned(suppliedPack.signature, packPayload, suppliedPack.generatedAt, "signature.report");
  }

  if (keyErrors.length > 0) {
    checks.fail("trust.key", [...new Set(keyErrors)].join("; "));
  } else {
    checks.pass("trust.key", "no untrusted or invalid signing keys");
  }

  // --- classification consistency ----------------------------------------
  const summary = classificationSummary(incident.classification);
  const classificationErrors: string[] = [];
  if (incident.classification.status !== summary.status) {
    classificationErrors.push(
      `status ${incident.classification.status} != ${summary.status}`,
    );
  }
  if (incident.classification.severity !== summary.severity) {
    classificationErrors.push(
      `severity ${incident.classification.severity} != ${summary.severity}`,
    );
  }
  checks.add(
    "classification.consistency",
    "integrity",
    classificationErrors.length === 0,
    classificationErrors.length === 0
      ? `classification ${summary.status} ${summary.severity}`
      : classificationErrors.join("; "),
  );
  const historyErrors: string[] = [];
  for (const regime of INCIDENT_REGIMES) {
    const current = incident.classification.regimes[regime];
    if (!current) continue;
    const last = [...incident.classification.history]
      .reverse()
      .find((entry) => entry.regime === regime);
    if (!last) {
      historyErrors.push(`${regime}: no history entry`);
    } else if (canonicalizeJcs(last) !== canonicalizeJcs(current)) {
      historyErrors.push(`${regime}: latest history entry differs from regimes.${regime}`);
    }
  }
  incident.classification.history.forEach((decision, index) => {
    if (
      incident.trigger.awarenessAt &&
      timestampMs(decision.classifiedAt) < timestampMs(incident.trigger.awarenessAt)
    ) {
      historyErrors.push(`history[${index}] (${decision.regime}): classifiedAt is before awarenessAt`);
    }
  });
  checks.add(
    "classification.history",
    "integrity",
    historyErrors.length === 0,
    historyErrors.length === 0
      ? `${incident.classification.history.length} classification decision(s) consistent with current regimes`
      : historyErrors.join("; "),
  );
  if (incident.classification.status === "PENDING") {
    checks.warn("classification.pending", "incident has no classification decision; no deadlines computed");
  }

  // --- timeline integrity -------------------------------------------------
  const evidenceIds = new Set(incident.evidenceRefs.map((ref) => ref.id));
  const timelineErrors: Record<string, string[]> = {
    incident: [],
    sequence: [],
    link: [],
    hash: [],
    recorded_order: [],
    evidence_refs: [],
    head: [],
  };
  events.forEach((event, index) => {
    if (event.incidentId !== incident.incidentId) {
      timelineErrors.incident!.push(
        `timeline[${index}]: incidentId ${event.incidentId} != ${incident.incidentId}`,
      );
    }
    if (event.seq !== index) {
      timelineErrors.sequence!.push(`timeline[${index}]: seq ${event.seq} != ${index}`);
    }
    const expectedPrevious = index === 0 ? null : events[index - 1]!.eventHash;
    if (event.previousEventHash !== expectedPrevious) {
      timelineErrors.link!.push(`timeline[${index}]: previousEventHash mismatch`);
    }
    if (incidentTimelineEventDigest(event) !== event.eventHash) {
      timelineErrors.hash!.push(`timeline[${index}]: eventHash mismatch`);
    }
    if (timestampMs(event.recordedAt) < timestampMs(event.at)) {
      timelineErrors.recorded_order!.push(`timeline[${index}]: recordedAt is before at`);
    }
    for (const ref of event.evidenceRefs) {
      if (!evidenceIds.has(ref)) {
        timelineErrors.evidence_refs!.push(`timeline[${index}]: unknown evidence ref ${ref}`);
      }
    }
    if (event.actor.keyId && event.signature && event.actor.keyId !== event.signature.kid) {
      checks.warn(
        "timeline.actor_keys",
        `timeline[${index}]: actor.keyId ${event.actor.keyId} differs from signature.kid ${event.signature.kid}`,
      );
    }
  });
  const head = timelineHeadFor(events);
  if (head.count !== incident.timelineHead.count) {
    timelineErrors.head!.push(`count ${head.count} != ${incident.timelineHead.count}`);
  }
  if (head.headDigest !== incident.timelineHead.headDigest) {
    timelineErrors.head!.push("headDigest mismatch");
  }
  if (head.chainDigest !== incident.timelineHead.chainDigest) {
    timelineErrors.head!.push("chainDigest mismatch");
  }
  const timelineCheck = (key: string, id: string, passDetail: string): void => {
    const errors = timelineErrors[key]!;
    checks.add(id, "integrity", errors.length === 0, errors.length === 0 ? passDetail : errors.join("; "));
  };
  timelineCheck("incident", "timeline.incident", `${events.length} event(s) bound to incident ${incident.incidentId}`);
  timelineCheck("sequence", "timeline.sequence", "timeline sequence is contiguous from 0");
  timelineCheck("link", "timeline.link", "previousEventHash chain links every event");
  timelineCheck("hash", "timeline.hash", "eventHash matches the canonical event payload");
  timelineCheck("recorded_order", "timeline.recorded_order", "recordedAt is at or after at for every event");
  timelineCheck("evidence_refs", "timeline.evidence_refs", "timeline evidence refs resolve to case evidenceRefs");
  timelineCheck("head", "timeline.head", `timelineHead matches ${events.length} event(s) (count, headDigest, chainDigest)`);
  if (events.length === 0) {
    checks.warn("timeline.empty", "incident timeline has no events");
  }

  // --- evidence refs ------------------------------------------------------
  if (incident.evidenceRefs.length === 0) {
    checks.warn("evidence.empty", "incident case has no evidence refs");
  } else {
    checks.pass("evidence.refs", `${incident.evidenceRefs.length} evidence ref(s) declared`);
  }
  const rootRefErrors = incident.rootCause.evidenceRefs.filter((ref) => !evidenceIds.has(ref));
  if (rootRefErrors.length > 0) {
    checks.fail("root_cause.evidence_refs", `unknown evidence ref(s): ${rootRefErrors.join(", ")}`);
  } else {
    checks.pass("root_cause.evidence_refs", "root cause evidence refs resolve to case evidenceRefs");
  }

  // --- notifications ------------------------------------------------------
  const notificationErrors: string[] = [];
  const awareness = incident.trigger.awarenessAt;
  const submittedByStage = new Map<string, string[]>();
  for (const record of incident.notifications) {
    if (record.submittedAt === null) continue;
    const key = `${record.regime}:${record.stage}`;
    const list = submittedByStage.get(key) ?? [];
    list.push(record.submittedAt);
    submittedByStage.set(key, list);
    if (awareness && timestampMs(record.submittedAt) < timestampMs(awareness)) {
      notificationErrors.push(
        `${record.id} (${record.regime}:${record.stage}): submittedAt is before awarenessAt`,
      );
    }
  }
  const earliestSubmission = (regime: IncidentRegime, stage: string): string | null => {
    const list = submittedByStage.get(`${regime}:${stage}`);
    if (!list || list.length === 0) return null;
    return list.reduce((min, value) => (timestampMs(value) < timestampMs(min) ? value : min));
  };
  const latestSubmission = (regime: IncidentRegime, stages: readonly string[]): string | null => {
    let latest: string | null = null;
    for (const stage of stages) {
      const list = submittedByStage.get(`${regime}:${stage}`);
      if (!list) continue;
      for (const value of list) {
        if (latest === null || timestampMs(value) > timestampMs(latest)) latest = value;
      }
    }
    return latest;
  };
  const doraInitial = earliestSubmission("DORA", "initial");
  const doraIntermediate = earliestSubmission("DORA", "intermediate");
  const doraUpdated = earliestSubmission("DORA", "updated_intermediate");
  const doraFinal = earliestSubmission("DORA", "final");
  if (doraInitial && doraIntermediate && timestampMs(doraIntermediate) < timestampMs(doraInitial)) {
    notificationErrors.push("DORA intermediate submittedAt is before the initial notification");
  }
  if (doraInitial && doraUpdated && timestampMs(doraUpdated) < timestampMs(doraInitial)) {
    notificationErrors.push("DORA updated_intermediate submittedAt is before the initial notification");
  }
  const doraFinalAnchor = latestSubmission("DORA", ["intermediate", "updated_intermediate"]);
  if (doraFinal && doraFinalAnchor && timestampMs(doraFinal) < timestampMs(doraFinalAnchor)) {
    notificationErrors.push("DORA final submittedAt is before the latest intermediate report");
  }
  const nis2Notification = earliestSubmission("NIS2_BSIG", "notification_72h");
  const nis2Final = earliestSubmission("NIS2_BSIG", "final");
  if (nis2Notification && nis2Final && timestampMs(nis2Final) < timestampMs(nis2Notification)) {
    notificationErrors.push("NIS2_BSIG final submittedAt is before the 72h incident notification");
  }
  const craNotification = earliestSubmission("CRA", "notification_72h");
  const craFinal = earliestSubmission("CRA", "final");
  if (
    incident.classification.regimes.CRA?.track === "INCIDENT" &&
    craNotification &&
    craFinal &&
    timestampMs(craFinal) < timestampMs(craNotification)
  ) {
    notificationErrors.push("CRA final submittedAt is before the 72h incident notification");
  }
  if (notificationErrors.length > 0) {
    checks.fail("notifications.order", notificationErrors.join("; "));
  } else {
    checks.pass(
      "notifications.order",
      "notification submission times are ordered against awareness and prior stages",
    );
  }

  // --- deadlines ----------------------------------------------------------
  const deadlines = computeIncidentDeadlines(incident, {
    now: new Date(nowMs),
    doraExtension: effectiveExtension,
  });
  const deadlineWarnings: IncidentDeadlineWarning[] = deadlines
    .filter((deadline) => deadline.status === "DUE" || deadline.status === "OVERDUE" || deadline.status === "LATE")
    .map((deadline) => ({
      id: deadline.id,
      regime: deadline.regime,
      stage: deadline.stage,
      status: deadline.status,
      dueAt: deadline.dueAt,
      remainingMs: deadline.remainingMs,
    }));
  checks.pass(
    "deadlines.computed",
    `${deadlines.length} deadline(s) computed; ${deadlineWarnings.length} warning(s)`,
  );

  // --- report pack --------------------------------------------------------
  let pack: IncidentReportPack;
  if (suppliedPack) {
    pack = suppliedPack;
    if (requestedStage !== undefined && suppliedPack.stage !== requestedStage) {
      checks.fail(
        "report.stage",
        `report pack stage ${suppliedPack.stage} != requested stage ${requestedStage}`,
      );
    } else {
      checks.pass("report.stage", `report pack stage ${suppliedPack.stage}`);
    }
    checks.add(
      "report.incident",
      "integrity",
      suppliedPack.incidentId === incident.incidentId,
      suppliedPack.incidentId === incident.incidentId
        ? "report pack incidentId matches the incident case"
        : `report pack incidentId ${suppliedPack.incidentId} != ${incident.incidentId}`,
    );
    checks.pass("report.draft_state", `report pack status ${suppliedPack.status} (externalFiling false)`);
    checks.pass("report.legal_conformance", `legal_conformance ${suppliedPack.legal_conformance}`);
    if (options.reportContext !== undefined) {
      const suppliedContext = parseDoraReportContext(options.reportContext);
      const contextMatch =
        canonicalizeJcs(suppliedContext) === canonicalizeJcs(suppliedPack.reportContext);
      checks.add(
        "report.context",
        "integrity",
        contextMatch,
        contextMatch
          ? "supplied report context matches the signed report pack"
          : "supplied report context differs from the signed report pack",
      );
    } else {
      checks.pass("report.context", "report pack reportContext used");
    }
    if (suppliedExtension !== undefined) {
      const extensionMatch =
        canonicalizeJcs(suppliedExtension) === canonicalizeJcs(recordedExtension ?? null);
      checks.add(
        "report.dora_extension",
        "integrity",
        extensionMatch,
        extensionMatch
          ? "supplied DORA extension options match the signed report pack"
          : "supplied DORA extension options differ from the signed report pack",
      );
    } else {
      checks.pass(
        "report.dora_extension",
        recordedExtension
          ? "report pack records DORA extension inputs; using them for deadline verification"
          : "report pack records no DORA extension",
      );
    }
    const expectedFields = deriveDoraReportFields(
      incident,
      suppliedPack.stage,
      suppliedPack.reportContext,
    );
    const fieldsMatch = canonicalizeJcs(suppliedPack.fields) === canonicalizeJcs(expectedFields);
    checks.add(
      "report.fields",
      "integrity",
      fieldsMatch,
      fieldsMatch
        ? "report pack fields match the incident case and report context"
        : "report pack fields differ from the incident case and report context",
    );
    const unknownsMatch =
      canonicalizeJcs(suppliedPack.unknowns) === canonicalizeJcs(incident.unknowns);
    checks.add(
      "report.unknowns",
      "integrity",
      unknownsMatch,
      unknownsMatch
        ? `${suppliedPack.unknowns.length} unknown(s) preserved from the incident case`
        : "report pack unknowns differ from the incident case unknowns",
    );
    const expectedMissing = computeMissingReportFields(suppliedPack.fields);
    const expectedComplete = expectedMissing.length === 0;
    const completenessMatch =
      canonicalizeJcs(suppliedPack.missingFields) === canonicalizeJcs(expectedMissing) &&
      suppliedPack.complete === expectedComplete;
    checks.add(
      "report.completeness",
      "integrity",
      completenessMatch,
      completenessMatch
        ? `missingFields and complete are consistent (${expectedMissing.length} missing)`
        : `missingFields/complete inconsistent with fields (expected missing ${expectedMissing.join(", ") || "(none)"}, complete ${expectedComplete})`,
    );
    const draftTextMatch = suppliedPack.draftText === renderIncidentReportDraftText(suppliedPack);
    checks.add(
      "report.draft_text",
      "integrity",
      draftTextMatch,
      draftTextMatch
        ? "escaped draft text matches the report pack fields"
        : "draft text does not match the escaped rendering of the report pack",
    );
    const draftHtmlMatch = suppliedPack.draftHtml === renderIncidentReportDraftHtml(suppliedPack);
    checks.add(
      "report.draft_html",
      "integrity",
      draftHtmlMatch,
      draftHtmlMatch
        ? "escaped draft HTML matches the report pack fields"
        : "draft HTML does not match the escaped rendering of the report pack",
    );
    const computedDoraDeadline =
      deadlines.find((deadline) => deadline.regime === "DORA" && deadline.stage === suppliedPack.stage) ??
      null;
    const deadlineMatch =
      canonicalizeJcs(deadlineBinding(suppliedPack.deadline)) ===
      canonicalizeJcs(deadlineBinding(computedDoraDeadline));
    checks.add(
      "report.deadline",
      "integrity",
      deadlineMatch,
      deadlineMatch
        ? "report pack deadline matches the computed DORA deadline"
        : "report pack deadline differs from the computed DORA deadline",
    );
  } else {
    const stage = requestedStage ?? "final";
    pack = buildIncidentReportPack(incident, {
      stage,
      reportContext: options.reportContext,
      generatedAt: formatIncidentInstant(nowMs),
      now: new Date(nowMs),
      doraExtension: options.doraExtension,
    });
    checks.pass(
      "report.derived",
      `derived ${stage} report pack draft (${pack.complete ? "complete" : `missing ${pack.missingFields.length} required field(s)`})`,
    );
  }

  const verified = checks.items.every((check) => check.result !== "FAIL");
  const complete = verified && pack.complete;
  const errors = checks.items
    .filter((check) => check.result === "FAIL")
    .map((check) => `${check.id}: ${check.detail}`);
  const warnings = [
    ...checks.items
      .filter((check) => check.result === "WARN")
      .map((check) => `${check.id}: ${check.detail}`),
    ...deadlineWarnings.map(
      (warning) =>
        `deadline.${warning.status.toLowerCase()}: ${warning.id} due ${warning.dueAt ?? "unknown"}`,
    ),
  ];

  return {
    schema: INCIDENT_VERIFICATION_SCHEMA,
    incidentId: incident.incidentId,
    verified,
    complete,
    stage: pack.stage,
    legal_conformance: LEGAL_CONFORMANCE,
    externalFiling: false,
    trustedTime: false,
    checkedAt: formatIncidentInstant(nowMs),
    classification: {
      status: incident.classification.status,
      severity: incident.classification.severity,
      regimes: INCIDENT_REGIMES.filter(
        (regime) => incident.classification.regimes[regime] !== undefined,
      ),
    },
    deadlines,
    deadlineWarnings,
    reportPack: {
      stage: pack.stage,
      status: "DRAFT",
      complete: pack.complete,
      missingFields: pack.missingFields,
      unknowns: pack.unknowns,
      draftDigest: `sha256:${sha256Hex(pack.draftText)}`,
      deadline: pack.deadline,
    },
    checks: checks.items,
    errors,
    warnings,
    limitations: [...LIMITATIONS],
  };
}

/** Render computed deadlines as escaped text. */
export function renderIncidentDeadlinesText(deadlines: readonly IncidentDeadline[]): string {
  const e = escapeIncidentReportText;
  const lines = ["Incident deadlines"];
  if (deadlines.length === 0) lines.push("  (none)");
  for (const deadline of deadlines) {
    lines.push(
      `  [${deadline.status}] ${e(deadline.id)} — ${e(deadline.label)} — due ${deadline.dueAt ? e(deadline.dueAt) : "unknown"}${deadline.extendedDueAt ? ` (extended: ${e(deadline.extendedDueAt)})` : ""} — ${e(deadline.citation)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Render the incident verification report as escaped text. JSON is authoritative. */
export function renderIncidentVerificationText(report: IncidentVerificationReport): string {
  const e = escapeIncidentReportText;
  const lines = [
    "Incident verification",
    `Incident: ${e(report.incidentId)}`,
    `Verified: ${report.verified ? "true" : "false"}`,
    `Complete: ${report.complete ? "true" : "false"}`,
    `Stage: ${report.stage}`,
    `Classification: ${report.classification.status} ${report.classification.severity} (regimes: ${report.classification.regimes.length === 0 ? "(none)" : report.classification.regimes.join(", ")})`,
    `Legal conformance: ${report.legal_conformance}`,
    `External filing: ${report.externalFiling ? "true" : "false"}`,
    `Trusted time: ${report.trustedTime ? "true" : "false"}`,
    `Checked at: ${e(report.checkedAt)}`,
    "",
    "Deadlines:",
    ...(report.deadlines.length === 0
      ? ["  (none)"]
      : report.deadlines.map(
          (deadline) =>
            `  [${deadline.status}] ${e(deadline.id)} — ${e(deadline.label)} — due ${deadline.dueAt ? e(deadline.dueAt) : "unknown"}${deadline.extendedDueAt ? ` (extended: ${e(deadline.extendedDueAt)})` : ""} — ${e(deadline.citation)}`,
        )),
    "",
    "Deadline warnings:",
    ...(report.deadlineWarnings.length === 0
      ? ["  (none)"]
      : report.deadlineWarnings.map(
          (warning) =>
            `  - ${e(warning.id)}: ${warning.status} (due ${warning.dueAt ? e(warning.dueAt) : "unknown"})`,
        )),
    "",
    `Report pack: stage ${report.reportPack.stage}, status ${report.reportPack.status}, complete ${report.reportPack.complete ? "true" : "false"}, missing: ${report.reportPack.missingFields.length === 0 ? "(none)" : report.reportPack.missingFields.map(e).join(", ")}`,
    `Draft digest: ${e(report.reportPack.draftDigest)}`,
    "",
    "Checks:",
    ...report.checks.map(
      (check) =>
        `  [${check.result}] ${e(check.id)} (${check.category}): ${e(check.detail)}`,
    ),
    "",
    "Limitations:",
    ...report.limitations.map((limitation) => `  - ${e(limitation)}`),
  ];
  return `${lines.join("\n")}\n`;
}
