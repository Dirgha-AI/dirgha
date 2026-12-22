/**
 * Cross-language replay guard and `expected` payload binding conformance.
 *
 * `src/receipts/vectors/receipt-replay-expected-v1.json` is signed by this
 * signer with a test-only seed and consumed by both this suite and
 * `crates/dirgha-core/tests/receipt_replay_expected.rs`. Each case is an
 * ordered sequence of steps sharing one in-memory guard, so the corpus freezes
 * the stateful contract:
 *
 * - `expected` binds a subset of the payload with JCS equality (key order and
 *   control-character escaping are irrelevant), a missing key or a different
 *   value is `expected_mismatch`, and a non-object is `malformed_expected`;
 * - a canonical receipt's replay token is exactly `nonce:<nonce>`; the first
 *   sighting is `ok`, the second is `replay_detected`;
 * - a guard shared across receipts tracks each nonce independently;
 * - a failed verification (bad signature, `expected_mismatch`,
 *   `malformed_expected`) never records the token;
 * - `expected` is checked before the guard, so a mismatch wins over a replay.
 *
 * Regenerate with:
 *   GEN_RECEIPT_REPLAY_EXPECTED_VECTORS=1 npx vitest run \
 *     src/receipts/__tests__/replay-expected-vectors.test.ts \
 *     --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ReplayGuard,
  TrustStore,
  canonicalizeJcs,
  signReceipt,
  toPrivateKeyObject,
  verifyReceipt,
  type CanonicalReceipt,
  type ReceiptKeyResolver,
  type ReceiptVerifyOptions,
} from "../index.js";
import { keyEntry } from "./support/trust-vectors.js";

const VECTOR_PATH = resolve(
  process.cwd(),
  "src/receipts/vectors/receipt-replay-expected-v1.json",
);
const REGENERATE = process.env.GEN_RECEIPT_REPLAY_EXPECTED_VECTORS === "1";

const CLOCK = "2026-12-22T00:00:00Z";
const SEED = 0x62;
const KEY_ID = "replay-key";

/** One rich payload: nested objects, arrays, and control characters. */
const PAYLOAD: Record<string, unknown> = {
  head_hash: "617e674cc83ca16f8251b87340670fd5eafa4d645a2c8075c1b5138fd82bcf7c",
  count: 3,
  nested: { zeta: "line\nbreak\u0001end", alpha: { y: [2, 1], x: true } },
  "ctrl\u0001key": 'quote"backslash\\',
};

interface Verdict {
  ok: boolean;
  reason: string;
}

interface Step {
  receipt: string;
  expected?: unknown;
  replay?: boolean;
  verdict: Verdict;
}

interface ReplayCase {
  name: string;
  steps: Step[];
}

interface ReplayVectors {
  schema: string;
  clock: string;
  trust_store: unknown;
  receipts: Record<string, CanonicalReceipt>;
  cases: ReplayCase[];
}

const OK: Verdict = { ok: true, reason: "ok" };
const REPLAY: Verdict = { ok: false, reason: "replay_detected" };
const MISMATCH: Verdict = { ok: false, reason: "expected_mismatch" };
const MALFORMED: Verdict = { ok: false, reason: "malformed_expected" };
const BAD_SIGNATURE: Verdict = { ok: false, reason: "signature_invalid" };

function nonceFor(name: string): string {
  return createHash("sha256").update(`nonce:${name}`).digest("hex").slice(0, 32);
}

function sign(name: string, payload: Record<string, unknown>): CanonicalReceipt {
  return signReceipt(payload, toPrivateKeyObject(Buffer.alloc(32, SEED)), {
    keyId: KEY_ID,
    kind: "run-record",
    nonce: nonceFor(name),
    issuedAt: CLOCK,
  });
}

