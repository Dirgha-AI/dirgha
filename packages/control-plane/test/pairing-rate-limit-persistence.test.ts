/**
 * Pairing redeem rate limits survive a restart.
 *
 * #312 persisted rate-limit buckets through `repositoryRateLimitStore`, but the
 * PairingService redeem limiter was still process-local. These tests pin the
 * wiring: the route slice builds the limiter with `limiterFor`, the service
 * uses it, and a new process (fresh limiter, same SQLite file) still sees the
 * spent budget. Store failures must fail closed, never unlimited.
 *
 * Deterministic and crash-recovery shaped like `rate-limit-retention.test.ts`:
 * a real SQLite repository, a fake clock, no sleeps and no network beyond the
 * ephemeral local server.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/pairing-rate-limit-persistence.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Repository } from "../src/db/repository.ts";
import {
  SlidingWindowLimiter,
  limiterFor,
  type RateLimitLogger,
  type RateLimitStore,
} from "../src/http/rate-limit.ts";
import { PairingError, PairingService, type PairingSessionPort } from "../src/pairing/service.ts";
import { RepositoryPairingStore } from "../src/pairing/store.ts";

const WINDOW_MS = 60_000;
const START = Date.parse("2026-12-19T00:00:00.000Z");

/** Sessions must never be issued for the attempts these tests make. */
const unreachableSessions: PairingSessionPort = {
  issue() {
    throw new Error("session issuance must not run");
  },
  revoke() {
    throw new Error("session revoke must not run");
  },
};

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-pairing-limit-"));
  return { dir, dbPath: join(dir, "test.sqlite"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function pairingService(repo: Repository, nowMs: () => number, limiter?: SlidingWindowLimiter) {
  return new PairingService({
    store: new RepositoryPairingStore(repo),
    sessions: unreachableSessions,
    now: () => new Date(nowMs()),
    redeemLimit: 2,
    redeemWindowMs: WINDOW_MS,
    redeemLimiter: limiter,
  });
}

const attempt = (service: PairingService, clientKey = "ip-restart") =>
  service.redeem({ code: `pair_deadbeef.${"z".repeat(43)}`, clientKey });

function isRateLimited(error: unknown): boolean {
  return error instanceof PairingError && error.code === "rate_limited";
}

function isInvalidCode(error: unknown): boolean {
  return error instanceof PairingError && error.code === "invalid_code";
}

test("pairing redeem budget survives a restart through the repository store", async () => {
  const { dbPath, cleanup } = tempDb();
  let nowMs = START;
  let repo = new Repository(dbPath);
  try {
    const limiter = limiterFor({ repo, config: { rateLimit: { persist: true } } }, "pairing.redeem", 2, WINDOW_MS);
    const before = pairingService(repo, () => nowMs, limiter);
    await assert.rejects(attempt(before), isInvalidCode);
    await assert.rejects(attempt(before), isInvalidCode);
    await assert.rejects(attempt(before), isRateLimited);
    repo.close();

    // Fresh process: a brand-new limiter over the same file must see both hits.
    repo = new Repository(dbPath);
    const afterLimiter = limiterFor({ repo, config: { rateLimit: { persist: true } } }, "pairing.redeem", 2, WINDOW_MS);
    const after = pairingService(repo, () => nowMs, afterLimiter);
    await assert.rejects(attempt(after), isRateLimited, "restart must not hand out a fresh redeem budget");

    // The window still expires: one window later the client may try again.
    nowMs = START + WINDOW_MS + 1;
    await assert.rejects(attempt(after), isInvalidCode);
  } finally {
    repo.close();
    cleanup();
  }
});

test("a failed store read keeps the redeem limiter closed, not unlimited", async () => {
  const { dbPath, cleanup } = tempDb();
  const repo = new Repository(dbPath);
  const warnings: string[] = [];
  const logger: RateLimitLogger = { warn: (message) => warnings.push(message) };
  const broken: RateLimitStore = {
    load() {
      throw new Error("store unavailable");
    },
    record() {
      throw new Error("store unavailable");
    },
  };
  try {
    const limiter = new SlidingWindowLimiter(1, WINDOW_MS, {
      bucket: "pairing.redeem",
      store: broken,
      logger,
    });
    const service = pairingService(repo, () => START, limiter);
    await assert.rejects(attempt(service), isInvalidCode);
    await assert.rejects(attempt(service), isRateLimited, "a store outage must not unlock redeem");
    assert.ok(warnings.length >= 1, "the store failure is reported, not swallowed");
  } finally {
    repo.close();
    cleanup();
  }
});
