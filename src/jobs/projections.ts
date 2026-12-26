/**
 * jobs/projections.ts — public/private projections for `dirgha.job.v1`.
 *
 * A public listing is a strict allowlist projection: it never carries the
 * private job id, requester principal/wallet/policy references, instruction
 * refs, input/output schemas, excluded principals, milestone titles/amounts,
 * legacy binding or compute idempotency key. The private projection carries
 * the full document and names every field the public view redacts.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import { jobTermsDigest } from "./canonical.js";
import {
  JOB_PRIVATE_PROJECTION_SCHEMA,
  JOB_PUBLIC_PROJECTION_SCHEMA,
  type FulfillmentKind,
  type JobDocument,
  type JobVisibility,
  type Money,
  type PartyType,
  type PaymentRail,
  type VerificationMethod,
} from "./schema.js";

export interface PublicJobProjection {
  schema: typeof JOB_PUBLIC_PROJECTION_SCHEMA;
  public_job_id: string;
  revision: number;
  fulfillment_kind: FulfillmentKind;
  party_types: PartyType[];
  required_capabilities: string[];
  jurisdictions: string[];
  max_price: Money;
  delivery_deadline: string;
  expires_at: string;
  visibility: JobVisibility;
  public_summary_ref: string | null;
  milestone_count: number;
  verification_methods: VerificationMethod[];
  payment_rail: PaymentRail;
  zero_rake: true;
  platform_fee_minor: "0";
  terms_digest: string;
}

export interface PrivateJobProjection {
  schema: typeof JOB_PRIVATE_PROJECTION_SCHEMA;
  job: JobDocument;
  terms_digest: string;
  public_projection: PublicJobProjection | null;
  redacted_fields: string[];
}

export const PUBLIC_REDACTED_FIELDS: readonly string[] = [
  "job_id",
  "requester",
  "fulfillment.input_schema",
  "fulfillment.output_schema",
  "fulfillment.instruction_refs",
  "fulfillment.safety_policy_ref",
  "fulfillment.compute.idempotency_key",
  "worker_constraints.excluded_principal_ids",
  "milestones[].title",
  "milestones[].amount",
  "milestones[].verification.verifier_principal_id",
  "milestones[].verification.criteria_ref",
  "acceptance.dispute_policy_ref",
  "legacy",
];

/** Stable public id derived from the private job id; never the private id. */
export function publicJobId(jobId: string): string {
  return `pjob_${sha256Hex(`dirgha.job-public.v1:${jobId}`).slice(0, 24)}`;
}

export function publicJobProjection(job: JobDocument): PublicJobProjection {
  const methods: VerificationMethod[] = [];
  for (const milestone of job.milestones) {
    if (!methods.includes(milestone.verification.method)) {
      methods.push(milestone.verification.method);
    }
  }
  return {
    schema: JOB_PUBLIC_PROJECTION_SCHEMA,
    public_job_id: publicJobId(job.job_id),
    revision: job.revision,
    fulfillment_kind: job.fulfillment.kind,
    party_types: [...job.worker_constraints.party_types],
    required_capabilities: [...job.worker_constraints.required_capabilities],
    jurisdictions: [...job.worker_constraints.jurisdictions],
    max_price: {
      amount_minor: job.worker_constraints.max_price.amount_minor,
      currency: job.worker_constraints.max_price.currency,
    },
    delivery_deadline: job.fulfillment.delivery_deadline,
    expires_at: job.expires_at,
    visibility: job.discovery.visibility,
    public_summary_ref: job.discovery.public_summary_ref,
    milestone_count: job.milestones.length,
    verification_methods: methods,
    payment_rail: job.payment.rail,
    zero_rake: true,
    platform_fee_minor: "0",
    terms_digest: jobTermsDigest(job),
  };
}

export function privateJobProjection(job: JobDocument): PrivateJobProjection {
  return {
    schema: JOB_PRIVATE_PROJECTION_SCHEMA,
    job,
    terms_digest: jobTermsDigest(job),
    public_projection: job.discovery.visibility === "public" ? publicJobProjection(job) : null,
    redacted_fields: [...PUBLIC_REDACTED_FIELDS],
  };
}

/** True when a job may be published as a public listing. */
export function canPublishPublicly(job: JobDocument): boolean {
  return job.discovery.visibility === "public" && job.discovery.public_summary_ref !== null;
}

function collectKeys(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out.add(key);
      collectKeys(child, out);
    }
  }
}

/**
 * Check that a public projection leaks none of the private values or private
 * field names from the job document. Returns a list of leak findings.
 */
export function assertPublicProjectionSafe(
  projection: PublicJobProjection,
  job: JobDocument,
): string[] {
  const errors: string[] = [];
  const serialized = canonicalizeJcs(projection as unknown as Record<string, unknown>);
  const keys = new Set<string>();
  collectKeys(projection, keys);
  const forbiddenKeys = [
    "requester",
    "principal_id",
    "wallet_id",
    "approval_policy_id",
    "instruction_refs",
    "input_schema",
    "output_schema",
    "excluded_principal_ids",
    "legacy",
    "idempotency_key",
    "safety_policy_ref",
    "job_id",
  ];
  for (const key of forbiddenKeys) {
    if (keys.has(key)) errors.push(`private_field_present:${key}`);
  }
  const sensitiveValues: Array<[string, string]> = [
    ["job_id", job.job_id],
    ["requester.principal_id", job.requester.principal_id],
    ["requester.wallet_id", job.requester.wallet_id],
    ["requester.approval_policy_id", job.requester.approval_policy_id],
  ];
  for (const ref of job.fulfillment.instruction_refs) {
    sensitiveValues.push(["fulfillment.instruction_refs", ref]);
  }
  for (const principal of job.worker_constraints.excluded_principal_ids) {
    sensitiveValues.push(["worker_constraints.excluded_principal_ids", principal]);
  }
  if (job.legacy) sensitiveValues.push(["legacy.job_digest", job.legacy.job_digest]);
  if (job.fulfillment.safety_policy_ref) {
    sensitiveValues.push(["fulfillment.safety_policy_ref", job.fulfillment.safety_policy_ref]);
  }
  if (job.fulfillment.compute) {
    sensitiveValues.push([
      "fulfillment.compute.idempotency_key",
      job.fulfillment.compute.idempotency_key,
    ]);
  }
  for (const milestone of job.milestones) {
    if (milestone.title.length >= 4) {
      sensitiveValues.push(["milestones.title", milestone.title]);
    }
    if (milestone.verification.verifier_principal_id) {
      sensitiveValues.push([
        "milestones.verification.verifier_principal_id",
        milestone.verification.verifier_principal_id,
      ]);
    }
  }
  for (const [label, value] of sensitiveValues) {
    if (value.length > 0 && serialized.includes(value)) {
      errors.push(`private_value_leaked:${label}`);
    }
  }
  return errors;
}
