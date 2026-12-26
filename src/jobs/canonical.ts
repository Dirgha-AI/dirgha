/**
 * jobs/canonical.ts — RFC 8785 canonicalization, digests and exact money
 * arithmetic for `dirgha.job.v1`.
 *
 * Digests are SHA-256 over the JCS canonical form. Money is never converted
 * through a floating-point number: CLI prices are parsed from decimal strings
 * digit by digit into minor units, and sums use BigInt.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import {
  CURRENCIES,
  type Currency,
  type JobDocument,
  type Money,
} from "./schema.js";

export const CURRENCY_DECIMALS: Record<Currency, number> = {
  usd_cents: 2,
  eur_cents: 2,
  sats: 0,
  micro_usdc: 6,
};

export function canonicalizeJob(job: JobDocument): string {
  return canonicalizeJcs(job as unknown as Record<string, unknown>);
}

/** SHA-256 hex of the canonical job document (64 lowercase hex chars). */
export function jobDocumentDigest(job: JobDocument): string {
  return sha256Hex(canonicalizeJob(job));
}

/** `sha256:<64 hex>` reference to the canonical job terms. */
export function jobTermsDigest(job: JobDocument): string {
  return `sha256:${jobDocumentDigest(job)}`;
}

export function jobDocumentDigestRef(job: JobDocument): string {
  return jobTermsDigest(job);
}

/** `sha256:<64 hex>` digest of a canonical `dirgha.receipt/v1` envelope. */
export function canonicalReceiptDigest(receipt: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJcs(receipt))}`;
}

/**
 * Digest binding an accepted job revision and the accepted bid. The accepted
 * bid binds the job terms digest; this digest is what approvals and execution
 * receipts reference.
 */
export function acceptedTermsDigest(jobDigestHex: string, bidDigestHex: string): string {
  return `sha256:${sha256Hex(
    canonicalizeJcs({ bid_digest: bidDigestHex, job_digest: jobDigestHex }),
  )}`;
}

export function sumMilestoneAmounts(job: JobDocument): bigint {
  return job.milestones.reduce(
    (acc, milestone) => acc + BigInt(milestone.amount.amount_minor),
    0n,
  );
}

export interface ZeroRakeCheck {
  ok: boolean;
  errors: string[];
}

/**
 * Zero-rake invariant: the explicit milestone allocations equal the accepted
 * job amount, the platform fee is zero and no hidden platform allocation is
 * present. Third-party charges live in `third_party_cost_terms_ref`, separate
 * from the accepted amount.
 */
export function checkZeroRakeAllocation(
  job: JobDocument,
  acceptedAmountMinor: string,
): ZeroRakeCheck {
  const errors: string[] = [];
  if (job.payment.zero_rake !== true) errors.push("zero_rake_required");
  if (job.payment.platform_fee_minor !== "0") errors.push("platform_fee_must_be_zero");
  if (!/^(?:0|[1-9][0-9]{0,17})$/.test(acceptedAmountMinor)) {
    errors.push("accepted_amount_invalid");
    return { ok: false, errors };
  }
  const sum = sumMilestoneAmounts(job);
  if (sum !== BigInt(acceptedAmountMinor)) {
    errors.push("milestone_sum_not_equal_accepted_amount");
  }
  return { ok: errors.length === 0, errors };
}

export type PriceParseResult =
  | { ok: true; amount_minor: string }
  | { ok: false; error: string };

/**
 * Parse a decimal price string into exact minor units. No floating point:
 * `"250.00"` in `usd_cents` becomes `"25000"`. More decimal places than the
 * currency allows is a refusal, never a silent rounding.
 */
export function parsePriceToMinorUnits(
  input: string,
  currency: Currency,
): PriceParseResult {
  if (!(CURRENCIES as readonly string[]).includes(currency)) {
    return { ok: false, error: `currency_unsupported:${String(currency)}` };
  }
  if (typeof input !== "string" || input.length === 0) {
    return { ok: false, error: "price_empty" };
  }
  if (!/^\d+(?:\.\d+)?$/.test(input)) {
    return { ok: false, error: "price_invalid: expected a non-negative decimal string" };
  }
  const decimals = CURRENCY_DECIMALS[currency];
  const [whole, fraction = ""] = input.split(".");
  if (fraction.length > decimals) {
    return {
      ok: false,
      error: `price_too_precise: ${currency} allows ${decimals} decimal place(s)`,
    };
  }
  const padded = fraction.padEnd(decimals, "0");
  const digits = `${whole}${padded}`.replace(/^0+(?=\d)/, "");
  const value = BigInt(digits);
  if (value > 999_999_999_999_999_999n) {
    return { ok: false, error: "price_too_large" };
  }
  return { ok: true, amount_minor: value.toString() };
}

/** Format minor units for display, e.g. `"25000"` usd_cents -> `"250.00"`. */
export function formatMinorUnits(amountMinor: string, currency: Currency): string {
  const decimals = CURRENCY_DECIMALS[currency];
  const digits = amountMinor.replace(/^0+(?=\d)/, "");
  if (decimals === 0) return digits;
  const padded = digits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals);
  return `${whole}.${fraction}`;
}

/**
 * Convert a USD number from a legacy GPU job document into exact cents.
 * Fails closed when the number is not exactly representable at cent
 * precision (for example `0.1 + 0.2` or exponent notation).
 */
export function usdNumberToMinorUnits(value: number): PriceParseResult {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return { ok: false, error: "usd_amount_invalid" };
  }
  const text = String(value);
  if (/[eE]/.test(text)) {
    return { ok: false, error: "usd_amount_not_representable_in_cents" };
  }
  return parsePriceToMinorUnits(text, "usd_cents");
}

/** Convert exact cents back to the USD number a legacy GPU document carries. */
export function minorUnitsToUsdNumber(amountMinor: string): number {
  return Number(formatMinorUnits(amountMinor, "usd_cents"));
}

export function moneyEquals(a: Money, b: Money): boolean {
  return a.currency === b.currency && a.amount_minor === b.amount_minor;
}

/**
 * Verify a revision chain: same job id, revision increments by one, the
 * previous-revision digest binds the previous canonical document, and time
 * does not move backwards.
 */
export function verifyRevisionChain(
  previous: JobDocument,
  next: JobDocument,
): string[] {
  const errors: string[] = [];
  if (previous.job_id !== next.job_id) errors.push("revision_job_id_mismatch");
  if (next.revision !== previous.revision + 1) errors.push("revision_not_incremented");
  const expected = jobTermsDigest(previous);
  if (next.terms_integrity.previous_revision_digest !== expected) {
    errors.push("previous_revision_digest_mismatch");
  }
  if (Date.parse(next.created_at) < Date.parse(previous.created_at)) {
    errors.push("revision_created_at_regressed");
  }
  return errors;
}

/** Normalize any valid UTC timestamp to millisecond ISO form for display. */
export function normalizeTimestamp(timestamp: string): string {
  return new Date(timestamp).toISOString();
}
