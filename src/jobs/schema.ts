/**
 * jobs/schema.ts — canonical `dirgha.job.v1` work protocol schema.
 *
 * One normative schema for a job: a closed allowlist at every level (an
 * unknown field is a rejection, not a default), content-digest input refs
 * (never a command or a path), exact minor-unit money as decimal strings
 * (never floating-point), a hard budget ceiling, a delivery deadline, a
 * region/jurisdiction constraint and a per-milestone verification rule.
 *
 * The document is canonicalized with RFC 8785 (JCS) before hashing; see
 * `canonical.ts`. Validation is pure and offline: no network, no clock unless
 * the caller passes `now` to check freshness.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomBytes } from "node:crypto";
import { canonicalizeJcs } from "../evidence/canonical.js";

export const JOB_SCHEMA = "dirgha.job.v1" as const;
export const JOB_PUBLIC_PROJECTION_SCHEMA = "dirgha.job-public.v1" as const;
export const JOB_PRIVATE_PROJECTION_SCHEMA = "dirgha.job-private.v1" as const;
export const JOB_EXECUTION_RECEIPT_SCHEMA = "dirgha.job.execution-receipt/v1" as const;
export const JOB_VERIFICATION_RECEIPT_SCHEMA = "dirgha.job.verification-receipt/v1" as const;
export const JOB_CANONICALIZATION = "RFC8785" as const;
export const GPU_JOB_LEGACY_SCHEMA = "dirgha.gpu-job.v1" as const;

/** Maximum canonical JSON size of a whole job document (64 KiB). */
export const JOB_MAX_DOCUMENT_BYTES = 65_536;
/** Maximum canonical JSON size of an input/output schema object (4 KiB). */
export const JOB_MAX_SCHEMA_BYTES = 4_096;
/** Maximum nesting depth of an input/output schema object. */
export const JOB_MAX_SCHEMA_DEPTH = 8;
export const JOB_MAX_MILESTONES = 32;
export const JOB_MAX_REFS = 32;
export const JOB_MAX_EXCLUDED_PRINCIPALS = 128;
export const JOB_MAX_TITLE_LENGTH = 200;

export const PARTY_TYPES = ["agent", "human", "robot", "guild", "factory"] as const;
export type PartyType = (typeof PARTY_TYPES)[number];

export const FULFILLMENT_KINDS = [
  "digital",
  "compute",
  "logistics",
  "production",
  "service",
] as const;
export type FulfillmentKind = (typeof FULFILLMENT_KINDS)[number];

export const OUTPUT_VISIBILITIES = ["private", "parties", "public"] as const;
export type OutputVisibility = (typeof OUTPUT_VISIBILITIES)[number];

export const VERIFICATION_METHODS = [
  "requester",
  "deterministic",
  "evidence-bundle",
] as const;
export type VerificationMethod = (typeof VERIFICATION_METHODS)[number];

export const JOB_VISIBILITIES = ["private", "invite-only", "public"] as const;
export type JobVisibility = (typeof JOB_VISIBILITIES)[number];

export const CURRENCIES = ["usd_cents", "eur_cents", "sats", "micro_usdc"] as const;
export type Currency = (typeof CURRENCIES)[number];

export const PAYMENT_RAILS = [
  "bounded_stable_balance",
  "bounded_satoshis",
  "simulated",
  "other_adapter",
] as const;
export type PaymentRail = (typeof PAYMENT_RAILS)[number];

export const ESCROW_POLICIES = ["full-reservation-before-start"] as const;
export type EscrowPolicy = (typeof ESCROW_POLICIES)[number];

export const COMPUTE_TASK_CLASSES = ["batch-inference", "fine-tuning"] as const;
export type ComputeTaskClass = (typeof COMPUTE_TASK_CLASSES)[number];

export interface Money {
  /** Non-negative integer in minor units, as a decimal string. */
  amount_minor: string;
  currency: Currency;
}

export interface JobRequester {
  principal_id: string;
  wallet_id: string;
  approval_policy_id: string;
}

export interface WorkerConstraints {
  party_types: PartyType[];
  required_capabilities: string[];
  jurisdictions: string[];
  max_price: Money;
  excluded_principal_ids: string[];
}

export interface ComputeFulfillmentProfile {
  model: string;
  task_class: ComputeTaskClass;
  estimated_gpu_seconds: number;
  idempotency_key: string;
}

export interface JobFulfillment {
  kind: FulfillmentKind;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  instruction_refs: string[];
  output_visibility: OutputVisibility;
  delivery_deadline: string;
  safety_policy_ref: string | null;
  compute?: ComputeFulfillmentProfile;
}

export interface VerificationRule {
  method: VerificationMethod;
  verifier_principal_id?: string;
  criteria_ref?: string;
}

export interface JobMilestone {
  milestone_id: string;
  title: string;
  amount: Money;
  verification: VerificationRule;
}

