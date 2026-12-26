/**
 * jobs/evidence.ts — execution and verification receipt binding.
 *
 * A local Dirgha execution envelope binds job_id, accepted terms digest,
 * worker identity, authorized tools, maximum tokens/cost/time, artifact
 * digest, result and timestamps. It is emitted as a canonical
 * `dirgha.receipt/v1` receipt with kind `job.execution`.
 *
 * The execution receipt and the payment receipt are separate artifacts:
 * Dirgha signs what ran; Abundance/the rail signs what moved. A job is paid
 * only when the order's funds state is `released` AND the external rail state
 * is an authorized confirmation — never because a local log or an attempted
 * spend receipt exists.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  sha256Hex,
  signReceipt,
  verifyReceipt,
  type CanonicalReceipt,
  type CryptoKeyInput,
  type ReceiptVerification,
  type ReceiptVerifyOptions,
} from "../receipts/index.js";
import {
  AMOUNT_MINOR_RE,
  CURRENCIES,
  JOB_EXECUTION_RECEIPT_SCHEMA,
  JOB_ID_RE,
  JOB_VERIFICATION_RECEIPT_SCHEMA,
  MILESTONE_ID_RE,
  PARTY_TYPES,
  PRINCIPAL_ID_RE,
  CONTENT_DIGEST_REF_RE,
  isBoundedRef,
  isNfc,
  hasControlChars,
  isValidUtcTimestamp,
  isRecord,
  type Currency,
  type Money,
  type PartyType,
} from "./schema.js";

export const JOB_EXECUTION_RECEIPT_KIND = "job.execution" as const;
export const JOB_VERIFICATION_RECEIPT_KIND = "job.verification" as const;

export const EXECUTION_RESULTS = ["completed", "partial", "failed"] as const;
export type ExecutionResult = (typeof EXECUTION_RESULTS)[number];

export const VERIFICATION_DECISIONS = [
  "accepted",
  "rejected",
  "changes_requested",
] as const;
export type VerificationDecision = (typeof VERIFICATION_DECISIONS)[number];

export const AUTHORIZED_RAIL_STATES = ["confirmed", "simulated_confirmed"] as const;

export interface JobExecutionLimits {
  max_tokens: number;
  max_cost_minor: string;
  currency: Currency;
  max_time_seconds: number;
}

export interface JobExecutionPayload {
  schema: typeof JOB_EXECUTION_RECEIPT_SCHEMA;
  job_id: string;
  milestone_id: string;
  terms_digest: string;
  worker_principal_id: string;
  worker_party_type: PartyType;
  authorized_tools: string[];
  limits: JobExecutionLimits;
  artifact_digest: string;
  artifact_bytes: number;
  artifact_files: number;
  result: ExecutionResult;
  started_at: string;
  ended_at: string;
}

export interface JobVerificationPayload {
  schema: typeof JOB_VERIFICATION_RECEIPT_SCHEMA;
  job_id: string;
  milestone_id: string;
  terms_digest: string;
  execution_receipt_digest: string;
  decision: VerificationDecision;
  verifier_principal_id: string;
  reasons: string[];
  evidence_refs: string[];
  verified_at: string;
}

export interface JobReceiptSignOptions {
  privateKey: CryptoKeyInput;
  keyId: string;
  issuedAt?: string;
  nonce?: string;
}

export interface JobReceiptVerification extends ReceiptVerification {
  payload_errors?: string[];
}

const EXECUTION_FIELDS = new Set([
  "schema",
  "job_id",
  "milestone_id",
  "terms_digest",
  "worker_principal_id",
  "worker_party_type",
  "authorized_tools",
  "limits",
  "artifact_digest",
  "artifact_bytes",
  "artifact_files",
  "result",
  "started_at",
  "ended_at",
]);
const LIMIT_FIELDS = new Set([
  "max_tokens",
  "max_cost_minor",
  "currency",
  "max_time_seconds",
]);
const VERIFICATION_FIELDS = new Set([
  "schema",
  "job_id",
  "milestone_id",
  "terms_digest",
  "execution_receipt_digest",
  "decision",
  "verifier_principal_id",
  "reasons",
  "evidence_refs",
  "verified_at",
]);
const TOOL_NAME_RE = /^[a-z][a-z0-9._:-]{1,63}$/;
const MAX_TOKENS = 1_000_000_000_000;
const MAX_ARTIFACT_BYTES = 1_000_000_000_000_000;
const MAX_ARTIFACT_FILES = 1_000_000;
const MAX_TIME_SECONDS = 31_536_000;

function checkStrings(value: unknown, path: string, errors: string[]): void {
  if (typeof value === "string") {
    if (!isNfc(value)) errors.push(`string_not_nfc:${path}`);
    if (hasControlChars(value)) errors.push(`control_character_in:${path}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkStrings(item, `${path}[${index}]`, errors));
    return;
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      checkStrings(value[key], path ? `${path}.${key}` : key, errors);
    }
  }
}

function unknownFields(
  record: Record<string, unknown>,
  allowed: Set<string>,
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) errors.push(`unknown_field:${path}${key}`);
  }
}

export interface PayloadValidation<T> {
  valid: boolean;
  errors: string[];
  payload?: T;
}

export function validateJobExecutionPayload(
  raw: unknown,
): PayloadValidation<JobExecutionPayload> {
  const errors: string[] = [];
  if (!isRecord(raw)) return { valid: false, errors: ["payload_must_be_object"] };
  unknownFields(raw, EXECUTION_FIELDS, "", errors);
  checkStrings(raw, "", errors);
  if (raw.schema !== JOB_EXECUTION_RECEIPT_SCHEMA) {
    errors.push(`schema_unsupported:${String(raw.schema)}`);
  }
  if (typeof raw.job_id !== "string" || !JOB_ID_RE.test(raw.job_id)) {
    errors.push("job_id_invalid");
  }
  if (typeof raw.milestone_id !== "string" || !MILESTONE_ID_RE.test(raw.milestone_id)) {
    errors.push("milestone_id_invalid");
  }
  if (typeof raw.terms_digest !== "string" || !CONTENT_DIGEST_REF_RE.test(raw.terms_digest)) {
    errors.push("terms_digest_invalid");
  }
  if (
    typeof raw.worker_principal_id !== "string" ||
    !PRINCIPAL_ID_RE.test(raw.worker_principal_id)
  ) {
    errors.push("worker_principal_id_invalid");
  }
  if (
    typeof raw.worker_party_type !== "string" ||
    !(PARTY_TYPES as readonly string[]).includes(raw.worker_party_type)
  ) {
    errors.push(`worker_party_type_invalid:${String(raw.worker_party_type)}`);
  }
  let tools: string[] | null = null;
  if (!Array.isArray(raw.authorized_tools) || raw.authorized_tools.length < 1 || raw.authorized_tools.length > 32) {
    errors.push("authorized_tools_invalid");
  } else {
    const seen = new Set<string>();
    let ok = true;
    for (const tool of raw.authorized_tools) {
      if (typeof tool !== "string" || !TOOL_NAME_RE.test(tool)) {
        errors.push("authorized_tool_invalid");
        ok = false;
      } else if (seen.has(tool)) {
        errors.push(`duplicate_authorized_tool:${tool}`);
        ok = false;
      } else {
        seen.add(tool);
      }
    }
    if (ok) tools = [...(raw.authorized_tools as string[])];
  }
  let limits: JobExecutionLimits | null = null;
  if (!isRecord(raw.limits)) {
    errors.push("limits_invalid");
  } else {
    unknownFields(raw.limits, LIMIT_FIELDS, "limits.", errors);
    const l = raw.limits;
    const tokensOk =
      typeof l.max_tokens === "number" &&
      Number.isInteger(l.max_tokens) &&
      l.max_tokens >= 0 &&
      l.max_tokens <= MAX_TOKENS;
    if (!tokensOk) errors.push("limits_max_tokens_invalid");
    const costOk =
      typeof l.max_cost_minor === "string" && AMOUNT_MINOR_RE.test(l.max_cost_minor);
    if (!costOk) errors.push("limits_max_cost_minor_invalid");
    const currencyOk =
      typeof l.currency === "string" &&
      (CURRENCIES as readonly string[]).includes(l.currency);
    if (!currencyOk) errors.push("limits_currency_invalid");
    const timeOk =
      typeof l.max_time_seconds === "number" &&
      Number.isInteger(l.max_time_seconds) &&
      l.max_time_seconds >= 1 &&
      l.max_time_seconds <= MAX_TIME_SECONDS;
    if (!timeOk) errors.push("limits_max_time_seconds_invalid");
    if (tokensOk && costOk && currencyOk && timeOk) {
      limits = {
        max_tokens: l.max_tokens as number,
        max_cost_minor: l.max_cost_minor as string,
        currency: l.currency as Currency,
        max_time_seconds: l.max_time_seconds as number,
      };
    }
  }
  if (typeof raw.artifact_digest !== "string" || !CONTENT_DIGEST_REF_RE.test(raw.artifact_digest)) {
    errors.push("artifact_digest_invalid");
  }
  if (
    typeof raw.artifact_bytes !== "number" ||
    !Number.isInteger(raw.artifact_bytes) ||
    raw.artifact_bytes < 0 ||
    raw.artifact_bytes > MAX_ARTIFACT_BYTES
  ) {
    errors.push("artifact_bytes_invalid");
  }
  if (
    typeof raw.artifact_files !== "number" ||
    !Number.isInteger(raw.artifact_files) ||
    raw.artifact_files < 1 ||
    raw.artifact_files > MAX_ARTIFACT_FILES
  ) {
    errors.push("artifact_files_invalid");
  }
  if (
    typeof raw.result !== "string" ||
    !(EXECUTION_RESULTS as readonly string[]).includes(raw.result)
  ) {
    errors.push(`result_invalid:${String(raw.result)}`);
  }
  if (!isValidUtcTimestamp(raw.started_at)) errors.push("started_at_invalid");
  if (!isValidUtcTimestamp(raw.ended_at)) errors.push("ended_at_invalid");
  if (
    isValidUtcTimestamp(raw.started_at) &&
    isValidUtcTimestamp(raw.ended_at) &&
    Date.parse(raw.ended_at) < Date.parse(raw.started_at)
  ) {
    errors.push("ended_at_before_started_at");
  }
  if (errors.length > 0 || !tools || !limits) {
    return { valid: false, errors };
  }
  return {
    valid: true,
    errors: [],
    payload: {
      schema: JOB_EXECUTION_RECEIPT_SCHEMA,
      job_id: raw.job_id as string,
      milestone_id: raw.milestone_id as string,
      terms_digest: raw.terms_digest as string,
      worker_principal_id: raw.worker_principal_id as string,
      worker_party_type: raw.worker_party_type as PartyType,
      authorized_tools: tools,
      limits,
      artifact_digest: raw.artifact_digest as string,
      artifact_bytes: raw.artifact_bytes as number,
      artifact_files: raw.artifact_files as number,
      result: raw.result as ExecutionResult,
      started_at: raw.started_at as string,
      ended_at: raw.ended_at as string,
    },
  };
}

export function validateJobVerificationPayload(
  raw: unknown,
): PayloadValidation<JobVerificationPayload> {
  const errors: string[] = [];
  if (!isRecord(raw)) return { valid: false, errors: ["payload_must_be_object"] };
  unknownFields(raw, VERIFICATION_FIELDS, "", errors);
  checkStrings(raw, "", errors);
  if (raw.schema !== JOB_VERIFICATION_RECEIPT_SCHEMA) {
    errors.push(`schema_unsupported:${String(raw.schema)}`);
  }
  if (typeof raw.job_id !== "string" || !JOB_ID_RE.test(raw.job_id)) {
    errors.push("job_id_invalid");
  }
  if (typeof raw.milestone_id !== "string" || !MILESTONE_ID_RE.test(raw.milestone_id)) {
    errors.push("milestone_id_invalid");
  }
  if (typeof raw.terms_digest !== "string" || !CONTENT_DIGEST_REF_RE.test(raw.terms_digest)) {
    errors.push("terms_digest_invalid");
  }
  if (
    typeof raw.execution_receipt_digest !== "string" ||
    !CONTENT_DIGEST_REF_RE.test(raw.execution_receipt_digest)
  ) {
    errors.push("execution_receipt_digest_invalid");
  }
  if (
    typeof raw.decision !== "string" ||
    !(VERIFICATION_DECISIONS as readonly string[]).includes(raw.decision)
  ) {
    errors.push(`decision_invalid:${String(raw.decision)}`);
  }
  if (
    typeof raw.verifier_principal_id !== "string" ||
    !PRINCIPAL_ID_RE.test(raw.verifier_principal_id)
  ) {
    errors.push("verifier_principal_id_invalid");
  }
  let reasons: string[] | null = null;
  if (!Array.isArray(raw.reasons) || raw.reasons.length > 16) {
    errors.push("reasons_invalid");
  } else {
    let ok = true;
    for (const reason of raw.reasons) {
      if (typeof reason !== "string" || reason.trim().length === 0 || reason.length > 500) {
        errors.push("reason_invalid");
        ok = false;
      }
    }
    if (ok) reasons = [...(raw.reasons as string[])];
  }
  let evidenceRefs: string[] | null = null;
  if (!Array.isArray(raw.evidence_refs) || raw.evidence_refs.length > 32) {
    errors.push("evidence_refs_invalid");
  } else {
    const seen = new Set<string>();
    let ok = true;
    for (const ref of raw.evidence_refs) {
      if (!isBoundedRef(ref)) {
        errors.push("evidence_ref_invalid");
        ok = false;
      } else if (seen.has(ref)) {
        errors.push(`duplicate_evidence_ref:${ref}`);
        ok = false;
      } else {
        seen.add(ref);
      }
    }
    if (ok) evidenceRefs = [...(raw.evidence_refs as string[])];
  }
  if (!isValidUtcTimestamp(raw.verified_at)) errors.push("verified_at_invalid");
  if (errors.length > 0 || !reasons || !evidenceRefs) {
    return { valid: false, errors };
  }
  return {
    valid: true,
    errors: [],
    payload: {
      schema: JOB_VERIFICATION_RECEIPT_SCHEMA,
      job_id: raw.job_id as string,
      milestone_id: raw.milestone_id as string,
      terms_digest: raw.terms_digest as string,
      execution_receipt_digest: raw.execution_receipt_digest as string,
      decision: raw.decision as VerificationDecision,
      verifier_principal_id: raw.verifier_principal_id as string,
      reasons,
      evidence_refs: evidenceRefs,
      verified_at: raw.verified_at as string,
    },
  };
}

export function buildJobExecutionReceipt(
  payload: JobExecutionPayload,
  options: JobReceiptSignOptions,
): CanonicalReceipt {
  const validated = validateJobExecutionPayload(payload);
  if (!validated.valid || !validated.payload) {
    throw new Error(`invalid_job_execution_payload:${validated.errors.join(",")}`);
  }
  return signReceipt(validated.payload as unknown as Record<string, unknown>, options.privateKey, {
    keyId: options.keyId,
    kind: JOB_EXECUTION_RECEIPT_KIND,
    ...(options.issuedAt !== undefined ? { issuedAt: options.issuedAt } : {}),
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
  });
}

export function buildJobVerificationReceipt(
  payload: JobVerificationPayload,
  options: JobReceiptSignOptions,
): CanonicalReceipt {
  const validated = validateJobVerificationPayload(payload);
  if (!validated.valid || !validated.payload) {
    throw new Error(`invalid_job_verification_payload:${validated.errors.join(",")}`);
  }
  return signReceipt(validated.payload as unknown as Record<string, unknown>, options.privateKey, {
    keyId: options.keyId,
    kind: JOB_VERIFICATION_RECEIPT_KIND,
    ...(options.issuedAt !== undefined ? { issuedAt: options.issuedAt } : {}),
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
  });
}

function verifyJobReceipt(
  receipt: unknown,
  expectedKind: string,
  validatePayload: (payload: unknown) => PayloadValidation<unknown>,
  options: ReceiptVerifyOptions,
): JobReceiptVerification {
  if (!isRecord(receipt)) {
    return {
      ok: false,
      reason: "receipt_not_object",
      format: "unknown",
      trust: "untrusted",
      state: "failed",
    };
  }
  if (receipt.kind !== expectedKind) {
    return {
      ok: false,
      reason: `kind_mismatch:${String(receipt.kind)}`,
      format: "canonical",
      trust: "untrusted",
      state: "failed",
    };
  }
  const result = verifyReceipt(receipt, options);
  if (!result.ok) return result;
  const validated = validatePayload(result.payload);
  if (!validated.valid) {
    return {
      ...result,
      ok: false,
      state: "failed",
      reason: `payload_invalid:${validated.errors[0] ?? "unknown"}`,
      payload_errors: validated.errors,
    };
  }
  return { ...result, payload_errors: [] };
}

export function verifyJobExecutionReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): JobReceiptVerification {
  return verifyJobReceipt(
    receipt,
    JOB_EXECUTION_RECEIPT_KIND,
    validateJobExecutionPayload as (payload: unknown) => PayloadValidation<unknown>,
    options,
  );
}

export function verifyJobVerificationReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): JobReceiptVerification {
  return verifyJobReceipt(
    receipt,
    JOB_VERIFICATION_RECEIPT_KIND,
    validateJobVerificationPayload as (payload: unknown) => PayloadValidation<unknown>,
    options,
  );
}

/** `sha256:<64 hex>` digest of a canonical receipt envelope. */
export function jobReceiptDigest(receipt: CanonicalReceipt): string {
  return `sha256:${sha256Hex(canonicalizeJcs(receipt as unknown as Record<string, unknown>))}`;
}

