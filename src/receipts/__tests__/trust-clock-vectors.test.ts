/**
 * Cross-language key clock-policy conformance corpus.
 *
 * `src/receipts/vectors/receipt-trust-clock-v1.json` is signed by this signer
 * with test-only seeds and consumed by both this suite and
 * `crates/dirgha-core/tests/receipt_trust_clock_vectors.rs`. It freezes the
 * shared policy at one injected clock (`2026-12-22T00:00:00Z`):
 *
 * - a key with no `not_before` / `revoked_at` is unchanged and verifies;
 * - `not_before <= clock` verifies, `not_before > clock` is
 *   `key_not_yet_valid` (equality is valid);
 * - `revoked_at <= clock` is `key_revoked` even when `status` is `active`
 *   (equality is revoked), while a future `revoked_at` does not reject yet;
 * - `status: "revoked"` is authoritative: it rejects regardless of
 *   `revoked_at`, including a future one;
 * - a malformed stamp is `invalid_key_timestamp`, an unknown id is
 *   `unknown_key_id`, and a malformed injected clock is `invalid_clock`.
 *
 * Regenerate with:
 *   GEN_RECEIPT_TRUST_CLOCK_VECTORS=1 npx vitest run \
 *     src/receipts/__tests__/trust-clock-vectors.test.ts \
 *     --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TrustStore,
  parseTimestampMicros,
  verifyForIngest,
  verifyReceipt,
  type CanonicalReceipt,
} from "../index.js";
import { keyEntry, signTrustReceipt } from "./support/trust-vectors.js";

const VECTOR_PATH = resolve(
  process.cwd(),
  "src/receipts/vectors/receipt-trust-clock-v1.json",
);
const REGENERATE = process.env.GEN_RECEIPT_TRUST_CLOCK_VECTORS === "1";

const CLOCK = "2026-12-22T00:00:00Z";

interface Verdict {
  ok: boolean;
  reason: string;
  key_id?: string;
}

interface ClockVectors {
  schema: string;
  clock: string;
  trust_store: unknown;
  receipts: Record<string, CanonicalReceipt>;
  expected: Record<string, Verdict>;
  clock_cases: { name: string; clock: string; receipt: string; expected: Verdict }[];
}

const SEEDS = {
  active: 0x51,
  notBeforePast: 0x52,
  notBeforeFuture: 0x53,
  notBeforeEqual: 0x54,
  notBeforeFraction: 0x55,
  revokedAtPast: 0x56,
  revokedAtEqual: 0x57,
  revokedAtFuture: 0x58,
  revokedStatus: 0x59,
  revokedStatusFuture: 0x5a,
  malformedNotBefore: 0x5b,
  malformedRevokedAt: 0x5c,
  precedence: 0x5d,
  unknown: 0x5e,
} as const;

/** Deterministic rebuild of the committed corpus. */
function buildCorpus(): ClockVectors {
  const keys = [
    keyEntry("clock-active", SEEDS.active),
    keyEntry("clock-not-before-past", SEEDS.notBeforePast, {
      not_before: "2026-12-21T23:59:59Z",
    }),
    keyEntry("clock-not-before-future", SEEDS.notBeforeFuture, {
      not_before: "2026-12-22T00:00:01Z",
    }),
    keyEntry("clock-not-before-equal", SEEDS.notBeforeEqual, {
      not_before: CLOCK,
    }),
    keyEntry("clock-not-before-fraction", SEEDS.notBeforeFraction, {
      not_before: "2026-12-22T00:00:00.500Z",
    }),
    keyEntry("clock-revoked-at-past", SEEDS.revokedAtPast, {
      revoked_at: "2026-12-21T23:59:59Z",
    }),
    keyEntry("clock-revoked-at-equal", SEEDS.revokedAtEqual, {
      revoked_at: CLOCK,
    }),
    keyEntry("clock-revoked-at-future", SEEDS.revokedAtFuture, {
      revoked_at: "2026-12-22T00:00:01Z",
    }),
    keyEntry("clock-revoked-status", SEEDS.revokedStatus, {
      status: "revoked",
    }),
    keyEntry("clock-revoked-status-future", SEEDS.revokedStatusFuture, {
      status: "revoked",
      revoked_at: "2026-12-23T00:00:00Z",
    }),
    keyEntry("clock-malformed-not-before", SEEDS.malformedNotBefore, {
      not_before: "not-a-timestamp",
    }),
    keyEntry("clock-malformed-revoked-at", SEEDS.malformedRevokedAt, {
      revoked_at: "2026-02-30T00:00:00Z",
    }),
    keyEntry("clock-precedence", SEEDS.precedence, {
      not_before: "2026-12-23T00:00:00Z",
      revoked_at: "2026-12-21T00:00:00Z",
    }),
  ];

  const receipt = (keyId: string, seed: number): CanonicalReceipt =>
    signTrustReceipt(keyId, keyId, seed);

  const receipts: Record<string, CanonicalReceipt> = {};
  const expected: Record<string, Verdict> = {};
  const add = (keyId: string, seed: number, verdict: Verdict): void => {
    receipts[keyId] = receipt(keyId, seed);
    expected[keyId] = verdict;
  };

  add("clock-active", SEEDS.active, { ok: true, reason: "ok", key_id: "clock-active" });
  add("clock-not-before-past", SEEDS.notBeforePast, {
    ok: true,
    reason: "ok",
    key_id: "clock-not-before-past",
  });
  add("clock-not-before-future", SEEDS.notBeforeFuture, {
    ok: false,
    reason: "key_not_yet_valid",
    key_id: "clock-not-before-future",
  });
  add("clock-not-before-equal", SEEDS.notBeforeEqual, {
    ok: true,
    reason: "ok",
    key_id: "clock-not-before-equal",
  });
  add("clock-not-before-fraction", SEEDS.notBeforeFraction, {
    ok: false,
    reason: "key_not_yet_valid",
    key_id: "clock-not-before-fraction",
  });
  add("clock-revoked-at-past", SEEDS.revokedAtPast, {
    ok: false,
    reason: "key_revoked",
    key_id: "clock-revoked-at-past",
  });
  add("clock-revoked-at-equal", SEEDS.revokedAtEqual, {
    ok: false,
    reason: "key_revoked",
    key_id: "clock-revoked-at-equal",
  });
  add("clock-revoked-at-future", SEEDS.revokedAtFuture, {
    ok: true,
    reason: "ok",
    key_id: "clock-revoked-at-future",
  });
  add("clock-revoked-status", SEEDS.revokedStatus, {
    ok: false,
    reason: "key_revoked",
    key_id: "clock-revoked-status",
  });
  add("clock-revoked-status-future", SEEDS.revokedStatusFuture, {
    ok: false,
    reason: "key_revoked",
    key_id: "clock-revoked-status-future",
  });
  add("clock-malformed-not-before", SEEDS.malformedNotBefore, {
    ok: false,
    reason: "invalid_key_timestamp",
    key_id: "clock-malformed-not-before",
  });
  add("clock-malformed-revoked-at", SEEDS.malformedRevokedAt, {
    ok: false,
    reason: "invalid_key_timestamp",
    key_id: "clock-malformed-revoked-at",
  });
  add("clock-precedence", SEEDS.precedence, {
    ok: false,
    reason: "key_revoked",
    key_id: "clock-precedence",
  });

  receipts["clock-unknown"] = signTrustReceipt("clock-unknown", "clock-absent", SEEDS.unknown);
  expected["clock-unknown"] = {
    ok: false,
    reason: "unknown_key_id",
    key_id: "clock-absent",
  };

  const clockCases: ClockVectors["clock_cases"] = [
    {
      name: "not_before_fraction_boundary",
      clock: "2026-12-22T00:00:00.500Z",
      receipt: "clock-not-before-fraction",
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "offset_clock_equivalent",
      clock: "2026-12-22T05:30:00+05:30",
      receipt: "clock-active",
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "revoked_at_not_yet_reached",
      clock: "2026-12-21T00:00:00Z",
      receipt: "clock-revoked-at-past",
      expected: { ok: true, reason: "ok" },
    },
    {
      clock: "2026-12-22T00:00:00.999Z",
      name: "revoked_at_same_second",
      receipt: "clock-revoked-at-equal",
      expected: { ok: false, reason: "key_revoked" },
    },
    {
      name: "invalid_clock_text",
      clock: "not-a-timestamp",
      receipt: "clock-active",
      expected: { ok: false, reason: "invalid_clock" },
    },
    {
      name: "invalid_clock_month",
      clock: "2026-13-01T00:00:00Z",
      receipt: "clock-active",
      expected: { ok: false, reason: "invalid_clock" },
    },
  ];

  return {
    schema: "dirgha.receipt-trust-clock-vectors/v1",
    clock: CLOCK,
    trust_store: { schema: "dirgha.trust-store/v1", keys },
    receipts,
    expected,
    clock_cases: clockCases,
  };
}

