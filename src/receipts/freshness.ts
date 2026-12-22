/**
 * Receipt `issued_at` freshness / max-age policy for Dirgha Receipts.
 *
 * The key clock policy ({@link ./trust-store.js}) answers "was this key valid
 * when the receipt was verified?". This module answers a different question:
 * "is the receipt itself recent enough to act on?" A signed receipt is
 * replayable forever unless the verifier bounds its age, so freshness is an
 * explicit opt-in policy: leave `maxAgeSeconds` unset and behaviour is exactly
 * as before (no age check), set it and an `issued_at` older than
 * `clock - maxAgeSeconds` fails closed with `receipt_expired`.
 *
 * The Rust `ReceiptFreshnessPolicy` in `crates/dirgha-core/src/receipt.rs` is
 * the exact mirror; both consume the same frozen corpus
 * (`vectors/receipt-freshness-v1.json`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { parseTimestampMicros } from "./trust-store.js";

/** `issued_at` is older than the configured maximum age. */
export const RECEIPT_EXPIRED = "receipt_expired";
/** `issued_at` is ahead of the clock by more than the allowed skew. */
export const RECEIPT_NOT_YET_VALID = "receipt_not_yet_valid";
/** `issued_at` is not a valid RFC 3339 instant. */
export const INVALID_ISSUED_AT = "invalid_issued_at";
/** The configured max-age / skew options are not valid non-negative integers. */
export const INVALID_FRESHNESS_POLICY = "invalid_freshness_policy";

/** Caller-facing freshness knobs on the verification options. */
export interface ReceiptFreshnessOptions {
  /**
   * Maximum accepted age of `issued_at` in whole seconds. Unset means no age
   * check (backward compatible); configuring it is required for replay /
   * freshness protection.
   */
  maxAgeSeconds?: number;
  /**
   * How far `issued_at` may lead the verification clock, in whole seconds.
   * Defaults to `0` (fail closed) and is only meaningful together with
   * `maxAgeSeconds`.
   */
  futureSkewSeconds?: number;
}

/** Normalized policy in integer microseconds (the parser's unit). */
export interface ReceiptFreshnessPolicy {
  maxAgeMicros: number;
  futureSkewMicros: number;
}

export type FreshnessPolicyResult =
  | { ok: true; policy: ReceiptFreshnessPolicy | null }
  | { ok: false; reason: typeof INVALID_FRESHNESS_POLICY };

/** Whole non-negative seconds to microseconds, or `null` when out of range. */
function secondsToMicros(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  const micros = value * 1_000_000;
  return Number.isSafeInteger(micros) ? micros : null;
}

/**
 * Normalize the caller's freshness knobs, failing closed on anything that is
 * not a non-negative whole number of seconds. `policy: null` means the policy
 * is off (no `maxAgeSeconds`). Setting `futureSkewSeconds` without
 * `maxAgeSeconds` is a configuration error rather than a silent no-op.
 */
export function normalizeFreshnessPolicy(
  options: ReceiptFreshnessOptions,
): FreshnessPolicyResult {
  const { maxAgeSeconds, futureSkewSeconds } = options;
  if (maxAgeSeconds === undefined) {
    if (futureSkewSeconds !== undefined) {
      return { ok: false, reason: INVALID_FRESHNESS_POLICY };
    }
    return { ok: true, policy: null };
  }
  const maxAgeMicros = secondsToMicros(maxAgeSeconds);
  if (maxAgeMicros === null) return { ok: false, reason: INVALID_FRESHNESS_POLICY };
  const futureSkewMicros =
    futureSkewSeconds === undefined ? 0 : secondsToMicros(futureSkewSeconds);
  if (futureSkewMicros === null) return { ok: false, reason: INVALID_FRESHNESS_POLICY };
  return { ok: true, policy: { maxAgeMicros, futureSkewMicros } };
}

/**
 * First freshness failure for a canonical receipt's `issued_at`, or `null`.
 *
 * * A malformed `issued_at` is `invalid_issued_at`.
 * * An instant ahead of the clock by more than `futureSkewMicros` is
 *   `receipt_not_yet_valid` (default skew is zero: any future stamp rejects).
 * * An age greater than `maxAgeMicros` is `receipt_expired`.
 *
 * Equality is a boundary: a receipt issued exactly `maxAge` ago is still
 * fresh, and one issued exactly `futureSkew` ahead is still valid.
 */
export function receiptFreshnessError(
  issuedAt: string,
  nowMicros: number,
  policy: ReceiptFreshnessPolicy,
): string | null {
  const issuedMicros = parseTimestampMicros(issuedAt);
  if (issuedMicros === null) return INVALID_ISSUED_AT;
  const ageMicros = nowMicros - issuedMicros;
  if (ageMicros < 0) {
    return -ageMicros > policy.futureSkewMicros ? RECEIPT_NOT_YET_VALID : null;
  }
  return ageMicros > policy.maxAgeMicros ? RECEIPT_EXPIRED : null;
}
