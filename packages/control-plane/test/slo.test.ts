/**
 * Operator SLO snapshot: pure evaluation and the authenticated HTTP contract.
 * All fixtures are local; no provider or network service is contacted.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MetricsRegistry } from "../src/observability/metrics.ts";
import {
  OPERATOR_SLO_TARGETS,
  SLO_DEFINITIONS,
  buildOperatorSloSnapshot,
  evaluateOperatorSlo,
  type OperatorSloMeasurements,
  type OperatorSloSnapshot,
} from "../src/observability/slo.ts";
import type { BillingOrderRow } from "../src/types.ts";
import type { QuotaView } from "../src/chat/quota.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const NOW = new Date("2026-12-16T12:00:00.000Z");
const QUOTA: QuotaView = { used: 0, limit: 10, remaining: 10, paid: false, plan: "community" };
const HEALTHY: OperatorSloMeasurements = {
  requests: 1000,
  availability: 0.999,
  errorRate: 0.001,
  p95LatencyMs: 1000,
};

function reasonCodes(snapshot: OperatorSloSnapshot): string[] {
  return snapshot.reasons.map((reason) => reason.code);
}

function order(overrides: Partial<BillingOrderRow> = {}): BillingOrderRow {
  return {
    id: "ord_fixture",
    workspaceId: "wsp_fixture",
    provider: "stripe",
    kind: "sovereign-pilot",
    amountMinor: 14900,
    currency: "USD",
    status: "paid",
    externalId: null,
    checkoutUrl: null,
    createdBy: "usr_fixture",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...overrides,
  };
}

function registryWithHealthyTraffic(): MetricsRegistry {
  const registry = new MetricsRegistry();
  for (let i = 0; i < 1000; i += 1) {
    registry.recordRequest({
      method: "GET",
      route: "/api/health",
      status: i === 0 ? 500 : 200,
      durationMs: i === 0 ? 2000 : 1000,
    });
  }
  return registry;
}

describe("operator SLO evaluator", () => {
  test("targets are derived from the existing service SLO definitions", () => {
    const availability = SLO_DEFINITIONS.find((entry) => entry.id === "availability");
    const latency = SLO_DEFINITIONS.find((entry) => entry.id === "p95_latency");
    const errorRate = SLO_DEFINITIONS.find((entry) => entry.id === "error_rate");
    assert.ok(availability && latency && errorRate);
    assert.deepEqual(OPERATOR_SLO_TARGETS, {
      availability: availability.target,
      latencyP95Ms: latency.target * 1000,
      errorRate: errorRate.target,
    });
  });

  test("healthy and inclusive target boundaries", () => {
    assert.deepEqual(evaluateOperatorSlo(HEALTHY), { status: "healthy", reasons: [] });
    assert.deepEqual(evaluateOperatorSlo({ ...HEALTHY, errorRate: OPERATOR_SLO_TARGETS.errorRate }), {
      status: "healthy",
      reasons: [],
    });
    assert.deepEqual(
      evaluateOperatorSlo({ ...HEALTHY, availability: 1, errorRate: 0, p95LatencyMs: 0 }),
      { status: "healthy", reasons: [] },
    );
  });

  test("each target breach degrades the snapshot", () => {
    const cases: Array<[Partial<OperatorSloMeasurements>, string]> = [
      [{ availability: OPERATOR_SLO_TARGETS.availability - 0.0001 }, "availability_breached"],
      [{ errorRate: OPERATOR_SLO_TARGETS.errorRate + 0.0001 }, "error_rate_breached"],
      [{ p95LatencyMs: OPERATOR_SLO_TARGETS.latencyP95Ms + 0.1 }, "latency_p95_breached"],
    ];
    for (const [overrides, code] of cases) {
      const result = evaluateOperatorSlo({ ...HEALTHY, ...overrides });
      assert.equal(result.status, "degraded", code);
      assert.ok(result.reasons.some((reason) => reason.code === code), code);
    }
  });

  test("missing or invalid measurements are unknown, never zero or healthy", () => {
    const empty: OperatorSloMeasurements = {
      requests: null,
      availability: null,
      errorRate: null,
      p95LatencyMs: null,
    };
    const result = evaluateOperatorSlo(empty);
    assert.equal(result.status, "unknown");
    assert.deepEqual(
      result.reasons.map((reason) => reason.code),
      ["requests_unavailable", "availability_unavailable", "error_rate_unavailable", "latency_unavailable"],
    );
    assert.equal(evaluateOperatorSlo({ ...HEALTHY, requests: 0 }).status, "unknown");
    assert.equal(evaluateOperatorSlo({ ...HEALTHY, p95LatencyMs: Number.NaN }).status, "unknown");
    assert.equal(evaluateOperatorSlo({ ...HEALTHY, availability: 1.1 }).status, "unknown");
    assert.equal(evaluateOperatorSlo({ ...HEALTHY, errorRate: -0.1 }).status, "unknown");
  });

  test("a known breach takes precedence over another missing measurement", () => {
    const result = evaluateOperatorSlo({
      requests: 10,
      availability: 0.5,
      errorRate: null,
      p95LatencyMs: null,
    });
    assert.equal(result.status, "degraded");
    assert.ok(result.reasons.some((reason) => reason.code === "availability_breached"));
  });
});

describe("operator snapshot construction", () => {
  test("an empty registry returns null measurements and explicit reasons", () => {
    const registry = new MetricsRegistry({ startedAt: new Date(NOW.getTime() - 3_600_000) });
    const snapshot = buildOperatorSloSnapshot({
      metrics: registry.snapshot(NOW),
      quota: QUOTA,
      orders: [],
      now: NOW,
    });
    assert.equal(snapshot.windowSeconds, 3600);
    assert.equal(snapshot.requests, null);
    assert.equal(snapshot.availability, null);
    assert.equal(snapshot.errorRate, null);
    assert.equal(snapshot.p50LatencyMs, null);
    assert.equal(snapshot.p95LatencyMs, null);
    assert.equal(snapshot.status, "unknown");
    assert.ok(!reasonCodes(snapshot).includes("window_unknown"));
    assert.ok(reasonCodes(snapshot).includes("metrics_process_scope"));
    assert.ok(reasonCodes(snapshot).includes("spend_no_paid_orders"));
    assert.equal(snapshot.spend.amount, null);
    assert.equal(snapshot.spend.currency, null);
  });

  test("converts retained latency observations to milliseconds and evaluates health", () => {
    const snapshot = buildOperatorSloSnapshot({
      metrics: registryWithHealthyTraffic().snapshot(NOW),
      quota: QUOTA,
      orders: [],
      now: NOW,
    });
    assert.equal(snapshot.requests, 1000);
    assert.equal(snapshot.availability, 0.999);
    assert.equal(snapshot.errorRate, 0.001);
    assert.equal(snapshot.p50LatencyMs, 1000);
    assert.equal(snapshot.p95LatencyMs, 1000);
    assert.equal(snapshot.status, "healthy");
  });

  test("spend sums paid orders in the UTC month and excludes pending orders", () => {
    const snapshot = buildOperatorSloSnapshot({
      metrics: registryWithHealthyTraffic().snapshot(NOW),
      quota: QUOTA,
      orders: [
        order(),
        order({ id: "ord_second", amountMinor: 4900 }),
        order({ id: "ord_pending", status: "pending", amountMinor: 999999 }),
        order({ id: "ord_old", createdAt: "2026-11-30T23:59:59.999Z", amountMinor: 999999 }),
      ],
      now: NOW,
    });
    assert.deepEqual(snapshot.spend, {
      currency: "USD",
      amount: 198,
      period: { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" },
    });
    assert.ok(!reasonCodes(snapshot).some((code) => code.startsWith("spend_")));
  });

  test("a known paid history with no orders this month reports a real zero", () => {
    const snapshot = buildOperatorSloSnapshot({
      metrics: registryWithHealthyTraffic().snapshot(NOW),
      quota: QUOTA,
      orders: [order({ createdAt: "2026-11-30T23:59:59.999Z" })],
      now: NOW,
    });
    assert.equal(snapshot.spend.amount, 0);
    assert.equal(snapshot.spend.currency, null);
    assert.ok(reasonCodes(snapshot).includes("spend_no_orders_in_period"));
  });

  test("mixed currencies and truncated history return unknown spend", () => {
    const base = {
      metrics: registryWithHealthyTraffic().snapshot(NOW),
      quota: QUOTA,
      now: NOW,
    };
    const mixed = buildOperatorSloSnapshot({
      ...base,
      orders: [order(), order({ id: "ord_eur", currency: "EUR" })],
    });
    assert.equal(mixed.spend.amount, null);
    assert.equal(mixed.spend.currency, null);
    assert.ok(reasonCodes(mixed).includes("spend_mixed_currencies"));

    const truncated = buildOperatorSloSnapshot({
      ...base,
      orders: Array.from({ length: 500 }, (_, index) => order({ id: `ord_${index}`, status: "pending" })),
    });
    assert.equal(truncated.spend.amount, null);
    assert.ok(reasonCodes(truncated).includes("spend_history_truncated"));
  });

  test("invalid paid-order data returns unknown spend", () => {
    const snapshot = buildOperatorSloSnapshot({
      metrics: registryWithHealthyTraffic().snapshot(NOW),
      quota: QUOTA,
      orders: [order({ amountMinor: -1 })],
      now: NOW,
    });
    assert.equal(snapshot.spend.amount, null);
    assert.ok(reasonCodes(snapshot).includes("spend_invalid_order"));
  });

  test("an exhausted quota is visible without changing service health", () => {
    const snapshot = buildOperatorSloSnapshot({
      metrics: registryWithHealthyTraffic().snapshot(NOW),
      quota: { ...QUOTA, used: 10, remaining: 0 },
      orders: [],
      now: NOW,
    });
    assert.equal(snapshot.status, "healthy");
    assert.equal(snapshot.quota.remaining, 0);
    assert.ok(reasonCodes(snapshot).includes("quota_exhausted"));
  });
});

async function workspaceFixture(server: TestServer): Promise<{
  owner: AuthSession;
  workspaceId: string;
}> {
  const owner = await registerUser(server, `slo-owner-${Date.now()}-${Math.random()}@example.test`);
  const workspace = await createWorkspace(server, owner, "SLO Workspace");
  return { owner, workspaceId: workspace.id };
}

describe("operator SLO endpoint", () => {
  test("requires identity and workspace viewer membership", async () => {
    const server = await startTestServer();
    try {
      const { owner, workspaceId } = await workspaceFixture(server);
      const outsider = await registerUser(server, `slo-outsider-${Date.now()}@example.test`);
      const path = `/api/v1/observability/slo?workspaceId=${encodeURIComponent(workspaceId)}`;

      assert.equal((await api(server.baseUrl, "GET", path)).status, 401);
      assert.equal((await api(server.baseUrl, "GET", path, { cookie: outsider.cookie })).status, 403);
      assert.equal(
        (await api(server.baseUrl, "GET", "/api/v1/observability/slo?workspaceId=", { cookie: owner.cookie })).status,
        400,
      );
    } finally {
      await server.close();
    }
  });

  test("a viewer session and viewer API token receive the operator snapshot", async () => {
    const server = await startTestServer();
    try {
      const { owner, workspaceId } = await workspaceFixture(server);
      const viewer = await registerUser(server, `slo-viewer-${Date.now()}@example.test`);
      await addMemberOrFail(server, owner, workspaceId, viewer.user.email, "viewer");
      const token = await mintTokenOrFail(server, owner, workspaceId, "slo-viewer-token", "viewer");
      const path = `/api/v1/observability/slo?workspaceId=${encodeURIComponent(workspaceId)}`;

      const response = await api<OperatorSloSnapshot>(server.baseUrl, "GET", path, { cookie: viewer.cookie });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(typeof response.body.windowSeconds, "number");
      assert.ok(response.body.windowSeconds >= 0);
      assert.ok(!reasonCodes(response.body).includes("window_unknown"));
      assert.ok(reasonCodes(response.body).includes("metrics_process_scope"));
      assert.deepEqual(response.body.targets, OPERATOR_SLO_TARGETS);
      assert.deepEqual(response.body.quota, QUOTA);
      assert.equal(response.body.spend.amount, null);
      assert.ok(reasonCodes(response.body).includes("spend_no_paid_orders"));
      assert.equal("definitions" in response.body, false);

      const asToken = await api<OperatorSloSnapshot>(server.baseUrl, "GET", path, { token: token.token });
      assert.equal(asToken.status, 200, JSON.stringify(asToken.body));
      assert.deepEqual(asToken.body.quota, QUOTA);

      const otherWorkspace = await createWorkspace(server, owner, "Other Workspace");
      const wrongWorkspace = await api<OperatorSloSnapshot>(
        server.baseUrl,
        "GET",
        `/api/v1/observability/slo?workspaceId=${encodeURIComponent(otherWorkspace.id)}`,
        { token: token.token },
      );
      assert.equal(wrongWorkspace.status, 403);
    } finally {
      await server.close();
    }
  });

  test("omitting workspaceId preserves the public aggregate SLO response", async () => {
    const server = await startTestServer();
    try {
      const response = await api<{ definitions: unknown[]; evaluations: unknown[] }>(
        server.baseUrl,
        "GET",
        "/api/v1/observability/slo",
      );
      assert.equal(response.status, 200);
      assert.equal(response.body.definitions.length, SLO_DEFINITIONS.length);
      assert.equal(response.body.evaluations.length, SLO_DEFINITIONS.length);
    } finally {
      await server.close();
    }
  });

  test("paid billing orders are visible as current-month workspace spend", async () => {
    const server = await startTestServer();
    try {
      const { owner, workspaceId } = await workspaceFixture(server);
      const now = new Date().toISOString();
      const created = server.repo.createBillingOrder({
        id: "ord_slo_http",
        workspaceId,
        provider: "stripe",
        kind: "sovereign-pilot",
        amountMinor: 14900,
        currency: "USD",
        createdBy: owner.user.id,
        createdAt: now,
      });
      server.repo.markBillingOrderPaid({ id: created.id, updatedAt: now });

      const response = await api<OperatorSloSnapshot>(
        server.baseUrl,
        "GET",
        `/api/v1/observability/slo?workspaceId=${encodeURIComponent(workspaceId)}`,
        { cookie: owner.cookie },
      );
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.spend.currency, "USD");
      assert.equal(response.body.spend.amount, 149);
      assert.ok(response.body.spend.period.start.endsWith("T00:00:00.000Z"));
    } finally {
      await server.close();
    }
  });

  test("quota exhaustion is shown in the snapshot and chat still refuses with 402", async () => {
    const server = await startTestServer();
    try {
      const { owner, workspaceId } = await workspaceFixture(server);
      server.repo.db
        .prepare(
          "INSERT INTO hosted_message_usage (user_id, count, updated_at) VALUES (?, 10, ?) ON CONFLICT(user_id) DO UPDATE SET count = 10",
        )
        .run(owner.user.id, new Date().toISOString());

      const snapshot = await api<OperatorSloSnapshot>(
        server.baseUrl,
        "GET",
        `/api/v1/observability/slo?workspaceId=${encodeURIComponent(workspaceId)}`,
        { cookie: owner.cookie },
      );
      assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
      assert.equal(snapshot.body.quota.used, 10);
      assert.equal(snapshot.body.quota.remaining, 0);
      assert.ok(reasonCodes(snapshot.body).includes("quota_exhausted"));

      const refused = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/chat/stream", {
        body: { workspaceId, message: "This must not open a stream." },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
        headers: { accept: "text/event-stream" },
      });
      assert.equal(refused.status, 402);
      assert.equal(refused.body.error, "free_limit_reached");
      assert.equal(refused.body.code, "free_limit_reached");
      assert.equal(refused.body.retryable, false);
      assert.match(String(refused.headers.get("content-type")), /^application\/json/);
      const usage = server.repo.db
        .prepare("SELECT count FROM hosted_message_usage WHERE user_id = ?")
        .get(owner.user.id) as { count: number };
      assert.equal(usage.count, 10);
    } finally {
      await server.close();
    }
  });
});