export interface PaymentReceiptRef {
  receipt_id: string;
  kind: "payment.release" | "payment.refund" | "payment.reserve" | string;
  rail_state: string;
  rail_ref: string | null;
  amount: Money;
  issued_at: string;
  simulated: boolean;
  receipt_digest: string;
}

export function createPaymentReceiptRef(input: {
  kind: "payment.release" | "payment.refund" | "payment.reserve";
  rail_state: string;
  rail_ref: string | null;
  amount: Money;
  issued_at: string;
  simulated: boolean;
}): PaymentReceiptRef {
  const body = {
    kind: input.kind,
    rail_state: input.rail_state,
    rail_ref: input.rail_ref,
    amount: input.amount,
    issued_at: input.issued_at,
    simulated: input.simulated,
  };
  const digest = `sha256:${sha256Hex(canonicalizeJcs(body))}`;
  return {
    receipt_id: `pay_${digest.slice("sha256:".length, "sha256:".length + 24)}`,
    ...body,
    receipt_digest: digest,
  };
}

export function isAuthorizedRailState(state: unknown): boolean {
  return (
    typeof state === "string" &&
    (AUTHORIZED_RAIL_STATES as readonly string[]).includes(state)
  );
}

export interface PaymentViewLike {
  funds_state: string;
  external_state: string;
  operation_status?: string;
  payment_receipt?: PaymentReceiptRef | null;
  execution_receipt_digest?: string | null;
}

