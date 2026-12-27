// App Server startup measurement clock tests.
// Run: node --test desktop/scripts/sidecar-start.check.mjs
// The 20 Dec 2026 evidence reported "0.9 ms" for spawn -> initialize because
// nowMs() divided nanoseconds by 1e6 twice (seconds, not milliseconds). These
// tests pin the unit so a regression cannot silently shrink every number.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nowMs } from "./measure-sidecar-start.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

describe("nowMs", () => {
  it("returns milliseconds, not seconds", async () => {
    const started = nowMs();
    await sleep(40);
    const elapsed = nowMs() - started;
    assert.ok(elapsed >= 20, `expected >= 20 ms, got ${elapsed}`);
    assert.ok(elapsed < 2000, `expected < 2000 ms, got ${elapsed}`);
  });

  it("is monotonic and advances in the millisecond range", () => {
    const first = nowMs();
    const second = nowMs();
    assert.ok(second >= first);
    assert.ok(Number.isFinite(first));
  });
});
