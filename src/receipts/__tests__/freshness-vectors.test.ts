/**
 * Cross-language receipt `issued_at` freshness conformance corpus.
 *
 * `src/receipts/vectors/receipt-freshness-v1.json` is signed by this signer
 * with a test-only seed and consumed by both this suite and
 * `crates/dirgha-core/tests/receipt_freshness_vectors.rs`. It freezes the
 * shared policy at one injected clock (`2026-12-22T00:00:00Z`):
 *
 * - with `maxAgeSeconds` unset, `issued_at` is only shape-checked (unchanged);
 * - an age greater than the max is `receipt_expired`; equality is fresh;
 * - an `issued_at` ahead of the clock beyond `futureSkewSeconds` (default 0)
 *   is `receipt_not_yet_valid`; equality is valid;
 * - a malformed `issued_at` is `invalid_issued_at`; a malformed policy is
 *   `invalid_freshness_policy`; a malformed clock is `invalid_clock`;
 * - non-canonical dialects fail closed with `freshness_not_supported`.
 *
 * Regenerate with:
 *   GEN_RECEIPT_FRESHNESS_VECTORS=1 npx vitest run \
 *     src/receipts/__tests__/freshness-vectors.test.ts \
 *     --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TrustStore,
  normalizeFreshnessPolicy,
  parseTimestampMicros,
  receiptFreshnessError,
  verifyForIngest,
  verifyReceipt,
  type CanonicalReceipt,
  type ReceiptKeyResolver,
  type ReceiptVerifyOptions,
} from "../index.js";
import { keyEntry, signTrustReceiptAt } from "./support/trust-vectors.js";

const VECTOR_PATH = resolve(
  process.cwd(),
  "src/receipts/vectors/receipt-freshness-v1.json",
);
const REGENERATE = process.env.GEN_RECEIPT_FRESHNESS_VECTORS === "1";

const CLOCK = "2026-12-22T00:00:00Z";
const SEED = 0x61;

interface Verdict {
  ok: boolean;
  reason: string;
}

interface FreshnessCase {
  name: string;
  receipt: string;
  clock?: string;
  max_age_seconds?: number;
  future_skew_seconds?: number;
  expected: Verdict;
}

interface FreshnessVectors {
  schema: string;
  clock: string;
  trust_store: unknown;
  receipts: Record<string, CanonicalReceipt>;
  cases: FreshnessCase[];
}

/** Deterministic rebuild of the committed corpus. */
function buildCorpus(): FreshnessVectors {
  const keys = [keyEntry("freshness-key", SEED)];
  const at = (name: string, issuedAt: string): CanonicalReceipt =>
    signTrustReceiptAt(name, "freshness-key", SEED, issuedAt);
  const receipts: Record<string, CanonicalReceipt> = {
    "fresh-now": at("fresh-now", CLOCK),
    "fresh-recent": at("fresh-recent", "2026-12-21T23:59:00Z"),
    "boundary-exact": at("boundary-exact", "2026-12-21T23:00:00Z"),
    stale: at("stale", "2026-12-21T22:59:59Z"),
    "future-1s": at("future-1s", "2026-12-22T00:00:01Z"),
    "future-2s": at("future-2s", "2026-12-22T00:00:02Z"),
    malformed: at("malformed", "2026-02-30T00:00:00Z"),
    offset: at("offset", "2026-12-22T05:30:00+05:30"),
    fractional: at("fractional", "2026-12-21T23:59:59.500Z"),
  };

  const cases: FreshnessCase[] = [
    {
      name: "fresh_at_clock_ok",
      receipt: "fresh-now",
      max_age_seconds: 3600,
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "recent_within_age_ok",
      receipt: "fresh-recent",
      max_age_seconds: 3600,
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "exact_boundary_is_fresh",
      receipt: "boundary-exact",
      max_age_seconds: 3600,
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "stale_rejected",
      receipt: "stale",
      max_age_seconds: 3600,
      expected: { ok: false, reason: "receipt_expired" },
    },
    {
      name: "max_age_unset_stale_ok",
      receipt: "stale",
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "max_age_unset_future_ok",
      receipt: "future-1s",
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "future_beyond_default_skew",
      receipt: "future-1s",
      max_age_seconds: 3600,
      expected: { ok: false, reason: "receipt_not_yet_valid" },
    },
    {
      name: "future_at_exact_skew_ok",
      receipt: "future-2s",
      max_age_seconds: 3600,
      future_skew_seconds: 2,
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "future_beyond_skew_rejected",
      receipt: "future-2s",
      max_age_seconds: 3600,
      future_skew_seconds: 1,
      expected: { ok: false, reason: "receipt_not_yet_valid" },
    },
    {
      name: "zero_max_age_at_clock_ok",
      receipt: "fresh-now",
      max_age_seconds: 0,
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "sub_second_age_expires_at_zero",
      receipt: "fractional",
      max_age_seconds: 0,
      expected: { ok: false, reason: "receipt_expired" },
    },
    {
      name: "sub_second_age_within_one_second",
      receipt: "fractional",
      max_age_seconds: 1,
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "malformed_issued_at_rejected",
      receipt: "malformed",
      max_age_seconds: 3600,
      expected: { ok: false, reason: "invalid_issued_at" },
    },
    {
      name: "malformed_issued_at_unset_ok",
      receipt: "malformed",
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "offset_issued_at_is_clock",
      receipt: "offset",
      max_age_seconds: 3600,
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "earlier_clock_within_age_ok",
      receipt: "fresh-recent",
      clock: "2026-12-21T23:59:30Z",
      max_age_seconds: 60,
      expected: { ok: true, reason: "ok" },
    },
    {
      name: "later_clock_expires",
      receipt: "fresh-now",
      clock: "2026-12-22T01:00:01Z",
      max_age_seconds: 3600,
      expected: { ok: false, reason: "receipt_expired" },
    },
    {
      name: "invalid_clock_fails_closed",
      receipt: "fresh-now",
      clock: "not-a-timestamp",
      max_age_seconds: 3600,
      expected: { ok: false, reason: "invalid_clock" },
    },
    {
      name: "negative_max_age_rejected",
      receipt: "fresh-now",
      max_age_seconds: -1,
      expected: { ok: false, reason: "invalid_freshness_policy" },
    },
    {
      name: "skew_without_max_age_rejected",
      receipt: "fresh-now",
      future_skew_seconds: 5,
      expected: { ok: false, reason: "invalid_freshness_policy" },
    },
  ];

  return {
    schema: "dirgha.receipt-freshness-vectors/v1",
    clock: CLOCK,
    trust_store: { schema: "dirgha.trust-store/v1", keys },
    receipts,
    cases,
  };
}

