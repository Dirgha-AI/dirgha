/**
 * dirgha.approval-record/v1 — the cross-product approval record contract.
 *
 * The JSON schema in approval-record.schema.json is the canonical shape of an
 * ApprovalRecord (model.ts) plus its m-of-n quorum spec. This module is the
 * dependency-free validator other repositories (and the tests) use; keep it in
 * lock-step with the schema.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  APPROVAL_KINDS,
  APPROVAL_MAX_TTL_SECONDS,
  APPROVAL_RISK_LEVELS,
  APPROVAL_STATUSES,
  APPROVAL_REQUESTER_KINDS,
  validateQuorumConfig,
  type ApprovalRecord,
} from "./model.js";

export const APPROVAL_RECORD_SCHEMA_ID = "dirgha.approval-record/v1" as const;
export const APPROVAL_RECORD_SCHEMA_FILE = "src/approvals/approval-record.schema.json" as const;

const REQUIRED_FIELDS = [
  "schema",
  "id",
  "workspaceId",
  "kind",
  "requester",
  "action",
  "resource",
  "riskLevel",
  "stepUp",
  "ttlSeconds",
  "createdAt",
  "expiresAt",
  "status",
  "decision",
  "cancelled",
  "auditRef",
  "receiptRef",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function isIsoDateTime(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value);
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): boolean {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

/** Violations of dirgha.approval-record/v1; an empty array means valid. */
export function approvalRecordViolations(value: unknown): string[] {
  if (!isRecord(value)) return ["record must be an object"];
  const violations: string[] = [];
  for (const field of REQUIRED_FIELDS) {
    if (!(field in value)) violations.push(`${field} is required`);
  }
  if ("schema" in value && value.schema !== "dirgha.approval/v1") violations.push("schema must be dirgha.approval/v1");
  for (const field of ["id", "workspaceId"] as const) {
    if (field in value && !isNonEmptyString(value[field])) violations.push(`${field} must be a non-empty string`);
  }
  if ("kind" in value && !isOneOf(APPROVAL_KINDS, value.kind)) violations.push("kind is not a known approval kind");
  if ("riskLevel" in value && !isOneOf(APPROVAL_RISK_LEVELS, value.riskLevel)) violations.push("riskLevel is invalid");
  if ("status" in value && !isOneOf(APPROVAL_STATUSES, value.status)) violations.push("status is invalid");
  if ("requester" in value) {
    const requester = value.requester;
    if (!isRecord(requester) || !isNonEmptyString(requester.id) || !isOneOf(APPROVAL_REQUESTER_KINDS, requester.kind)) {
      violations.push("requester must be {id, kind}");
    } else if ("label" in requester && typeof requester.label !== "string") {
      violations.push("requester.label must be a string");
    }
  }
  if ("action" in value) {
    const action = value.action;
    if (
      !isRecord(action) ||
      !isNonEmptyString(action.tool) ||
      !isNonEmptyString(action.action) ||
      typeof action.target !== "string" ||
      !isNonEmptyString(action.inputDigest)
    ) {
      violations.push("action must be {tool, action, target, inputDigest}");
    } else if ("s2ActionHash" in action && action.s2ActionHash !== null && typeof action.s2ActionHash !== "string") {
      violations.push("action.s2ActionHash must be a string or null");
    }
  }
  if ("resource" in value) {
    const resource = value.resource;
    const nullableString = (v: unknown) => v === null || typeof v === "string";
    if (
      !isRecord(resource) ||
      typeof resource.summary !== "string" ||
      !("diffRef" in resource) ||
      !("contextRef" in resource) ||
      !nullableString(resource.diffRef) ||
      !nullableString(resource.contextRef)
    ) {
      violations.push("resource must be {summary, diffRef: string|null, contextRef: string|null}");
    }
  }
  if ("stepUp" in value) {
    const stepUp = value.stepUp;
    if (!isRecord(stepUp) || typeof stepUp.required !== "boolean" || !Array.isArray(stepUp.methods)) {
      violations.push("stepUp must be {required, methods}");
    } else if (!stepUp.methods.every((method) => typeof method === "string")) {
      violations.push("stepUp.methods must be strings");
    }
  }
  if ("ttlSeconds" in value) {
    const ttl = value.ttlSeconds;
    if (!Number.isInteger(ttl) || (ttl as number) < 1 || (ttl as number) > APPROVAL_MAX_TTL_SECONDS) {
      violations.push(`ttlSeconds must be an integer between 1 and ${APPROVAL_MAX_TTL_SECONDS}`);
    }
  }
  for (const field of ["createdAt", "expiresAt"] as const) {
    if (field in value && !isIsoDateTime(value[field])) violations.push(`${field} must be a date-time`);
  }
  if ("decision" in value && value.decision !== null) {
    const decision = value.decision;
    const complete =
      isRecord(decision) &&
      (decision.outcome === "approve" || decision.outcome === "deny") &&
      isNonEmptyString(decision.decidedBy) &&
      isIsoDateTime(decision.decidedAt) &&
      isNonEmptyString(decision.idempotencyKey);
    if (!complete) violations.push("decision must be null or a complete {outcome: approve|deny, decidedBy, decidedAt, idempotencyKey}");
    else {
      for (const field of ["reason", "signature"] as const) {
        if (!(field in decision) || (decision[field] !== null && typeof decision[field] !== "string")) {
          violations.push(`decision.${field} must be present as a string or null`);
        }
      }
      const stepUp = decision.stepUp;
      const stepUpOk =
        "stepUp" in decision &&
        (stepUp === null ||
          (isRecord(stepUp) &&
            typeof stepUp.verified === "boolean" &&
            "method" in stepUp &&
            "proofDigest" in stepUp &&
            (stepUp.method === null || typeof stepUp.method === "string") &&
            (stepUp.proofDigest === null || typeof stepUp.proofDigest === "string")));
      if (!stepUpOk) violations.push("decision.stepUp must be null or {verified, method, proofDigest}");
    }
  }
  if ("quorum" in value && value.quorum !== null && value.quorum !== undefined) {
    const quorum = value.quorum;
    const error = isRecord(quorum) ? validateQuorumConfig({ m: quorum.m as number, n: quorum.n as number }) : "invalid_quorum:not_an_object";
    if (error) violations.push(error);
  }
  for (const field of ["auditRef", "receiptRef"] as const) {
    if (field in value && value[field] !== null && typeof value[field] !== "string") {
      violations.push(`${field} must be a string or null`);
    }
  }
  if ("votes" in value) {
    if (!Array.isArray(value.votes) || !value.votes.every((vote) => isRecord(vote))) {
      violations.push("votes must be an array of objects");
    }
  }
  if ("cancelled" in value && value.cancelled !== null) {
    const cancelled = value.cancelled;
    if (
      !isRecord(cancelled) ||
      !isNonEmptyString(cancelled.cancelledBy) ||
      !isIsoDateTime(cancelled.cancelledAt) ||
      !isNonEmptyString(cancelled.idempotencyKey) ||
      !("reason" in cancelled) ||
      (cancelled.reason !== null && typeof cancelled.reason !== "string")
    ) {
      violations.push("cancelled must be null or {cancelledBy, cancelledAt, reason: string|null, idempotencyKey}");
    }
  }
  return violations;
}

/** Validate one durable record; returns its violations. */
export function approvalRecordSchemaViolations(record: ApprovalRecord): string[] {
  return approvalRecordViolations(record);
}
