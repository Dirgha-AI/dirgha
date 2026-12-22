/**
 * Dirgha Approvals — canonical approval model (UN4).
 *
 * One record shape shared by the CLI, control-plane API, desktop/web console,
 * Mail and Health adapters. The model is pure: no I/O, no store, no transport.
 * Store and API layers own persistence, signing and audit; this file owns the
 * state machine (pending → approved | denied | expired | cancelled), idempotent
 * double-decide, deny-wins, expiry and step-up verification hooks.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, randomUUID } from "node:crypto";
import { computeActionHash, type S2ApprovalTicket } from "../safety/lokahi-conformance.js";

export const APPROVAL_SCHEMA = "dirgha.approval/v1" as const;

export const APPROVAL_KINDS = [
  "tool_action",
  "spend",
  "mail_send",
  "release",
  "policy_override",
  "data_export",
  "other",
] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const APPROVAL_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type ApprovalRiskLevel = (typeof APPROVAL_RISK_LEVELS)[number];

export const APPROVAL_REQUESTER_KINDS = ["agent", "avatar", "user", "module"] as const;
export type ApprovalRequesterKind = (typeof APPROVAL_REQUESTER_KINDS)[number];

/**
 * m-of-n approval quorum configuration. `null`/absent on a record is the
 * historic single-approver path; `{ m: 1, n: 1 }` is the same policy stated
 * explicitly. The record's own `ttlSeconds` is the quorum window.
 */
export interface ApprovalQuorumConfig {
  /** Distinct approvers required before the approval is granted. */
  m: number;
  /** Size of the approver set the threshold is defined over. */
  n: number;
}

/** Historic behaviour as configuration: one approver. */
export const APPROVAL_QUORUM_SINGLE: ApprovalQuorumConfig = { m: 1, n: 1 };

/** Quorum preset mirroring the Lokahi Python consent defaults (Threshold 2-of-3). */
export const APPROVAL_QUORUM_TWO_OF_THREE: ApprovalQuorumConfig = { m: 2, n: 3 };

/** Derived, never persisted: how far a pending quorum has come. */
export interface ApprovalQuorumState {
  required: number;
  met: number;
  approvers: string[];
}

/** A vote verifier: counts signed votes for one record and decides the quorum. */
export interface QuorumVerifyInput {
  record: ApprovalRecord;
  votes: ApprovalDecision[];
  now: Date;
}

export interface QuorumVerifyResult {
  approved: boolean;
  reason: string;
  quorumRequired: number;
  quorumMet: number;
  approvers?: string[];
}

export type QuorumVerifier = (input: QuorumVerifyInput) => QuorumVerifyResult | Promise<QuorumVerifyResult>;

export function validateQuorumConfig(config: ApprovalQuorumConfig | null | undefined): string | null {
  if (config === null || config === undefined) return null;
  if (!Number.isInteger(config.m) || config.m < 1) {
    return "invalid_quorum:m_must_be_integer>=1";
  }
  if (!Number.isInteger(config.n) || config.n < config.m) {
    return "invalid_quorum:n_must_be_integer>=m";
  }
  return null;
}

export type ApprovalDecisionOutcome = "approve" | "deny";

export interface ApprovalRequester {
  id: string;
  kind: ApprovalRequesterKind;
  label?: string;
}

export interface ApprovalAction {
  tool: string;
  action: string;
  target: string;
  /** SHA-256 over RFC-8785-style canonical JSON of the exact action input. */
  inputDigest: string;
  /**
   * Exact S2 action digest (`computeActionHash(tool, input)`) recorded at
   * request time so signed tickets can be verified later without keeping the
   * payload. Absent on records written before quorum support.
   */
  s2ActionHash?: string | null;
}

export interface ApprovalResource {
  summary: string;
  diffRef: string | null;
  contextRef: string | null;
}

export interface ApprovalStepUpRequirement {
  required: boolean;
  methods: string[];
}

/**
 * Runtime step-up policy for approvals that did not ask for step-up on the
 * record itself. Kinds listed here always require a fresh re-authentication
 * before an approve; the record's own `stepUp` field is still honoured.
 */
export interface ApprovalStepUpPolicy {
  /** Approval kinds that always require a fresh step-up before approve. */
  highRiskKinds: readonly ApprovalKind[];
  /** Methods a policy-required step-up may use. */
  methods: readonly string[];
}