/** Deterministic rebuild of the committed corpus. */
function buildCorpus(): ReplayVectors {
  const alpha = sign("alpha", PAYLOAD);
  const beta = sign("beta", { ...PAYLOAD, count: 4 });
  // A well-shaped envelope with alpha's payload/nonce and beta's signature:
  // full verification fails, but the replay token must stay unconsumed.
  const tamperedAlpha: CanonicalReceipt = { ...alpha, signature: beta.signature };

  const cases: ReplayCase[] = [
    {
      name: "expected_exact_match_ok",
      steps: [
        {
          receipt: "alpha",
          expected: { count: 3, head_hash: PAYLOAD.head_hash },
          verdict: OK,
        },
      ],
    },
    {
      name: "expected_nested_jcs_equivalent_ok",
      steps: [
        {
          receipt: "alpha",
          // Nested key order is reversed relative to the payload and the
          // control characters are spelled in a different source position;
          // JCS makes both byte-identical.
          expected: {
            nested: { alpha: { x: true, y: [2, 1] }, zeta: "line\nbreak\u0001end" },
            "ctrl\u0001key": 'quote"backslash\\',
          },
          verdict: OK,
        },
      ],
    },
    {
      name: "expected_empty_object_matches_any_payload",
      steps: [{ receipt: "alpha", expected: {}, verdict: OK }],
    },
    {
      name: "expected_mismatch",
      steps: [{ receipt: "alpha", expected: { count: 4 }, verdict: MISMATCH }],
    },
    {
      name: "expected_missing_key",
      steps: [{ receipt: "alpha", expected: { absent: true }, verdict: MISMATCH }],
    },
    {
      name: "expected_non_object_is_malformed",
      steps: [
        { receipt: "alpha", expected: 42, verdict: MALFORMED },
        { receipt: "alpha", expected: null, verdict: MALFORMED },
        { receipt: "alpha", expected: ["count"], verdict: MALFORMED },
      ],
    },
    {
      name: "replay_first_ok_second_detected",
      steps: [
        { receipt: "alpha", replay: true, verdict: OK },
        { receipt: "alpha", replay: true, verdict: REPLAY },
      ],
    },
    {
      name: "replay_guard_shared_across_receipts",
      steps: [
        { receipt: "alpha", replay: true, verdict: OK },
        // beta has a different nonce, so the shared guard accepts it.
        { receipt: "beta", replay: true, verdict: OK },
        { receipt: "alpha", replay: true, verdict: REPLAY },
        { receipt: "beta", replay: true, verdict: REPLAY },
      ],
    },
    {
      name: "failed_verification_does_not_consume_token",
      steps: [
        { receipt: "tampered-alpha", replay: true, verdict: BAD_SIGNATURE },
        { receipt: "alpha", replay: true, verdict: OK },
      ],
    },
    {
      name: "failed_expected_does_not_consume_token",
      steps: [
        { receipt: "alpha", expected: { count: 4 }, replay: true, verdict: MISMATCH },
        { receipt: "alpha", expected: { count: 3 }, replay: true, verdict: OK },
        { receipt: "alpha", replay: true, verdict: REPLAY },
      ],
    },
    {
      name: "malformed_expected_does_not_consume_token",
      steps: [
        { receipt: "alpha", expected: 42, replay: true, verdict: MALFORMED },
        { receipt: "alpha", replay: true, verdict: OK },
      ],
    },
    {
      name: "expected_is_checked_before_replay",
      steps: [
        { receipt: "alpha", replay: true, verdict: OK },
        // The token already exists; a mismatch must still win.
        { receipt: "alpha", expected: { count: 4 }, replay: true, verdict: MISMATCH },
      ],
    },
  ];

  return {
    schema: "dirgha.receipt-replay-expected-vectors/v1",
    clock: CLOCK,
    trust_store: { schema: "dirgha.trust-store/v1", keys: [keyEntry(KEY_ID, SEED)] },
    receipts: { alpha, beta, "tampered-alpha": tamperedAlpha },
    cases,
  };
}

const built = buildCorpus();
if (REGENERATE) {
  writeFileSync(VECTOR_PATH, `${JSON.stringify(built, null, 2)}\n`);
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as ReplayVectors;
const store = TrustStore.fromDict(vectors.trust_store);
const resolver: ReceiptKeyResolver = store.resolver();

function optionsFor(step: Step, guard: ReplayGuard): ReceiptVerifyOptions {
  return {
    keyResolver: resolver,
    now: vectors.clock,
    ...("expected" in step
      ? { expected: step.expected as Record<string, unknown> }
      : {}),
    ...(step.replay ? { replayGuard: guard } : {}),
  };
}

/** Run one case's steps in order against a fresh guard. */
function runCase(entry: ReplayCase): Verdict[] {
  const guard = new ReplayGuard();
  return entry.steps.map((step) => {
    const result = verifyReceipt(vectors.receipts[step.receipt]!, optionsFor(step, guard));
    return { ok: result.ok, reason: result.reason };
  });
}

describe("receipt replay and expected-binding vectors", () => {
  it("is the deterministic output of this signer", () => {
    expect(vectors).toEqual(built);
  });

  it("declares the shared corpus", () => {
    expect(vectors.schema).toBe("dirgha.receipt-replay-expected-vectors/v1");
    expect((vectors.trust_store as { schema: string }).schema).toBe("dirgha.trust-store/v1");
    expect(vectors.cases.length).toBeGreaterThanOrEqual(10);
    expect(Object.keys(vectors.receipts).length).toBeGreaterThanOrEqual(3);
  });

  it("matches the frozen verdict for every step through verifyReceipt", () => {
    for (const entry of vectors.cases) {
      expect(runCase(entry), entry.name).toEqual(entry.steps.map((step) => step.verdict));
    }
  });

  it("binds expected values by JCS equality, not source spelling", () => {
    const payload = vectors.receipts["alpha"]!.payload;
    expect(canonicalizeJcs(payload["nested"])).toBe(
      canonicalizeJcs({ alpha: { y: [2, 1], x: true }, zeta: "line\nbreak\u0001end" }),
    );
  });

  it("records each token once and reports its size", () => {
    const guard = new ReplayGuard();
    expect(guard.size).toBe(0);
    expect(guard.hasSeen("nonce:abc")).toBe(false);
    expect(guard.record("nonce:abc")).toBe(true);
    expect(guard.record("nonce:abc")).toBe(false);
    expect(guard.hasSeen("nonce:abc")).toBe(true);
    expect(guard.size).toBe(1);
    const preloaded = new ReplayGuard(["nonce:abc", "nonce:def"]);
    expect(preloaded.size).toBe(2);
    expect(preloaded.hasSeen("nonce:def")).toBe(true);
  });
});
