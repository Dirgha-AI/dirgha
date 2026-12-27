/**
 * Tests for scripts/slo-synthetic.mjs — synthetic probes, state, burn-rate
 * alerts and the CLI. Network is limited to ephemeral 127.0.0.1 servers.
 *
 * See docs/operations/SLO-BURN-PLAN.md for the alert rules.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONFIG_SCHEMA,
  ConfigError,
  DEFAULT_BURN_RULES,
  appendSample,
  createSeries,
  emptyState,
  evaluateAll,
  evaluateTarget,
  loadConfig,
  main,
  notifyWebhook,
  probeTarget,
  pushSample,
  runOnce,
  validateConfig,
  windowP95,
  windowStats,
} from "../slo-synthetic.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-slo-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => new Promise((resolvePromise) => server.close(resolvePromise)));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function baseConfig(url, overrides = {}) {
  return {
    schema: CONFIG_SCHEMA,
    service: "test-service",
    intervalSeconds: 60,
    windowDays: 30,
    targets: [
      {
        id: "api-health",
        name: "API health",
        url,
        expectStatus: [200],
        timeoutMs: 1000,
        slo: { availabilityTarget: 0.999, latencyP95Ms: 1000 },
      },
    ],
    ...overrides,
  };
}

function seriesOf(samples) {
  const series = createSeries();
  for (const sample of samples) pushSample(series, sample);
  return series;
}

function minuteSamples(count, { failedAt = new Set(), slowAt = new Set(), startMs = Date.UTC(2026, 11, 1) } = {}) {
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    samples.push({
      t: startMs + index * 60_000,
      ok: !failedAt.has(index),
      status: failedAt.has(index) ? 503 : 200,
      durationMs: slowAt.has(index) ? 2400 : 120,
    });
  }
  return samples;
}

test("validateConfig rejects malformed configs and fills defaults", () => {
  assert.throws(() => validateConfig(null), ConfigError);
  assert.throws(() => validateConfig({ schema: "wrong", targets: [] }), ConfigError);
  assert.throws(() => validateConfig({ schema: CONFIG_SCHEMA, targets: [] }), ConfigError);
  assert.throws(
    () => validateConfig(baseConfig("ftp://example.test/health")),
    /http or https/,
  );
  assert.throws(
    () => validateConfig(baseConfig("https://example.test/health", { targets: [
      { id: "a", name: "A", url: "https://example.test/a" },
      { id: "a", name: "B", url: "https://example.test/b" },
    ] })),
    /duplicate target id/,
  );
  assert.throws(
    () => validateConfig(baseConfig("https://example.test/health", { targets: [
      { id: "a", name: "A", url: "https://example.test/a", slo: { availabilityTarget: 1.5 } },
    ] })),
    /availabilityTarget/,
  );
  assert.throws(
    () => validateConfig(baseConfig("https://example.test/health", { burnRate: { fast: { shortMinutes: 120, longMinutes: 60 } } })),
    /shortMinutes/,
  );
  const config = validateConfig(baseConfig("https://example.test/health"));
  assert.equal(config.targets[0].expectStatus[0], 200);
  assert.equal(config.targets[0].slo.availabilityTarget, 0.999);
  assert.deepEqual(config.burnRate.fast, DEFAULT_BURN_RULES.fast);
});

test("probeTarget records ok, failing and timed-out probes", async (t) => {
  const base = await startServer(t, (request, response) => {
    if (request.url === "/ok") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    } else if (request.url === "/fail") {
      response.writeHead(503);
      response.end("down");
    } else {
      setTimeout(() => {
        response.writeHead(200);
        response.end("slow");
      }, 250);
    }
  });
  const ok = await probeTarget({ id: "ok", name: "ok", url: `${base}/ok`, expectStatus: [200], timeoutMs: 1000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
  assert.ok(ok.durationMs >= 0);
  const failed = await probeTarget({ id: "fail", name: "fail", url: `${base}/fail`, expectStatus: [200], timeoutMs: 1000 });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 503);
  assert.match(failed.error, /unexpected status 503/);
  const slow = await probeTarget({ id: "slow", name: "slow", url: `${base}/slow`, expectStatus: [200], timeoutMs: 50 });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /timeout/);
});

test("windowStats and windowP95 use the trailing window", () => {
  const startMs = Date.UTC(2026, 11, 1);
  const series = seriesOf(minuteSamples(120, { failedAt: new Set([118, 119]), slowAt: new Set([116, 117, 118, 119]), startMs }));
  const nowMs = startMs + 119 * 60_000;
  const five = windowStats(series, nowMs, 5);
  assert.equal(five.total, 5);
  assert.equal(five.failed, 2);
  assert.equal(windowP95(series, nowMs, 60), 2400);
  assert.equal(windowStats(series, nowMs, 1).failed, 1);
});

test("a healthy series produces no alerts", () => {
  const config = validateConfig(baseConfig("https://example.test/health"));
  const startMs = Date.UTC(2026, 11, 1);
  const series = seriesOf(minuteSamples(4320, { startMs }));
  const result = evaluateTarget(config.targets[0], series, config, startMs + 4319 * 60_000);
  assert.equal(result.state, "healthy");
  assert.deepEqual(result.alerts, []);
  assert.equal(result.availability.observed, 1);
  assert.equal(result.availability.errorBudgetRemainingPct, 100);
});

test("two consecutive failed probes page with fast-burn and probe-down", () => {
  const config = validateConfig(baseConfig("https://example.test/health"));
  const startMs = Date.UTC(2026, 11, 1);
  const series = seriesOf(minuteSamples(120, { failedAt: new Set([118, 119]), startMs }));
  const result = evaluateTarget(config.targets[0], series, config, startMs + 119 * 60_000);
  const ids = result.alerts.map((alert) => alert.id).sort();
  assert.deepEqual(ids, ["fast-burn", "probe-down"]);
  assert.equal(result.state, "degraded");
  assert.ok(result.alerts.every((alert) => alert.severity === "page"));
});

test("a single failed probe is a warn, not a page", () => {
  const config = validateConfig(baseConfig("https://example.test/health"));
  const startMs = Date.UTC(2026, 11, 1);
  const series = seriesOf(minuteSamples(120, { failedAt: new Set([119]), startMs }));
  const result = evaluateTarget(config.targets[0], series, config, startMs + 119 * 60_000);
  assert.deepEqual(result.alerts.map((alert) => alert.id), ["single-failure"]);
  assert.equal(result.alerts[0].severity, "warn");
  assert.equal(result.state, "warn");
});

test("sustained latency degradation pages on the latency rule", () => {
  const config = validateConfig(baseConfig("https://example.test/health"));
  const startMs = Date.UTC(2026, 11, 1);
  const slowAt = new Set([116, 117, 118, 119]);
  const series = seriesOf(minuteSamples(120, { slowAt, startMs }));
  const result = evaluateTarget(config.targets[0], series, config, startMs + 119 * 60_000);
  const latency = result.alerts.find((alert) => alert.id === "latency");
  assert.ok(latency);
  assert.equal(latency.severity, "page");
  assert.equal(latency.p95Ms, 2400);
  assert.equal(result.state, "degraded");
});

test("no samples is unknown with a no-data warn, never healthy", () => {
  const config = validateConfig(baseConfig("https://example.test/health"));
  const result = evaluateTarget(config.targets[0], [], config, Date.UTC(2026, 11, 1));
  assert.equal(result.state, "unknown");
  assert.deepEqual(result.alerts.map((alert) => alert.id), ["no-data"]);
  assert.equal(result.alerts[0].severity, "warn");
  assert.equal(result.availability.observed, null);
});

test("budget-exhausted requires at least 80% window coverage", () => {
  const config = validateConfig(baseConfig("https://example.test/health", { windowDays: 3 }));
  const startMs = Date.UTC(2026, 11, 1);
  const early = seriesOf(minuteSamples(120, { failedAt: new Set([118, 119]), startMs }));
  const earlyResult = evaluateTarget(config.targets[0], early, config, startMs + 119 * 60_000);
  assert.ok(!earlyResult.alerts.some((alert) => alert.id === "budget-exhausted"));
  const failedAt = new Set();
  for (let index = 0; index < 4320; index += 1) if (index % 100 === 0) failedAt.add(index);
  const full = seriesOf(minuteSamples(4320, { failedAt, startMs }));
  const fullResult = evaluateTarget(config.targets[0], full, config, startMs + 4319 * 60_000);
  const exhausted = fullResult.alerts.find((alert) => alert.id === "budget-exhausted");
  assert.ok(exhausted);
  assert.equal(exhausted.severity, "page");
  assert.ok(fullResult.availability.coveragePct >= 80);
});

test("appendSample trims to retention and sample cap", () => {
  const state = emptyState(Date.UTC(2026, 11, 1));
  const startMs = Date.UTC(2026, 11, 1);
  for (let index = 0; index < 10; index += 1) {
    appendSample(
      state,
      "api-health",
      { at: new Date(startMs + index * 60_000).toISOString(), ok: true, status: 200, durationMs: 10 },
      { retentionMs: 5 * 60_000, maxSamples: 100 },
    );
  }
  assert.equal(state.targets["api-health"].samples.length, 6);
  assert.equal(state.targets["api-health"].samples[0].at, new Date(startMs + 4 * 60_000).toISOString());
});

test("runOnce probes, persists state and evaluates", async (t) => {
  const dir = tempDir(t);
  const base = await startServer(t, (_request, response) => {
    response.writeHead(200);
    response.end("ok");
  });
  const configPath = join(dir, "checks.json");
  const statePath = join(dir, "state.json");
  writeFileSync(configPath, JSON.stringify(baseConfig(`${base}/health`)));
  const config = loadConfig(configPath);
  const state = emptyState(Date.UTC(2026, 11, 1));
  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const first = await runOnce({ config, state, nowMs, probe: true, statePath });
  assert.equal(first.probes.length, 1);
  assert.equal(first.probes[0].ok, true);
  assert.equal(first.report.state, "healthy");
  const saved = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(saved.targets["api-health"].samples.length, 1);
  const second = await runOnce({ config, state, nowMs: nowMs + 60_000, probe: true, statePath });
  assert.equal(second.report.targets[0].availability.samples, 2);
});

test("evaluateAll aggregates target states", () => {
  const config = validateConfig({
    schema: CONFIG_SCHEMA,
    targets: [
      { id: "a", name: "A", url: "https://example.test/a" },
      { id: "b", name: "B", url: "https://example.test/b" },
    ],
  });
  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const state = emptyState(nowMs);
  appendSample(state, "a", { at: new Date(nowMs).toISOString(), ok: true, status: 200, durationMs: 50 });
  appendSample(state, "b", { at: new Date(nowMs).toISOString(), ok: true, status: 200, durationMs: 50 });
  const report = evaluateAll(config, state, nowMs);
  assert.equal(report.state, "healthy");
  assert.equal(report.targets.length, 2);
});

test("notifyWebhook posts the report to a local endpoint", async (t) => {
  let received = null;
  const base = await startServer(t, (request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      received = JSON.parse(body);
      response.writeHead(204);
      response.end();
    });
  });
  const result = await notifyWebhook(`${base}/hook`, { schema: "dirgha.slo-synthetic/v1", alerts: [{ id: "fast-burn" }] });
  assert.equal(result.ok, true);
  assert.equal(received.schema, "dirgha.slo-alert-notification/v1");
  assert.equal(received.alerts[0].id, "fast-burn");
});

test("CLI exits 0 healthy, 1 on a page alert, 2 on usage errors", async (t) => {
  const dir = tempDir(t);
  let failing = false;
  const base = await startServer(t, (_request, response) => {
    response.writeHead(failing ? 503 : 200);
    response.end("ok");
  });
  const configPath = join(dir, "checks.json");
  const statePath = join(dir, "state.json");
  writeFileSync(configPath, JSON.stringify(baseConfig(`${base}/health`)));
  const now = "2026-12-01T12:00:00.000Z";
  assert.equal(await main(["--config", configPath, "--state", statePath, "--now", now, "--json"]), 0);
  failing = true;
  const now2 = "2026-12-01T12:01:00.000Z";
  assert.equal(await main(["--config", configPath, "--state", statePath, "--now", now2, "--json"]), 0);
  const now3 = "2026-12-01T12:02:00.000Z";
  assert.equal(await main(["--config", configPath, "--state", statePath, "--now", now3, "--json"]), 1);
  assert.equal(await main(["--config", configPath]), 2);
  assert.equal(await main(["--bogus"]), 2);
  assert.equal(await main(["--help"]), 0);
});

test("validateConfig preserves the target description", () => {
  const config = validateConfig(baseConfig("https://example.test/health", {
    targets: [
      {
        id: "api-health",
        name: "API health",
        description: "GET /api/v1/health on the hosted control plane",
        url: "https://example.test/health",
      },
    ],
  }));
  assert.equal(config.targets[0].description, "GET /api/v1/health on the hosted control plane");
});

test("appendSample keeps out-of-order samples sorted and enforces the sample cap", () => {
  const state = emptyState(Date.UTC(2026, 11, 1));
  const startMs = Date.UTC(2026, 11, 1);
  appendSample(state, "api-health", { at: new Date(startMs + 120_000).toISOString(), ok: true, status: 200, durationMs: 10 });
  appendSample(state, "api-health", { at: new Date(startMs).toISOString(), ok: true, status: 200, durationMs: 10 });
  appendSample(state, "api-health", { at: new Date(startMs + 60_000).toISOString(), ok: true, status: 200, durationMs: 10 });
  const times = state.targets["api-health"].samples.map((sample) => Date.parse(sample.at));
  assert.deepEqual(times, [startMs, startMs + 60_000, startMs + 120_000]);
  for (let index = 0; index < 10; index += 1) {
    appendSample(
      state,
      "api-health",
      { at: new Date(startMs + (180 + index) * 60_000).toISOString(), ok: true, status: 200, durationMs: 10 },
      { maxSamples: 5 },
    );
  }
  assert.equal(state.targets["api-health"].samples.length, 5);
  assert.equal(Date.parse(state.targets["api-health"].samples[0].at), startMs + 185 * 60_000);
});

test("evaluateAll reports unknown when one target has no data and another is healthy", () => {
  const config = validateConfig({
    schema: CONFIG_SCHEMA,
    targets: [
      { id: "a", name: "A", url: "https://example.test/a" },
      { id: "b", name: "B", url: "https://example.test/b" },
    ],
  });
  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const state = emptyState(nowMs);
  appendSample(state, "a", { at: new Date(nowMs).toISOString(), ok: true, status: 200, durationMs: 50 });
  const report = evaluateAll(config, state, nowMs);
  assert.equal(report.state, "unknown");
  assert.equal(report.targets.find((target) => target.targetId === "a").state, "healthy");
  assert.equal(report.targets.find((target) => target.targetId === "b").state, "unknown");
});

test("slow-burn and ticket-burn fire on sustained partial errors", () => {
  const config = validateConfig(baseConfig("https://example.test/health", { windowDays: 3 }));
  const startMs = Date.UTC(2026, 11, 1);
  const failedAt = new Set();
  for (let index = 0; index < 4320; index += 1) if (index % 10 === 0) failedAt.add(index);
  const series = seriesOf(minuteSamples(4320, { failedAt, startMs }));
  const result = evaluateTarget(config.targets[0], series, config, startMs + 4319 * 60_000);
  const ids = new Set(result.alerts.map((alert) => alert.id));
  assert.ok(ids.has("slow-burn"), "slow-burn should fire at 10% errors");
  assert.ok(ids.has("ticket-burn"), "ticket-burn should fire at 10% errors");
  assert.ok(ids.has("budget-exhausted"), "budget-exhausted should fire at 10% errors");
});

test("latency is a warn when the p95 breach is not sustained in the short window", () => {
  const config = validateConfig(baseConfig("https://example.test/health"));
  const startMs = Date.UTC(2026, 11, 1);
  const slowAt = new Set([100, 101, 102, 119]);
  const series = seriesOf(minuteSamples(120, { slowAt, startMs }));
  const result = evaluateTarget(config.targets[0], series, config, startMs + 119 * 60_000);
  const latency = result.alerts.find((alert) => alert.id === "latency");
  assert.ok(latency);
  assert.equal(latency.severity, "warn");
  assert.equal(latency.slowSamples, 1);
});

test("stale samples are unknown with a no-data warn", () => {
  const config = validateConfig(baseConfig("https://example.test/health"));
  const startMs = Date.UTC(2026, 11, 1);
  const series = seriesOf(minuteSamples(10, { startMs }));
  const result = evaluateTarget(config.targets[0], series, config, startMs + 30 * 60_000);
  assert.equal(result.state, "unknown");
  assert.deepEqual(result.alerts.map((alert) => alert.id), ["no-data"]);
});

test("CLI --loop runs several probe rounds and the webhook URL is never echoed", async (t) => {
  const dir = tempDir(t);
  let failing = false;
  const base = await startServer(t, (_request, response) => {
    response.writeHead(failing ? 503 : 200);
    response.end("ok");
  });
  const configPath = join(dir, "checks.json");
  const statePath = join(dir, "state.json");
  writeFileSync(configPath, JSON.stringify(baseConfig(`${base}/health`)));
  const now = "2026-12-01T12:00:00.000Z";
  assert.equal(
    await main(["--config", configPath, "--state", statePath, "--now", now, "--loop", "2", "--interval-seconds", "0.05", "--json"]),
    0,
  );
  const saved = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(saved.targets["api-health"].samples.length, 2);

  failing = true;
  const chunks = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  let code;
  try {
    code = await main([
      "--config", configPath, "--state", statePath, "--now", "2026-12-01T12:05:00.000Z",
      "--loop", "2", "--interval-seconds", "0.05", "--webhook-url", "not a url", "--json",
    ]);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(code, 1);
  const output = chunks.join("");
  assert.ok(!output.includes("not a url"), "the webhook URL must not appear in the output");
  assert.ok(output.includes("webhook delivery failed"));
});
