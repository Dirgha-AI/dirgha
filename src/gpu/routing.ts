/**
 * gpu/routing.ts — submit, gate, run, receipt.
 *
 * The deterministic outer loop of a GPU job:
 *
 *   1. `GpuJobRegistry.submit` validates the job document and makes a replay
 *      idempotent by key. A reused key with a different document is refused.
 *   2. `routeGpuJob` asks the admission gate first. A refused offer never
 *      reaches the provider port, so no meter starts.
 *   3. The quote is checked against the job's spend cap before `run`.
 *   4. The provider runs, and its measured result becomes a signed receipt and
 *      a cost-ledger entry.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  gpuJobIdFromDigest,
  gpuJobSpecDigest,
  validateGpuJobSpec,
  type GpuJobSpec,
} from "./job-spec.js";
import {
  admitCapacityOffer,
  type AdmissionCheckId,
  type AdmissionDecision,
  type HarnessRun,
} from "./admission.js";
import { buildGpuCostLedgerEntry, roundUsd, type GpuCostLedgerEntry } from "./cost-ledger.js";
import {
  buildGpuReceipt,
  type GpuJobReceipt,
  type GpuReceiptOutcome,
} from "./receipt.js";
import type { GpuJobProvider, GpuSubmission } from "./provider-port.js";

export interface SubmitResult {
  accepted: boolean;
  jobId?: string;
  specDigest?: string;
  /** True when the same key and document were replayed. */
  replayed?: boolean;
  reason?: "invalid_spec" | "idempotency_conflict";
  errors?: string[];
}

interface StoredJob {
  spec: GpuJobSpec;
  specDigest: string;
  jobId: string;
  submittedAt: string;
}

/**
 * In-memory idempotency registry. It is deliberately small: the durable store
 * is a later milestone, and a retry must not create a second job.
 */
export class GpuJobRegistry {
  private readonly byKey = new Map<string, StoredJob>();
  private readonly byId = new Map<string, StoredJob>();

  submit(raw: unknown, opts: { now?: Date } = {}): SubmitResult {
    const now = opts.now ?? new Date();
    const validation = validateGpuJobSpec(raw, { now });
    if (!validation.valid || !validation.spec) {
      return { accepted: false, reason: "invalid_spec", errors: validation.errors };
    }
    const spec = validation.spec;
    const specDigest = gpuJobSpecDigest(spec);

    const existing = this.byKey.get(spec.idempotencyKey);
    if (existing) {
      if (existing.specDigest === specDigest) {
        return { accepted: true, jobId: existing.jobId, specDigest, replayed: true };
      }
      return {
        accepted: false,
        reason: "idempotency_conflict",
        jobId: existing.jobId,
        specDigest: existing.specDigest,
        errors: ["idempotency_key_reused_with_different_spec"],
      };
    }

    const jobId = gpuJobIdFromDigest(specDigest);
    const stored: StoredJob = {
      spec,
      specDigest,
      jobId,
      submittedAt: now.toISOString(),
    };
    this.byKey.set(spec.idempotencyKey, stored);
    this.byId.set(jobId, stored);
    return { accepted: true, jobId, specDigest, replayed: false };
  }

  get(jobId: string): StoredJob | undefined {
    return this.byId.get(jobId);
  }

  size(): number {
    return this.byId.size;
  }
}

export interface RouteGpuJobInput {
  spec: GpuJobSpec;
  offer: unknown;
  partnerPublicKeys: Record<string, string>;
  harnessRun?: HarnessRun;
  priceCeilingUsdPerGpuHour: number;
  provider: GpuJobProvider;
  /** Ed25519 private key for the receipt. Routing always signs. */
  signingKeyPem: string;
  capacityProofMaxAgeS?: number;
  benchmarkMaxAgeS?: number;
  now?: Date;
}

export type RoutedStatus = "refused" | "completed" | "partial" | "failed";

export interface RoutedGpuJob {
  status: RoutedStatus;
  jobId: string;
  specDigest: string;
  decision: AdmissionDecision;
  /** The check or job-level rule that refused, e.g. `spend_cap`. */
  refusedBy?: AdmissionCheckId | "spend_cap";
  reason?: string;
  receipt?: GpuJobReceipt;
  ledger?: GpuCostLedgerEntry;
}

/**
 * Route one job through the gate to one provider.
 *
 * A refusal returns before `provider.run`, so the caller can assert that a
 * refused job made zero provider calls.
 */