export interface JobPayment {
  rail: PaymentRail;
  escrow_policy: EscrowPolicy;
  zero_rake: true;
  third_party_cost_terms_ref: string | null;
  platform_fee_minor: "0";
}

export interface JobAcceptance {
  requester_release_required: true;
  review_deadline: string;
  dispute_policy_ref: string;
  auto_release_on_review_expiry?: boolean;
}

export interface JobDiscovery {
  visibility: JobVisibility;
  public_summary_ref: string | null;
}

export interface JobTermsIntegrity {
  canonicalization: typeof JOB_CANONICALIZATION;
  previous_revision_digest: string | null;
}

export interface JobLegacyBinding {
  schema: typeof GPU_JOB_LEGACY_SCHEMA;
  job_digest: string;
}

export interface JobDocument {
  schema: typeof JOB_SCHEMA;
  job_id: string;
  revision: number;
  created_at: string;
  expires_at: string;
  requester: JobRequester;
  worker_constraints: WorkerConstraints;
  fulfillment: JobFulfillment;
  milestones: JobMilestone[];
  payment: JobPayment;
  acceptance: JobAcceptance;
  discovery: JobDiscovery;
  terms_integrity: JobTermsIntegrity;
  legacy?: JobLegacyBinding;
}

export interface JobValidationOptions {
  /** When provided, also check expiry/deadline freshness against this clock. */
  now?: Date;
}

export interface JobValidationResult {
  valid: boolean;
  errors: string[];
  job?: JobDocument;
}

export interface JobDraftResult extends JobValidationResult {
  warnings: string[];
}

export const JOB_ID_RE = /^(?:job_|gpu-)[A-Za-z0-9_-]{3,64}$/;
export const PRINCIPAL_ID_RE = /^principal_[A-Za-z0-9._-]{4,64}$/;
export const WALLET_ID_RE = /^wal_[A-Za-z0-9._-]{4,64}$/;
export const APPROVAL_POLICY_ID_RE = /^apol_[A-Za-z0-9._-]{4,64}$/;
export const MILESTONE_ID_RE = /^ms_[A-Za-z0-9_-]{1,32}$/;
export const CONTENT_DIGEST_REF_RE = /^sha256:[a-f0-9]{64}$/;
export const HEX64_RE = /^[a-f0-9]{64}$/;
export const CAPABILITY_REF_RE =
  /^(?:sha256:[a-f0-9]{64}|[a-z][a-z0-9._:-]{1,127})$/;
export const JURISDICTION_RE = /^[A-Z]{2,8}$/;
export const BOUNDED_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const DISPUTE_POLICY_REF_RE = /^[a-z][a-z0-9._:-]{1,127}$/;
export const MODEL_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9._-]+)?$/;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
export const AMOUNT_MINOR_RE = /^(?:0|[1-9][0-9]{0,17})$/;
export const MAX_AMOUNT_MINOR = 999_999_999_999_999_999n;
export const MAX_ESTIMATE_GPU_SECONDS = 31_536_000;
export const MAX_REVISION = 1_000_000;

const UTC_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const TOP_LEVEL_FIELDS = new Set([
  "schema",
  "job_id",
  "revision",
  "created_at",
  "expires_at",
  "requester",
  "worker_constraints",
  "fulfillment",
  "milestones",
  "payment",
  "acceptance",
  "discovery",
  "terms_integrity",
  "legacy",
]);
const REQUESTER_FIELDS = new Set(["principal_id", "wallet_id", "approval_policy_id"]);
const WORKER_CONSTRAINT_FIELDS = new Set([
  "party_types",
  "required_capabilities",
  "jurisdictions",
  "max_price",
  "excluded_principal_ids",
]);
const MONEY_FIELDS = new Set(["amount_minor", "currency"]);
const FULFILLMENT_FIELDS = new Set([
  "kind",
  "input_schema",
  "output_schema",
  "instruction_refs",
  "output_visibility",
  "delivery_deadline",
  "safety_policy_ref",
  "compute",
]);
const COMPUTE_FIELDS = new Set([
  "model",
  "task_class",
  "estimated_gpu_seconds",
  "idempotency_key",
]);
const MILESTONE_FIELDS = new Set(["milestone_id", "title", "amount", "verification"]);
const VERIFICATION_FIELDS = new Set(["method", "verifier_principal_id", "criteria_ref"]);
const PAYMENT_FIELDS = new Set([
  "rail",
  "escrow_policy",
  "zero_rake",
  "third_party_cost_terms_ref",
  "platform_fee_minor",
]);
const ACCEPTANCE_FIELDS = new Set([
  "requester_release_required",
  "review_deadline",
  "dispute_policy_ref",
  "auto_release_on_review_expiry",
]);
const DISCOVERY_FIELDS = new Set(["visibility", "public_summary_ref"]);
const TERMS_INTEGRITY_FIELDS = new Set(["canonicalization", "previous_revision_digest"]);
const LEGACY_FIELDS = new Set(["schema", "job_digest"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strict UTC timestamp: `YYYY-MM-DDTHH:MM:SS[.sss]Z`, real calendar date. */
export function isValidUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = UTC_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millis = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  if (year < 1970 || year > 9999) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second &&
    date.getUTCMilliseconds() === millis
  );
}

