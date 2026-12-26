/**
 * jobs/adapters/gpu.ts — lossless adapter between `dirgha.gpu-job.v1` and
 * `dirgha.job.v1`.
 *
 * The existing GPU job document stays readable and executable; generic
 * `dirgha jobs` never rewrites a historical GPU document. The adapter maps
 * the GPU fields into a compute fulfillment profile, preserves the original
 * spec digest in `legacy.job_digest`, and round-trips back to the exact same
 * GPU document (same canonical bytes, same digest, same `gpu-<24 hex>` id).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  GPU_JOB_SCHEMA_VERSION,
  gpuJobIdFromDigest,
  gpuJobSpecDigest,
  validateGpuJobSpec,
  type GpuJobSpec,
} from "../../gpu/job-spec.js";
import {
  JOB_CANONICALIZATION,
  JOB_SCHEMA,
  PARTY_TYPES,
  validateJobDocument,
  type JobAcceptance,
  type JobDiscovery,
  type JobDocument,
  type JobPayment,
  type JobRequester,
  type OutputVisibility,
  type PartyType,
  type VerificationRule,
} from "../schema.js";
import { minorUnitsToUsdNumber, usdNumberToMinorUnits } from "../canonical.js";

export interface GpuJobAdapterContext {
  requester: JobRequester;
  /** Canonical UTC timestamp for the adapted document. */
  createdAt: string;
  /** Defaults to the GPU job deadline. */
  expiresAt?: string;
  payment?: Partial<JobPayment>;
  acceptance?: Partial<JobAcceptance>;
  discovery?: Partial<JobDiscovery>;
  milestoneTitle?: string;
  verification?: VerificationRule;
  partyTypes?: PartyType[];
  requiredCapabilities?: string[];
  outputVisibility?: OutputVisibility;
}

export interface GpuToJobResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  job?: JobDocument;
  legacyDigest?: string;
}

export interface JobToGpuResult {
  valid: boolean;
  errors: string[];
  gpu?: GpuJobSpec;
  legacyDigest?: string;
}

const GPU_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    input_ref: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
  },
  required: ["input_ref"],
  additionalProperties: false,
};

const GPU_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
};

/**
 * Convert a validated `dirgha.gpu-job.v1` document into a `dirgha.job.v1`
 * compute job. The caller supplies the requester/wallet/policy references
 * that the legacy document never carried; everything else is derived from
 * the GPU document.
 */
export function gpuJobToCanonicalJob(
  rawGpu: unknown,
  context: GpuJobAdapterContext,
  opts: { now?: Date } = {},
): GpuToJobResult {
  const gpuResult = validateGpuJobSpec(rawGpu, { now: new Date(0) });
  if (!gpuResult.valid || !gpuResult.spec) {
    return { valid: false, errors: gpuResult.errors, warnings: [] };
  }
  const spec = gpuResult.spec;
  const warnings: string[] = [];
  if (opts.now && Date.parse(spec.deadline) <= opts.now.getTime()) {
    return { valid: false, errors: ["gpu_deadline_not_in_future"], warnings };
  }
  const price = usdNumberToMinorUnits(spec.maxSpendUsd);
  if (!price.ok) {
    return { valid: false, errors: [price.error], warnings };
  }
  const legacyDigest = gpuJobSpecDigest(spec);
  const jobId = gpuJobIdFromDigest(legacyDigest);

  if (context.payment?.rail === undefined) {
    warnings.push("payment_rail_defaulted_to_simulated");
  }
  if (context.acceptance?.review_deadline === undefined) {
    warnings.push("review_deadline_defaulted_to_delivery_deadline");
  }

  const payment: JobPayment = {
    rail: "simulated",
    escrow_policy: "full-reservation-before-start",
    zero_rake: true,
    third_party_cost_terms_ref: null,
    platform_fee_minor: "0",
    ...context.payment,
  };
  const acceptance: JobAcceptance = {
    requester_release_required: true,
    review_deadline: spec.deadline,
    dispute_policy_ref: "dsp_standard_v1",
    ...context.acceptance,
  };
  const discovery: JobDiscovery = {
    visibility: "private",
    public_summary_ref: null,
    ...context.discovery,
  };

  const candidate = {
    schema: JOB_SCHEMA,
    job_id: jobId,
    revision: 1,
    created_at: context.createdAt,
    expires_at: context.expiresAt ?? spec.deadline,
    requester: context.requester,
    worker_constraints: {
      party_types: context.partyTypes ?? [...PARTY_TYPES],
      required_capabilities: context.requiredCapabilities ?? [
        `compute.gpu.${spec.taskClass}`,
      ],
      jurisdictions: [spec.region],
      max_price: { amount_minor: price.amount_minor, currency: "usd_cents" },
      excluded_principal_ids: [],
    },
    fulfillment: {
      kind: "compute",
      input_schema: GPU_INPUT_SCHEMA,
      output_schema: GPU_OUTPUT_SCHEMA,
      instruction_refs: [spec.inputRef],
      output_visibility: context.outputVisibility ?? "private",
      delivery_deadline: spec.deadline,
      safety_policy_ref: null,
      compute: {
        model: spec.model,
        task_class: spec.taskClass,
        estimated_gpu_seconds: spec.estimatedGpuSeconds,
        idempotency_key: spec.idempotencyKey,
      },
    },
    milestones: [
      {
        milestone_id: "ms_1",
        title: context.milestoneTitle ?? "GPU compute job",
        amount: { amount_minor: price.amount_minor, currency: "usd_cents" },
        verification: context.verification ?? { method: "requester" },
      },
    ],
    payment,
    acceptance,
    discovery,
    terms_integrity: {
      canonicalization: JOB_CANONICALIZATION,
      previous_revision_digest: null,
    },
    legacy: {
      schema: GPU_JOB_SCHEMA_VERSION,
      job_digest: legacyDigest,
    },
  };

  const validated = validateJobDocument(candidate, opts.now ? { now: opts.now } : {});
  if (!validated.valid || !validated.job) {
    return { valid: false, errors: validated.errors, warnings, legacyDigest };
  }
  return {
    valid: true,
    errors: [],
    warnings,
    job: validated.job,
    legacyDigest,
  };
}