/** Conservative defaults: money, deployment, security override and export. */
export const DEFAULT_STEP_UP_HIGH_RISK_KINDS: readonly ApprovalKind[] = [
  "spend",
  "release",
  "policy_override",
  "data_export",
];

export const DEFAULT_STEP_UP_METHODS: readonly string[] = ["local-confirm"];

/**
 * Which step-up requirement applies to an approve, and where it came from.
 * `record` wins over `kind` so a record's explicit method allowlist is used.
 */
export function approvalStepUpRequirementFor(
  record: ApprovalRecord,
  policy?: ApprovalStepUpPolicy | null,
): { required: boolean; methods: string[]; source: "record" | "kind" | null } {
  if (record.stepUp.required) {
    return { required: true, methods: [...record.stepUp.methods], source: "record" };
  }
  if (policy && policy.highRiskKinds.includes(record.kind)) {
    return { required: true, methods: [...policy.methods], source: "kind" };
  }
  return { required: false, methods: [], source: null };
}

export interface ApprovalStepUpProof {
  method: string;
  proof: string;
}

export interface ApprovalStepUpDecision {
  verified: boolean;
  method: string | null;
  /** Hash of the proof, never the proof itself. */
  proofDigest: string | null;
}

export interface ApprovalDecision {
  outcome: ApprovalDecisionOutcome;
  decidedBy: string;
  decidedAt: string;
  reason: string | null;
  idempotencyKey: string;
  stepUp: ApprovalStepUpDecision | null;
  signature: string | null;
  /**
   * Optional S2 approval ticket that binds this vote to the exact action.
   * Quorum decisions are only counted when the configured verifier accepts it.
   */
  ticket?: S2ApprovalTicket | null;
}

export interface ApprovalCancellation {
  cancelledBy: string;
  cancelledAt: string;
  reason: string | null;
  idempotencyKey: string;
}

export interface ApprovalRecord {
  schema: typeof APPROVAL_SCHEMA;
  id: string;
  workspaceId: string;
  kind: ApprovalKind;
  requester: ApprovalRequester;
  action: ApprovalAction;
  resource: ApprovalResource;
  riskLevel: ApprovalRiskLevel;
  stepUp: ApprovalStepUpRequirement;
  ttlSeconds: number;
  createdAt: string;
  expiresAt: string;
  status: ApprovalStatus;
  /** Final decision. In quorum mode this is set only when the quorum is verified. */
  decision: ApprovalDecision | null;
  /**
   * m-of-n configuration for this record. Absent/null keeps the historic
   * single-approver path. When set, `decision` stays null until `m` distinct
   * approvers are collected and the quorum verifier accepts them.
   */
  quorum?: ApprovalQuorumConfig | null;
  /** Collected quorum votes, oldest first (empty on the single-approver path). */
  votes?: ApprovalDecision[];
  cancelled: ApprovalCancellation | null;
  auditRef: string | null;
  receiptRef: string | null;
}

export interface RequestApprovalInput {
  id?: string;
  workspaceId: string;
  kind: ApprovalKind;
  requester: ApprovalRequester;
  action: {
    tool: string;
    action: string;
    target: string;
    input?: unknown;
    inputDigest?: string;
    /** Precomputed S2 action digest; derived from `input` when omitted. */
    s2ActionHash?: string;
  };
  resource: {
    summary: string;
    diffRef?: string | null;
    contextRef?: string | null;
  };
  riskLevel?: ApprovalRiskLevel;
  stepUp?: boolean | { required?: boolean; methods?: string[] };
  ttlSeconds?: number;
  /** m-of-n quorum; absent/null keeps the single-approver path. */
  quorum?: ApprovalQuorumConfig | null;
  now?: Date;
}

export interface DecideApprovalInput {
  decision: ApprovalDecisionOutcome;
  decidedBy: string;
  reason?: string | null;
  idempotencyKey?: string;
  stepUp?: ApprovalStepUpProof | null;
  /** Signed S2 ticket for this approver, verified when the record has a quorum. */
  ticket?: S2ApprovalTicket | null;
  now?: Date;
}

export interface CancelApprovalInput {
  cancelledBy: string;
  reason?: string | null;
  idempotencyKey?: string;
  now?: Date;
}

