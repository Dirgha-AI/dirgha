/**
 * The only Razorpay calls this control plane makes.
 *
 * Checkout, charges, retries, invoices, receipts and refunds all happen on
 * Razorpay's side. We create a subscription, ask for its state, and request a
 * cancellation. Nothing here touches an amount: the price lives on the
 * provider-side plan object, so a code change cannot silently reprice anything.
 */

import type { BillingConfig } from "../config.ts";

const SUBSCRIPTIONS_URL = "https://api.razorpay.com/v1/subscriptions";
const TIMEOUT_MS = 8_000;

/** A provider failure the route can turn into a clean 502/503, never a half-write. */
export class RazorpayApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "RazorpayApiError";
    this.code = code;
    this.status = status;
  }
}

function authorization(billing: BillingConfig): string {
  if (!billing.razorpayKeyId || !billing.razorpayKeySecret) {
    throw new RazorpayApiError("provider_unconfigured", "Razorpay is not configured on this deployment", 503);
  }
  return `Basic ${Buffer.from(`${billing.razorpayKeyId}:${billing.razorpayKeySecret}`, "utf8").toString("base64")}`;
}

async function call(
  billing: BillingConfig,
  url: string,
  init: { method: "GET" | "POST"; body?: unknown },
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: {
        authorization: authorization(billing),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new RazorpayApiError("provider_unavailable", "Razorpay could not be reached");
  }
  if (!response.ok) {
    throw new RazorpayApiError("provider_error", `Razorpay rejected the request (${response.status})`);
  }
  const payload = (await response.json()) as unknown;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new RazorpayApiError("provider_error", "Razorpay returned an unexpected payload");
  }
  return payload as Record<string, unknown>;
}

export interface CreateSubscriptionInput {
  planId: string;
  workspaceId: string;
  /** How many monthly cycles the mandate is good for. 1200 is the documented 30-year ceiling. */
  totalCount?: number;
  quantity?: number;
}

/**
 * Create a subscription and return Razorpay's hosted authorisation page.
 * `short_url` is the whole customer-facing checkout: no frontend, no plan
 * picker, and no price in our code.
 */
export async function createRazorpaySubscription(
  billing: BillingConfig,
  input: CreateSubscriptionInput,
): Promise<Record<string, unknown>> {
  return call(billing, SUBSCRIPTIONS_URL, {
    method: "POST",
    body: {
      plan_id: input.planId,
      total_count: input.totalCount ?? 1200,
      quantity: input.quantity ?? 1,
      customer_notify: true,
      notes: { workspaceId: input.workspaceId, plan: "team" },
    },
  });
}

/** Provider truth for one subscription, used by the daily reconciler. */
export async function fetchRazorpaySubscription(
  billing: BillingConfig,
  subscriptionId: string,
): Promise<Record<string, unknown>> {
  return call(billing, `${SUBSCRIPTIONS_URL}/${encodeURIComponent(subscriptionId)}`, { method: "GET" });
}

/**
 * Request cancellation at the end of the paid cycle. Razorpay executes it and
 * emits `subscription.cancelled`; this call only records the request.
 */
export async function cancelRazorpaySubscriptionAtCycleEnd(
  billing: BillingConfig,
  subscriptionId: string,
): Promise<Record<string, unknown>> {
  return call(billing, `${SUBSCRIPTIONS_URL}/${encodeURIComponent(subscriptionId)}/cancel`, {
    method: "POST",
    body: { cancel_at_cycle_end: true },
  });
}
