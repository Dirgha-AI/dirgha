/**
 * Push round-trip latency (M12).
 *
 * Measures push -> open -> decide from recorded samples and gates on p95
 * below 10 seconds. Samples with no end timestamp, an unparsable timestamp or
 * a negative latency (clock skew) are excluded and reported by id, never
 * silently averaged in.
 */

export const PUSH_LATENCY_GATE_MS = 10_000;

export interface PushRoundTripSample {
  id: string;
  sentAt: string;
  openedAt?: string;
  decidedAt?: string;
}

export interface PushLatencySummary {
  total: number;
  valid: number;
  invalidIds: string[];
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  gate: {
    metric: "p95";
    thresholdMs: number;
    observedMs: number | null;
    passed: boolean;
  };
}

function latencyOf(sample: PushRoundTripSample): number | null {
  const sent = Date.parse(sample.sentAt);
  const end = Date.parse(sample.decidedAt ?? sample.openedAt ?? "");
  if (Number.isNaN(sent) || Number.isNaN(end)) return null;
  const latency = end - sent;
  return latency < 0 ? null : latency;
}

/** Nearest-rank percentile; deterministic for small samples. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)] ?? null;
}

export function summarizePushLatency(
  samples: PushRoundTripSample[],
  thresholdMs: number = PUSH_LATENCY_GATE_MS,
): PushLatencySummary {
  const valid: number[] = [];
  const invalidIds: string[] = [];
  for (const sample of samples) {
    const latency = latencyOf(sample);
    if (latency === null) invalidIds.push(sample.id);
    else valid.push(latency);
  }

  const p95 = percentile(valid, 95);
  return {
    total: samples.length,
    valid: valid.length,
    invalidIds,
    p50Ms: percentile(valid, 50),
    p95Ms: p95,
    maxMs: valid.length === 0 ? null : Math.max(...valid),
    gate: {
      metric: "p95",
      thresholdMs,
      observedMs: p95,
      passed: p95 !== null && p95 < thresholdMs,
    },
  };
}