export interface StepUpVerifyInput {
  approval: ApprovalRecord;
  proof: ApprovalStepUpProof;
  deciderId: string;
  now: Date;
}

/** Pluggable step-up hook. Return true only when the proof is verified. */
export type StepUpVerifier = (input: StepUpVerifyInput) => boolean | Promise<boolean>;

export const APPROVAL_MAX_TTL_SECONDS = 3600;
export const APPROVAL_DEFAULT_TTL_SECONDS = 900;

export type DecisionErrorCode =
  | "not_found"
  | "expired"
  | "already_decided"
  | "denied_wins"
  | "step_up_required"
  | "idempotency_conflict"
  | "duplicate_approver"
  | "quorum_not_met"
  /** The S2 ticket nonce was already spent by an earlier vote. */
  | "ticket_replayed";

export type DecisionResult =
  | { ok: true; idempotent: boolean; record: ApprovalRecord; quorum?: ApprovalQuorumState }
  | { ok: false; code: DecisionErrorCode; message: string; record: ApprovalRecord };

/** Canonical JSON with sorted object keys; used for action digests and hashes. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new Error(`canonicalJson: unsupported value type ${typeof value}`);
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function actionInputDigest(input: unknown): string {
  return sha256Hex(canonicalJson(input ?? null));
}

export function newApprovalId(): string {
  return `apr_${randomUUID().replace(/-/g, "")}`;
}

export function newDecisionKey(): string {
  return `dec_${randomUUID().replace(/-/g, "")}`;
}

/** Default step-up verifier: method must be one the request allows and the
 * proof must be a non-trivial string. Deployments replace this with WebAuthn/
 * TOTP/signed-ticket verification through the same `StepUpVerifier` hook. */
export const defaultStepUpVerifier: StepUpVerifier = ({ approval, proof }) => {
  if (!approval.stepUp.required) return true;
  if (!proof || typeof proof.method !== "string" || typeof proof.proof !== "string") return false;
  if (!approval.stepUp.methods.includes(proof.method)) return false;
  return proof.proof.trim().length >= 8;
};

function asString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`approval request field "${field}" is required`);
  }
  return value.trim();
}

export function buildApprovalRecord(input: RequestApprovalInput, now: Date): ApprovalRecord {
  const workspaceId = asString(input.workspaceId, "workspaceId");
  if (!APPROVAL_KINDS.includes(input.kind)) throw new Error(`unknown approval kind: ${String(input.kind)}`);
  if (!input.requester || typeof input.requester !== "object") throw new Error('approval request field "requester" is required');
  const requesterId = asString(input.requester.id, "requester.id");
  if (!APPROVAL_REQUESTER_KINDS.includes(input.requester.kind)) {
    throw new Error(`unknown requester kind: ${String(input.requester.kind)}`);
  }
  if (!input.action || typeof input.action !== "object") throw new Error('approval request field "action" is required');
  const tool = asString(input.action.tool, "action.tool");
  const action = asString(input.action.action, "action.action");
  const target = asString(input.action.target, "action.target");
  if (!input.resource || typeof input.resource !== "object") throw new Error('approval request field "resource" is required');
  const summary = asString(input.resource.summary, "resource.summary");
  const riskLevel = input.riskLevel ?? "medium";
  if (!APPROVAL_RISK_LEVELS.includes(riskLevel)) throw new Error(`unknown risk level: ${String(riskLevel)}`);

  const ttlSeconds = input.ttlSeconds ?? APPROVAL_DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > APPROVAL_MAX_TTL_SECONDS) {
    throw new Error(`ttlSeconds must be an integer between 1 and ${APPROVAL_MAX_TTL_SECONDS}`);
  }

  const stepUpRaw = input.stepUp;
  const stepUpRequired = typeof stepUpRaw === "boolean" ? stepUpRaw : Boolean(stepUpRaw?.required);
  const methodsRaw = typeof stepUpRaw === "object" && stepUpRaw !== null ? stepUpRaw.methods : undefined;
  const methods = Array.isArray(methodsRaw)
    ? methodsRaw.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
    : stepUpRequired
      ? ["webauthn"]
      : [];
  if (stepUpRequired && methods.length === 0) throw new Error("step-up requires at least one method");

  const inputDigest =
    typeof input.action.inputDigest === "string" && /^[0-9a-f]{64}$/.test(input.action.inputDigest)
      ? input.action.inputDigest
      : actionInputDigest(input.action.input);

  const invalidQuorum = validateQuorumConfig(input.quorum);
  if (invalidQuorum) throw new Error(invalidQuorum);

  let s2ActionHash: string | null = null;
  if (typeof input.action.s2ActionHash === "string" && /^[0-9a-f]{64}$/.test(input.action.s2ActionHash)) {
    s2ActionHash = input.action.s2ActionHash;
  } else if (input.action.input !== undefined) {
    s2ActionHash = computeActionHash(tool, input.action.input);
  }

  const createdAt = now.toISOString();
  return {
    schema: APPROVAL_SCHEMA,
    id: input.id ?? newApprovalId(),
    workspaceId,
    kind: input.kind,
    requester: {
      id: requesterId,
      kind: input.requester.kind,
      ...(typeof input.requester.label === "string" && input.requester.label.trim().length > 0
        ? { label: input.requester.label.trim() }
        : {}),
    },
    action: { tool, action, target, inputDigest, s2ActionHash },
    resource: {
      summary,
      diffRef: input.resource.diffRef ?? null,
      contextRef: input.resource.contextRef ?? null,
    },
    riskLevel,
    stepUp: { required: stepUpRequired, methods },
    ttlSeconds,
    createdAt,
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
    status: "pending",
    decision: null,
    quorum: input.quorum ?? null,
    votes: [],
    cancelled: null,
    auditRef: null,
    receiptRef: null,
  };
}

