/**
 * Subscription reconciliation scheduler and operational metrics (T-309).
 *
 * The provider client is always an injected fake here — no live Razorpay call
 * is made. Assertions track the failure modes that matter: drift that must be
 * repaired (activate the entitled, downgrade the cancelled/expired), drift
 * that must be flagged and never guessed (unknown status, wrong payload,
 * entitled-without-a-period), one append-only audit record per action, and
 * the metrics/alerts an operator would actually watch.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import { Router } from "../src/http/router.ts";
import type { AppContext } from "../src/http/context.ts";
import { newId, randomToken } from "../src/lib/crypto.ts";
import { entitlementAccessEndsAtMs, hasPaidAccess } from "../src/billing/entitlements.ts";
import { reconcileEntitlements } from "../src/billing/reconcile.ts";
import { RazorpayApiError } from "../src/billing/razorpay-api.ts";
import {
  BillingReconciliationScheduler,
  billingReconciliationEnabled,
  startBillingReconciliationScheduler,
} from "../src/billing/scheduler.ts";
import { AlertEvaluator } from "../src/observability/alerts.ts";
import { MetricsRegistry } from "../src/observability/metrics.ts";
import { BILLING_SLO_DEFINITIONS, evaluateSlos } from "../src/observability/slo.ts";
import { startServer } from "../src/server.ts";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");
const NOW_ISO = new Date(NOW_MS).toISOString();
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function isoOffset(ms: number): string {
  return new Date(NOW_MS + ms).toISOString();
}

function secOffset(ms: number): number {
  return Math.floor((NOW_MS + ms) / 1000);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function pollUntil(condition: () => boolean, deadlineMs: number, label: string): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

interface Rig {
  repo: Repository;
  ctx: AppContext;
  metrics: MetricsRegistry;
  alerts: AlertEvaluator;
  config: AppConfig;
}

function makeRig(configOverrides: Partial<AppConfig> = {}): Rig {
  const repo = new Repository(":memory:");
  const config: AppConfig = { ...loadConfig({} as NodeJS.ProcessEnv), ...configOverrides };
  const metrics = new MetricsRegistry();
  const alerts = new AlertEvaluator();
  const ctx: AppContext = {
    config,
    repo,
    events: new EventBus(),
    router: new Router(),
    now: () => new Date(NOW_MS),
    metrics,
    alerts,
  };
  return { repo, ctx, metrics, alerts, config };
}

function seedWorkspace(rig: Rig): string {
  const user = rig.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Reconciliation Tester",
    passwordHash: "unused-in-this-slice",
    createdAt: NOW_ISO,
  });
  const workspace = rig.repo.createWorkspace({
    id: newId("wsp"),
    name: "Reconciliation workspace",
    slug: `recon-${randomToken(6).toLowerCase()}`,
    createdBy: user.id,
    createdAt: NOW_ISO,
  });
  return workspace.id;
}

interface EntitlementSeed {
  providerStatus?: string;
  currentEnd?: string | null;
  paidCount?: number;
  graceDays?: number;
  lastSyncedAt?: string | null;
  updatedAt?: string;
}

function seedEntitlement(rig: Rig, workspaceId: string, subscriptionId: string, seed: EntitlementSeed = {}) {
  const input: Parameters<Repository["upsertWorkspaceEntitlement"]>[0] = {
    workspaceId,
    provider: "razorpay",
    plan: "team",
    subscriptionId,
    providerStatus: seed.providerStatus ?? "active",
    currentEnd: seed.currentEnd === undefined ? isoOffset(30 * DAY_MS) : seed.currentEnd,
    paidCount: seed.paidCount ?? 2,
    graceDays: seed.graceDays ?? 2,
    lastSyncedAt: seed.lastSyncedAt === undefined ? isoOffset(-HOUR_MS) : seed.lastSyncedAt,
    updatedAt: seed.updatedAt ?? isoOffset(-HOUR_MS),
  };
  return rig.repo.upsertWorkspaceEntitlement(input);
}

/** A Razorpay-shaped subscription entity; `endOffsetMs: null` omits the paid period entirely. */
function providerEntity(
  subscriptionId: string,
  status: string,
  opts: { endOffsetMs?: number | null; paidCount?: number } = {},
): Record<string, unknown> {
  const entity: Record<string, unknown> = {
    id: subscriptionId,
    status,
    paid_count: opts.paidCount ?? 2,
  };
  const end = opts.endOffsetMs === undefined ? 30 * DAY_MS : opts.endOffsetMs;
  if (end !== null) entity.current_end = secOffset(end);
  return entity;
}

