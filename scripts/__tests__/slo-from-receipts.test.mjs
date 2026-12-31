/**
 * Tests for scripts/slo-from-receipts.mjs — SLO measurement from
 * `dirgha.receipt/v1` receipts, seeded-receipt status-page output and the CLI.
 *
 * See docs/operations/SLO-RECEIPTS.md.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  RECEIPT_SCHEMA,
  REPORT_SCHEMA,
  computeSloReport,
  extractObservations,
  main,
  statusInputFromReport,
} from "../slo-from-receipts.mjs";
import { STATUS_SCHEMA, renderStatusPage, validateStatusInput } from "../status-page.mjs";

const NOW = Date.parse("2026-12-31T00:00:00Z");

function receipt({ issuedAt, ok = true, latencyMs, service, status, kind = "http.request" }) {
  const payload = { service: service ?? "control-plane-api" };
  if (ok !== undefined) payload.ok = ok;
  if (latencyMs !== undefined) payload.latency_ms = latencyMs;
  if (status !== undefined) payload.status = status;
  return {
    schema: RECEIPT_SCHEMA,
    kind,
    key_id: "test-key",
    algorithm: "Ed25519",
    payload,
    payload_sha256: "0".repeat(64),
    issued_at: issuedAt,
    nonce: "test-nonce",
    signature: "00",
  };
}

function linesFor(list) {
  return list.map((entry) => JSON.stringify(entry));
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-slo-receipts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("seeded receipts yield availability, p95 latency and error budget", () => {
  const receipts = [];
  for (let index = 0; index < 199; index += 1) {
    receipts.push(
      receipt({
        issuedAt: new Date(NOW - (index + 1) * 3_600_000).toISOString(),
        ok: true,
        latencyMs: 100 + (index % 50),
      }),
    );
  }
  receipts.push(
    receipt({ issuedAt: new Date(NOW - 60_000).toISOString(), ok: false, latencyMs: 900 }),
  );
  const report = computeSloReport(linesFor(receipts), { nowMs: NOW });
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(report.overall.samples, 200);
  assert.equal(report.overall.failures, 1);
  assert.equal(report.overall.availability, 0.995);
  assert.equal(report.overall.latency.p95Ms, 147);
  assert.equal(report.overall.target.latencyP95Ms, 1000);
  assert.equal(report.overall.state, "degraded");
  assert.ok(report.overall.reasons.includes("availability_below_target"));
  assert.equal(report.services.length, 1);
  assert.equal(report.services[0].id, "control-plane-api");
  assert.equal(report.services[0].status, "degraded");
});

test("within-target receipts report healthy with remaining error budget", () => {
  const receipts = [];
  for (let index = 0; index < 1000; index += 1) {
    receipts.push(
      receipt({
        issuedAt: new Date(NOW - (index + 1) * 43 * 60_000).toISOString(),
        ok: true,
        latencyMs: 120,
      }),
    );
  }
  const report = computeSloReport(linesFor(receipts), { nowMs: NOW });
  assert.equal(report.overall.availability, 1);
  assert.equal(report.overall.errorBudgetRemainingPct, 100);
  assert.equal(report.overall.state, "healthy");
  assert.equal(report.overall.status, "operational");
  assert.equal(report.services[0].lastSampleAt, receipts[0].issued_at);
});

test("no in-window observations is unknown, never operational or zero latency", () => {
  const stale = receipt({
    issuedAt: new Date(NOW - 60 * 86_400_000).toISOString(),
    ok: true,
    latencyMs: 5,
  });
  const report = computeSloReport(linesFor([stale]), { nowMs: NOW });
  assert.equal(report.overall.samples, 0);
  assert.equal(report.overall.availability, null);
  assert.equal(report.overall.latency.p95Ms, null);
  assert.equal(report.overall.status, "unknown");
  assert.equal(report.skipped.outside_window, 1);
});

test("malformed and non-observation receipts are counted and skipped", () => {
  const lines = [
    "not json",
    JSON.stringify({ schema: "other/v1", payload: {} }),
    JSON.stringify(receipt({ issuedAt: "not-a-date", ok: true })),
    JSON.stringify({
      ...receipt({ issuedAt: new Date(NOW - 1000).toISOString() }),
      payload: { service: "x" },
    }),
  ];
  const { observations, skipped } = extractObservations(lines, { nowMs: NOW });
  assert.equal(observations.length, 0);
  assert.equal(skipped.malformed_json, 1);
  assert.equal(skipped.not_canonical_receipt, 1);
  assert.equal(skipped.invalid_issued_at, 1);
  assert.equal(skipped.missing_outcome, 1);
});

test("outcome and latency accept the documented payload shapes", () => {
  const issuedAt = new Date(NOW - 1000).toISOString();
  const lines = [
    JSON.stringify({ ...receipt({ issuedAt }), payload: { service: "a", success: true, duration_ms: 25 } }),
    JSON.stringify({ ...receipt({ issuedAt }), payload: { service: "a", outcome: "error", latency_ms: 300 } }),
    JSON.stringify({ ...receipt({ issuedAt }), payload: { service: "b", status: 503 } }),
    JSON.stringify({ ...receipt({ issuedAt }), payload: { service: "b", status: 429 } }),
  ];
  const report = computeSloReport(lines, { nowMs: NOW });
  const a = report.services.find((service) => service.id === "a");
  const b = report.services.find((service) => service.id === "b");
  assert.equal(a.samples, 2);
  assert.equal(a.failures, 1);
  assert.equal(a.latency.p95Ms, 300);
  assert.equal(b.samples, 2);
  assert.equal(b.failures, 1);
});

test("missing latencies keep p95 null while availability still counts", () => {
  const issuedAt = new Date(NOW - 1000).toISOString();
  const lines = linesFor([receipt({ issuedAt, ok: true })]);
  const report = computeSloReport(lines, { nowMs: NOW });
  assert.equal(report.overall.availability, 1);
  assert.equal(report.overall.latency.p95Ms, null);
  assert.equal(report.overall.state, "unknown");
  assert.ok(report.overall.reasons.includes("no_latency_samples"));
});

test("the report feeds a valid status page input and rendered dashboard", () => {
  const receipts = [];
  for (let index = 0; index < 30; index += 1) {
    const issuedAt = new Date(NOW - (index + 1) * 86_400_000).toISOString();
    receipts.push(receipt({ issuedAt, ok: index !== 0, latencyMs: 140 }));
  }
  const report = computeSloReport(linesFor(receipts), { nowMs: NOW });
  const input = statusInputFromReport(report);
  assert.equal(input.schema, STATUS_SCHEMA);
  assert.equal(input.source, "receipts");
  const validated = validateStatusInput(input);
  const { html } = renderStatusPage(validated);
  assert.match(html, /control-plane-api/);
  assert.match(html, /96\.667%/);
  assert.match(html, /140 ms/);
});

test("CLI writes report and status input files from JSONL receipts", (t) => {
  const dir = tempDir(t);
  const receiptsPath = join(dir, "receipts.jsonl");
  const lines = [];
  for (let index = 0; index < 60; index += 1) {
    lines.push(
      JSON.stringify(
        receipt({
          issuedAt: new Date(NOW - (index + 1) * 12 * 3_600_000).toISOString(),
          ok: true,
          latencyMs: 200,
        }),
      ),
    );
  }
  writeFileSync(receiptsPath, `${lines.join("\n")}\n`);
  const outPath = join(dir, "slo.json");
  const statusPath = join(dir, "status-input.json");
  const code = main([
    "--receipts",
    receiptsPath,
    "--now",
    "2026-12-31T00:00:00Z",
    "--out",
    outPath,
    "--status-out",
    statusPath,
  ]);
  assert.equal(code, 0);
  const report = JSON.parse(readFileSync(outPath, "utf8"));
  assert.equal(report.overall.samples, 60);
  assert.equal(report.overall.availability, 1);
  const statusInput = JSON.parse(readFileSync(statusPath, "utf8"));
  assert.equal(statusInput.schema, STATUS_SCHEMA);
  assert.equal(statusInput.slo.state, "healthy");
});

test("CLI exits 1 on no data and 2 on usage errors", (t) => {
  const dir = tempDir(t);
  const receiptsPath = join(dir, "receipts.ndjson");
  writeFileSync(receiptsPath, "");
  assert.equal(main(["--receipts", receiptsPath, "--now", "2026-12-31T00:00:00Z"]), 1);
  assert.equal(main(["--now", "2026-12-31T00:00:00Z"]), 2);
  const nested = join(dir, "nested");
  mkdirSync(nested);
  const daily = [];
  for (let index = 0; index < 30; index += 1) {
    daily.push(JSON.stringify(receipt({ issuedAt: new Date(NOW - (index + 1) * 86_400_000).toISOString(), ok: true, latencyMs: 10 })));
  }
  writeFileSync(join(nested, "a.jsonl"), `${daily.join("\n")}\n`);
  assert.equal(main(["--receipts", nested, "--now", "2026-12-31T00:00:00Z"]), 0);
});


test("incomplete canonical envelopes are skipped, never counted", () => {
  const issuedAt = new Date(NOW - 1000).toISOString();
  const lines = [
    JSON.stringify({ schema: RECEIPT_SCHEMA, issued_at: issuedAt, payload: { ok: true, latency_ms: 1 } }),
    JSON.stringify({ ...receipt({ issuedAt, ok: true, latencyMs: 1 }), algorithm: "HMAC" }),
    JSON.stringify({ ...receipt({ issuedAt, ok: true, latencyMs: 1 }), signature: "" }),
    JSON.stringify({ ...receipt({ issuedAt, ok: true, latencyMs: 1 }), payload_sha256: "not-hex" }),
    JSON.stringify(receipt({ issuedAt: "12/31/2026", ok: true, latencyMs: 1 })),
  ];
  const { observations, skipped } = extractObservations(lines, { nowMs: NOW });
  assert.equal(observations.length, 0);
  assert.equal(skipped.not_canonical_receipt, 4);
  assert.equal(skipped.invalid_issued_at, 1);
});

test("low coverage is unknown with insufficient_coverage, not healthy", () => {
  const lines = linesFor([receipt({ issuedAt: new Date(NOW - 1000).toISOString(), ok: true, latencyMs: 10 })]);
  const report = computeSloReport(lines, { nowMs: NOW });
  assert.equal(report.overall.coveragePct, 3.3);
  assert.equal(report.overall.state, "unknown");
  assert.ok(report.overall.reasons.includes("insufficient_coverage"));
});

test("a degraded service fails the CLI even when the overall aggregate is within target", (t) => {
  const dir = tempDir(t);
  const lines = [];
  const days = 30;
  for (let day = 0; day < days; day += 1) {
    const issuedAt = new Date(NOW - (day + 1) * 86_400_000).toISOString();
    for (let sample = 0; sample < 100; sample += 1) {
      lines.push(JSON.stringify(receipt({ issuedAt, ok: true, latencyMs: 100, service: "a" })));
    }
    lines.push(JSON.stringify(receipt({ issuedAt, ok: day !== 0, latencyMs: 100, service: "b" })));
  }
  const path = join(dir, "multi.jsonl");
  writeFileSync(path, `${lines.join("\n")}\n`);
  const report = computeSloReport(lines, { nowMs: NOW });
  assert.equal(report.overall.state, "healthy");
  assert.equal(report.services.find((service) => service.id === "a").state, "healthy");
  assert.equal(report.services.find((service) => service.id === "b").state, "degraded");
  assert.equal(main(["--receipts", path, "--now", "2026-12-31T00:00:00Z"]), 1);
});

test("sanitized component ids never collide in the status input", () => {
  const receipts = [];
  for (let day = 0; day < 30; day += 1) {
    const issuedAt = new Date(NOW - (day + 1) * 86_400_000).toISOString();
    receipts.push(receipt({ issuedAt, ok: true, latencyMs: 50, service: "API" }));
    receipts.push(receipt({ issuedAt, ok: true, latencyMs: 50, service: "api" }));
  }
  const input = statusInputFromReport(computeSloReport(linesFor(receipts), { nowMs: NOW }));
  const ids = input.components.map((component) => component.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, ["api", "api-2"]);
  assert.doesNotThrow(() => validateStatusInput(input));
});