/** Apply read-time expiry so listing never reports a stale pending row. */
export function withExpiry(record: ApprovalRecord, now: Date): ApprovalRecord {
  if (record.status !== "pending") return record;
  if (Date.parse(record.expiresAt) > now.getTime()) return record;
  return { ...record, status: "expired" };
}

function decisionMatches(record: ApprovalRecord, input: DecideApprovalInput, key: string): boolean {
  const existing = record.decision;
  if (!existing) return false;
  return (
    existing.idempotencyKey === key &&
    existing.outcome === input.decision &&
    existing.decidedBy === input.decidedBy
  );
}

/**
 * Pure decision state machine.
 *
 * Rules:
 *  - an expired approval can never be approved or denied; status becomes expired;
 *  - a denied approval is final (deny wins over every later approve);
 *  - a repeated decision with the same idempotency key + outcome + decider
 *    returns the prior record with `idempotent: true`;
 *  - any other decision on a closed record fails with a named code;
 *  - approve on a step-up approval requires a proof accepted by the verifier;
 *  - on a record with an m-of-n quorum, an approve is a vote: it is recorded
 *    (status stays pending, nothing proceeds) until the configured verifier
 *    accepts m distinct signed votes; a duplicate approver cannot vote twice;
 *    a deny is still terminal and wins immediately.
 */
export interface ApplyDecisionOptions {
  now: Date;
  verifyStepUp?: StepUpVerifier;
  /** Required for records configured with an m-of-n quorum. */
  verifyQuorum?: QuorumVerifier;
  /** Kind-based step-up policy; absent keeps the historic record-only path. */
  stepUpPolicy?: ApprovalStepUpPolicy;
}

function voteMatches(vote: ApprovalDecision, input: DecideApprovalInput, key: string): boolean {
  return (
    vote.idempotencyKey === key &&
    vote.outcome === input.decision &&
    vote.decidedBy === input.decidedBy
  );
}

export function approvalQuorumState(
  quorum: ApprovalQuorumConfig,
  votes: ApprovalDecision[],
): ApprovalQuorumState {
  const approvers = [
    ...new Set(
      votes.filter((vote) => vote.outcome === "approve").map((vote) => vote.decidedBy),
    ),
  ].sort();
  return { required: quorum.m, met: approvers.length, approvers };
}

