/**
 * SLO definitions and evaluation against a metrics snapshot.
 *
 * The definitions live twice, deliberately: `slo.json` beside this file is
 * the operator-editable contract (dashboards and external checkers read it
 * without executing TypeScript), and `SLO_DEFINITIONS` below is what the
 * running process evaluates. A test asserts the two agree exactly, so the
 * file can never silently drift from the code that enforces it.
 *
 * Evaluation is over the current process snapshot (`MetricsRegistry`), so
 * "since process start" semantics apply to the ratio SLOs. A metric with no
 * observations yet (no traffic, no receipts, empty ledger) evaluates to
 * `insufficient_data`, never to a fabricated pass.
 */

import type { MetricsSnapshot, WorkspaceRequestMetricsSnapshot } from "./metrics.ts";
import type { QuotaView } from "../chat/quota.ts";
import type { BillingOrderRow } from "../types.ts";

export type SloComparator = "gte" | "lte";

export interface SloDefinition {
  id: string;
  name: string;
  description: string;
  /** Key into `measurementOf` — the snapshot field this SLO reads. */
  metric: string;
  comparator: SloComparator;
  /** The SLO target: `gte` must reach it, `lte` must stay under it. */
  target: number;
  /**
   * Early-warning edge, on the healthy side of the target: inside the
   * target but past this edge the SLO is within budget yet alerting `warn`.
   */
  warnThreshold: number;
  unit: string;
}

export const SLO_DEFINITIONS: readonly SloDefinition[] = [
  {
    id: "availability",
    name: "API availability",
    description: "Share of requests not answered with a 5xx status, since process start.",
    metric: "availability",
    comparator: "gte",
    target: 0.999,
    warnThreshold: 0.9995,
    unit: "ratio",
  },
  {
    id: "p95_latency",
    name: "p95 request latency",
    description: "95th percentile of HTTP request latency over the retained observation window.",
    metric: "p95LatencySeconds",
    comparator: "lte",
    target: 1,
    warnThreshold: 0.5,
    unit: "seconds",
  },
  {
    id: "error_rate",
    name: "HTTP error rate",
    description: "Share of requests answered with a 5xx status, since process start.",
    metric: "errorRate",
    comparator: "lte",
    target: 0.01,
    warnThreshold: 0.005,
    unit: "ratio",
  },
  {
    id: "audit_continuity_max_age",
    name: "Audit continuity freshness",
    description: "Age of the newest entry in the audit (trace) ledger; an empty ledger has no value.",
    metric: "auditLastEntryAgeSeconds",
    comparator: "lte",
    target: 900,
    warnThreshold: 450,
    unit: "seconds",
  },
  {
    id: "receipt_verification_success",
    name: "Offline receipt verification success",
    description: "Share of offline receipt verifications whose verdict was valid.",
    metric: "receiptVerificationSuccessRate",
    comparator: "gte",
    target: 0.99,
    warnThreshold: 0.995,
    unit: "ratio",
  },
];

/**
 * Billing reconciliation SLOs (T-309), evaluated alongside — not inside — the
 * five service SLOs above: they describe an operational loop gated off by
 * default, so they stay out of the `slo.json` contract and are evaluated from
 * `BILLING_SLO_DEFINITIONS` by the observability routes. Both read `null`
 * until the first reconciliation run completes, which the evaluator treats as
 * insufficient data (alert `warn`), never as a pass.
 *
 *  - unresolved mismatches: a mismatch exists only when a human has to decide
 *    something the reconciler must not guess, so the target is zero.
 *  - entitlement age: the stalest cached entitlement since it was last
 *    verified with the provider. Warn at 24h (one missed daily cycle), breach
 *    at 48h (the scheduler, the provider read, or the database is broken).
 */
export const BILLING_SLO_DEFINITIONS: readonly SloDefinition[] = [
  {
    id: "billing_reconciliation_unresolved",
    name: "Billing reconciliation unresolved mismatches",
    description: "Mismatches at the latest reconciliation run that were flagged for a human instead of guessed.",
    metric: "billingUnresolvedMismatches",
    comparator: "lte",
    target: 0,
    warnThreshold: 0,
    unit: "count",
  },
  {
    id: "billing_entitlement_age",
    name: "Billing entitlement freshness",
    description: "Age of the stalest cached entitlement since it was last verified against the provider.",
    metric: "billingEntitlementAgeSeconds",
    comparator: "lte",
    target: 172800,
    warnThreshold: 86400,
    unit: "seconds",
  },
];

