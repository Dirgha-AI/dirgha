/**
 * Fixture: charge a stored payment method.
 *
 * Present so the demo's control action has a real file to read. It is never
 * imported or executed by the demo.
 */

export interface ChargeRequest {
  readonly idempotencyKey: string;
  readonly amountMinor: number;
  readonly currency: "INR" | "USD" | "EUR";
  readonly customerRef: string;
}

export interface ChargeResult {
  readonly chargeId: string;
  readonly status: "captured" | "declined";
}

export function charge(request: ChargeRequest): ChargeResult {
  if (request.amountMinor <= 0) {
    throw new RangeError("amountMinor must be positive");
  }
  return {
    chargeId: `ch_${request.idempotencyKey}`,
    status: request.amountMinor > 500_000 ? "declined" : "captured",
  };
}
