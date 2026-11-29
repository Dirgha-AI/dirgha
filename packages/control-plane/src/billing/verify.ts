/**
 * Timing-safe HMAC verification for payment-provider webhooks.
 *
 * Every signature is computed over the *raw* request bytes captured in
 * `RequestContext.rawBody`. A parsed-then-reserialised JSON object can differ in
 * whitespace, key order or number formatting and would make a valid webhook
 * fail — or, worse, make a tampered one pass a hand-rolled comparison.
 *
 * Node's `node:crypto` only, no third-party dependencies. Fail closed: every
 * malformed input throws `SignatureError` rather than returning `true`.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export class SignatureError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Invalid webhook signature: ${reason}`);
    this.name = "SignatureError";
    this.reason = reason;
  }
}

/** Fixed-length, constant-time comparison of two lowercase/uppercase hex digests. */
function safeEqualHex(expectedHex: string, providedHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(expectedHex)) throw new SignatureError("expected_digest_malformed");
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) throw new SignatureError("provided_digest_malformed");
  return timingSafeEqual(
    Buffer.from(expectedHex.toLowerCase(), "hex"),
    Buffer.from(providedHex.toLowerCase(), "hex"),
  );
}

/**
 * Verify a Stripe `Stripe-Signature` header: `t=<unix seconds>,v1=<hex>,...`.
 *
 * Multiple `v1` values are accepted (Stripe sends several during key rotation).
 * The timestamp must be within `toleranceSec` of `nowSec` to stop a captured
 * webhook being replayed indefinitely.
 */
export function verifyStripeSignature(
  rawBody: string,
  header: string,
  secret: string,
  nowSec: number,
  toleranceSec = 300,
): boolean {
  if (typeof rawBody !== "string" || rawBody.length === 0) throw new SignatureError("missing_body");
  if (typeof header !== "string" || header.length === 0) throw new SignatureError("missing_header");
  if (typeof secret !== "string" || secret.length === 0) throw new SignatureError("missing_secret");
  if (!Number.isFinite(nowSec)) throw new SignatureError("invalid_clock");

  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") {
      if (!/^\d+$/.test(value)) throw new SignatureError("bad_timestamp");
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) throw new SignatureError("bad_timestamp");
      timestamp = parsed;
    } else if (key === "v1") {
      signatures.push(value);
    }
  }

  if (timestamp === undefined) throw new SignatureError("missing_timestamp");
  if (signatures.length === 0) throw new SignatureError("missing_v1_signature");
  const skew = Math.abs(nowSec - timestamp);
  if (!Number.isFinite(skew) || skew > toleranceSec) throw new SignatureError("timestamp_out_of_tolerance");

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");

  for (const signature of signatures) {
    if (safeEqualHex(expected, signature)) return true;
  }
  throw new SignatureError("signature_mismatch");
}

/** Verify Razorpay's `x-razorpay-signature` (hex HMAC-SHA256 of the raw body). */
export function verifyRazorpaySignature(rawBody: string, signatureHex: string, secret: string): boolean {
  if (typeof rawBody !== "string" || rawBody.length === 0) throw new SignatureError("missing_body");
  if (typeof signatureHex !== "string" || signatureHex.length === 0) throw new SignatureError("missing_header");
  if (typeof secret !== "string" || secret.length === 0) throw new SignatureError("missing_secret");

  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  if (!safeEqualHex(expected, signatureHex)) throw new SignatureError("signature_mismatch");
  return true;
}