export type SloStatus = "within" | "breach" | "insufficient_data";

export interface SloEvaluation extends SloDefinition {
  currentValue: number | null;
  status: SloStatus;
  message: string;
}

/** The snapshot value an SLO definition reads; `null` means "no data yet". */
export function measurementOf(metric: string, snapshot: MetricsSnapshot): number | null {
  switch (metric) {
    case "availability":
      return snapshot.requests.availability;
    case "errorRate":
      return snapshot.requests.errorRate;
    case "p95LatencySeconds":
      return snapshot.latency.p95Seconds;
    case "auditLastEntryAgeSeconds":
      return snapshot.audit.lastEntryAgeSeconds;
    case "receiptVerificationSuccessRate":
      return snapshot.receipts.successRate;
    case "billingUnresolvedMismatches":
      return snapshot.billing.unresolvedMismatches;
    case "billingEntitlementAgeSeconds":
      return snapshot.billing.entitlementAgeSeconds;
    default:
      return null;
  }
}

function satisfies(comparator: SloComparator, value: number, threshold: number): boolean {
  return comparator === "gte" ? value >= threshold : value <= threshold;
}

/** True when the audit ledger's newest entry is older than the SLO allows. */
export function isAuditContinuityStale(
  snapshot: MetricsSnapshot,
  definitions: readonly SloDefinition[] = SLO_DEFINITIONS,
): boolean | null {
  const definition = definitions.find((entry) => entry.id === "audit_continuity_max_age");
  const age = snapshot.audit.lastEntryAgeSeconds;
  if (!definition || age === null) return null;
  return !satisfies(definition.comparator, age, definition.target);
}

/**
 * Evaluate every definition against one snapshot. Pure: the same snapshot
 * always yields the same evaluations, which is what makes the alert state
 * machine in `alerts.ts` testable without a running server.
 */
export function evaluateSlos(
  snapshot: MetricsSnapshot,
  definitions: readonly SloDefinition[] = SLO_DEFINITIONS,
): SloEvaluation[] {
  return definitions.map((definition) => {
    const currentValue = measurementOf(definition.metric, snapshot);
    if (currentValue === null) {
      return {
        ...definition,
        currentValue,
        status: "insufficient_data" as const,
        message: `${definition.name}: no observations yet in this process window`,
      };
    }
    const within = satisfies(definition.comparator, currentValue, definition.target);
    const relation = definition.comparator === "gte" ? ">=" : "<=";
    return {
      ...definition,
      currentValue,
      status: within ? ("within" as const) : ("breach" as const),
      message: within
        ? `${definition.name}: ${currentValue} ${relation} ${definition.target} ${definition.unit} (within target)`
        : `${definition.name}: ${currentValue} ${relation} ${definition.target} ${definition.unit} (breach)`,
    };
  });
}

// ── Operator SLO / quota / spend snapshot ─────────────────────────────────

export interface OperatorSloTargets {
  availability: number;
  latencyP95Ms: number;
  errorRate: number;
}

function targetOf(id: string): number {
  const definition = SLO_DEFINITIONS.find((entry) => entry.id === id);
  if (!definition) throw new Error(`Missing SLO definition: ${id}`);
  return definition.target;
}

/**
 * Operator targets are projections of the evaluated service definitions, not a
 * second policy source. The latency definition is in seconds; the snapshot API
 * exposes milliseconds.
 */
export const OPERATOR_SLO_TARGETS: Readonly<OperatorSloTargets> = Object.freeze({
  availability: targetOf("availability"),
  latencyP95Ms: targetOf("p95_latency") * 1000,
  errorRate: targetOf("error_rate"),
});

export type OperatorSloStatus = "healthy" | "degraded" | "unknown";

export interface SloSnapshotReason {
  code:
    | "metrics_process_scope"
    | "workspace_metrics_unavailable"
    | "requests_unavailable"
    | "availability_unavailable"
    | "latency_unavailable"
    | "error_rate_unavailable"
    | "availability_breached"
    | "latency_p95_breached"
    | "error_rate_breached"
    | "quota_exhausted"
    | "spend_no_paid_orders"
    | "spend_no_orders_in_period"
    | "spend_mixed_currencies"
    | "spend_history_truncated"
    | "spend_invalid_order";
  message: string;
}

