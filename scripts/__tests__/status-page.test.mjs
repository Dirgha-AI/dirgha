/**
 * Tests for scripts/status-page.mjs — status input validation, derivation from
 * synthetic-probe reports, HTML rendering and the CLI.
 *
 * See docs/operations/STATUS-PAGE.md.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  FEED_SCHEMA,
  STATUS_SCHEMA,
  StatusInputError,
  buildStatusPage,
  deriveStatusInput,
  escapeHtml,
  main,
  overallStatus,
  validateStatusInput,
} from "../status-page.mjs";
import { CONFIG_SCHEMA, appendSample, emptyState, evaluateAll, validateConfig } from "../slo-synthetic.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-status-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseInput(overrides = {}) {
  return {
    schema: STATUS_SCHEMA,
    service: "Dirgha hosted control plane",
    generatedAt: "2026-12-27T13:00:00.000Z",
    source: "synthetic-probes",
    components: [
      {
        id: "api-health",
        name: "Control-plane API health",
        status: "operational",
        description: "GET /api/v1/health",
        availability: { observed: 0.9997, target: 0.999, windowDays: 30, errorBudgetRemainingPct: 70, samples: 43200 },
        latency: { p95Ms: 210, targetMs: 1000 },
        lastSampleAt: "2026-12-27T12:59:00.000Z",
      },
    ],
    slo: {
      windowDays: 30,
      availabilityTarget: 0.999,
      availabilityObserved: 0.9997,
      errorBudgetRemainingPct: 70,
      burnRate: 0.3,
      state: "healthy",
    },
    incidents: [],
    maintenance: [],
    ...overrides,
  };
}

test("escapeHtml escapes markup", () => {
  assert.equal(escapeHtml(`<script>alert("x")</script>&'`), "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;");
});

test("validateStatusInput rejects malformed documents", () => {
  assert.throws(() => validateStatusInput(null), StatusInputError);
  assert.throws(() => validateStatusInput(baseInput({ schema: "wrong" })), /schema/);
  assert.throws(() => validateStatusInput(baseInput({ components: [] })), /components/);
  assert.throws(
    () => validateStatusInput(baseInput({ components: [{ id: "a", name: "A", status: "on-fire" }] })),
    /status must be one of/,
  );
  assert.throws(
    () => validateStatusInput(baseInput({
      components: [
        { id: "a", name: "A", status: "operational" },
        { id: "a", name: "B", status: "operational" },
      ],
    })),
    /duplicate component id/,
  );
  assert.throws(
    () => validateStatusInput(baseInput({
      incidents: [{ id: "i1", title: "t", severity: "sev9", status: "investigating", startedAt: "2026-12-27T10:00:00Z" }],
    })),
    /severity/,
  );
  assert.throws(
    () => validateStatusInput(baseInput({
      incidents: [{ id: "i1", title: "t", severity: "sev2", status: "resolved", startedAt: "2026-12-27T10:00:00Z", updates: [{ at: "bad", message: "x" }] }],
    })),
    /updates\[0\]\.at/,
  );
  assert.throws(
    () => validateStatusInput(baseInput({
      maintenance: [{ id: "m1", title: "m", startsAt: "2026-12-28T02:00:00Z", endsAt: "2026-12-28T01:00:00Z" }],
    })),
    /endsAt must be after startsAt/,
  );
});

test("overallStatus takes the worst component status", () => {
  assert.equal(overallStatus([{ status: "operational" }, { status: "degraded" }]), "degraded");
  assert.equal(overallStatus([{ status: "degraded" }, { status: "major_outage" }]), "major_outage");
  assert.equal(overallStatus([{ status: "unknown" }, { status: "unknown" }]), "unknown");
  assert.equal(overallStatus([{ status: "operational" }, { status: "unknown" }]), "unknown");
});

test("deriveStatusInput maps probe states to component statuses", () => {
  const config = validateConfig({
    schema: CONFIG_SCHEMA,
    service: "Test service",
    targets: [
      { id: "healthy", name: "Healthy target", url: "https://example.test/a" },
      { id: "down", name: "Down target", url: "https://example.test/b" },
      { id: "silent", name: "Silent target", url: "https://example.test/c" },
    ],
  });
  const nowMs = Date.UTC(2026, 11, 27, 13, 0, 0);
  const state = emptyState(nowMs);
  for (let index = 0; index < 10; index += 1) {
    const at = new Date(nowMs - (9 - index) * 60_000).toISOString();
    appendSample(state, "healthy", { at, ok: true, status: 200, durationMs: 100 });
    appendSample(state, "down", { at, ok: false, status: 503, durationMs: 100 });
  }
  const report = evaluateAll(config, state, nowMs);
  const input = deriveStatusInput({ probeReport: report, config, nowMs });
  const byId = Object.fromEntries(input.components.map((component) => [component.id, component.status]));
  assert.equal(byId.healthy, "operational");
  assert.equal(byId.down, "major_outage");
  assert.equal(byId.silent, "unknown");
  assert.equal(overallStatus(input.components), "major_outage");
  assert.equal(input.slo.availabilityTarget, 0.999);
  assert.equal(input.source, "synthetic-probes");
});

test("a target below its availability target is degraded even without an active alert", () => {
  const config = validateConfig({
    schema: CONFIG_SCHEMA,
    service: "Test service",
    windowDays: 3,
    targets: [{ id: "api-health", name: "API health", url: "https://example.test/health" }],
  });
  const nowMs = Date.UTC(2026, 11, 27, 13, 0, 0);
  const state = emptyState(nowMs);
  for (let index = 0; index < 4320; index += 1) {
    const at = new Date(nowMs - (4319 - index) * 60_000).toISOString();
    const failed = index >= 600 && index < 608;
    appendSample(state, "api-health", { at, ok: !failed, status: failed ? 503 : 200, durationMs: 120 });
  }
  const report = evaluateAll(config, state, nowMs);
  const input = deriveStatusInput({ probeReport: report, config, nowMs });
  assert.equal(input.components[0].status, "partial_outage");
  assert.equal(overallStatus(input.components), "partial_outage");

  const longConfig = validateConfig({
    schema: CONFIG_SCHEMA,
    service: "Test service",
    windowDays: 30,
    targets: [{ id: "api-health", name: "API health", url: "https://example.test/health" }],
  });
  const longReport = evaluateAll(longConfig, state, nowMs);
  const longInput = deriveStatusInput({ probeReport: longReport, config: longConfig, nowMs });
  assert.equal(longInput.components[0].status, "degraded");
});

test("renderStatusPage is deterministic, self-contained and escapes content", () => {
  const input = baseInput({
    incidents: [
      {
        id: "inc-1",
        title: `Outage <script>alert("x")</script>`,
        severity: "sev1",
        status: "investigating",
        startedAt: "2026-12-27T12:30:00.000Z",
        updates: [{ at: "2026-12-27T12:35:00.000Z", status: "investigating", message: "Mitigating <b>now</b>" }],
      },
    ],
  });
  const first = buildStatusPage(input);
  const second = buildStatusPage(input);
  assert.equal(first.html, second.html);
  assert.equal(first.feed.schema, FEED_SCHEMA);
  assert.equal(first.status, "operational");
  assert.ok(!first.html.includes("<script>alert"));
  assert.ok(first.html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
  assert.ok(first.html.includes("&lt;b&gt;now&lt;/b&gt;"));
  assert.ok(!/https?:\/\//.test(first.html), "status page must not reference external URLs");
  assert.ok(!/<script/i.test(first.html));
  assert.ok(!/<link/i.test(first.html));
  assert.ok(first.html.includes("Active incidents"));
  assert.ok(first.html.includes("status.json"));
  assert.ok(first.html.includes("No history is backfilled"));
});

test("an empty incident list says so instead of inventing history", () => {
  const built = buildStatusPage(baseInput());
  assert.ok(built.html.includes("No incidents recorded in the last 30 days."));
  assert.ok(!built.html.includes("Active incidents"));
  assert.equal(built.feed.incidents.length, 0);
});

test("resolved incidents older than 30 days are not shown as recent history", () => {
  const built = buildStatusPage(baseInput({
    incidents: [
      {
        id: "old",
        title: "Old incident",
        severity: "sev3",
        status: "resolved",
        startedAt: "2026-11-01T10:00:00.000Z",
        resolvedAt: "2026-11-01T11:00:00.000Z",
        updates: [],
      },
    ],
  }));
  assert.ok(!built.html.includes("Old incident"));
  assert.ok(built.html.includes("No incidents recorded in the last 30 days."));
});

test("scheduled maintenance is rendered", () => {
  const built = buildStatusPage(baseInput({
    maintenance: [
      {
        id: "m1",
        title: "Database upgrade",
        startsAt: "2026-12-29T02:00:00.000Z",
        endsAt: "2026-12-29T04:00:00.000Z",
        status: "scheduled",
        description: "Brief restart",
      },
    ],
  }));
  assert.ok(built.html.includes("Scheduled maintenance"));
  assert.ok(built.html.includes("Database upgrade"));
  assert.ok(built.html.includes("Brief restart"));
});

test("CLI writes index.html and status.json, validates and derives from probes", (t) => {
  const dir = tempDir(t);
  const inputPath = join(dir, "status.json");
  writeFileSync(inputPath, JSON.stringify(baseInput()));
  const outDir = join(dir, "site");
  assert.equal(main(["--input", inputPath, "--out", outDir, "--json"]), 0);
  assert.ok(existsSync(join(outDir, "index.html")));
  assert.ok(existsSync(join(outDir, "status.json")));
  const feed = JSON.parse(readFileSync(join(outDir, "status.json"), "utf8"));
  assert.equal(feed.schema, FEED_SCHEMA);
  assert.equal(feed.status, "operational");
  assert.equal(main(["--check", "--input", inputPath]), 0);

  const badPath = join(dir, "bad.json");
  writeFileSync(badPath, JSON.stringify({ schema: "nope" }));
  assert.equal(main(["--input", badPath, "--out", outDir]), 1);
  assert.equal(main(["--input", inputPath]), 2);
  assert.equal(main(["--bogus"]), 2);
  assert.equal(main(["--help"]), 0);

  const configPath = join(dir, "checks.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      schema: CONFIG_SCHEMA,
      service: "Test service",
      targets: [{ id: "api-health", name: "API health", url: "https://example.test/health" }],
    }),
  );
  const nowMs = Date.UTC(2026, 11, 27, 13, 0, 0);
  const config = validateConfig(JSON.parse(readFileSync(configPath, "utf8")));
  const state = emptyState(nowMs);
  appendSample(state, "api-health", { at: new Date(nowMs).toISOString(), ok: true, status: 200, durationMs: 120 });
  const probePath = join(dir, "probes.json");
  writeFileSync(probePath, JSON.stringify(evaluateAll(config, state, nowMs)));
  const derivedDir = join(dir, "derived");
  assert.equal(
    main(["--from-probes", probePath, "--config", configPath, "--now", new Date(nowMs).toISOString(), "--out", derivedDir]),
    0,
  );
  const derived = JSON.parse(readFileSync(join(derivedDir, "status.json"), "utf8"));
  assert.equal(derived.components[0].status, "operational");
  assert.equal(derived.source, "synthetic-probes");
});

test("sparse coverage is shown as insufficient data, not as uptime", () => {
  const sparse = buildStatusPage(baseInput({
    components: [
      {
        id: "api-health",
        name: "Control-plane API health",
        status: "operational",
        availability: { observed: 1, target: 0.999, windowDays: 30, errorBudgetRemainingPct: 100, samples: 120, coveragePct: 10 },
        latency: { p95Ms: 120, targetMs: 1000 },
        lastSampleAt: "2026-12-27T12:59:00.000Z",
      },
    ],
    slo: { windowDays: 30, availabilityTarget: 0.999, availabilityObserved: 1, errorBudgetRemainingPct: 100, coveragePct: 10, burnRate: 0, state: "healthy" },
  }));
  assert.ok(sparse.html.includes("Insufficient data"));
  assert.ok(sparse.html.includes("10% of the 30-day window"));
  assert.ok(sparse.html.includes("Window coverage"));
  const full = buildStatusPage(baseInput({
    components: [
      {
        id: "api-health",
        name: "Control-plane API health",
        status: "operational",
        availability: { observed: 0.9997, target: 0.999, windowDays: 30, errorBudgetRemainingPct: 70, samples: 43200, coveragePct: 100 },
        latency: { p95Ms: 210, targetMs: 1000 },
        lastSampleAt: "2026-12-27T12:59:00.000Z",
      },
    ],
  }));
  assert.ok(full.html.includes("coverage 100%"));
  assert.ok(!full.html.includes("Insufficient data"));
});

test("deriveStatusInput carries the configured description and coverage", () => {
  const config = validateConfig({
    schema: CONFIG_SCHEMA,
    service: "Test service",
    targets: [
      {
        id: "api-health",
        name: "API health",
        description: "GET /api/v1/health on the hosted control plane",
        url: "https://example.test/health",
      },
    ],
  });
  const nowMs = Date.UTC(2026, 11, 27, 13, 0, 0);
  const state = emptyState(nowMs);
  for (let index = 0; index < 60; index += 1) {
    appendSample(state, "api-health", {
      at: new Date(nowMs - (59 - index) * 60_000).toISOString(),
      ok: true,
      status: 200,
      durationMs: 120,
    });
  }
  const report = evaluateAll(config, state, nowMs);
  const input = deriveStatusInput({ probeReport: report, config, nowMs });
  assert.equal(input.components[0].description, "GET /api/v1/health on the hosted control plane");
  assert.equal(typeof input.components[0].availability.coveragePct, "number");
  assert.equal(input.slo.coveragePct, input.components[0].availability.coveragePct);
});