export function isContentDigestRef(value: unknown): value is string {
  return typeof value === "string" && CONTENT_DIGEST_REF_RE.test(value);
}

export function isCapabilityRef(value: unknown): value is string {
  return typeof value === "string" && CAPABILITY_REF_RE.test(value);
}

export function isPrincipalId(value: unknown): value is string {
  return typeof value === "string" && PRINCIPAL_ID_RE.test(value);
}

export function isBoundedRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (CONTENT_DIGEST_REF_RE.test(value) || BOUNDED_REF_RE.test(value))
  );
}

export function isNfc(value: string): boolean {
  return value === value.normalize("NFC");
}

export function hasControlChars(value: string): boolean {
  return CONTROL_CHAR_RE.test(value);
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

function checkString(
  value: unknown,
  path: string,
  errors: string[],
): value is string {
  if (typeof value !== "string") {
    errors.push(`field_invalid:${path}:expected_string`);
    return false;
  }
  return true;
}

function checkStringArray(
  value: unknown,
  path: string,
  errors: string[],
  opts: {
    min: number;
    max: number;
    unique?: boolean;
    pattern?: RegExp;
    patternError?: string;
  },
): string[] | null {
  if (!Array.isArray(value)) {
    errors.push(`field_invalid:${path}:expected_array`);
    return null;
  }
  if (value.length < opts.min || value.length > opts.max) {
    errors.push(`array_length_invalid:${path}:expected_${opts.min}_to_${opts.max}`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (!checkString(item, `${path}[${index}]`, errors)) continue;
    if (opts.pattern && !opts.pattern.test(item)) {
      errors.push(`${opts.patternError ?? "value_invalid"}:${path}[${index}]`);
    }
    if (opts.unique) {
      if (seen.has(item)) errors.push(`duplicate_value:${path}[${index}]`);
      seen.add(item);
    }
    out.push(item);
  }
  return out;
}

function checkMoney(
  value: unknown,
  path: string,
  errors: string[],
  opts: { positive: boolean },
): Money | null {
  if (!isRecord(value)) {
    errors.push(`field_invalid:${path}:expected_object`);
    return null;
  }
  unknownFields(value, MONEY_FIELDS, `${path}.`, errors);
  let ok = true;
  let amount = "";
  if (typeof value.amount_minor !== "string" || !AMOUNT_MINOR_RE.test(value.amount_minor)) {
    errors.push(`money_amount_invalid:${path}.amount_minor`);
    ok = false;
  } else {
    amount = value.amount_minor;
    const parsed = BigInt(amount);
    if (parsed > MAX_AMOUNT_MINOR) {
      errors.push(`money_amount_too_large:${path}.amount_minor`);
      ok = false;
    } else if (opts.positive && parsed <= 0n) {
      errors.push(`money_amount_not_positive:${path}.amount_minor`);
      ok = false;
    }
  }
  if (
    typeof value.currency !== "string" ||
    !(CURRENCIES as readonly string[]).includes(value.currency)
  ) {
    errors.push(`money_currency_invalid:${path}.currency`);
    ok = false;
  }
  if (!ok) return null;
  return { amount_minor: amount, currency: value.currency as Currency };
}

function checkSchemaObject(
  value: unknown,
  path: string,
  errors: string[],
): Record<string, unknown> | null {
  if (!isRecord(value)) {
    errors.push(`field_invalid:${path}:expected_object`);
    return null;
  }
  let depthError = false;
  let valueError = false;
  const walk = (node: unknown, depth: number): void => {
    if (depth > JOB_MAX_SCHEMA_DEPTH) {
      depthError = true;
      return;
    }
    if (node === null || typeof node === "string" || typeof node === "boolean") return;
    if (typeof node === "number") {
      if (!Number.isFinite(node)) valueError = true;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (isRecord(node)) {
      for (const key of Object.keys(node)) {
        if (node[key] === undefined) valueError = true;
        else walk(node[key], depth + 1);
      }
      return;
    }
    valueError = true;
  };
  walk(value, 1);
  if (depthError) errors.push(`schema_too_deep:${path}`);
  if (valueError) errors.push(`schema_value_invalid:${path}`);
  let bytes = 0;
  try {
    bytes = Buffer.byteLength(canonicalizeJcs(value), "utf8");
  } catch {
    errors.push(`schema_not_canonicalizable:${path}`);
    return null;
  }
  if (bytes > JOB_MAX_SCHEMA_BYTES) {
    errors.push(`schema_too_large:${path}:${bytes}`);
  }
  return value;
}

function checkAllStrings(
  value: unknown,
  path: string,
  errors: string[],
): void {
  if (typeof value === "string") {
    if (!isNfc(value)) errors.push(`string_not_nfc:${path}`);
    if (hasControlChars(value)) errors.push(`control_character_in:${path}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkAllStrings(item, `${path}[${index}]`, errors));
    return;
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      checkAllStrings(value[key], path ? `${path}.${key}` : key, errors);
    }
  }
}

/**
 * Validate a complete `dirgha.job.v1` document. Fails closed: any unknown
 * field, wrong type, unsupported enum value, non-canonical money, bad digest
 * ref, inconsistent milestone sum or broken revision binding is an error and
 * no partially valid job is returned.
 */
export function validateJobDocument(
  raw: unknown,
  opts: JobValidationOptions = {},
): JobValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, errors: ["job_document_must_be_object"] };
  }

  let canonicalBytes = 0;
  try {
    canonicalBytes = Buffer.byteLength(canonicalizeJcs(raw), "utf8");
  } catch {
    return { valid: false, errors: ["job_document_not_canonicalizable"] };
  }
  if (canonicalBytes > JOB_MAX_DOCUMENT_BYTES) {
    errors.push(`job_document_too_large:${canonicalBytes}`);
  }

  unknownFields(raw, TOP_LEVEL_FIELDS, "", errors);
  checkAllStrings(raw, "", errors);

  if (raw.schema !== JOB_SCHEMA) {
    errors.push(`schema_unsupported:${String(raw.schema)}`);
  }

  if (typeof raw.job_id !== "string" || !JOB_ID_RE.test(raw.job_id)) {
    errors.push("job_id_invalid");
  }

  if (
    typeof raw.revision !== "number" ||
    !Number.isInteger(raw.revision) ||
    raw.revision < 1 ||
    raw.revision > MAX_REVISION
  ) {
    errors.push("revision_invalid");
  }

  let createdAtMs = Number.NaN;
  if (!isValidUtcTimestamp(raw.created_at)) {
    errors.push("created_at_invalid");
  } else {
    createdAtMs = Date.parse(raw.created_at);
  }
  let expiresAtMs = Number.NaN;
  if (!isValidUtcTimestamp(raw.expires_at)) {
    errors.push("expires_at_invalid");
  } else {
    expiresAtMs = Date.parse(raw.expires_at);
  }
  if (Number.isFinite(createdAtMs) && Number.isFinite(expiresAtMs) && expiresAtMs <= createdAtMs) {
    errors.push("expires_at_not_after_created_at");
  }

  let requester: JobRequester | null = null;
  if (!isRecord(raw.requester)) {
    errors.push("field_invalid:requester:expected_object");
  } else {
    unknownFields(raw.requester, REQUESTER_FIELDS, "requester.", errors);
    const principalOk =
      typeof raw.requester.principal_id === "string" &&
      PRINCIPAL_ID_RE.test(raw.requester.principal_id);
    if (!principalOk) errors.push("requester_principal_id_invalid");
    const walletOk =
      typeof raw.requester.wallet_id === "string" &&
      WALLET_ID_RE.test(raw.requester.wallet_id);
    if (!walletOk) errors.push("requester_wallet_id_invalid");
    const policyOk =
      typeof raw.requester.approval_policy_id === "string" &&
      APPROVAL_POLICY_ID_RE.test(raw.requester.approval_policy_id);
    if (!policyOk) errors.push("requester_approval_policy_id_invalid");
    if (principalOk && walletOk && policyOk) {
      requester = {
        principal_id: raw.requester.principal_id as string,
        wallet_id: raw.requester.wallet_id as string,
        approval_policy_id: raw.requester.approval_policy_id as string,
      };
    }
  }

  let constraints: WorkerConstraints | null = null;
  let maxPrice: Money | null = null;
  if (!isRecord(raw.worker_constraints)) {
    errors.push("field_invalid:worker_constraints:expected_object");
  } else {
    const wc = raw.worker_constraints;
    unknownFields(wc, WORKER_CONSTRAINT_FIELDS, "worker_constraints.", errors);
    const partyTypes = checkStringArray(wc.party_types, "worker_constraints.party_types", errors, {
      min: 1,
      max: PARTY_TYPES.length,
      unique: true,
    });
    if (partyTypes) {
      for (const party of partyTypes) {
        if (!(PARTY_TYPES as readonly string[]).includes(party)) {
          errors.push(`party_type_unsupported:${party}`);
        }
      }
    }
    const capabilities = checkStringArray(
      wc.required_capabilities,
      "worker_constraints.required_capabilities",
      errors,
      { min: 0, max: JOB_MAX_REFS, unique: true, pattern: CAPABILITY_REF_RE, patternError: "capability_ref_invalid" },
    );
    const jurisdictions = checkStringArray(
      wc.jurisdictions,
      "worker_constraints.jurisdictions",
      errors,
      { min: 0, max: JOB_MAX_REFS, unique: true, pattern: JURISDICTION_RE, patternError: "jurisdiction_invalid" },
    );
    maxPrice = checkMoney(wc.max_price, "worker_constraints.max_price", errors, { positive: true });
    const excluded = checkStringArray(
      wc.excluded_principal_ids,
      "worker_constraints.excluded_principal_ids",
      errors,
      { min: 0, max: JOB_MAX_EXCLUDED_PRINCIPALS, unique: true, pattern: PRINCIPAL_ID_RE, patternError: "principal_id_invalid" },
    );
    if (partyTypes && capabilities && jurisdictions && maxPrice && excluded) {
      constraints = {
        party_types: partyTypes as PartyType[],
        required_capabilities: capabilities,
        jurisdictions,
        max_price: maxPrice,
        excluded_principal_ids: excluded,
      };
    }
  }

  let fulfillment: JobFulfillment | null = null;
  let deliveryDeadlineMs = Number.NaN;
  if (!isRecord(raw.fulfillment)) {
    errors.push("field_invalid:fulfillment:expected_object");
  } else {
    const f = raw.fulfillment;
    unknownFields(f, FULFILLMENT_FIELDS, "fulfillment.", errors);
    const kindOk =
      typeof f.kind === "string" &&
      (FULFILLMENT_KINDS as readonly string[]).includes(f.kind);
    if (!kindOk) errors.push(`fulfillment_kind_unsupported:${String(f.kind)}`);
    const inputSchema = checkSchemaObject(f.input_schema, "fulfillment.input_schema", errors);
    const outputSchema = checkSchemaObject(f.output_schema, "fulfillment.output_schema", errors);
    const instructionRefs = checkStringArray(
      f.instruction_refs,
      "fulfillment.instruction_refs",
      errors,
      { min: 0, max: JOB_MAX_REFS, unique: true, pattern: CONTENT_DIGEST_REF_RE, patternError: "instruction_ref_invalid" },
    );
    const visibilityOk =
      typeof f.output_visibility === "string" &&
      (OUTPUT_VISIBILITIES as readonly string[]).includes(f.output_visibility);
    if (!visibilityOk) errors.push(`output_visibility_invalid:${String(f.output_visibility)}`);
    if (!isValidUtcTimestamp(f.delivery_deadline)) {
      errors.push("delivery_deadline_invalid");
    } else {
      deliveryDeadlineMs = Date.parse(f.delivery_deadline);
      if (Number.isFinite(createdAtMs) && deliveryDeadlineMs <= createdAtMs) {
        errors.push("delivery_deadline_not_after_created_at");
      }
    }
    let safetyRef: string | null = null;
    if (f.safety_policy_ref !== null) {
      if (!isBoundedRef(f.safety_policy_ref)) errors.push("safety_policy_ref_invalid");
      else safetyRef = f.safety_policy_ref;
    }
    let compute: ComputeFulfillmentProfile | undefined;
    if (f.compute !== undefined) {
      if (f.kind !== "compute") {
        errors.push("compute_profile_only_allowed_for_compute_kind");
      } else if (!isRecord(f.compute)) {
        errors.push("field_invalid:fulfillment.compute:expected_object");
      } else {
        const c = f.compute;
        unknownFields(c, COMPUTE_FIELDS, "fulfillment.compute.", errors);
        const modelOk = typeof c.model === "string" && MODEL_RE.test(c.model);
        if (!modelOk) errors.push("compute_model_invalid");
        const taskOk =
          typeof c.task_class === "string" &&
          (COMPUTE_TASK_CLASSES as readonly string[]).includes(c.task_class);
        if (!taskOk) errors.push(`compute_task_class_unsupported:${String(c.task_class)}`);
        const secondsOk =
          typeof c.estimated_gpu_seconds === "number" &&
          Number.isInteger(c.estimated_gpu_seconds) &&
          c.estimated_gpu_seconds >= 1 &&
          c.estimated_gpu_seconds <= MAX_ESTIMATE_GPU_SECONDS;
        if (!secondsOk) errors.push("compute_estimated_gpu_seconds_invalid");
        const keyOk =
          typeof c.idempotency_key === "string" && IDEMPOTENCY_KEY_RE.test(c.idempotency_key);
        if (!keyOk) errors.push("compute_idempotency_key_invalid");
        if (modelOk && taskOk && secondsOk && keyOk) {
          compute = {
            model: c.model as string,
            task_class: c.task_class as ComputeTaskClass,
            estimated_gpu_seconds: c.estimated_gpu_seconds as number,
            idempotency_key: c.idempotency_key as string,
          };
        }
      }
    }
    if (
      kindOk &&
      inputSchema &&
      outputSchema &&
      instructionRefs &&
      visibilityOk &&
      isValidUtcTimestamp(f.delivery_deadline) &&
      (f.safety_policy_ref === null || safetyRef !== null)
    ) {
      fulfillment = {
        kind: f.kind as FulfillmentKind,
        input_schema: inputSchema,
        output_schema: outputSchema,
        instruction_refs: instructionRefs,
        output_visibility: f.output_visibility as OutputVisibility,
        delivery_deadline: f.delivery_deadline,
        safety_policy_ref: safetyRef,
        ...(compute ? { compute } : {}),
      };
    }
  }

  let milestones: JobMilestone[] | null = null;
  let milestoneSum = 0n;
  if (!Array.isArray(raw.milestones)) {
    errors.push("field_invalid:milestones:expected_array");
  } else {
    if (raw.milestones.length < 1 || raw.milestones.length > JOB_MAX_MILESTONES) {
      errors.push(`milestones_length_invalid:expected_1_to_${JOB_MAX_MILESTONES}`);
    }
    const seenIds = new Set<string>();
    const out: JobMilestone[] = [];
    let allValid = true;
    raw.milestones.forEach((item, index) => {
      const path = `milestones[${index}]`;
      if (!isRecord(item)) {
        errors.push(`field_invalid:${path}:expected_object`);
        allValid = false;
        return;
      }
      unknownFields(item, MILESTONE_FIELDS, `${path}.`, errors);
      let idOk = false;
      if (typeof item.milestone_id !== "string" || !MILESTONE_ID_RE.test(item.milestone_id)) {
        errors.push(`milestone_id_invalid:${path}`);
      } else if (seenIds.has(item.milestone_id)) {
        errors.push(`duplicate_milestone_id:${item.milestone_id}`);
      } else {
        seenIds.add(item.milestone_id);
        idOk = true;
      }
      let titleOk = false;
      if (
        typeof item.title !== "string" ||
        item.title.trim().length === 0 ||
        item.title.length > JOB_MAX_TITLE_LENGTH
      ) {
        errors.push(`milestone_title_invalid:${path}`);
      } else {
        titleOk = true;
      }
      const amount = checkMoney(item.amount, `${path}.amount`, errors, { positive: true });
      let verification: VerificationRule | null = null;
      if (!isRecord(item.verification)) {
        errors.push(`field_invalid:${path}.verification:expected_object`);
      } else {
        const v = item.verification;
        unknownFields(v, VERIFICATION_FIELDS, `${path}.verification.`, errors);
        const methodOk =
          typeof v.method === "string" &&
          (VERIFICATION_METHODS as readonly string[]).includes(v.method);
        if (!methodOk) errors.push(`verification_method_unsupported:${path}`);
        let verifier: string | undefined;
        if (v.verifier_principal_id !== undefined) {
          if (!isPrincipalId(v.verifier_principal_id)) {
            errors.push(`verifier_principal_id_invalid:${path}`);
          } else {
            verifier = v.verifier_principal_id;
          }
        }
        let criteria: string | undefined;
        if (v.criteria_ref !== undefined) {
          if (!isCapabilityRef(v.criteria_ref)) {
            errors.push(`verification_criteria_ref_invalid:${path}`);
          } else {
            criteria = v.criteria_ref;
          }
        }
        if (methodOk) {
          verification = {
            method: v.method as VerificationMethod,
            ...(verifier !== undefined ? { verifier_principal_id: verifier } : {}),
            ...(criteria !== undefined ? { criteria_ref: criteria } : {}),
          };
        }
      }
      if (amount && maxPrice && amount.currency !== maxPrice.currency) {
        errors.push(`milestone_currency_mismatch:${path}`);
      }
      if (amount) milestoneSum += BigInt(amount.amount_minor);
      if (idOk && titleOk && amount && verification) {
        out.push({
          milestone_id: item.milestone_id as string,
          title: item.title as string,
          amount,
          verification,
        });
      } else {
        allValid = false;
      }
    });
    if (allValid && raw.milestones.length >= 1 && raw.milestones.length <= JOB_MAX_MILESTONES) {
      milestones = out;
    }
    if (maxPrice && milestoneSum > BigInt(maxPrice.amount_minor)) {
      errors.push("milestone_sum_exceeds_max_price");
    }
  }

  let payment: JobPayment | null = null;
  if (!isRecord(raw.payment)) {
    errors.push("field_invalid:payment:expected_object");
  } else {
    const p = raw.payment;
    unknownFields(p, PAYMENT_FIELDS, "payment.", errors);
    const railOk =
      typeof p.rail === "string" && (PAYMENT_RAILS as readonly string[]).includes(p.rail);
    if (!railOk) errors.push(`payment_rail_unsupported:${String(p.rail)}`);
    const escrowOk =
      typeof p.escrow_policy === "string" &&
      (ESCROW_POLICIES as readonly string[]).includes(p.escrow_policy);
    if (!escrowOk) errors.push(`escrow_policy_unsupported:${String(p.escrow_policy)}`);
    if (p.zero_rake !== true) errors.push("zero_rake_required");
    if (p.platform_fee_minor !== "0") errors.push("platform_fee_must_be_zero");
    let thirdParty: string | null = null;
    if (p.third_party_cost_terms_ref !== null) {
      if (!isBoundedRef(p.third_party_cost_terms_ref)) {
        errors.push("third_party_cost_terms_ref_invalid");
      } else {
        thirdParty = p.third_party_cost_terms_ref;
      }
    }
    if (railOk && escrowOk && p.zero_rake === true && p.platform_fee_minor === "0") {
      payment = {
        rail: p.rail as PaymentRail,
        escrow_policy: p.escrow_policy as EscrowPolicy,
        zero_rake: true,
        third_party_cost_terms_ref: thirdParty,
        platform_fee_minor: "0",
      };
    }
  }

  let acceptance: JobAcceptance | null = null;
  if (!isRecord(raw.acceptance)) {
    errors.push("field_invalid:acceptance:expected_object");
  } else {
    const a = raw.acceptance;
    unknownFields(a, ACCEPTANCE_FIELDS, "acceptance.", errors);
    if (a.requester_release_required !== true) {
      errors.push("requester_release_required_must_be_true");
    }
    let reviewOk = false;
    if (!isValidUtcTimestamp(a.review_deadline)) {
      errors.push("review_deadline_invalid");
    } else {
      reviewOk = true;
      const reviewMs = Date.parse(a.review_deadline);
      if (Number.isFinite(deliveryDeadlineMs) && reviewMs < deliveryDeadlineMs) {
        errors.push("review_deadline_before_delivery_deadline");
      }
    }
    const disputeOk =
      typeof a.dispute_policy_ref === "string" &&
      DISPUTE_POLICY_REF_RE.test(a.dispute_policy_ref);
    if (!disputeOk) errors.push("dispute_policy_ref_invalid");
    let autoRelease: boolean | undefined;
    if (a.auto_release_on_review_expiry !== undefined) {
      if (typeof a.auto_release_on_review_expiry !== "boolean") {
        errors.push("auto_release_on_review_expiry_invalid");
      } else {
        autoRelease = a.auto_release_on_review_expiry;
      }
    }
    if (a.requester_release_required === true && reviewOk && disputeOk) {
      acceptance = {
        requester_release_required: true,
        review_deadline: a.review_deadline as string,
        dispute_policy_ref: a.dispute_policy_ref as string,
        ...(autoRelease !== undefined ? { auto_release_on_review_expiry: autoRelease } : {}),
      };
    }
  }

  let discovery: JobDiscovery | null = null;
  if (!isRecord(raw.discovery)) {
    errors.push("field_invalid:discovery:expected_object");
  } else {
    const d = raw.discovery;
    unknownFields(d, DISCOVERY_FIELDS, "discovery.", errors);
    const visibilityOk =
      typeof d.visibility === "string" &&
      (JOB_VISIBILITIES as readonly string[]).includes(d.visibility);
    if (!visibilityOk) errors.push(`discovery_visibility_invalid:${String(d.visibility)}`);
    let summaryRef: string | null = null;
    if (d.public_summary_ref !== null) {
      if (!isBoundedRef(d.public_summary_ref)) {
        errors.push("public_summary_ref_invalid");
      } else {
        summaryRef = d.public_summary_ref;
      }
    }
    if (d.visibility === "public" && summaryRef === null) {
      errors.push("public_summary_ref_required");
    }
    if (visibilityOk && (d.public_summary_ref === null || summaryRef !== null)) {
      discovery = {
        visibility: d.visibility as JobVisibility,
        public_summary_ref: summaryRef,
      };
    }
  }

  let termsIntegrity: JobTermsIntegrity | null = null;
  if (!isRecord(raw.terms_integrity)) {
    errors.push("field_invalid:terms_integrity:expected_object");
  } else {
    const t = raw.terms_integrity;
    unknownFields(t, TERMS_INTEGRITY_FIELDS, "terms_integrity.", errors);
    if (t.canonicalization !== JOB_CANONICALIZATION) {
      errors.push(`canonicalization_unsupported:${String(t.canonicalization)}`);
    }
    let previous: string | null = null;
    if (t.previous_revision_digest !== null) {
      if (!isContentDigestRef(t.previous_revision_digest)) {
        errors.push("previous_revision_digest_invalid");
      } else {
        previous = t.previous_revision_digest;
      }
    }
    if (raw.revision === 1 && t.previous_revision_digest !== null) {
      errors.push("previous_revision_digest_must_be_null_for_revision_1");
    }
    if (typeof raw.revision === "number" && raw.revision > 1 && previous === null) {
      errors.push("previous_revision_digest_required");
    }
    if (t.canonicalization === JOB_CANONICALIZATION && (t.previous_revision_digest === null || previous !== null)) {
      termsIntegrity = {
        canonicalization: JOB_CANONICALIZATION,
        previous_revision_digest: previous,
      };
    }
  }

  let legacy: JobLegacyBinding | undefined;
  if (raw.legacy !== undefined) {
    if (!isRecord(raw.legacy)) {
      errors.push("field_invalid:legacy:expected_object");
    } else {
      unknownFields(raw.legacy, LEGACY_FIELDS, "legacy.", errors);
      if (raw.legacy.schema !== GPU_JOB_LEGACY_SCHEMA) {
        errors.push(`legacy_schema_unsupported:${String(raw.legacy.schema)}`);
      }
      if (typeof raw.legacy.job_digest !== "string" || !HEX64_RE.test(raw.legacy.job_digest)) {
        errors.push("legacy_job_digest_invalid");
      } else {
        const digest = raw.legacy.job_digest;
        if (raw.legacy.schema === GPU_JOB_LEGACY_SCHEMA) {
          legacy = { schema: GPU_JOB_LEGACY_SCHEMA, job_digest: digest };
          if (fulfillment && fulfillment.kind !== "compute") {
            errors.push("legacy_binding_requires_compute_fulfillment");
          }
          if (fulfillment && fulfillment.kind === "compute" && !fulfillment.compute) {
            errors.push("legacy_binding_requires_compute_profile");
          }
          if (typeof raw.job_id === "string" && raw.job_id !== `gpu-${digest.slice(0, 24)}`) {
            errors.push("legacy_job_id_mismatch");
          }
        }
      }
    }
  }

  if (opts.now !== undefined) {
    const nowMs = opts.now.getTime();
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) errors.push("job_expired");
    if (Number.isFinite(deliveryDeadlineMs) && deliveryDeadlineMs <= nowMs) {
      errors.push("delivery_deadline_not_in_future");
    }
    if (acceptance && Date.parse(acceptance.review_deadline) <= nowMs) {
      errors.push("review_deadline_not_in_future");
    }
  }

  if (
    errors.length > 0 ||
    !requester ||
    !constraints ||
    !fulfillment ||
    !milestones ||
    !payment ||
    !acceptance ||
    !discovery ||
    !termsIntegrity
  ) {
    return { valid: false, errors };
  }

  const job: JobDocument = {
    schema: JOB_SCHEMA,
    job_id: raw.job_id as string,
    revision: raw.revision as number,
    created_at: raw.created_at as string,
    expires_at: raw.expires_at as string,
    requester,
    worker_constraints: constraints,
    fulfillment,
    milestones,
    payment,
    acceptance,
    discovery,
    terms_integrity: termsIntegrity,
    ...(legacy ? { legacy } : {}),
  };
  return { valid: true, errors: [], job };
}

/** Freshness checks for an already-validated job against a clock. */
export function checkJobFreshness(job: JobDocument, now: Date): string[] {
  const errors: string[] = [];
  const nowMs = now.getTime();
  if (Date.parse(job.expires_at) <= nowMs) errors.push("job_expired");
  if (Date.parse(job.fulfillment.delivery_deadline) <= nowMs) {
    errors.push("delivery_deadline_not_in_future");
  }
  if (Date.parse(job.acceptance.review_deadline) <= nowMs) {
    errors.push("review_deadline_not_in_future");
  }
  return errors;
}

export function generateJobId(): string {
  return `job_${randomBytes(12).toString("hex")}`;
}

/**
 * Prepare and validate a draft: fills `job_id` and `created_at` when absent
 * (the service remains authoritative for the final id), then validates and
 * returns preview warnings. Never mutates the input object.
 */
export function prepareJobDraft(
  raw: unknown,
  opts: { now?: Date; jobId?: string } = {},
): JobDraftResult {
  const now = opts.now ?? new Date();
  if (!isRecord(raw)) {
    return { valid: false, errors: ["job_document_must_be_object"], warnings: [] };
  }
  const draft: Record<string, unknown> = { ...raw };
  if (draft.job_id === undefined) draft.job_id = opts.jobId ?? generateJobId();
  if (draft.created_at === undefined) draft.created_at = now.toISOString();
  const result = validateJobDocument(draft, { now });
  const warnings: string[] = [];
  if (result.valid && result.job) {
    const job = result.job;
    const sum = job.milestones.reduce((acc, m) => acc + BigInt(m.amount.amount_minor), 0n);
    if (sum < BigInt(job.worker_constraints.max_price.amount_minor)) {
      warnings.push("milestone_sum_below_max_price");
    }
    if (job.payment.rail !== "simulated" && job.payment.third_party_cost_terms_ref === null) {
      warnings.push("third_party_cost_terms_not_disclosed");
    }
    if (job.acceptance.auto_release_on_review_expiry === true) {
      warnings.push("auto_release_on_review_expiry_enabled");
    }
    if (job.discovery.visibility === "public") {
      warnings.push("public_listing_requires_approved_redacted_summary");
    }
  }
  return { ...result, warnings };
}