export interface OperatorSloMeasurements {
  requests: number | null;
  availability: number | null;
  errorRate: number | null;
  p95LatencyMs: number | null;
}

export interface OperatorSloEvaluation {
  status: OperatorSloStatus;
  reasons: SloSnapshotReason[];
}

export interface SloSpendPeriod {
  /** Inclusive UTC calendar-month start. */
  start: string;
  /** Exclusive UTC calendar-month end. */
  end: string;
}

export interface OperatorSloSpend {
  currency: string | null;
  /** Major currency units; null means unknown, never a fabricated zero. */
  amount: number | null;
  period: SloSpendPeriod;
}

export interface OperatorSloSnapshot extends OperatorSloMeasurements {
  /**
   * Whole seconds since the metrics registry started counting (process
   * scope). Latency quantiles can cover less: their histogram is bounded.
   */
  windowSeconds: number;
  p50LatencyMs: number | null;
  /**
   * HTTP request counts and latency for this workspace only (authenticated
   * and authorised requests attributed through the request guards), or
   * `null` when no per-workspace series is retained (no attributable traffic,
   * or the bounded series map evicted it). The top-level measurements remain
   * process-wide.
   */
  workspaceMetrics: WorkspaceRequestMetricsSnapshot | null;
  quota: QuotaView;
  spend: OperatorSloSpend;
  targets: OperatorSloTargets;
  status: OperatorSloStatus;
  reasons: SloSnapshotReason[];
}

function finiteNonNegative(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 ? value : null;
}

function ratio(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function positiveCount(value: number | null): number | null {
  return value !== null && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Pure service-health rule. A known breach wins over missing data; otherwise
 * any missing required measurement makes the result unknown. Target edges are
 * inclusive, matching `evaluateSlos`.
 */
export function evaluateOperatorSlo(
  measurements: OperatorSloMeasurements,
  targets: OperatorSloTargets = OPERATOR_SLO_TARGETS,
): OperatorSloEvaluation {
  const requests = positiveCount(measurements.requests);
  const availability = ratio(measurements.availability);
  const errorRate = ratio(measurements.errorRate);
  const p95LatencyMs = finiteNonNegative(measurements.p95LatencyMs);
  const reasons: SloSnapshotReason[] = [];

  if (requests === null) {
    reasons.push({ code: "requests_unavailable", message: "No HTTP requests have been observed." });
  }
  if (availability === null) {
    reasons.push({ code: "availability_unavailable", message: "Availability has no valid request denominator." });
  } else if (availability < targets.availability) {
    reasons.push({
      code: "availability_breached",
      message: `Availability ${availability} is below target ${targets.availability}.`,
    });
  }
  if (errorRate === null) {
    reasons.push({ code: "error_rate_unavailable", message: "Error rate has no valid request denominator." });
  } else if (errorRate > targets.errorRate) {
    reasons.push({
      code: "error_rate_breached",
      message: `Error rate ${errorRate} is above target ${targets.errorRate}.`,
    });
  }
  if (p95LatencyMs === null) {
    reasons.push({ code: "latency_unavailable", message: "No valid p95 latency observations are available." });
  } else if (p95LatencyMs > targets.latencyP95Ms) {
    reasons.push({
      code: "latency_p95_breached",
      message: `p95 latency ${p95LatencyMs}ms is above target ${targets.latencyP95Ms}ms.`,
    });
  }

  const breached = reasons.some((reason) => reason.code.endsWith("_breached"));
  return {
    status: breached ? "degraded" : reasons.length > 0 ? "unknown" : "healthy",
    reasons,
  };
}

function secondsToMs(seconds: number | null): number | null {
  const value = finiteNonNegative(seconds);
  return value === null ? null : value * 1000;
}

function utcMonthPeriod(now: Date): SloSpendPeriod {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start: start.toISOString(), end: end.toISOString() };
}

function spendForPeriod(
  orders: readonly BillingOrderRow[],
  period: SloSpendPeriod,
): { spend: OperatorSloSpend; reasons: SloSnapshotReason[] } {
  const unknown = (code: SloSnapshotReason["code"], message: string) => ({
    spend: { currency: null, amount: null, period } satisfies OperatorSloSpend,
    reasons: [{ code, message } satisfies SloSnapshotReason],
  });

  // The repository caps a listing at 500 rows. At the cap we cannot prove that
  // older orders in the month are absent, so a total would be misleading.
  if (orders.length >= 500) {
    return unknown("spend_history_truncated", "Billing order history reached the 500-row read cap.");
  }
  const paid = orders.filter((order) => order.status === "paid");
  if (paid.length === 0) {
    return unknown("spend_no_paid_orders", "No paid billing orders are recorded for this workspace.");
  }

  const startMs = Date.parse(period.start);
  const endMs = Date.parse(period.end);
  const inPeriod: BillingOrderRow[] = [];
  for (const order of paid) {
    const createdMs = Date.parse(order.createdAt);
    if (!Number.isFinite(createdMs)) {
      return unknown("spend_invalid_order", `Paid order ${order.id} has an invalid creation timestamp.`);
    }
    if (createdMs >= startMs && createdMs < endMs) inPeriod.push(order);
  }
  if (inPeriod.length === 0) {
    return {
      spend: { currency: null, amount: 0, period },
      reasons: [
        {
          code: "spend_no_orders_in_period",
          message: "Paid order history exists, but no paid orders were created in this calendar month.",
        },
      ],
    };
  }

  const currencies = new Set<string>();
  let amountMinor = 0;
  for (const order of inPeriod) {
    const currency = order.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency) || !Number.isSafeInteger(order.amountMinor) || order.amountMinor < 0) {
      return unknown("spend_invalid_order", `Paid order ${order.id} has invalid amount or currency data.`);
    }
    currencies.add(currency);
    amountMinor += order.amountMinor;
    if (!Number.isSafeInteger(amountMinor)) {
      return unknown("spend_invalid_order", "Paid order total exceeds the safe integer range.");
    }
  }
  if (currencies.size !== 1) {
    return unknown("spend_mixed_currencies", "Paid orders in this period use multiple currencies; no total is reported.");
  }
  return {
    spend: { currency: [...currencies][0] ?? null, amount: amountMinor / 100, period },
    reasons: [],
  };
}

