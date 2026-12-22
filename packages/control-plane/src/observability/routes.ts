/**
 * Observability routes: Prometheus scrape, SLO evaluation and alert state.
 *
 *   GET /metrics                            Prometheus text exposition
 *   GET /api/v1/metrics                     the same exposition, namespaced
 *   GET /api/v1/observability/slo           definitions + evaluations + alerts
 *   GET /api/v1/observability/alerts        current alert records
 *
 * The aggregate definitions/evaluations/alerts are unauthenticated, like
 * `/api/health`: the server binds to loopback by default, a Prometheus scraper
 * has no session to present, and the bodies carry no configuration value, no
 * credential and no per-tenant data — route patterns, status codes and counts
 * only. The audit gauge exposes the trace ledger's chain head, which is
 * integrity evidence an auditor is meant to see, not a secret.
 *
 * Supplying `workspaceId` selects the authenticated operator snapshot instead:
 * identity plus at least the viewer role are required before quota or billing
 * data is read. Omitting the parameter preserves the public aggregate contract.
 *
 * On each scrape the audit continuity gauge is refreshed from the trace
 * ledger (newest `created_at` + its `chain_head`, plus the entry count), so
 * a restart does not reset audit freshness to "unknown" while the ledger
 * itself still exists on disk.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { badRequest } from "../http/errors.ts";
import { requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { quotaView } from "../chat/quota.ts";
import { AlertEvaluator } from "./alerts.ts";
import { MetricsRegistry } from "./metrics.ts";
import { BILLING_SLO_DEFINITIONS, SLO_DEFINITIONS, buildOperatorSloSnapshot, evaluateSlos } from "./slo.ts";

export const OBSERVABILITY_SCHEMA_VERSION = 1;
export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/**
 * The registry/alerts pair for a context, creating them when a caller built
 * the context by hand (the route-coverage probe in the tests does).
 */
export function ensureObservability(ctx: AppContext): { metrics: MetricsRegistry; alerts: AlertEvaluator } {
  ctx.metrics ??= new MetricsRegistry();
  ctx.alerts ??= new AlertEvaluator();
  return { metrics: ctx.metrics, alerts: ctx.alerts };
}

interface LatestAuditRow {
  created_at?: unknown;
  chain_head?: unknown;
}

/**
 * Refresh audit continuity from the trace ledger. Best-effort by design: a
 * database that cannot answer (see the health 503 path) leaves the previous
 * gauge untouched rather than failing the scrape.
 */
export function refreshAuditContinuity(ctx: Pick<AppContext, "repo" | "metrics">): void {
  if (!ctx.metrics) return;
  try {
    const latest = ctx.repo.db
      .prepare("SELECT created_at, chain_head FROM traces ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get() as LatestAuditRow | undefined;
    const countRow = ctx.repo.db.prepare("SELECT COUNT(*) AS total FROM traces").get() as
      | { total?: unknown }
      | undefined;
    const entriesRaw = countRow?.total;
    const entries =
      typeof entriesRaw === "number" || typeof entriesRaw === "bigint" ? Number(entriesRaw) : null;
    if (typeof latest?.created_at === "string" && latest.created_at.length > 0) {
      ctx.metrics.recordAuditContinuity({
        lastEntryAt: latest.created_at,
        lastEntryHash: typeof latest.chain_head === "string" ? latest.chain_head : null,
        entries,
      });
    } else if (entries !== null) {
      ctx.metrics.recordAuditContinuity({ lastEntryAt: null, lastEntryHash: null, entries });
    }
  } catch {
    // Keep the previous gauge; the scrape must not fail because the ledger read did.
  }
}

/** Write a plain-text body directly so its headers survive (app.ts). */
function writeText(ctx: RequestContext, text: string, contentType: string): undefined {
  ctx.res.setHeader("content-type", contentType);
  ctx.res.setHeader("content-length", String(Buffer.byteLength(text)));
  ctx.res.writeHead(200);
  ctx.res.end(text);
  return undefined;
}

export function registerObservabilityRoutes(router: Router, ctx: AppContext): void {
  const { metrics, alerts } = ensureObservability(ctx);

  const prometheus = async (request: RequestContext) => {
    refreshAuditContinuity(request);
    return writeText(request, metrics.exposePrometheus(request.now()), PROMETHEUS_CONTENT_TYPE);
  };
  router.get("/metrics", prometheus);
  router.get("/api/v1/metrics", prometheus);

  const evaluate = (request: RequestContext) => {
    refreshAuditContinuity(request);
    const snapshot = metrics.snapshot(request.now());
    const evaluations = evaluateSlos(snapshot);
    const alertRecords = alerts.evaluate(evaluations, request.now());
    // Billing reconciliation alerts (T-309) ride alongside the service SLOs
    // under their own key: the `evaluations`/`alerts` arrays above keep their
    // exact five-entry contract, while an operator can still see a stuck
    // reconciler or a mismatch waiting on a human.
    const billingEvaluations = evaluateSlos(snapshot, BILLING_SLO_DEFINITIONS);
    const billingAlertRecords = alerts.evaluateBilling(billingEvaluations, request.now());
    return { snapshot, evaluations, alertRecords, billingEvaluations, billingAlertRecords };
  };

  router.get("/api/v1/observability/slo", async (request) => {
    const workspaceId = request.query.workspaceId;
    if (workspaceId !== undefined) {
      const identity = requireIdentity(request);
      if (workspaceId.trim().length === 0) throw badRequest('Query parameter "workspaceId" is required');
      requireWorkspaceRole(request, identity, workspaceId, "viewer");
      const now = request.now();
      return {
        body: buildOperatorSloSnapshot({
          metrics: metrics.snapshot(now),
          workspaceMetrics: metrics.workspaceRequestMetrics(workspaceId),
          quota: quotaView(request, identity.userId, workspaceId),
          orders: request.repo.listBillingOrders(workspaceId, 500),
          now,
        }),
      };
    }

    const { snapshot, evaluations, alertRecords, billingEvaluations, billingAlertRecords } = evaluate(request);
    return {
      body: {
        schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
        generatedAt: snapshot.generatedAt,
        definitions: SLO_DEFINITIONS,
        evaluations,
        alerts: alertRecords,
        billing: {
          definitions: BILLING_SLO_DEFINITIONS,
          evaluations: billingEvaluations,
          alerts: billingAlertRecords,
        },
        snapshot,
      },
    };
  });

  router.get("/api/v1/observability/alerts", async (request) => {
    const { evaluations, alertRecords, billingEvaluations, billingAlertRecords } = evaluate(request);
    return {
      body: {
        schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
        generatedAt: request.now().toISOString(),
        evaluations,
        alerts: alertRecords,
        billing: {
          definitions: BILLING_SLO_DEFINITIONS,
          evaluations: billingEvaluations,
          alerts: billingAlertRecords,
        },
      },
    };
  });
}
