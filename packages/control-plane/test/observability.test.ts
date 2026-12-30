/**
 * Observability baseline (T-312): metrics registry + Prometheus exposition,
 * SLO definitions/evaluation, alert state transitions, audit-ledger
 * continuity freshness, and offline receipt verification counting — unit
 * level against the registry, HTTP level against a booted real app.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { AlertEvaluator, alertStateFor } from "../src/observability/alerts.ts";
import { MetricsRegistry } from "../src/observability/metrics.ts";
import {
  SLO_DEFINITIONS,
  evaluateSlos,
  isAuditContinuityStale,
  type SloEvaluation,
} from "../src/observability/slo.ts";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
  newId,
  randomToken,
  sha256Hex,
  signManifest,
  type Ed25519Keypair,
} from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const NOW = new Date("2026-12-07T12:00:00.000Z");

function secondsAgo(seconds: number, from: Date = NOW): Date {
  return new Date(from.getTime() - seconds * 1000);
}

describe("metrics registry", () => {
  it("counts requests by route/status, errors, latency and receipts", () => {
    const registry = new MetricsRegistry();
    registry.recordRequest({ method: "GET", route: "/api/health", status: 200, durationMs: 10 });
    registry.recordRequest({ method: "GET", route: "/api/health", status: 200, durationMs: 10 });
    registry.recordRequest({ method: "GET", route: "/api/health", status: 500, durationMs: 200 });
    registry.recordRequest({ method: "POST", route: "/api/v1/traces/ingest", status: 201, durationMs: 5 });
    registry.recordRequest({ method: "GET", route: "unmatched", status: 404, durationMs: 1 });
    registry.recordReceiptVerification(true);
    registry.recordReceiptVerification(true);
    registry.recordReceiptVerification(false);
    registry.recordReceiptVerification(true, "audit_export");
    registry.recordAuditContinuity({
      lastEntryAt: secondsAgo(60),
      lastEntryHash: "abc123chainhead",
      entries: 42,
    });

    const snapshot = registry.snapshot(NOW);
    assert.equal(snapshot.requests.total, 5);
    assert.deepEqual(snapshot.requests.byStatus, { "200": 2, "201": 1, "404": 1, "500": 1 });
    assert.deepEqual(snapshot.requests.byRoute["/api/health"], { total: 3, errors5xx: 1 });
    assert.equal(snapshot.requests.errors5xx, 1);
    assert.equal(snapshot.requests.errorRate, 0.2);
    assert.equal(snapshot.requests.availability, 0.8);
    // Nearest-rank over [1,5,10,10,200]ms: p50 is the 3rd, p95 the 5th.
    assert.equal(snapshot.latency.count, 5);
    assert.equal(snapshot.latency.p50Seconds, 0.01);
    assert.equal(snapshot.latency.p95Seconds, 0.2);
    assert.deepEqual(snapshot.receipts, {
      valid: 3,
      invalid: 1,
      total: 4,
      successRate: 0.75,
      byKind: { audit_export: { valid: 1, invalid: 0 }, trace: { valid: 2, invalid: 1 } },
    });
    assert.deepEqual(snapshot.audit, {
      lastEntryAt: secondsAgo(60).toISOString(),
      lastEntryHash: "abc123chainhead",
      lastEntryAgeSeconds: 60,
      entries: 42,
    });
  });

  it("retains its start timestamp and reports the elapsed window", () => {
    const startedAt = secondsAgo(3600);
    const registry = new MetricsRegistry({ startedAt });
    const snapshot = registry.snapshot(NOW);
    assert.equal(snapshot.startedAt, startedAt.toISOString());
    assert.equal(snapshot.windowSeconds, 3600);
    // A clock that predates the start never yields a negative window.
    assert.equal(registry.snapshot(secondsAgo(7200)).windowSeconds, 0);
    // reset re-bases the window so it never outlives the cleared counters.
    registry.reset(NOW);
    assert.equal(registry.startedAt, NOW.toISOString());
    assert.equal(registry.windowSeconds(NOW), 0);
  });

  it("renders hand-written Prometheus exposition in the text format", () => {
    const registry = new MetricsRegistry();
    registry.recordRequest({ method: "GET", route: "/api/health", status: 200, durationMs: 10 });
    registry.recordRequest({ method: "GET", route: "/api/health", status: 200, durationMs: 10 });
    registry.recordRequest({ method: "GET", route: "/api/health", status: 500, durationMs: 200 });
    registry.recordReceiptVerification(true);
    registry.recordReceiptVerification(false);
    registry.recordAuditContinuity({
      lastEntryAt: secondsAgo(60),
      lastEntryHash: "abc123chainhead",
      entries: 42,
    });

    const text = registry.exposePrometheus(NOW);
    assert.ok(text.endsWith("\n"));
    assert.ok(text.includes("# TYPE dirgha_http_requests_total counter"));
    assert.ok(text.includes('dirgha_http_requests_total{method="GET",route="/api/health",status="200"} 2'));
    assert.ok(text.includes('dirgha_http_requests_total{method="GET",route="/api/health",status="500"} 1'));
    assert.ok(text.includes('dirgha_http_errors_total{method="GET",route="/api/health"} 1'));
    assert.ok(text.includes("# TYPE dirgha_http_request_duration_seconds histogram"));
    assert.ok(
      text.includes(
        'dirgha_http_request_duration_seconds_bucket{le="0.005",method="GET",route="/api/health"} 0',
      ),
    );
    assert.ok(
      text.includes('dirgha_http_request_duration_seconds_bucket{le="+Inf",method="GET",route="/api/health"} 3'),
    );
    assert.ok(text.includes('dirgha_http_request_duration_seconds_count{method="GET",route="/api/health"} 3'));
    // The label-less global histogram is the one SLO p95 reads.
    assert.ok(text.includes("dirgha_http_request_duration_seconds_count 3"));
    assert.ok(
      text.includes('dirgha_receipt_verifications_total{kind="trace",result="valid"} 1'),
    );
    assert.ok(
      text.includes('dirgha_receipt_verifications_total{kind="trace",result="invalid"} 1'),
    );
    assert.ok(text.includes("dirgha_audit_last_entry_age_seconds 60"));
    assert.ok(
      text.includes(
        `dirgha_audit_last_entry_timestamp_seconds ${Math.floor(secondsAgo(60).getTime() / 1000)}`,
      ),
    );
    assert.ok(text.includes("dirgha_audit_ledger_entries 42"));
    assert.ok(text.includes('dirgha_audit_last_entry_hash_info{chain_head="abc123chainhead"} 1'));
    for (const line of text.split("\n").filter(Boolean)) {
      assert.ok(line.startsWith("#") || line.startsWith("dirgha_"), `unexpected exposition line: ${line}`);
    }
  });

  it("escapes label values and registers generic counters", () => {
    const registry = new MetricsRegistry();
    registry.incCounter("custom_total", { note: 'a"b\\c\nd' });
    const text = registry.exposePrometheus(NOW);
    assert.ok(text.includes('note="a\\"b\\\\c\\nd"'), text);
    assert.equal(registry.counterValue("custom_total", { note: 'a"b\\c\nd' }), 1);
  });

  it("reports null rates with no observations instead of dividing by zero", () => {
    const registry = new MetricsRegistry();
    const snapshot = registry.snapshot(NOW);
    assert.equal(snapshot.requests.total, 0);
    assert.equal(snapshot.requests.availability, null);
    assert.equal(snapshot.requests.errorRate, null);
    assert.equal(snapshot.latency.p95Seconds, null);
    assert.equal(snapshot.receipts.successRate, null);
    assert.equal(snapshot.audit.lastEntryAgeSeconds, null);
    const text = registry.exposePrometheus(NOW);
    assert.ok(!/^dirgha_audit_last_entry_age_seconds /m.test(text), "no age gauge without an entry");
    assert.ok(!/^dirgha_audit_last_entry_hash_info/m.test(text), "no hash info without an entry");
  });
});

describe("SLO definitions and evaluation", () => {
  it("slo.json mirrors the evaluated definitions exactly", () => {
    const parsed = JSON.parse(
      readFileSync(new URL("../src/observability/slo.json", import.meta.url), "utf8"),
    ) as { definitions: unknown[] };
    assert.deepEqual(parsed.definitions, JSON.parse(JSON.stringify(SLO_DEFINITIONS)));
    assert.deepEqual(
      SLO_DEFINITIONS.map((definition) => definition.id),
      ["availability", "p95_latency", "error_rate", "audit_continuity_max_age", "receipt_verification_success"],
    );
  });

  it("evaluates a healthy window as within target on every SLO", () => {
    const registry = new MetricsRegistry();
    for (let i = 0; i < 100; i += 1) {
      registry.recordRequest({ method: "GET", route: "/api/health", status: 200, durationMs: 10 });
    }
    for (let i = 0; i < 99; i += 1) registry.recordReceiptVerification(true);
    registry.recordReceiptVerification(false);
    registry.recordAuditContinuity({ lastEntryAt: secondsAgo(60), lastEntryHash: "h", entries: 1 });

    const evaluations = evaluateSlos(registry.snapshot(NOW));
    assert.equal(evaluations.length, 5);
    for (const evaluation of evaluations) {
      assert.ok(evaluation.currentValue !== null, evaluation.id);
      assert.equal(evaluation.status, "within", `${evaluation.id}: ${evaluation.message}`);
    }
    assert.equal(isAuditContinuityStale(registry.snapshot(NOW)), false);
  });

  it("breaches every SLO in a failing window, and detects stale audit continuity", () => {
    const registry = new MetricsRegistry();
    for (let i = 0; i < 5; i += 1) {
      registry.recordRequest({ method: "GET", route: "/api/health", status: 500, durationMs: 2000 });
      registry.recordRequest({ method: "GET", route: "/api/health", status: 200, durationMs: 2000 });
    }
    registry.recordReceiptVerification(true);
    for (let i = 0; i < 9; i += 1) registry.recordReceiptVerification(false);
    registry.recordAuditContinuity({ lastEntryAt: secondsAgo(901), lastEntryHash: "old", entries: 3 });

    const snapshot = registry.snapshot(NOW);
    const evaluations = evaluateSlos(snapshot);
    for (const evaluation of evaluations) {
      assert.equal(evaluation.status, "breach", `${evaluation.id}: ${evaluation.message}`);
    }
    assert.equal(isAuditContinuityStale(snapshot), true);

    // One second inside the freshness budget is within, not stale.
    const fresh = new MetricsRegistry();
    fresh.recordAuditContinuity({ lastEntryAt: secondsAgo(899), lastEntryHash: "h", entries: 1 });
    const freshSnapshot = fresh.snapshot(NOW);
    assert.equal(isAuditContinuityStale(freshSnapshot), false);
    const auditEvaluation = evaluateSlos(freshSnapshot).find((entry) => entry.id === "audit_continuity_max_age");
    assert.equal(auditEvaluation?.status, "within");
  });

  it("marks every SLO insufficient_data before any observation", () => {
    const snapshot = new MetricsRegistry().snapshot(NOW);
    const evaluations = evaluateSlos(snapshot);
    assert.ok(evaluations.every((entry) => entry.status === "insufficient_data" && entry.currentValue === null));
    assert.equal(isAuditContinuityStale(snapshot), null);
  });
});

function evaluationFor(id: string, currentValue: number | null): SloEvaluation {
  const definition = SLO_DEFINITIONS.find((entry) => entry.id === id);
  assert.ok(definition, `unknown SLO ${id}`);
  const status =
    currentValue === null
      ? "insufficient_data"
      : definition.comparator === "gte"
        ? currentValue >= definition.target
          ? "within"
          : "breach"
        : currentValue <= definition.target
          ? "within"
          : "breach";
  return { ...definition, currentValue, status, message: `${id}=${String(currentValue)}` };
}

describe("alert evaluator", () => {
  it("walks ok -> warn -> breach -> ok with since/changed bookkeeping", () => {
    const evaluator = new AlertEvaluator();
    const t0 = new Date("2026-12-07T12:00:00.000Z");
    const t1 = new Date(t0.getTime() + 60_000);
    const t2 = new Date(t0.getTime() + 120_000);
    const t3 = new Date(t0.getTime() + 180_000);
    const t4 = new Date(t0.getTime() + 240_000);

    // error_rate: target <= .01, warn edge .005.
    let [alert] = evaluator.evaluate([evaluationFor("error_rate", 0)], t0);
    assert.equal(alert?.state, "ok");
    assert.equal(alert?.previousState, null);
    assert.equal(alert?.since, t0.toISOString());

    // Repeat at the same value: no transition, `since` preserved.
    [alert] = evaluator.evaluate([evaluationFor("error_rate", 0)], t1);
    assert.equal(alert?.state, "ok");
    assert.equal(alert?.changed, false);
    assert.equal(alert?.since, t0.toISOString());

    // Inside target but past the warn edge: warn, entered at t2.
    [alert] = evaluator.evaluate([evaluationFor("error_rate", 0.007)], t2);
    assert.equal(alert?.state, "warn");
    assert.equal(alert?.previousState, "ok");
    assert.equal(alert?.changed, true);
    assert.equal(alert?.since, t2.toISOString());

    // Past target: breach.
    [alert] = evaluator.evaluate([evaluationFor("error_rate", 0.02)], t3);
    assert.equal(alert?.state, "breach");
    assert.equal(alert?.previousState, "warn");
    assert.equal(alert?.changed, true);
    assert.equal(alert?.since, t3.toISOString());

    // Recovery: straight back to ok, transition recorded.
    [alert] = evaluator.evaluate([evaluationFor("error_rate", 0)], t4);
    assert.equal(alert?.state, "ok");
    assert.equal(alert?.previousState, "breach");
    assert.equal(alert?.changed, true);
    assert.equal(alert?.since, t4.toISOString());
    assert.equal(evaluator.current()[0]?.state, "ok");
  });

  it("treats missing data as warn, never as ok", () => {
    assert.equal(alertStateFor(evaluationFor("availability", null)), "warn");
    assert.equal(alertStateFor(evaluationFor("availability", 1)), "ok");
    // gte SLO: 0.9992 meets the 0.999 target but is past the 0.9995 warn edge.
    assert.equal(alertStateFor(evaluationFor("availability", 0.9992)), "warn");
    assert.equal(alertStateFor(evaluationFor("availability", 0.998)), "breach");
  });
});

// ── HTTP level ─────────────────────────────────────────────────────────────

interface Seeded {
  workspaceId: string;
  cookie: string;
  csrf: string;
}

async function seed(server: TestServer): Promise<Seeded> {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Observability Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Observability workspace",
    slug: `obs-${randomToken(6).toLowerCase()}`,
    createdBy: user.id,
    createdAt: now,
  });
  server.repo.addMember({ workspaceId: workspace.id, userId: user.id, role: "owner", createdAt: now });
  const sessionToken = randomToken(24);
  const csrf = randomToken(16);
  server.repo.createSession({
    id: newId("sess"),
    userId: user.id,
    tokenHash: sha256Hex(sessionToken),
    csrfHash: sha256Hex(csrf),
    createdAt: now,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return { workspaceId: workspace.id, cookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrf}`, csrf };
}

function buildTrace(workspace: string, keys: Ed25519Keypair): Record<string, unknown> {
  const unsigned = {
    seq: 1,
    ts: new Date(Date.UTC(2026, 11, 7, 12, 0, 0)).toISOString(),
    kind: "policy_decision",
    subject: "observability-probe",
    verdict: "ALLOW",
    reason: "probe allowed",
    detail: { rule: "probe" } as Record<string, unknown> | null,
    prevHash: "GENESIS",
  };
  const hash = sha256Hex(canonicalizeJcs(unsigned));
  const document: Record<string, unknown> = {
    schemaVersion: "dirgha.lokahi-trace.v1",
    traceId: `trace-${randomToken(6).toLowerCase()}`,
    createdAt: new Date(Date.UTC(2026, 11, 7, 12, 0, 0)).toISOString(),
    workspace,
    entryCount: 1,
    chainHead: hash,
    entries: [{ ...unsigned, hash }],
  };
  return signManifest(document, keys.privateKeyPem).signedManifest;
}

interface SloBody {
  generatedAt: string;
  definitions: unknown[];
  evaluations: Array<{ id: string; status: string; currentValue: number | null }>;
  alerts: Array<{ sloId: string; state: string }>;
  snapshot: {
    audit: { lastEntryHash: string | null; lastEntryAgeSeconds: number | null };
    receipts: { valid: number; invalid: number; successRate: number | null };
  };
}

describe("observability endpoints", () => {
  it("serves Prometheus text at /metrics and /api/v1/metrics after real traffic, without leaking config", async () => {
    const server = await startTestServer({ masterKey: "master-key-that-must-not-leak" });
    try {
      const { cookie } = await seed(server);
      assert.equal((await api(server.baseUrl, "GET", "/api/health")).status, 200);
      assert.equal((await api(server.baseUrl, "GET", "/definitely-not-here")).status, 404);

      const metrics = await api(server.baseUrl, "GET", "/metrics");
      assert.equal(metrics.status, 200);
      assert.match(String(metrics.headers.get("content-type")), /^text\/plain; version=0\.0\.4/);
      const text = String(metrics.body);
      assert.ok(text.includes("# TYPE dirgha_http_requests_total counter"));
      assert.ok(text.includes('dirgha_http_requests_total{method="GET",route="/api/health",status="200"} 1'));
      assert.ok(text.includes('route="unmatched",status="404"'));
      assert.ok(!text.includes("master-key-that-must-not-leak"));
      assert.ok(!text.includes(server.config.dbPath));

      // The namespaced alias serves the same exposition; by now the first
      // scrape itself has been recorded under its route pattern.
      const alias = await api(server.baseUrl, "GET", "/api/v1/metrics");
      assert.equal(alias.status, 200);
      assert.ok(String(alias.body).includes('dirgha_http_requests_total{method="GET",route="/metrics",status="200"} 1'));

      const slo = await api<SloBody>(server.baseUrl, "GET", "/api/v1/observability/slo", { cookie });
      assert.equal(slo.status, 200, JSON.stringify(slo.body));
      assert.equal(slo.body.definitions.length, 5);
      assert.equal(slo.body.alerts.length, 5);
      const availability = slo.body.evaluations.find((entry) => entry.id === "availability");
      assert.equal(availability?.status, "within");
      assert.equal(slo.body.alerts.find((entry) => entry.sloId === "availability")?.state, "ok");
      // No traces yet: audit continuity is honestly unknown, alerting warn.
      const audit = slo.body.evaluations.find((entry) => entry.id === "audit_continuity_max_age");
      assert.equal(audit?.status, "insufficient_data");
      assert.equal(slo.body.alerts.find((entry) => entry.sloId === "audit_continuity_max_age")?.state, "warn");

      const alerts = await api<SloBody>(server.baseUrl, "GET", "/api/v1/observability/alerts", { cookie });
      assert.equal(alerts.status, 200);
      assert.equal(alerts.body.alerts.length, 5);
      assert.equal(alerts.body.alerts.find((entry) => entry.sloId === "availability")?.state, "ok");
    } finally {
      await server.close();
    }
  });

  it("counts offline receipt verifications from the trace verify route", async () => {
    const server = await startTestServer();
    try {
      const { workspaceId, cookie, csrf } = await seed(server);
      const keys = generateEd25519Keypair();
      const trace = buildTrace(workspaceId, keys);

      const valid = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/traces/verify", {
        body: { trace, publicKeyPem: keys.publicKeyPem },
        cookie,
        csrf,
      });
      assert.equal(valid.status, 200, JSON.stringify(valid.body));
      assert.equal(valid.body.valid, true);

      const tampered = JSON.parse(JSON.stringify(trace)) as Record<string, unknown>;
      const entries = tampered.entries as Array<Record<string, unknown>>;
      (entries[0] as Record<string, unknown>).reason = "tampered after signing";
      const invalid = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/traces/verify", {
        body: { trace: tampered, publicKeyPem: keys.publicKeyPem },
        cookie,
        csrf,
      });
      assert.equal(invalid.status, 200);
      assert.equal(invalid.body.valid, false);

      const metrics = await api(server.baseUrl, "GET", "/metrics");
      const text = String(metrics.body);
      assert.ok(text.includes('dirgha_receipt_verifications_total{kind="trace",result="valid"} 1'));
      assert.ok(text.includes('dirgha_receipt_verifications_total{kind="trace",result="invalid"} 1'));

      const slo = await api<SloBody>(server.baseUrl, "GET", "/api/v1/observability/slo", { cookie });
      assert.deepEqual(
        { valid: slo.body.snapshot.receipts.valid, invalid: slo.body.snapshot.receipts.invalid },
        { valid: 1, invalid: 1 },
      );
      // 1 of 2 valid is far below the 99% receipt-verification SLO.
      assert.equal(
        slo.body.evaluations.find((entry) => entry.id === "receipt_verification_success")?.status,
        "breach",
      );
      assert.equal(
        slo.body.alerts.find((entry) => entry.sloId === "receipt_verification_success")?.state,
        "breach",
      );
    } finally {
      await server.close();
    }
  });

  it("detects a stale audit ledger from the trace ledger on scrape", async () => {
    const server = await startTestServer();
    try {
      const { workspaceId, cookie } = await seed(server);
      server.repo.createTrace({
        id: newId("trc"),
        workspaceId,
        source: "cli",
        traceId: "stale-trace",
        entryCount: 1,
        chainHead: "c0ffee-chain-head",
        bundleJson: "{}",
        publicKeyPem: "unused-in-this-test",
        valid: true,
        createdAt: new Date(Date.now() - 7_200_000).toISOString(),
      });

      const metrics = await api(server.baseUrl, "GET", "/metrics");
      const text = String(metrics.body);
      assert.ok(text.includes('dirgha_audit_last_entry_hash_info{chain_head="c0ffee-chain-head"} 1'));
      assert.ok(text.includes("dirgha_audit_ledger_entries 1"));
      assert.match(text, /^dirgha_audit_last_entry_age_seconds \d{4,}$/m);

      const slo = await api<SloBody>(server.baseUrl, "GET", "/api/v1/observability/slo", { cookie });
      assert.equal(slo.body.snapshot.audit.lastEntryHash, "c0ffee-chain-head");
      assert.ok((slo.body.snapshot.audit.lastEntryAgeSeconds ?? 0) >= 7200);
      assert.equal(
        slo.body.evaluations.find((entry) => entry.id === "audit_continuity_max_age")?.status,
        "breach",
      );
    } finally {
      await server.close();
    }
  });
});
