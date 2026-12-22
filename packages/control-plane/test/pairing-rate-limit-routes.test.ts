/**
 * Route-level pin: the redeem limiter the app wires is repository-backed, so a
 * restart on the same database still answers 429 for a spent budget.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/pairing-rate-limit-routes.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startPairingServer } from "./pairing-support.ts";
import { api } from "./support.ts";

const WINDOW_MS = 60_000;

test("paired server restart still answers 429 for a spent redeem budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-pairing-limit-routes-"));
  const dbPath = join(dir, "test.sqlite");
  const options = { pairing: { redeemLimit: 2 }, startAt: "2026-12-19T00:00:00.000Z", dbPath };
  const redeem = (baseUrl: string) =>
    api(baseUrl, "POST", "/api/v1/pairing/redeem", {
      body: { code: `pair_missing.${"z".repeat(43)}` },
    });
  try {
    const first = await startPairingServer(options);
    try {
      assert.equal((await redeem(first.baseUrl)).status, 400);
      assert.equal((await redeem(first.baseUrl)).status, 400);
      assert.equal((await redeem(first.baseUrl)).status, 429);
    } finally {
      await first.close();
    }

    const second = await startPairingServer(options);
    try {
      assert.equal((await redeem(second.baseUrl)).status, 429, "restart must not reset the redeem budget");
      second.clock.advance(WINDOW_MS + 1);
      assert.equal((await redeem(second.baseUrl)).status, 400, "the window still expires after a restart");
    } finally {
      await second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
