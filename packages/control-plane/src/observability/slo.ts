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

import type { MetricsSnapshot } from "./metrics.ts";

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