const built = buildCorpus();
if (REGENERATE) {
  writeFileSync(VECTOR_PATH, `${JSON.stringify(built, null, 2)}\n`);
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as FreshnessVectors;
const store = TrustStore.fromDict(vectors.trust_store);
const resolver: ReceiptKeyResolver = store.resolver();

function optionsFor(entry: FreshnessCase): ReceiptVerifyOptions {
  return {
    keyResolver: resolver,
    now: entry.clock ?? vectors.clock,
    ...(entry.max_age_seconds !== undefined
      ? { maxAgeSeconds: entry.max_age_seconds }
      : {}),
    ...(entry.future_skew_seconds !== undefined
      ? { futureSkewSeconds: entry.future_skew_seconds }
      : {}),
  };
}

function verdict(entry: FreshnessCase): Verdict {
  const result = verifyReceipt(vectors.receipts[entry.receipt]!, optionsFor(entry));
  return { ok: result.ok, reason: result.reason };
}

describe("receipt freshness vectors", () => {
  it("is the deterministic output of this signer", () => {
    expect(vectors).toEqual(built);
  });

  it("matches the frozen verdict for every case through verifyReceipt", () => {
    expect(vectors.cases.length).toBeGreaterThanOrEqual(20);
    for (const entry of vectors.cases) {
      expect(verdict(entry), entry.name).toEqual(entry.expected);
    }
  });

  it("applies the same policy through verifyForIngest", () => {
    for (const entry of vectors.cases) {
      const options = optionsFor(entry);
      const ingest = verifyForIngest(vectors.receipts[entry.receipt]!, resolver, {
        now: options.now as string,
        ...(entry.max_age_seconds !== undefined
          ? { maxAgeSeconds: entry.max_age_seconds }
          : {}),
        ...(entry.future_skew_seconds !== undefined
          ? { futureSkewSeconds: entry.future_skew_seconds }
          : {}),
      });
      expect({ ok: ingest.ok, reason: ingest.reason }, entry.name).toEqual(entry.expected);
    }
  });

  it("keeps the policy off by default", () => {
    const result = verifyReceipt(vectors.receipts["stale"]!, { keyResolver: resolver });
    expect(result.ok).toBe(true);
    expect(result.reason).toBe("ok");
  });

  it("refuses to claim freshness for non-canonical dialects", () => {
    const result = verifyReceipt(
      { scheme: "unsigned-dev", head_hash: "abc", signature: "" },
      { maxAgeSeconds: 60, now: vectors.clock },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("freshness_not_supported");
  });

  it("normalizes only whole non-negative seconds", () => {
    expect(normalizeFreshnessPolicy({})).toEqual({ ok: true, policy: null });
    expect(normalizeFreshnessPolicy({ maxAgeSeconds: 60 })).toEqual({
      ok: true,
      policy: { maxAgeMicros: 60_000_000, futureSkewMicros: 0 },
    });
    expect(normalizeFreshnessPolicy({ maxAgeSeconds: 60, futureSkewSeconds: 5 })).toEqual({
      ok: true,
      policy: { maxAgeMicros: 60_000_000, futureSkewMicros: 5_000_000 },
    });
    for (const bad of [
      { maxAgeSeconds: -1 },
      { maxAgeSeconds: 1.5 },
      { maxAgeSeconds: Number.NaN },
      { maxAgeSeconds: Number.POSITIVE_INFINITY },
      { futureSkewSeconds: 5 },
      { maxAgeSeconds: 60, futureSkewSeconds: -1 },
    ]) {
      expect(normalizeFreshnessPolicy(bad), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: "invalid_freshness_policy",
      });
    }
  });

  it("is boundary exact in microseconds", () => {
    const clock = parseTimestampMicros(CLOCK)!;
    const policy = { maxAgeMicros: 60_000_000, futureSkewMicros: 0 };
    expect(receiptFreshnessError("2026-12-21T23:59:00Z", clock, policy)).toBeNull();
    expect(receiptFreshnessError("2026-12-21T23:58:59.999999Z", clock, policy)).toBe(
      "receipt_expired",
    );
    expect(receiptFreshnessError(CLOCK, clock, policy)).toBeNull();
    expect(receiptFreshnessError("2026-12-22T00:00:00.000001Z", clock, policy)).toBe(
      "receipt_not_yet_valid",
    );
    expect(
      receiptFreshnessError("2026-12-22T00:00:05Z", clock, {
        maxAgeMicros: 0,
        futureSkewMicros: 5_000_000,
      }),
    ).toBeNull();
    expect(receiptFreshnessError("not-a-timestamp", clock, policy)).toBe(
      "invalid_issued_at",
    );
  });
});