function fakeFetch(handlers: Record<string, Record<string, unknown> | Error>, calls: string[] = []) {
  return async (id: string): Promise<Record<string, unknown>> => {
    calls.push(id);
    const handler = handlers[id];
    if (handler instanceof Error) throw handler;
    if (!handler) throw new Error(`no fake provider entity for ${id}`);
    return handler;
  };
}

describe("billing reconciliation", () => {
  it("confirms a drift-free row without repairing or auditing, refreshes its sync stamp, and is idempotent", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_clean");
      const fetchSubscription = fakeFetch({ sub_clean: providerEntity("sub_clean", "active") });

      const first = await reconcileEntitlements(rig.ctx, { fetchSubscription });
      assert.equal(first.checked, 1);
      assert.equal(first.repaired, 0);
      assert.equal(first.drifted, 0);
      assert.equal(first.unresolved.length, 0);
      assert.equal(first.failed.length, 0);
      assert.equal(first.audits.length, 0);
      assert.equal(rig.repo.listBillingReconciliationAudit().length, 0);

      const row = rig.repo.workspaceEntitlement(workspaceId);
      assert.equal(row?.providerStatus, "active");
      assert.equal(row?.lastSyncedAt, NOW_ISO, "a verified row gets a fresh sync stamp");
      assert.equal(hasPaidAccess(row, NOW_MS), true);

      const billing = rig.metrics.snapshot(new Date(NOW_MS)).billing;
      assert.equal(billing.runsTotal, 1);
      assert.equal(billing.driftFoundTotal, 0);
      assert.equal(billing.driftRepairedTotal, 0);
      assert.equal(billing.unresolvedMismatches, 0);
      assert.equal(billing.entitlementAgeSeconds, 0);
      assert.equal(billing.lastRunAt, NOW_ISO);

      // Idempotent: the same provider state again changes nothing at all.
      const second = await reconcileEntitlements(rig.ctx, { fetchSubscription });
      assert.equal(second.repaired, 0);
      assert.equal(second.drifted, 0);
      assert.equal(second.audits.length, 0);
      assert.equal(rig.repo.listBillingReconciliationAudit().length, 0);
      assert.equal(rig.metrics.snapshot(new Date(NOW_MS)).billing.runsTotal, 2);
    } finally {
      rig.repo.close();
    }
  });

  it("activates an entitled subscription the webhooks missed, with an audit record and grant metrics", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_grant", {
        providerStatus: "created",
        currentEnd: null,
        paidCount: 0,
      });

      const report = await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_grant: providerEntity("sub_grant", "active", { paidCount: 1 }),
        }),
      });
      assert.equal(report.repaired, 1);
      assert.equal(report.drifted, 1);
      assert.equal(report.unsafe.length, 0);

      const row = rig.repo.workspaceEntitlement(workspaceId);
      assert.equal(row?.providerStatus, "active");
      assert.equal(row?.currentEnd, isoOffset(30 * DAY_MS));
      assert.equal(row?.paidCount, 1);
      assert.equal(hasPaidAccess(row, NOW_MS), true);
      assert.equal(rig.repo.workspacePlan(workspaceId)?.plan, "team");

      assert.equal(report.audits.length, 1);
      const audit = report.audits[0];
      assert.equal(audit?.runId, report.runId);
      assert.equal(audit?.workspaceId, workspaceId);
      assert.equal(audit?.subscriptionId, "sub_grant");
      assert.equal(audit?.action, "repaired");
      assert.equal(audit?.direction, "grant");
      assert.equal(audit?.reason, "provider_status_changed");
      assert.equal(audit?.fromStatus, "created");
      assert.equal(audit?.toStatus, "active");
      assert.equal(audit?.fromCurrentEnd, null);
      assert.equal(audit?.toCurrentEnd, isoOffset(30 * DAY_MS));
      assert.equal(audit?.fromPaidCount, 0);
      assert.equal(audit?.toPaidCount, 1);
      assert.equal(audit?.checkedAt, NOW_ISO);
      assert.equal(rig.repo.listBillingReconciliationAudit({ workspaceId }).length, 1);

      // The audit log is append-only at the database level too.
      assert.throws(
        () => rig.repo.db.prepare("UPDATE billing_reconciliation_audit SET reason = 'x'").run(),
        /append-only/,
      );

      assert.equal(rig.metrics.counterValue("dirgha_billing_reconciliation_runs_total"), 1);
      assert.equal(rig.metrics.counterValue("dirgha_billing_reconciliation_drift_found_total"), 1);
      assert.equal(
        rig.metrics.counterValue("dirgha_billing_reconciliation_drift_repaired_total", { direction: "grant" }),
        1,
      );
    } finally {
      rig.repo.close();
    }
  });

  it("extends a paid period the webhooks missed (update repair, no access change)", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_extend", {
        currentEnd: isoOffset(10 * DAY_MS),
        paidCount: 1,
      });

      const report = await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_extend: providerEntity("sub_extend", "active", { endOffsetMs: 40 * DAY_MS, paidCount: 2 }),
        }),
      });
      assert.equal(report.repaired, 1);
      assert.equal(report.unsafe.length, 0);
      const row = rig.repo.workspaceEntitlement(workspaceId);
      assert.equal(row?.currentEnd, isoOffset(40 * DAY_MS));
      assert.equal(row?.paidCount, 2);
      assert.equal(report.audits[0]?.direction, "update");
      assert.equal(report.audits[0]?.reason, "provider_period_end_changed");
      assert.equal(hasPaidAccess(row, NOW_MS), true);
    } finally {
      rig.repo.close();
    }
  });

  it("downgrades a cancelled subscription past its paid end: revoke, unsafe drift, plan downgraded", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      rig.repo.ensureWorkspacePlan(workspaceId, NOW_ISO);
      // One day past the paid end is inside the 2-day grace, so locally the
      // workspace still reads paid. The provider says cancelled: revoke.
      seedEntitlement(rig, workspaceId, "sub_cancelled", {
        currentEnd: isoOffset(-DAY_MS),
        paidCount: 1,
      });
      assert.equal(hasPaidAccess(rig.repo.workspaceEntitlement(workspaceId), NOW_MS), true);

      const report = await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_cancelled: providerEntity("sub_cancelled", "cancelled", {
            endOffsetMs: -DAY_MS,
            paidCount: 1,
          }),
        }),
      });
      assert.equal(report.repaired, 1);
      assert.deepEqual(
        report.unsafe.map((drift) => [drift.workspaceId, drift.toStatus, drift.direction]),
        [[workspaceId, "cancelled", "revoke"]],
      );
      assert.equal(report.audits[0]?.direction, "revoke");

      const row = rig.repo.workspaceEntitlement(workspaceId);
      assert.equal(row?.providerStatus, "cancelled");
      assert.equal(row?.graceDays, 0, "a closed period keeps no grace");
      assert.equal(hasPaidAccess(row, NOW_MS), false);
      const plan = rig.repo.workspacePlan(workspaceId);
      assert.equal(plan?.plan, "community");
      assert.equal(plan?.status, "canceled");
      assert.equal(
        rig.metrics.counterValue("dirgha_billing_reconciliation_drift_repaired_total", { direction: "revoke" }),
        1,
      );
    } finally {
      rig.repo.close();
    }
  });

  it("mirrors a cancellation inside the paid period without revoking early or adding grace", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_cancel_future", {
        currentEnd: isoOffset(10 * DAY_MS),
        paidCount: 1,
        graceDays: 2,
      });

      const report = await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_cancel_future: providerEntity("sub_cancel_future", "cancelled", {
            endOffsetMs: 10 * DAY_MS,
            paidCount: 1,
          }),
        }),
      });
      assert.equal(report.repaired, 1);
      assert.equal(report.unsafe.length, 0, "access continues to the paid end, so nothing was revoked");
      assert.equal(report.audits[0]?.direction, "update");

      const row = rig.repo.workspaceEntitlement(workspaceId);
      assert.equal(row?.providerStatus, "cancelled");
      assert.equal(hasPaidAccess(row, NOW_MS), true);
      assert.equal(
        entitlementAccessEndsAtMs(row),
        NOW_MS + 10 * DAY_MS,
        "cancelled access ends exactly at the paid end — the 2 grace days must not extend it",
      );
    } finally {
      rig.repo.close();
    }
  });

  it("flags an unknown provider status instead of guessing, leaving the row untouched", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_unknown");
      const before = rig.repo.workspaceEntitlement(workspaceId);

      const report = await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_unknown: providerEntity("sub_unknown", "mystery_status"),
        }),
      });
      assert.equal(report.repaired, 0);
      assert.equal(report.drifted, 1);
      assert.equal(report.unresolved.length, 1);
      assert.equal(report.unresolved[0]?.reason, "provider_status_unknown");
      assert.equal(report.unresolved[0]?.providerStatus, "mystery_status");
      assert.equal(report.unresolved[0]?.localStatus, "active");

      assert.deepEqual(rig.repo.workspaceEntitlement(workspaceId), before, "an undecidable row is never rewritten");

      assert.equal(report.audits.length, 1);
      assert.equal(report.audits[0]?.action, "unresolved");
      assert.equal(report.audits[0]?.direction, null);
      assert.equal(report.audits[0]?.reason, "provider_status_unknown");
      assert.equal(report.audits[0]?.toStatus, "mystery_status");

      const billing = rig.metrics.snapshot(new Date(NOW_MS)).billing;
      assert.equal(billing.unresolvedMismatches, 1);
      assert.equal(billing.unresolvedTotal, 1);
      assert.equal(rig.metrics.counterValue("dirgha_billing_reconciliation_unresolved_total"), 1);
    } finally {
      rig.repo.close();
    }
  });

  it("flags a payload written for a different subscription and applies nothing from it", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_mine", { paidCount: 2 });
      const before = rig.repo.workspaceEntitlement(workspaceId);

      // A swapped/polluted payload: another subscription, cancelled, long past
      // its end. Applied naively this would revoke a paying workspace.
      const report = await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_mine: providerEntity("sub_other", "cancelled", { endOffsetMs: -5 * DAY_MS, paidCount: 9 }),
        }),
      });
      assert.equal(report.repaired, 0);
      assert.equal(report.unresolved[0]?.reason, "subscription_id_mismatch");
      assert.deepEqual(rig.repo.workspaceEntitlement(workspaceId), before);
      assert.equal(hasPaidAccess(rig.repo.workspaceEntitlement(workspaceId), NOW_MS), true);
      assert.equal(report.audits[0]?.action, "unresolved");
      assert.equal(report.audits[0]?.toStatus, "cancelled", "the payload is recorded for a human, just not applied");
    } finally {
      rig.repo.close();
    }
  });

  it("flags an entitled status with no reported period, and a missing status, without touching either row", async () => {
    const rig = makeRig();
    try {
      const wsActive = seedWorkspace(rig);
      const wsMissing = seedWorkspace(rig);
      seedEntitlement(rig, wsActive, "sub_no_period");
      seedEntitlement(rig, wsMissing, "sub_no_status");
      const beforeActive = rig.repo.workspaceEntitlement(wsActive);
      const beforeMissing = rig.repo.workspaceEntitlement(wsMissing);

      const report = await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_no_period: providerEntity("sub_no_period", "active", { endOffsetMs: null }),
          sub_no_status: { id: "sub_no_status", paid_count: 2 },
        }),
      });
      assert.equal(report.repaired, 0);
      assert.equal(report.drifted, 2);
      assert.deepEqual(
        report.unresolved.map((mismatch) => mismatch.reason).sort(),
        ["provider_period_missing", "provider_status_missing"],
      );
      assert.deepEqual(rig.repo.workspaceEntitlement(wsActive), beforeActive);
      assert.deepEqual(rig.repo.workspaceEntitlement(wsMissing), beforeMissing);
      assert.equal(report.audits.filter((audit) => audit.action === "unresolved").length, 2);
    } finally {
      rig.repo.close();
    }
  });

  it("records a failed provider read as failed plus audit, and still counts the run", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_down");
      const before = rig.repo.workspaceEntitlement(workspaceId);

      const report = await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_down: new RazorpayApiError("provider_unavailable", "Razorpay could not be reached", 502),
        }),
      });
      assert.equal(report.checked, 1);
      assert.equal(report.failed.length, 1);
      assert.equal(report.failed[0]?.error, "provider_unavailable");
      assert.equal(report.repaired, 0);
      assert.equal(report.unresolved.length, 0);
      assert.deepEqual(rig.repo.workspaceEntitlement(workspaceId), before);

      assert.equal(report.audits.length, 1);
      assert.equal(report.audits[0]?.action, "failed");
      assert.equal(report.audits[0]?.reason, "provider_unavailable");

      const billing = rig.metrics.snapshot(new Date(NOW_MS)).billing;
      assert.equal(billing.runsTotal, 1);
      assert.equal(billing.unresolvedMismatches, 0);
      assert.equal(billing.entitlementAgeSeconds, HOUR_MS / 1000, "an unread row keeps ageing");
    } finally {
      rig.repo.close();
    }
  });

  it("keeps entitlement age honest — verified rows reset, undecided rows keep ageing — and alerts on both", async () => {
    const rig = makeRig();
    try {
      const wsOk = seedWorkspace(rig);
      const wsStuck = seedWorkspace(rig);
      seedEntitlement(rig, wsOk, "sub_age_ok", { lastSyncedAt: isoOffset(-HOUR_MS) });
      seedEntitlement(rig, wsStuck, "sub_age_stuck", {
        lastSyncedAt: isoOffset(-49 * HOUR_MS),
        updatedAt: isoOffset(-49 * HOUR_MS),
      });

      await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_age_ok: providerEntity("sub_age_ok", "active"),
          sub_age_stuck: providerEntity("sub_age_stuck", "mystery_status"),
        }),
      });

      const snapshot = rig.metrics.snapshot(new Date(NOW_MS));
      assert.equal(snapshot.billing.unresolvedMismatches, 1);
      assert.equal(snapshot.billing.entitlementAgeSeconds, 49 * 3600);

      const evaluations = evaluateSlos(snapshot, BILLING_SLO_DEFINITIONS);
      assert.equal(
        evaluations.find((entry) => entry.id === "billing_reconciliation_unresolved")?.status,
        "breach",
      );
      assert.equal(evaluations.find((entry) => entry.id === "billing_entitlement_age")?.status, "breach");

      const alerts = rig.alerts.evaluateBilling(evaluations, new Date(NOW_MS));
      assert.equal(alerts.find((entry) => entry.sloId === "billing_reconciliation_unresolved")?.state, "breach");
      assert.equal(alerts.find((entry) => entry.sloId === "billing_reconciliation_unresolved")?.currentValue, 1);
      assert.equal(alerts.find((entry) => entry.sloId === "billing_entitlement_age")?.state, "breach");
      assert.equal(alerts.find((entry) => entry.sloId === "billing_entitlement_age")?.currentValue, 49 * 3600);

      // No run yet: honestly no data, alerting warn — never a fabricated pass.
      const fresh = new MetricsRegistry();
      const freshEvaluations = evaluateSlos(fresh.snapshot(new Date(NOW_MS)), BILLING_SLO_DEFINITIONS);
      assert.ok(freshEvaluations.every((entry) => entry.status === "insufficient_data"));
      const freshAlerts = new AlertEvaluator().evaluateBilling(freshEvaluations, new Date(NOW_MS));
      assert.ok(freshAlerts.every((entry) => entry.state === "warn"));

      // A fully verified run is within target on both billing SLOs.
      const healthy = makeRig();
      try {
        const wsHealthy = seedWorkspace(healthy);
        seedEntitlement(healthy, wsHealthy, "sub_healthy");
        await reconcileEntitlements(healthy.ctx, {
          fetchSubscription: fakeFetch({ sub_healthy: providerEntity("sub_healthy", "active") }),
        });
        const healthySnapshot = healthy.metrics.snapshot(new Date(NOW_MS));
        const healthyEvaluations = evaluateSlos(healthySnapshot, BILLING_SLO_DEFINITIONS);
        assert.ok(healthyEvaluations.every((entry) => entry.status === "within"), JSON.stringify(healthyEvaluations));
        const healthyAlerts = healthy.alerts.evaluateBilling(healthyEvaluations, new Date(NOW_MS));
        assert.ok(healthyAlerts.every((entry) => entry.state === "ok"));
      } finally {
        healthy.repo.close();
      }
    } finally {
      rig.repo.close();
    }
  });

  it("exposes reconciliation runs, drift, repairs, unresolved mismatches and entitlement age in Prometheus text", async () => {
    const rig = makeRig();
    try {
      const wsGrant = seedWorkspace(rig);
      const wsUnknown = seedWorkspace(rig);
      seedEntitlement(rig, wsGrant, "sub_metric_grant", {
        providerStatus: "created",
        currentEnd: null,
        paidCount: 0,
      });
      seedEntitlement(rig, wsUnknown, "sub_metric_unknown");
      await reconcileEntitlements(rig.ctx, {
        fetchSubscription: fakeFetch({
          sub_metric_grant: providerEntity("sub_metric_grant", "active", { paidCount: 1 }),
          sub_metric_unknown: providerEntity("sub_metric_unknown", "mystery_status"),
        }),
      });

      const text = rig.metrics.exposePrometheus(new Date(NOW_MS));
      assert.ok(text.includes("dirgha_billing_reconciliation_runs_total 1"), text);
      assert.ok(text.includes("dirgha_billing_reconciliation_drift_found_total 2"), text);
      assert.ok(text.includes('dirgha_billing_reconciliation_drift_repaired_total{direction="grant"} 1'), text);
      assert.ok(text.includes("dirgha_billing_reconciliation_unresolved_total 1"), text);
      assert.ok(text.includes("dirgha_billing_reconciliation_unresolved_mismatches 1"), text);
      assert.ok(text.includes("dirgha_billing_entitlement_age_seconds 3600"), text);
      assert.ok(
        text.includes(`dirgha_billing_reconciliation_last_run_timestamp_seconds ${Math.floor(NOW_MS / 1000)}`),
        text,
      );
      for (const line of text.split("\n").filter(Boolean)) {
        assert.ok(line.startsWith("#") || line.startsWith("dirgha_"), `unexpected exposition line: ${line}`);
      }

      // Before any run: no billing gauge lines at all, matching the audit gauges' honesty.
      const fresh = new MetricsRegistry().exposePrometheus(new Date(NOW_MS));
      assert.ok(!/^dirgha_billing_reconciliation_unresolved_mismatches /m.test(fresh));
      assert.ok(!/^dirgha_billing_entitlement_age_seconds /m.test(fresh));
    } finally {
      rig.repo.close();
    }
  });
});