const built = buildCorpus();
if (REGENERATE) {
  writeFileSync(VECTOR_PATH, `${JSON.stringify(built, null, 2)}\n`);
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as ClockVectors;
const store = TrustStore.fromDict(vectors.trust_store);
const resolver = store.resolver();

function verdict(receipt: CanonicalReceipt, clock: string): Verdict {
  const options = { keyResolver: resolver, now: clock };
  const result = verifyReceipt(receipt, options);
  return {
    ok: result.ok,
    reason: result.reason,
    ...(result.key_id !== undefined ? { key_id: result.key_id } : {}),
  };
}

describe("receipt trust clock-policy vectors", () => {
  it("is the deterministic output of this signer", () => {
    expect(vectors).toEqual(built);
  });

  it("matches the frozen verdict for every receipt at the corpus clock", () => {
    expect(Object.keys(vectors.expected).length).toBe(Object.keys(vectors.receipts).length);
    for (const [name, expected] of Object.entries(vectors.expected)) {
      const receipt = vectors.receipts[name];
      expect(verdict(receipt, vectors.clock), name).toEqual(expected);
      const ingest = verifyForIngest(receipt, resolver, { now: vectors.clock });
      expect({ ok: ingest.ok, reason: ingest.reason }, name).toEqual({
        ok: expected.ok,
        reason: expected.reason,
      });
    }
  });

  it("pins the boundary and parser cases under alternative clocks", () => {
    for (const entry of vectors.clock_cases) {
      const { ok, reason } = verdict(vectors.receipts[entry.receipt], entry.clock);
      expect({ ok, reason }, entry.name).toEqual(entry.expected);
    }
  });

  it("parses timestamps to microseconds without wall-clock input", () => {
    expect(parseTimestampMicros(CLOCK)).toBe(parseTimestampMicros("2026-12-22T05:30:00+05:30"));
    expect(parseTimestampMicros("2026-12-22T00:00:00.5Z")).toBe(
      parseTimestampMicros(CLOCK)! + 500_000,
    );
    for (const bad of [
      "not-a-timestamp",
      "2026-13-01T00:00:00Z",
      "2026-02-30T00:00:00Z",
      "2026-12-22T24:00:00Z",
      "2026-12-22T00:00:60Z",
      "2026-12-22T00:00:00",
    ]) {
      expect(parseTimestampMicros(bad), bad).toBeNull();
    }
  });
});