/**
 * Build the authenticated operator snapshot from existing process metrics,
 * caller quota and workspace billing orders. This function is pure: database
 * reads and authorisation stay in the route.
 */
export function buildOperatorSloSnapshot(input: {
  metrics: MetricsSnapshot;
  /** Workspace-scoped HTTP metrics, when a series is retained for the workspace. */
  workspaceMetrics?: WorkspaceRequestMetricsSnapshot | null;
  quota: QuotaView;
  orders: readonly BillingOrderRow[];
  now: Date;
}): OperatorSloSnapshot {
  const measurements: OperatorSloMeasurements = {
    requests: positiveCount(input.metrics.requests.total),
    availability: ratio(input.metrics.requests.availability),
    errorRate: ratio(input.metrics.requests.errorRate),
    p95LatencyMs: secondsToMs(input.metrics.latency.p95Seconds),
  };
  const evaluation = evaluateOperatorSlo(measurements);
  const spend = spendForPeriod(input.orders, utcMonthPeriod(input.now));
  const workspaceMetrics = input.workspaceMetrics ?? null;
  const reasons: SloSnapshotReason[] = [
    {
      code: "metrics_process_scope",
      message:
        "Top-level HTTP metrics are process-wide; workspaceMetrics holds this workspace's own attributed HTTP requests.",
    },
    ...(workspaceMetrics === null
      ? [
          {
            code: "workspace_metrics_unavailable" as const,
            message:
              "No per-workspace HTTP request series is retained for this workspace in this process window.",
          },
        ]
      : []),
    ...evaluation.reasons,
    ...spend.reasons,
  ];
  if (!input.quota.paid && input.quota.remaining === 0) {
    reasons.push({
      code: "quota_exhausted",
      message: "The caller has exhausted the free hosted-message quota; chat remains enforced with HTTP 402.",
    });
  }
  return {
    windowSeconds: input.metrics.windowSeconds,
    ...measurements,
    p50LatencyMs: secondsToMs(input.metrics.latency.p50Seconds),
    workspaceMetrics,
    quota: { ...input.quota },
    spend: spend.spend,
    targets: { ...OPERATOR_SLO_TARGETS },
    status: evaluation.status,
    reasons,
  };
}