export async function routeGpuJob(input: RouteGpuJobInput): Promise<RoutedGpuJob> {
  const now = input.now ?? new Date();
  const specDigest = gpuJobSpecDigest(input.spec);
  const jobId = gpuJobIdFromDigest(specDigest);

  const decision = admitCapacityOffer({
    offer: input.offer,
    job: input.spec,
    specDigest,
    partnerPublicKeys: input.partnerPublicKeys,
    ...(input.harnessRun ? { harnessRun: input.harnessRun } : {}),
    priceCeilingUsdPerGpuHour: input.priceCeilingUsdPerGpuHour,
    ...(input.capacityProofMaxAgeS !== undefined
      ? { capacityProofMaxAgeS: input.capacityProofMaxAgeS }
      : {}),
    ...(input.benchmarkMaxAgeS !== undefined ? { benchmarkMaxAgeS: input.benchmarkMaxAgeS } : {}),
    now,
  });

  if (decision.verdict !== "ALLOW" || !decision.offer) {
    return {
      status: "refused",
      jobId,
      specDigest,
      decision,
      ...(decision.refusedBy ? { refusedBy: decision.refusedBy } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
    };
  }

  const offer = decision.offer;
  const benchmarkDigest = decision.benchmarkDigest;
  if (!benchmarkDigest) {
    // An ALLOW without the admitting run's digest would bind the receipt to an
    // unmeasured benchmark; fail closed instead.
    return {
      status: "refused",
      jobId,
      specDigest,
      decision,
      refusedBy: "reproduced_benchmark",
      reason: "benchmark_digest_missing",
    };
  }
  const quotedUsd = roundUsd(
    (offer.priceUsdPerGpuHour * input.spec.estimatedGpuSeconds) / 3600,
  );

  if (quotedUsd > input.spec.maxSpendUsd) {
    return {
      status: "refused",
      jobId,
      specDigest,
      decision,
      refusedBy: "spend_cap",
      reason: `spend_cap_exceeded:quote_${quotedUsd}>max_${input.spec.maxSpendUsd}`,
    };
  }

  const submission: GpuSubmission = {
    jobId,
    specDigest,
    offerId: offer.offerId,
    providerId: offer.providerId,
    sku: offer.sku,
    model: offer.benchmark.model,
    inputRef: input.spec.inputRef,
    region: input.spec.region,
    deadline: input.spec.deadline,
    priceUsdPerGpuHour: offer.priceUsdPerGpuHour,
    estimatedGpuSeconds: input.spec.estimatedGpuSeconds,
    maxSpendUsd: input.spec.maxSpendUsd,
  };

  const run = await input.provider.run(submission);

  // A preemption before any shard finished is a failure with zero billable
  // work, not a partial receipt that claims a completed portion.
  const downgraded = run.outcome === "preempted" && run.completedUnits.length === 0;
  const outcome: GpuReceiptOutcome = downgraded ? "failed" : run.outcome;
  const billableGpuSeconds = downgraded ? 0 : run.billableGpuSeconds;
  const actualUsd = roundUsd((offer.priceUsdPerGpuHour * billableGpuSeconds) / 3600);

  const receipt = buildGpuReceipt(
    {
      jobId,
      specDigest,
      providerId: offer.providerId,
      offerId: offer.offerId,
      benchmarkDigest,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      gpuSeconds: run.gpuSeconds,
      billableGpuSeconds,
      tokensProcessed: run.tokensProcessed,
      quotedUsd,
      actualUsd,
      outcome,
      completedUnits: run.completedUnits,
      lostUnits: run.lostUnits,
    },
    { privateKeyPem: input.signingKeyPem },
  );

  const ledger = buildGpuCostLedgerEntry({
    jobId,
    offerId: offer.offerId,
    providerId: offer.providerId,
    outcome,
    priceUsdPerGpuHour: offer.priceUsdPerGpuHour,
    estimatedGpuSeconds: input.spec.estimatedGpuSeconds,
    meteredGpuSeconds: run.gpuSeconds,
    billableGpuSeconds,
    quotedUsd,
    actualUsd,
    maxSpendUsd: input.spec.maxSpendUsd,
  });

  const status: RoutedStatus =
    outcome === "completed" ? "completed" : outcome === "preempted" ? "partial" : "failed";

  return { status, jobId, specDigest, decision, receipt, ledger };
}