async function verifyQuorumVotes(
  opts: ApplyDecisionOptions,
  record: ApprovalRecord,
  votes: ApprovalDecision[],
  now: Date,
): Promise<{ ok: true; approved: boolean; state: ApprovalQuorumState } | { ok: false; message: string }> {
  if (!opts.verifyQuorum) {
    return { ok: false, message: "quorum_verifier_not_configured" };
  }
  let result: QuorumVerifyResult;
  try {
    result = await opts.verifyQuorum({ record, votes, now });
  } catch (error) {
    return {
      ok: false,
      message: `quorum_verification_error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (
    !result ||
    !Number.isInteger(result.quorumMet) ||
    !Number.isInteger(result.quorumRequired) ||
    result.quorumMet < 0 ||
    result.quorumMet > votes.length
  ) {
    return { ok: false, message: "quorum_verification_malformed" };
  }
  if (result.quorumMet !== votes.length) {
    // At least one collected vote did not count (bad ticket, duplicate key,
    // replay, ...). Refuse the new vote instead of silently keeping it.
    return {
      ok: false,
      message: `quorum_vote_not_counted: ${result.reason || `${result.quorumMet}/${votes.length}`}`,
    };
  }
  return {
    ok: true,
    approved: result.approved === true,
    state: {
      required: result.quorumRequired,
      met: result.quorumMet,
      approvers: Array.isArray(result.approvers) ? [...result.approvers] : [],
    },
  };
}

export async function applyDecision(
  original: ApprovalRecord,
  input: DecideApprovalInput,
  opts: ApplyDecisionOptions,
): Promise<DecisionResult> {
  const now = input.now ?? opts.now;
  const record = withExpiryForDecision(original, now);
  const key = (input.idempotencyKey ?? "").trim() || newDecisionKey();
  const quorum = record.quorum ?? null;
  const votes = record.votes ?? [];

  if (record.status === "expired") {
    return { ok: false, code: "expired", message: "The approval window has expired", record };
  }
  if (record.status === "cancelled") {
    if (record.cancelled?.idempotencyKey === key && input.decision === "deny") {
      return { ok: true, idempotent: true, record };
    }
    return { ok: false, code: "already_decided", message: "Approval is already cancelled", record };
  }
  if (record.status === "denied") {
    if (decisionMatches(record, input, key) || votes.some((vote) => voteMatches(vote, input, key))) {
      return { ok: true, idempotent: true, record };
    }
    return {
      ok: false,
      code: input.decision === "approve" ? "denied_wins" : "already_decided",
      message:
        input.decision === "approve"
          ? "Approval was denied; a deny decision is final"
          : "Approval is already denied",
      record,
    };
  }
  if (record.status === "approved") {
    if (decisionMatches(record, input, key) || votes.some((vote) => voteMatches(vote, input, key))) {
      return { ok: true, idempotent: true, record };
    }
    return { ok: false, code: "already_decided", message: "Approval is already approved", record };
  }
  if (record.status !== "pending") {
    return { ok: false, code: "already_decided", message: `Approval is ${record.status}`, record };
  }

  if (quorum) {
    if (votes.some((vote) => voteMatches(vote, input, key))) {
      return { ok: true, idempotent: true, record };
    }
    if (input.decision === "approve" && votes.some((vote) => vote.decidedBy === input.decidedBy)) {
      return {
        ok: false,
        code: "duplicate_approver",
        message: `Approver ${input.decidedBy} has already voted on this approval`,
        record,
      };
    }
  }

  const stepUpRequirement = approvalStepUpRequirementFor(record, opts.stepUpPolicy);
  let stepUpDecision: ApprovalStepUpDecision | null = null;
  if (input.decision === "approve" && stepUpRequirement.required) {
    const proof = input.stepUp;
    if (!proof || typeof proof.method !== "string" || typeof proof.proof !== "string") {
      return {
        ok: false,
        code: "step_up_required",
        message:
          stepUpRequirement.source === "kind"
            ? `Step-up re-authentication is required for ${record.kind} approvals`
            : "Step-up verification is required for this approval",
        record,
      };
    }
    const verifier = opts.verifyStepUp ?? defaultStepUpVerifier;
    // The verifier sees the effective requirement: record allowlist when the
    // record asked for step-up, policy allowlist when the kind forced it.
    const verifierApproval: ApprovalRecord = {
      ...record,
      stepUp: { required: true, methods: stepUpRequirement.methods },
    };
    let verified = false;
    try {
      verified = await verifier({ approval: verifierApproval, proof, deciderId: input.decidedBy, now });
    } catch {
      verified = false;
    }
    if (!verified) {
      return {
        ok: false,
        code: "step_up_required",
        message: "Step-up verification was rejected",
        record,
      };
    }
    stepUpDecision = {
      verified: true,
      method: proof.method,
      proofDigest: sha256Hex(proof.proof),
    };
  }

  const decidedAt = now.toISOString();
  const decision: ApprovalDecision = {
    outcome: input.decision,
    decidedBy: input.decidedBy,
    decidedAt,
    reason: input.reason ?? null,
    idempotencyKey: key,
    stepUp: stepUpDecision,
    signature: null,
    ...(input.ticket !== undefined ? { ticket: input.ticket } : {}),
  };

  if (quorum && input.decision === "approve") {
    const nextVotes = [...votes, decision];
    const verification = await verifyQuorumVotes(opts, record, nextVotes, now);
    if (!verification.ok) {
      return { ok: false, code: "quorum_not_met", message: verification.message, record };
    }
    if (!verification.approved) {
      // Honest partial state: the vote is recorded for the next approver, but
      // nothing proceeds until the quorum verifies.
      return {
        ok: true,
        idempotent: false,
        quorum: verification.state,
        record: { ...record, votes: nextVotes },
      };
    }
    const receiptRef = `approval_receipt:${record.id}:${sha256Hex(
      canonicalJson({ id: record.id, status: "approved", decision, quorum: verification.state }),
    ).slice(0, 16)}`;
    return {
      ok: true,
      idempotent: false,
      quorum: verification.state,
      record: { ...record, status: "approved", decision, votes: nextVotes, receiptRef },
    };
  }

  const status: ApprovalStatus = input.decision === "approve" ? "approved" : "denied";
  const receiptRef = `approval_receipt:${record.id}:${sha256Hex(canonicalJson({ id: record.id, status, decision })).slice(0, 16)}`;
  return {
    ok: true,
    idempotent: false,
    record: {
      ...record,
      status,
      decision,
      receiptRef,
      ...(quorum ? { votes: [...votes, decision] } : {}),
    },
  };
}

function withExpiryForDecision(record: ApprovalRecord, now: Date): ApprovalRecord {
  if (record.status !== "pending") return record;
  if (Date.parse(record.expiresAt) > now.getTime()) return record;
  return { ...record, status: "expired" };
}

export type CancelResult =
  | { ok: true; idempotent: boolean; record: ApprovalRecord }
  | { ok: false; code: "not_found" | "expired" | "already_decided" | "idempotency_conflict"; message: string; record: ApprovalRecord };

export function applyCancellation(
  original: ApprovalRecord,
  input: CancelApprovalInput,
  now: Date,
): CancelResult {
  const record = withExpiry(original, now);
  const key = (input.idempotencyKey ?? "").trim() || `cancel_${randomUUID().replace(/-/g, "")}`;
  if (record.status === "expired") {
    return { ok: false, code: "expired", message: "The approval window has expired", record };
  }
  if (record.status === "cancelled") {
    if (record.cancelled?.idempotencyKey === key) return { ok: true, idempotent: true, record };
    return { ok: false, code: "already_decided", message: "Approval is already cancelled", record };
  }
  if (record.status !== "pending") {
    return { ok: false, code: "already_decided", message: `Approval is already ${record.status}`, record };
  }
  const cancelled: ApprovalCancellation = {
    cancelledBy: input.cancelledBy,
    cancelledAt: now.toISOString(),
    reason: input.reason ?? null,
    idempotencyKey: key,
  };
  const receiptRef = `approval_receipt:${record.id}:${sha256Hex(canonicalJson({ id: record.id, cancelled })).slice(0, 16)}`;
  return {
    ok: true,
    idempotent: false,
    record: { ...record, status: "cancelled", cancelled, receiptRef },
  };
}

/** Recursively redact secret-shaped fields and tokens before auditing/logging. */
export function redactSecrets<T>(value: T): T {
  return redactInner(value) as T;
}

const SECRET_KEY_RE = /(token|secret|password|passwd|authorization|api[_-]?key|private[_-]?key|credential|cookie|proof)/i;

function redactString(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|drg|xoxb|xoxp)[-_][A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]");
}

function redactInner(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redactInner);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_RE.test(key) ? "[REDACTED]" : redactInner(item);
    }
    return out;
  }
  return value;
}

export function isApprovalKind(value: unknown): value is ApprovalKind {
  return typeof value === "string" && (APPROVAL_KINDS as readonly string[]).includes(value);
}

export function isApprovalStatus(value: unknown): value is ApprovalStatus {
  return typeof value === "string" && (APPROVAL_STATUSES as readonly string[]).includes(value);
}
