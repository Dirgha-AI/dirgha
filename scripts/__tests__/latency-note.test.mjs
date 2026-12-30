/**
 * The canonical latency note is held to the committed bench-safety artifact.
 * A number in the note that the artifact does not carry, or a missing boundary
 * label, fails the test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NOTE = fs.readFileSync(path.join(ROOT, "docs/validation/benchmarks/LATENCY.md"), "utf8");
const BENCH = JSON.parse(
  fs.readFileSync(path.join(ROOT, "docs/validation/benchmarks/bench-safety-2026-12-21.json"), "utf8"),
);

function result(id) {
  const found = BENCH.results.find((entry) => entry.id === id);
  assert.ok(found, `bench-safety artifact has no ${id}`);
  return found;
}

test("the note quotes the committed bench-safety p50 and p95 values", () => {
  const allow = result("gate_allow_candidate");
  const deny = result("gate_deny_destructive");
  const injection = result("gate_deny_injection");
  const verify = result("receipt_verify_single");
  const append = result("ledger_append_entry");
  assert.match(NOTE, new RegExp(`p50 ${allow.p50_us.toFixed(2)} µs, p95 ${allow.p95_us.toFixed(2)} µs`));
  assert.match(NOTE, new RegExp(`p50 ${deny.p50_us.toFixed(2)} µs, p95 ${deny.p95_us.toFixed(2)} µs`));
  assert.match(NOTE, new RegExp(`p50 ${injection.p50_us.toFixed(2)} µs, p95 ${injection.p95_us.toFixed(2)} µs`));
  assert.match(NOTE, new RegExp(`p50 ${verify.p50_us.toFixed(2)} µs, p95 ${verify.p95_us.toFixed(2)} µs`));
  assert.match(NOTE, new RegExp(`p50 ${append.p50_us.toFixed(2)} µs, p95 ${append.p95_us.toFixed(2)} µs`));
});

test("the note states the measurement boundary for every row", () => {
  assert.match(NOTE, /In-process Node call into the WASM capability firewall/);
  assert.match(NOTE, /In-process Rust microbenchmark/);
  assert.match(NOTE, /Subprocess per decision/);
  assert.match(NOTE, /No HTTP latency row is claimed/);
  assert.match(NOTE, /not retracted as measurements of `@dirgha\/code`/);
});
