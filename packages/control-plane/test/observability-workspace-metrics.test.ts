/**
 * Per-workspace HTTP request metrics in the control-plane metrics registry
 * and the workspace-scoped SLO snapshot.
 *
 * Unit tests pin attribution, latency quantiles, bounded memory and eviction;
 * HTTP tests boot the real router/SQLite app and prove tenant isolation,
 * authorization and that unattributed traffic never lands in a workspace.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  MAX_WORKSPACE_HISTOGRAM_OBSERVATIONS,
  MAX_WORKSPACE_SERIES,
  MetricsRegistry,
} from "../src/observability/metrics.ts";
import {
  buildOperatorSloSnapshot,
  type OperatorSloSnapshot,
} from "../src/observability/slo.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const NOW = new Date("2026-12-22T12:00:00.000Z");

interface DocExample extends Record<string, unknown> {
  workspaceMetrics: {
    workspaceId: string;
    requests: Record<string, unknown>;
    latency: Record<string, unknown>;
  };
  reasons: Array<{ code: string; message: string }>;
}

function readDocExample(): DocExample {
  const text = readFileSync(new URL("../../../docs/operations/SLO.md", import.meta.url), "utf8");
  const match = /## Response\s+```json\s+([\s\S]*?)```/.exec(text);
  assert.ok(match, "docs/operations/SLO.md must keep a JSON response example");
  return JSON.parse(match[1] as string) as DocExample;
}

function reasonCodes(snapshot: OperatorSloSnapshot): string[] {
  return snapshot.reasons.map((reason) => reason.code);
}

function sloPath(workspaceId: string): string {
  return `/api/v1/observability/slo?workspaceId=${encodeURIComponent(workspaceId)}`;
}

function workspaceMetricsOf(
  body: OperatorSloSnapshot,
  workspaceId: string,
): NonNullable<OperatorSloSnapshot["workspaceMetrics"]> {
  assert.ok(body.workspaceMetrics, `expected workspaceMetrics for ${workspaceId}`);
  assert.equal(body.workspaceMetrics.workspaceId, workspaceId);
  return body.workspaceMetrics;
}

async function twoWorkspaceFixture(server: TestServer): Promise<{
  ownerA: AuthSession;
  workspaceA: string;
  ownerB: AuthSession;
  workspaceB: string;
}> {
  const ownerA = await registerUser(server, `wm-a-${Date.now()}-${Math.random()}@example.test`);
  const workspaceA = await createWorkspace(server, ownerA, "Metrics Workspace A");
  const ownerB = await registerUser(server, `wm-b-${Date.now()}-${Math.random()}@example.test`);
  const workspaceB = await createWorkspace(server, ownerB, "Metrics Workspace B");
  return { ownerA, workspaceA: workspaceA.id, ownerB, workspaceB: workspaceB.id };
}

/** Insert a valid row whose stored bundle JSON is not an object, so its read throws a 500. */
function insertCorruptEvidence(server: TestServer, workspaceId: string, userId: string): string {
  const id = `evb_corrupt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  server.repo.db
    .prepare(
      `INSERT INTO evidence_bundles
         (id, workspace_id, bundle_id, bundle_digest, receipt_count, signer_fingerprint,
          bundle_json, public_key_pem, verified, created_by, created_at)
       VALUES (?, ?, NULL, ?, 0, NULL, ?, ?, 1, ?, ?)`,
    )
    .run(id, workspaceId, `digest-${id}`, "[]", "unused-public-key", userId, new Date().toISOString());
  return id;
}

describe("per-workspace metrics registry", () => {
  test("keeps per-workspace counts, rates and latency quantiles isolated from each other and process totals", () => {
    const registry = new MetricsRegistry({ startedAt: NOW });
    for (let i = 1; i <= 100; i += 1) {
      registry.recordRequest({
        method: "GET",
        route: "/api/v1/workspaces/:workspaceId/members",
        status: i === 1 ? 500 : 200,
        durationMs: i,
        workspaceId: "wsp_alpha",
      });
    }
    for (const durationMs of [200, 300, 400]) {
      registry.recordRequest({
        method: "GET",
        route: "/api/v1/settings",
        status: 200,
        durationMs,
        workspaceId: "wsp_beta",
      });
    }
    // Unattributed traffic: one 500 plus four 200s, no workspaceId.
    registry.recordRequest({ method: "GET", route: "/api/health", status: 500, durationMs: 50 });
    for (let i = 0; i < 4; i += 1) {
      registry.recordRequest({ method: "GET", route: "/api/health", status: 200, durationMs: 10 });
    }
    // Raw paths/control characters are rejected as workspace keys rather than
    // creating series; the request still counts in process totals.
    registry.recordRequest({
      method: "GET",
      route: "unmatched",
      status: 404,
      durationMs: 1,
      workspaceId: "/api/v1/workspaces/wsp_alpha",
    });

    const alpha = registry.workspaceRequestMetrics("wsp_alpha");
    assert.ok(alpha);
    assert.deepEqual(alpha.requests, {
      total: 100,
      errors5xx: 1,
      errorRate: 0.01,
      availability: 0.99,
    });
    assert.equal(alpha.latency.count, 100);
    assert.ok(Math.abs(alpha.latency.sumSeconds - 5.05) < 1e-9);
    assert.equal(alpha.latency.p50Seconds, 0.05);
    assert.equal(alpha.latency.p95Seconds, 0.095);
    assert.equal(alpha.latency.p99Seconds, 0.099);

    const beta = registry.workspaceRequestMetrics("wsp_beta");
    assert.ok(beta);
    assert.deepEqual(beta.requests, {
      total: 3,
      errors5xx: 0,
      errorRate: 0,
      availability: 1,
    });
    assert.equal(beta.latency.count, 3);
    assert.ok(Math.abs(beta.latency.sumSeconds - 0.9) < 1e-9);
    assert.equal(beta.latency.p50Seconds, 0.3);
    assert.equal(beta.latency.p95Seconds, 0.4);
    assert.equal(beta.latency.p99Seconds, 0.4);

    assert.equal(registry.workspaceRequestMetrics("/api/v1/workspaces/wsp_alpha"), null);
    const process = registry.snapshot(NOW);
    assert.equal(process.schemaVersion, 1);
    assert.equal(process.requests.total, 109);
    assert.equal(process.requests.errors5xx, 2);
    assert.equal("workspaces" in process, false);

    // Tenant ids are never rendered on the public exposition.
    const text = registry.exposePrometheus(NOW);
    assert.ok(!text.includes("wsp_alpha"));
    assert.ok(!text.includes("wsp_beta"));
    assert.ok(!/workspace(_id|Id)?="/.test(text), "no workspace label is rendered");
  });

  test("caps retained latency observations per workspace, dropping the oldest first", () => {
    const registry = new MetricsRegistry({
      startedAt: NOW,
      maxWorkspaceHistogramObservations: 4,
    });
    for (const durationMs of [100, 200, 300, 400, 500, 600]) {
      registry.recordRequest({
        method: "GET",
        route: "/api/health",
        status: 200,
        durationMs,
        workspaceId: "wsp_bounded",
      });
    }
    const metrics = registry.workspaceRequestMetrics("wsp_bounded");
    assert.ok(metrics);
    assert.equal(metrics.requests.total, 6);
    assert.equal(metrics.latency.count, 4);
    assert.ok(Math.abs(metrics.latency.sumSeconds - 1.8) < 1e-9);
    assert.equal(metrics.latency.p50Seconds, 0.4);
    assert.equal(metrics.latency.p95Seconds, 0.6);
    assert.equal(metrics.latency.p99Seconds, 0.6);
    assert.ok(MAX_WORKSPACE_HISTOGRAM_OBSERVATIONS >= 1);
  });

  test("caps distinct workspace series with LRU eviction and reset clears them", () => {
    assert.ok(MAX_WORKSPACE_SERIES >= 1);
    const registry = new MetricsRegistry({ startedAt: NOW, maxWorkspaceSeries: 2 });
    const record = (workspaceId: string) =>
      registry.recordRequest({
        method: "GET",
        route: "/api/health",
        status: 200,
        durationMs: 10,
        workspaceId,
      });

    record("wsp_one");
    record("wsp_two");
    record("wsp_one"); // refresh wsp_one: wsp_two is now oldest
    record("wsp_three"); // evicts wsp_two

    assert.equal(registry.workspaceRequestMetrics("wsp_one")?.requests.total, 2);
    assert.equal(registry.workspaceRequestMetrics("wsp_two"), null);
    assert.equal(registry.workspaceRequestMetrics("wsp_three")?.requests.total, 1);

    record("wsp_four"); // evicts wsp_one
    assert.equal(registry.workspaceRequestMetrics("wsp_one"), null);
    assert.equal(registry.workspaceRequestMetrics("wsp_three")?.requests.total, 1);
    assert.equal(registry.workspaceRequestMetrics("wsp_four")?.requests.total, 1);

    // Rejected ids never consume a slot.
    record("bad/path");
    record("bad\nid");
    assert.equal(registry.workspaceRequestMetrics("bad/path"), null);
    assert.equal(registry.workspaceRequestMetrics("bad\nid"), null);
    assert.equal(registry.workspaceRequestMetrics("wsp_three")?.requests.total, 1);

    registry.reset(NOW);
    assert.equal(registry.workspaceRequestMetrics("wsp_three"), null);
    assert.equal(registry.workspaceRequestMetrics("wsp_four"), null);
  });

  test("buildOperatorSloSnapshot adds workspaceMetrics without changing process-wide top-level fields", () => {
    const registry = new MetricsRegistry({ startedAt: NOW });
    registry.recordRequest({
      method: "GET",
      route: "/api/health",
      status: 200,
      durationMs: 10,
      workspaceId: "wsp_alpha",
    });
    registry.recordRequest({
      method: "GET",
      route: "/api/health",
      status: 500,
      durationMs: 50,
    });
    const quota = { used: 0, limit: 10, remaining: 10, paid: false, plan: "community" };
    const withWorkspace = buildOperatorSloSnapshot({
      metrics: registry.snapshot(NOW),
      workspaceMetrics: registry.workspaceRequestMetrics("wsp_alpha"),
      quota,
      orders: [],
      now: NOW,
    });
    assert.equal(withWorkspace.requests, 2, "top-level stays process-wide");
    assert.equal(withWorkspace.errorRate, 0.5);
    assert.ok(withWorkspace.workspaceMetrics);
    assert.equal(withWorkspace.workspaceMetrics.workspaceId, "wsp_alpha");
    assert.equal(withWorkspace.workspaceMetrics.requests.total, 1);
    assert.equal(withWorkspace.workspaceMetrics.requests.errors5xx, 0);
    assert.equal(withWorkspace.workspaceMetrics.requests.availability, 1);
    assert.ok(reasonCodes(withWorkspace).includes("metrics_process_scope"));
    assert.ok(!reasonCodes(withWorkspace).includes("workspace_metrics_unavailable"));

    const withoutWorkspace = buildOperatorSloSnapshot({
      metrics: registry.snapshot(NOW),
      workspaceMetrics: null,
      quota,
      orders: [],
      now: NOW,
    });
    assert.equal(withoutWorkspace.workspaceMetrics, null);
    assert.ok(reasonCodes(withoutWorkspace).includes("workspace_metrics_unavailable"));
  });
});

describe("workspace-scoped HTTP metrics endpoint", () => {
  test("isolates two workspaces, keeps unattributed traffic out, and preserves authorization + aggregate", async () => {
    const server = await startTestServer();
    try {
      const { ownerA, workspaceA, ownerB, workspaceB } = await twoWorkspaceFixture(server);
      const outsider = await registerUser(server, `wm-out-${Date.now()}-${Math.random()}@example.test`);
      const corruptId = insertCorruptEvidence(server, workspaceB, ownerB.user.id);

      // Workspace A: five successful member-list requests.
      for (let i = 0; i < 5; i += 1) {
        const response = await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceA}/members`, {
          cookie: ownerA.cookie,
        });
        assert.equal(response.status, 200);
      }

      // Workspace B: two successful member-list requests and one real 500.
      for (let i = 0; i < 2; i += 1) {
        const response = await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceB}/members`, {
          cookie: ownerB.cookie,
        });
        assert.equal(response.status, 200);
      }
      const failed = await api(
        server.baseUrl,
        "GET",
        `/api/v1/evidence/bundles/${corruptId}?workspaceId=${encodeURIComponent(workspaceB)}`,
        { cookie: ownerB.cookie },
      );
      assert.equal(failed.status, 500);

      // Unattributed traffic: public, unauthenticated and unauthorised.
      assert.equal((await api(server.baseUrl, "GET", "/api/health")).status, 200);
      assert.equal((await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceA}/members`)).status, 401);
      assert.equal(
        (await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceA}/members`, { cookie: outsider.cookie }))
          .status,
        403,
      );
      assert.equal((await api(server.baseUrl, "GET", sloPath(workspaceA))).status, 401);
      assert.equal(
        (await api(server.baseUrl, "GET", sloPath(workspaceA), { cookie: outsider.cookie })).status,
        403,
      );

      const snapshotA = await api<OperatorSloSnapshot>(server.baseUrl, "GET", sloPath(workspaceA), {
        cookie: ownerA.cookie,
      });
      assert.equal(snapshotA.status, 200, JSON.stringify(snapshotA.body));
      const metricsA = workspaceMetricsOf(snapshotA.body, workspaceA);
      assert.deepEqual(metricsA.requests, {
        total: 5,
        errors5xx: 0,
        errorRate: 0,
        availability: 1,
      });
      assert.equal(metricsA.latency.count, 5);
      assert.equal(typeof metricsA.latency.p50Seconds, "number");
      assert.equal(typeof metricsA.latency.p95Seconds, "number");
      assert.equal(typeof metricsA.latency.p99Seconds, "number");
      assert.ok(snapshotA.body.requests !== null && snapshotA.body.requests > 5, "top-level is process-wide");
      assert.ok(snapshotA.body.p50LatencyMs !== null);

      const snapshotB = await api<OperatorSloSnapshot>(server.baseUrl, "GET", sloPath(workspaceB), {
        cookie: ownerB.cookie,
      });
      assert.equal(snapshotB.status, 200, JSON.stringify(snapshotB.body));
      const metricsB = workspaceMetricsOf(snapshotB.body, workspaceB);
      assert.equal(metricsB.requests.total, 3);
      assert.equal(metricsB.requests.errors5xx, 1);
      assert.equal(metricsB.requests.errorRate, 1 / 3);
      assert.equal(metricsB.requests.availability, 1 - 1 / 3);
      assert.equal(metricsB.latency.count, 3);
      assert.ok(metricsB.latency.p95Seconds !== null);

      // Non-member cannot read either workspace snapshot.
      assert.equal(
        (await api(server.baseUrl, "GET", sloPath(workspaceB), { cookie: outsider.cookie })).status,
        403,
      );

      // Aggregate response keeps its schema; workspace metrics are only on the
      // workspace-scoped response and the aggregate process snapshot has no
      // workspace field.
      const aggregate = await api<{
        schemaVersion: number;
        definitions: unknown[];
        evaluations: unknown[];
        snapshot: Record<string, unknown>;
      }>(server.baseUrl, "GET", "/api/v1/observability/slo", { cookie: ownerA.cookie });
      assert.equal(aggregate.status, 200);
      assert.equal(aggregate.body.schemaVersion, 1);
      assert.equal(aggregate.body.definitions.length, 5);
      assert.equal("workspaceMetrics" in aggregate.body, false);
      assert.equal("workspaceMetrics" in aggregate.body.snapshot, false);
      assert.equal(aggregate.body.snapshot.schemaVersion, 1);

      // The documented JSON example matches the real workspace-scoped keys and
      // the real metrics_process_scope message.
      const doc = readDocExample();
      assert.deepEqual(Object.keys(snapshotA.body).sort(), Object.keys(doc).sort());
      const docProcessReason = doc.reasons.find((reason) => reason.code === "metrics_process_scope");
      const actualProcessReason = snapshotA.body.reasons.find((reason) => reason.code === "metrics_process_scope");
      assert.ok(docProcessReason);
      assert.ok(actualProcessReason);
      assert.equal(docProcessReason.message, actualProcessReason.message);
      assert.ok("total" in doc.workspaceMetrics.requests);
      assert.ok("errors5xx" in doc.workspaceMetrics.requests);
      assert.ok("errorRate" in doc.workspaceMetrics.requests);
      assert.ok("availability" in doc.workspaceMetrics.requests);
      assert.ok("p50Seconds" in doc.workspaceMetrics.latency);
      assert.ok("p95Seconds" in doc.workspaceMetrics.latency);
      assert.ok("p99Seconds" in doc.workspaceMetrics.latency);
    } finally {
      await server.close();
    }
  });

  test("attributes to the workspace actually requested, not a session's first membership", async () => {
    const server = await startTestServer();
    try {
      const owner = await registerUser(server, `wm-multi-${Date.now()}-${Math.random()}@example.test`);
      const first = await createWorkspace(server, owner, "First Membership");
      const second = await createWorkspace(server, owner, "Second Membership");

      for (let i = 0; i < 3; i += 1) {
        const response = await api(server.baseUrl, "GET", `/api/v1/workspaces/${second.id}/members`, {
          cookie: owner.cookie,
        });
        assert.equal(response.status, 200);
      }
      assert.equal(
        (await api(server.baseUrl, "GET", `/api/v1/workspaces/${first.id}/members`, { cookie: owner.cookie }))
          .status,
        200,
      );

      const secondSnapshot = await api<OperatorSloSnapshot>(server.baseUrl, "GET", sloPath(second.id), {
        cookie: owner.cookie,
      });
      assert.equal(secondSnapshot.status, 200);
      assert.equal(workspaceMetricsOf(secondSnapshot.body, second.id).requests.total, 3);

      const firstSnapshot = await api<OperatorSloSnapshot>(server.baseUrl, "GET", sloPath(first.id), {
        cookie: owner.cookie,
      });
      assert.equal(firstSnapshot.status, 200);
      assert.equal(workspaceMetricsOf(firstSnapshot.body, first.id).requests.total, 1);
    } finally {
      await server.close();
    }
  });

  test("attributes API tokens to their bound workspace and never to a refused workspace", async () => {
    const server = await startTestServer();
    try {
      const { ownerA, workspaceA, ownerB, workspaceB } = await twoWorkspaceFixture(server);
      const minted = await mintTokenOrFail(server, ownerA, workspaceA, "workspace metrics token", "viewer");
      const token = minted.token;

      // The mint call above was attributed to A (one request). Two direct
      // requests follow, then a refused cross-workspace request that must stay
      // on the token's own workspace A.
      for (let i = 0; i < 2; i += 1) {
        assert.equal(
          (await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceA}/members`, { token })).status,
          200,
        );
      }
      assert.equal(
        (await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceB}/members`, { token })).status,
        403,
      );

      const snapshotA = await api<OperatorSloSnapshot>(server.baseUrl, "GET", sloPath(workspaceA), { token });
      assert.equal(snapshotA.status, 200, JSON.stringify(snapshotA.body));
      const metricsA = workspaceMetricsOf(snapshotA.body, workspaceA);
      assert.equal(metricsA.requests.total, 4);
      assert.equal(metricsA.requests.errors5xx, 0);

      // B has no attributed traffic yet: the refused token call was not
      // attributed to B, and the owner snapshot itself is recorded only after
      // its response is built.
      const snapshotB = await api<OperatorSloSnapshot>(server.baseUrl, "GET", sloPath(workspaceB), {
        cookie: ownerB.cookie,
      });
      assert.equal(snapshotB.status, 200, JSON.stringify(snapshotB.body));
      assert.equal(snapshotB.body.workspaceMetrics, null);
      assert.ok(reasonCodes(snapshotB.body).includes("workspace_metrics_unavailable"));
    } finally {
      await server.close();
    }
  });

  test("raw paths and forged workspaceId query values create no series or labels", async () => {
    const server = await startTestServer();
    try {
      const owner = await registerUser(server, `wm-path-${Date.now()}-${Math.random()}@example.test`);
      const workspace = await createWorkspace(server, owner, "Path Cardinality");
      const attackerPath = "/api/v1/attacker-controlled-path/../../etc/passwd";

      for (let i = 0; i < 10; i += 1) {
        assert.equal((await api(server.baseUrl, "GET", `${attackerPath}?n=${i}`, { cookie: owner.cookie })).status, 404);
      }
      for (let i = 0; i < 10; i += 1) {
        const forged = `wsp_attacker_${i}`;
        assert.equal(
          (await api(server.baseUrl, "GET", sloPath(forged), { cookie: owner.cookie })).status,
          403,
        );
      }

      assert.equal(
        (await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspace.id}/members`, { cookie: owner.cookie }))
          .status,
        200,
      );
      const snapshot = await api<OperatorSloSnapshot>(server.baseUrl, "GET", sloPath(workspace.id), {
        cookie: owner.cookie,
      });
      assert.equal(snapshot.status, 200);
      assert.equal(workspaceMetricsOf(snapshot.body, workspace.id).requests.total, 1);

      const prometheus = await api(server.baseUrl, "GET", "/metrics");
      assert.equal(prometheus.status, 200);
      const text = String(prometheus.body);
      assert.ok(!text.includes(workspace.id), "workspace ids must not appear in public metrics");
      assert.ok(!text.includes("wsp_attacker_"), "forged workspace ids must not appear in public metrics");
      assert.ok(!text.includes("attacker-controlled-path"), "raw paths must not appear in public metrics");
      assert.ok(text.includes('route="unmatched"'));
    } finally {
      await server.close();
    }
  });
});
