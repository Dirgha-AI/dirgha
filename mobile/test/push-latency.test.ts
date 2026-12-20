/**
 * Push round-trip latency: p95 < 10s gate over recorded fixtures.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/push-latency.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  PUSH_LATENCY_GATE_MS,
  percentile,
  summarizePushLatency,
  type PushRoundTripSample,
} from "../src/ios/push-latency.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));

function fixture(name: string): PushRoundTripSample[] {
  const parsed = JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as {
    samples: PushRoundTripSample[];
  };
  return parsed.samples;
}

test("the recorded round-trip fixture meets the 10s p95 gate", () => {
  const summary = summarizePushLatency(fixture("push-roundtrip-pass.json"));
  assert.equal(summary.total, 20);
  assert.equal(summary.valid, 20);
  assert.deepEqual(summary.invalidIds, []);
  assert.equal(summary.p95Ms, 8000);
  assert.equal(summary.p50Ms, 3400);
  assert.equal(summary.maxMs, 9500);
  assert.deepEqual(summary.gate, {
    metric: "p95",
    thresholdMs: PUSH_LATENCY_GATE_MS,
    observedMs: 8000,
    passed: true,
  });
});

test("the slow fixture fails the gate instead of being averaged away", () => {
  const summary = summarizePushLatency(fixture("push-roundtrip-fail.json"));
  assert.equal(summary.gate.passed, false);
  assert.equal(summary.p95Ms, 13000);
  assert.ok((summary.p95Ms ?? 0) >= PUSH_LATENCY_GATE_MS);
});

test("samples without an end or with negative latency are excluded by id", () => {
  const samples: PushRoundTripSample[] = [
    { id: "ok-open", sentAt: "2026-12-19T00:00:00.000Z", openedAt: "2026-12-19T00:00:04.000Z" },
    { id: "ok-decide", sentAt: "2026-12-19T00:00:00.000Z", openedAt: "2026-12-19T00:00:01.000Z", decidedAt: "2026-12-19T00:00:05.000Z" },
    { id: "no-end", sentAt: "2026-12-19T00:00:00.000Z" },
    { id: "bad-date", sentAt: "not a date", openedAt: "2026-12-19T00:00:05.000Z" },
    { id: "negative", sentAt: "2026-12-19T00:00:10.000Z", decidedAt: "2026-12-19T00:00:01.000Z" },
  ];
  const summary = summarizePushLatency(samples);
  assert.equal(summary.valid, 2);
  assert.deepEqual(summary.invalidIds, ["no-end", "bad-date", "negative"]);
  assert.equal(summary.p95Ms, 5000);
  assert.equal(summary.gate.passed, true);
});

test("an empty or all-invalid set does not pass", () => {
  assert.equal(summarizePushLatency([]).gate.passed, false);
  assert.equal(summarizePushLatency([]).p95Ms, null);
  const invalid = summarizePushLatency([{ id: "x", sentAt: "2026-12-19T00:00:00.000Z" }]);
  assert.equal(invalid.gate.passed, false);
  assert.deepEqual(invalid.invalidIds, ["x"]);
});

test("the gate is strict: exactly 10s fails, just under passes", () => {
  const at = (ms: number): PushRoundTripSample => ({
    id: `s-${ms}`,
    sentAt: "2026-12-19T00:00:00.000Z",
    decidedAt: new Date(Date.parse("2026-12-19T00:00:00.000Z") + ms).toISOString(),
  });
  assert.equal(summarizePushLatency([at(PUSH_LATENCY_GATE_MS)]).gate.passed, false);
  assert.equal(summarizePushLatency([at(PUSH_LATENCY_GATE_MS - 1)]).gate.passed, true);
});

test("nearest-rank percentiles are deterministic for small samples", () => {
  assert.equal(percentile([], 95), null);
  assert.equal(percentile([5000], 95), 5000);
  const values = Array.from({ length: 20 }, (_, index) => (index + 1) * 100);
  assert.equal(percentile(values, 50), 1000);
  assert.equal(percentile(values, 95), 1900);
  assert.equal(percentile([...values].reverse(), 95), 1900);
});
