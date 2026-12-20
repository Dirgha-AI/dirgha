/**
 * Push approval SLO: delivery -> acknowledgement latency.
 *
 * A push is useful only once the person has acted on it, so the measured leg
 * starts when the OS delivered the notification and ends when the decision was
 * acknowledged by the server. Samples are de-duplicated per push id, invalid
 * intervals are dropped, and the p95 uses the nearest-rank definition.
 */

export interface PushDeliveryRecord {
  pushId: string;
  /** Epoch milliseconds when the OS delivered the notification. */
  deliveredAt: number;
  /** Epoch milliseconds when the decision was acknowledged. */
  ackedAt: number;
}

export interface PushLatencySummary {
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface PushSloThresholds {
  /** p95 budget in milliseconds (inclusive). */
  p95BudgetMs?: number;
  /** Minimum samples before the SLO can pass. */
  minSamples?: number;
}

export const DEFAULT_PUSH_SLO: Required<PushSloThresholds> = {
  p95BudgetMs: 10_000,
  minSamples: 20,
};

export type PushSloReason =
  | "ok"
  | "no-data"
  | "insufficient-samples"
  | "p95-over-budget";

export interface PushSloResult extends PushLatencySummary {
  pass: boolean;
  reason: PushSloReason;
  budgetMs: number;
}

/** Nearest-rank percentile; null for an empty set. */
export function percentile(
  values: readonly number[],
  p: number,
): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (p <= 0) return sorted[0];
  if (p >= 100) return sorted[sorted.length - 1];
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)];
}

/** Valid delivery -> ack latencies, last record per push id wins. */
export function pushLatencies(
  records: readonly PushDeliveryRecord[],
): number[] {
  const byId = new Map<string, number>();
  for (const record of records) {
    if (!record.pushId) continue;
    const { deliveredAt, ackedAt } = record;
    if (!Number.isFinite(deliveredAt) || !Number.isFinite(ackedAt)) continue;
    if (ackedAt < deliveredAt) continue;
    byId.set(record.pushId, ackedAt - deliveredAt);
  }
  return [...byId.values()];
}

export function summarizePushLatency(
  records: readonly PushDeliveryRecord[],
): PushLatencySummary {
  const latencies = pushLatencies(records);
  return {
    samples: latencies.length,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: latencies.length === 0 ? null : Math.max(...latencies),
  };
}

export function evaluatePushSlo(
  records: readonly PushDeliveryRecord[],
  thresholds: PushSloThresholds = {},
): PushSloResult {
  const limits = { ...DEFAULT_PUSH_SLO, ...thresholds };
  const summary = summarizePushLatency(records);

  let reason: PushSloReason = "ok";
  if (summary.samples === 0) reason = "no-data";
  else if (summary.samples < limits.minSamples) reason = "insufficient-samples";
  else if (
    summary.p95Ms === null ||
    summary.p95Ms > limits.p95BudgetMs
  ) {
    reason = "p95-over-budget";
  }

  return {
    ...summary,
    pass: reason === "ok",
    reason,
    budgetMs: limits.p95BudgetMs,
  };
}
