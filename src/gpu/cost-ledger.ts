/**
 * gpu/cost-ledger.ts — per-job quoted vs actual, with the delta and its cause.
 *
 * The quote is an estimate derived from the caller's estimate and the offer
 * price; the actual is a measurement derived from the provider's billable
 * GPU-seconds. The two are labelled differently on purpose: a quote is never
 * presented as a measurement.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { GpuRunOutcome } from "./provider-port.js";

export const GPU_COST_LEDGER_SCHEMA_VERSION = "dirgha.gpu-cost-ledger.v1" as const;

export interface GpuCostLedgerEntry {
  schemaVersion: typeof GPU_COST_LEDGER_SCHEMA_VERSION;
  jobId: string;
  offerId: string;
  providerId: string;
  outcome: GpuRunOutcome;
  quoted: {
    kind: "estimate";
    usd: number;
    basis: "estimated_gpu_seconds_x_offer_price";
    estimatedGpuSeconds: number;
    priceUsdPerGpuHour: number;
  };
  actual: {
    kind: "measurement";
    usd: number;
    basis: "billable_gpu_seconds_x_offer_price";
    meteredGpuSeconds: number;
    billableGpuSeconds: number;
    priceUsdPerGpuHour: number;
  };
  delta: {
    usd: number;
    direction: "under" | "over" | "exact";
    why: string;
  };
}

export interface GpuCostLedgerInput {
  jobId: string;
  offerId: string;
  providerId: string;
  outcome: GpuRunOutcome;
  priceUsdPerGpuHour: number;
  estimatedGpuSeconds: number;
  meteredGpuSeconds: number;
  billableGpuSeconds: number;
  quotedUsd: number;
  actualUsd: number;
  maxSpendUsd?: number;
}

/** Money is rounded once, at the ledger boundary, to six decimals. */
export function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function directionOf(deltaUsd: number): "under" | "over" | "exact" {
  if (deltaUsd < 0) return "under";
  if (deltaUsd > 0) return "over";
  return "exact";
}

/**
 * Explain the delta in the customer's terms. A preempted job is billed for the
 * completed portion only, so the lost GPU-seconds are absorbed by us rather
 * than charged.
 */
export function buildGpuCostLedgerEntry(input: GpuCostLedgerInput): GpuCostLedgerEntry {
  const quotedUsd = roundUsd(input.quotedUsd);
  const actualUsd = roundUsd(input.actualUsd);
  const deltaUsd = roundUsd(actualUsd - quotedUsd);

  let why: string;
  if (input.outcome === "completed") {
    why = `completed: ${input.meteredGpuSeconds}s metered and billed in full at $${input.priceUsdPerGpuHour}/GPU-hr`;
  } else if (input.outcome === "preempted") {
    const absorbed = input.meteredGpuSeconds - input.billableGpuSeconds;
    why = `preempted: ${input.meteredGpuSeconds}s metered, ${input.billableGpuSeconds}s of completed work billed; ${absorbed}s absorbed and not charged`;
  } else {
    why = `failed: ${input.meteredGpuSeconds}s metered, ${input.billableGpuSeconds}s billable; ${input.meteredGpuSeconds - input.billableGpuSeconds}s absorbed`;
  }

  if (
    typeof input.maxSpendUsd === "number" &&
    Number.isFinite(input.maxSpendUsd) &&
    actualUsd > input.maxSpendUsd
  ) {
    why += `; measured spend exceeded the $${input.maxSpendUsd} cap by $${roundUsd(actualUsd - input.maxSpendUsd)} (recorded, not hidden)`;
  }

  return {
    schemaVersion: GPU_COST_LEDGER_SCHEMA_VERSION,
    jobId: input.jobId,
    offerId: input.offerId,
    providerId: input.providerId,
    outcome: input.outcome,
    quoted: {
      kind: "estimate",
      usd: quotedUsd,
      basis: "estimated_gpu_seconds_x_offer_price",
      estimatedGpuSeconds: input.estimatedGpuSeconds,
      priceUsdPerGpuHour: input.priceUsdPerGpuHour,
    },
    actual: {
      kind: "measurement",
      usd: actualUsd,
      basis: "billable_gpu_seconds_x_offer_price",
      meteredGpuSeconds: input.meteredGpuSeconds,
      billableGpuSeconds: input.billableGpuSeconds,
      priceUsdPerGpuHour: input.priceUsdPerGpuHour,
    },
    delta: {
      usd: deltaUsd,
      direction: directionOf(deltaUsd),
      why,
    },
  };
}
