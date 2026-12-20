import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluatePushSlo,
  percentile,
  pushLatencies,
  summarizePushLatency,
} from "./push-slo.ts";
import type { PushDeliveryRecord } from "./push-slo.ts";

function record(pushId: string, deliveredAt: number, ackedAt: number) {
  return { pushId, deliveredAt, ackedAt };
}

function uniform(count: number, latencyMs: number): PushDeliveryRecord[] {
  return Array.from({ length: count }, (_, i) =>
    record(`p${i}`, 1_000, 1_000 + latencyMs),
  );
}

test("nearest-rank percentile", () => {
  assert.equal(percentile([], 95), null);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([4, 1, 3, 2], 50), 2);
  assert.equal(
    percentile(
      Array.from({ length: 100 }, (_, i) => i + 1),
      95,
    ),
    95,
  );
  assert.equal(percentile([3, 1, 2], 0), 1);
  assert.equal(percentile([3, 1, 2], 100), 3);
});

test("keeps only valid intervals and de-duplicates by push id", () => {
  const latencies = pushLatencies([
    record("a", 100, 1_100),
    record("a", 100, 2_100), // last record for "a" wins
    record("b", 500, 400), // ack before delivery: dropped
    record("", 0, 10), // no id: dropped
    record("c", Number.NaN, 10), // invalid time: dropped
    record("d", 0, 0), // zero latency is valid
  ]);
  assert.deepEqual(latencies, [2_000, 0]);
});

test("summarizes p50, p95 and max", () => {
  const summary = summarizePushLatency([
    ...uniform(19, 1_000),
    record("slow", 0, 9_000),
  ]);
  assert.equal(summary.samples, 20);
  assert.equal(summary.p50Ms, 1_000);
  assert.equal(summary.p95Ms, 1_000);
  assert.equal(summary.maxMs, 9_000);
});

test("no data and too few samples fail closed", () => {
  assert.equal(evaluatePushSlo([]).reason, "no-data");
  assert.equal(evaluatePushSlo([]).pass, false);
  assert.equal(evaluatePushSlo(uniform(5, 1_000)).reason, "insufficient-samples");
});

test("passes at the p95 budget boundary", () => {
  const result = evaluatePushSlo(uniform(20, 10_000));
  assert.equal(result.p95Ms, 10_000);
  assert.equal(result.pass, true);
  assert.equal(result.reason, "ok");
});

test("planted regression: two slow pushes push p95 over budget", () => {
  const fast = uniform(20, 1_000);
  assert.equal(evaluatePushSlo(fast).pass, true);

  const regressed = [...fast, record("slow1", 0, 30_000), record("slow2", 0, 40_000)];
  const result = evaluatePushSlo(regressed);
  assert.equal(result.samples, 22);
  assert.equal(result.p95Ms, 30_000);
  assert.equal(result.pass, false);
  assert.equal(result.reason, "p95-over-budget");
});

test("budget and sample floor are configurable", () => {
  const result = evaluatePushSlo(uniform(5, 2_000), {
    p95BudgetMs: 1_000,
    minSamples: 5,
  });
  assert.equal(result.pass, false);
  assert.equal(result.budgetMs, 1_000);
});