describe("billing reconciliation scheduler", () => {
  it("is gated by config, off by default, with env parsing", async () => {
    const rig = makeRig();
    try {
      assert.equal(billingReconciliationEnabled(rig.config), false);
      assert.equal(startBillingReconciliationScheduler(rig.ctx), null);

      const parsed = loadConfig({
        DIRGHA_BILLING_RECONCILIATION_ENABLED: "1",
        DIRGHA_BILLING_RECONCILIATION_INTERVAL_MS: "1234",
      } as NodeJS.ProcessEnv);
      assert.equal(parsed.billing.reconciliationEnabled, true);
      assert.equal(parsed.billing.reconciliationIntervalMs, 1234);
      assert.equal(billingReconciliationEnabled(parsed), true);

      // A hand-built config that never set the fields is off, not on.
      const handBuilt: AppConfig = {
        ...rig.config,
        billing: { ...rig.config.billing, reconciliationEnabled: undefined, reconciliationIntervalMs: undefined },
      };
      assert.equal(billingReconciliationEnabled(handBuilt), false);
      assert.equal(startBillingReconciliationScheduler({ ...rig.ctx, config: handBuilt }), null);

      const enabledRig = makeRig({
        billing: {
          ...rig.config.billing,
          reconciliationEnabled: true,
          reconciliationIntervalMs: 60_000,
        },
      });
      try {
        const scheduler = startBillingReconciliationScheduler(enabledRig.ctx);
        assert.ok(scheduler);
        assert.equal(scheduler.running, true);
        assert.equal(scheduler.intervalMs, 60_000);
        scheduler.stop();
        assert.equal(scheduler.running, false);
      } finally {
        enabledRig.repo.close();
      }
    } finally {
      rig.repo.close();
    }
  });

  it("start/stop are idempotent and runOnce repairs once then no-ops", async () => {
    const rig = makeRig();
    const scheduler = new BillingReconciliationScheduler(rig.ctx, { intervalMs: 3_600_000 });
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_sched", { providerStatus: "created", currentEnd: null, paidCount: 0 });
      const calls: string[] = [];
      const reports: number[] = [];
      const timed = new BillingReconciliationScheduler(rig.ctx, {
        intervalMs: 3_600_000,
        fetchSubscription: fakeFetch(
          { sub_sched: providerEntity("sub_sched", "active", { paidCount: 1 }) },
          calls,
        ),
        onReport: (report) => reports.push(report.repaired),
      });
      assert.equal(timed.running, false);
      timed.start();
      timed.start();
      assert.equal(timed.running, true);

      const first = await timed.runOnce();
      assert.equal(first.repaired, 1);
      const second = await timed.runOnce();
      assert.equal(second.repaired, 0, "a second sweep over repaired state is a no-op");
      assert.equal(calls.length, 2);
      assert.deepEqual(reports, [1, 0]);

      timed.stop();
      timed.stop();
      assert.equal(timed.running, false);
      assert.equal(rig.repo.listBillingReconciliationAudit().length, 1, "only the one repair was audited");
    } finally {
      scheduler.stop();
      rig.repo.close();
    }
  });

  it("concurrent runOnce calls join a single in-flight sweep", async () => {
    const rig = makeRig();
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_overlap", { providerStatus: "created", currentEnd: null, paidCount: 0 });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const scheduler = new BillingReconciliationScheduler(rig.ctx, {
        intervalMs: 3_600_000,
        fetchSubscription: async (id: string) => {
          calls += 1;
          await gate;
          return providerEntity(id, "active", { paidCount: 1 });
        },
      });

      const p1 = scheduler.runOnce();
      const p2 = scheduler.runOnce();
      assert.strictEqual(p1, p2, "the second caller joins the in-flight sweep");
      assert.equal(scheduler.inFlight, true);
      release();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.repaired, 1);
      assert.equal(r2, r1);
      assert.equal(calls, 1);
      assert.equal(scheduler.inFlight, false);
    } finally {
      rig.repo.close();
    }
  });

  it("ticks on the interval until stopped", async () => {
    const rig = makeRig();
    const scheduler = new BillingReconciliationScheduler(rig.ctx, { intervalMs: 10 });
    try {
      const workspaceId = seedWorkspace(rig);
      seedEntitlement(rig, workspaceId, "sub_tick", { providerStatus: "created", currentEnd: null, paidCount: 0 });
      const calls: string[] = [];
      const timed = new BillingReconciliationScheduler(rig.ctx, {
        intervalMs: 10,
        fetchSubscription: fakeFetch(
          { sub_tick: providerEntity("sub_tick", "active", { paidCount: 1 }) },
          calls,
        ),
      });
      timed.start();
      try {
        await pollUntil(() => calls.length >= 1, 3_000, "the first interval tick");
        await pollUntil(
          () => rig.metrics.snapshot(new Date(NOW_MS)).billing.runsTotal >= 1,
          3_000,
          "a recorded reconciliation run",
        );
        assert.equal(hasPaidAccess(rig.repo.workspaceEntitlement(workspaceId), NOW_MS), true);
      } finally {
        timed.stop();
      }
      const callsAtStop = calls.length;
      await sleep(50);
      assert.equal(calls.length, callsAtStop, "no ticks after stop");
      scheduler.stop();
    } finally {
      rig.repo.close();
    }
  });

  it("the real server starts the scheduler when enabled (runs visible at /metrics)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-billing-recon-"));
    const port = await (async (): Promise<number> => {
      const probe = createServer();
      await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
      const free = (probe.address() as AddressInfo).port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      return free;
    })();
    const base = loadConfig({} as NodeJS.ProcessEnv);
    const config: AppConfig = {
      ...base,
      host: "127.0.0.1",
      port,
      dbPath: join(dir, "test.sqlite"),
      billing: { ...base.billing, reconciliationEnabled: true, reconciliationIntervalMs: 25 },
    };
    const running = await startServer(config);
    try {
      let sawRun = false;
      const deadline = Date.now() + 5_000;
      while (!sawRun && Date.now() < deadline) {
        const response = await fetch(`${running.url}/metrics`);
        const text = await response.text();
        const match = /dirgha_billing_reconciliation_runs_total (\d+)/.exec(text);
        sawRun = match !== null && Number(match[1]) >= 1;
        if (!sawRun) await sleep(25);
      }
      assert.ok(sawRun, "the server-started scheduler completed at least one run");
    } finally {
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