/**
 * A job is paid only when the order's funds state is `released` AND the
 * external rail state is an authorized confirmation, backed by a payment
 * receipt from the rail/service. An execution receipt, a pending release or
 * an attempted-spend receipt never counts as paid.
 */
export function isJobPaid(view: PaymentViewLike): boolean {
  if (view.funds_state !== "released") return false;
  if (!isAuthorizedRailState(view.external_state)) return false;
  if (
    view.operation_status === "pending" ||
    view.operation_status === "failed" ||
    view.operation_status === "refused"
  ) {
    return false;
  }
  const receipt = view.payment_receipt;
  if (!receipt) return false;
  if (typeof receipt.kind !== "string" || !receipt.kind.startsWith("payment.")) return false;
  if (!isAuthorizedRailState(receipt.rail_state)) return false;
  if (
    view.execution_receipt_digest &&
    receipt.receipt_digest &&
    view.execution_receipt_digest === receipt.receipt_digest
  ) {
    return false;
  }
  return true;
}

export function isMilestonePaid(milestone: {
  state: string;
  payment_receipt: PaymentReceiptRef | null;
}): boolean {
  if (milestone.state !== "released") return false;
  const receipt = milestone.payment_receipt;
  if (!receipt) return false;
  return (
    typeof receipt.kind === "string" &&
    receipt.kind.startsWith("payment.") &&
    isAuthorizedRailState(receipt.rail_state)
  );
}

export type JobPaymentStatus = "paid" | "pending" | "failed" | "refunded" | "unpaid";

export function jobPaymentStatus(view: PaymentViewLike): JobPaymentStatus {
  if (view.funds_state === "refunded") return "refunded";
  if (isJobPaid(view)) return "paid";
  if (
    view.funds_state === "release_pending" ||
    view.external_state === "pending" ||
    view.operation_status === "pending"
  ) {
    return "pending";
  }
  if (view.external_state === "failed" || view.funds_state === "funding_failed") {
    return "failed";
  }
  return "unpaid";
}