/**
 * Convert an adapted `dirgha.job.v1` document back to the exact legacy GPU
 * job document. Fails closed when the canonical job is not a legacy compute
 * binding or when the reconstructed document's digest does not match
 * `legacy.job_digest`.
 */
export function canonicalJobToGpuJob(job: JobDocument): JobToGpuResult {
  const errors: string[] = [];
  if (!job.legacy) errors.push("legacy_binding_missing");
  if (job.fulfillment.kind !== "compute") errors.push("fulfillment_not_compute");
  const compute = job.fulfillment.compute;
  if (!compute) errors.push("compute_profile_missing");
  if (job.worker_constraints.jurisdictions.length !== 1) {
    errors.push("gpu_region_requires_single_jurisdiction");
  }
  if (job.worker_constraints.max_price.currency !== "usd_cents") {
    errors.push("gpu_max_spend_requires_usd_cents");
  }
  if (job.fulfillment.instruction_refs.length !== 1) {
    errors.push("gpu_input_requires_single_instruction_ref");
  }
  if (errors.length > 0 || !job.legacy || !compute) {
    return { valid: false, errors };
  }
  const maxSpendUsd = minorUnitsToUsdNumber(job.worker_constraints.max_price.amount_minor);
  if (!Number.isFinite(maxSpendUsd) || maxSpendUsd <= 0) {
    return { valid: false, errors: ["gpu_max_spend_not_representable"] };
  }
  const candidate = {
    schemaVersion: GPU_JOB_SCHEMA_VERSION,
    model: compute.model,
    taskClass: compute.task_class,
    inputRef: job.fulfillment.instruction_refs[0],
    maxSpendUsd,
    deadline: job.fulfillment.delivery_deadline,
    region: job.worker_constraints.jurisdictions[0],
    idempotencyKey: compute.idempotency_key,
    estimatedGpuSeconds: compute.estimated_gpu_seconds,
  };
  const validated = validateGpuJobSpec(candidate, { now: new Date(0) });
  if (!validated.valid || !validated.spec) {
    return { valid: false, errors: validated.errors };
  }
  const digest = gpuJobSpecDigest(validated.spec);
  if (digest !== job.legacy.job_digest) {
    return { valid: false, errors: ["legacy_digest_mismatch"] };
  }
  if (job.job_id !== gpuJobIdFromDigest(digest)) {
    return { valid: false, errors: ["legacy_job_id_mismatch"] };
  }
  return { valid: true, errors: [], gpu: validated.spec, legacyDigest: digest };
}
