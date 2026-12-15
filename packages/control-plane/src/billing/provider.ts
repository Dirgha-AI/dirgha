/**
 * Small billing-provider adapter used by the HTTP routes.
 *
 * Stripe and Razorpay remain the real network rails. MockBillingProvider is the
 * explicit, network-free implementation in `mock-provider.ts`; nothing here
 * changes the real providers' request or response contracts.
 */

import type { BillingConfig } from "../config.ts";
import { ApiError } from "../http/errors.ts";
import type { BillingProviderId } from "../types.ts";
import {
  cancelRazorpaySubscriptionAtCycleEnd,
  createRazorpaySubscription,
  fetchRazorpaySubscription,
  RazorpayApiError,
} from "./razorpay-api.ts";
import { verifyRazorpaySignature, verifyStripeSignature } from "./verify.ts";

export type BillingItem = "sovereign-pilot" | "team-monthly";
export type BillingCurrency = "USD" | "EUR" | "INR";

export interface CreateCheckoutInput {
  orderId: string;
  workspaceId: string;
  item: BillingItem;
  amountMinor: number;
  currency: BillingCurrency;
  customerEmail: string;
}

export interface ProviderCheckout {
  externalId: string;
  checkoutUrl: string | null;
  /** Provider payload retained so each route can preserve its response shape. */
  payload: Record<string, unknown>;
}

export interface CreateSubscriptionInput {
  workspaceId: string;
  planId: string | null;
}

export interface ParsedWebhook {
  eventId?: string;
  eventType?: string;
  event: Record<string, unknown>;
}

export interface BillingProvider {
  readonly id: BillingProviderId;
  createCheckout(input: CreateCheckoutInput): Promise<ProviderCheckout>;
  createSubscription(input: CreateSubscriptionInput): Promise<Record<string, unknown>>;
  getSubscription(subscriptionId: string): Promise<Record<string, unknown>>;
  cancelSubscription(subscriptionId: string): Promise<Record<string, unknown>>;
  verifyWebhook(rawBody: string, signature: string): void;
  parseWebhook(rawBody: string): ParsedWebhook;
}

/** A provider failure the route can expose as the same clean 502/503 API error. */
export class BillingProviderError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "BillingProviderError";
    this.code = code;
    this.status = status;
  }
}

export function billingProviderApiError(error: unknown): never {
  if (error instanceof BillingProviderError) {
    throw new ApiError(error.status, error.code, error.message);
  }
  if (error instanceof RazorpayApiError) {
    throw new ApiError(error.status === 503 ? 503 : 502, error.code, error.message);
  }
  throw error;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function providerText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function parseWebhookBody(rawBody: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody) as unknown;
  } catch {
    throw new BillingProviderError("invalid_json", "Webhook body is not valid JSON", 400);
  }
  if (!isRecord(parsed)) {
    throw new BillingProviderError("invalid_json", "Webhook body must be a JSON object", 400);
  }
  return parsed;
}

const STRIPE_CHECKOUT_URL = "https://api.stripe.com/v1/checkout/sessions";
const RAZORPAY_ORDER_URL = "https://api.razorpay.com/v1/orders";
const PROVIDER_TIMEOUT_MS = 8_000;

function sellsAsSubscription(item: BillingItem): boolean {
  return item === "team-monthly";
}

function unsupported(provider: BillingProviderId, operation: string): never {
  throw new BillingProviderError(
    "provider_unsupported",
    `${provider === "stripe" ? "Stripe" : "Razorpay"} does not support ${operation} on this route`,
    501,
  );
}

/** Real Stripe checkout adapter. Subscription management stays on its existing routes. */
export class StripeBillingProvider implements BillingProvider {
  readonly id = "stripe" as const;
  private readonly secret: string;
  private readonly webhookSecret: string | null;
  private readonly publicUrl: string;
  private readonly now: () => Date;

  constructor(billing: BillingConfig, now: () => Date) {
    this.secret = billing.stripeSecretKey as string;
    this.webhookSecret = billing.stripeWebhookSecret;
    this.publicUrl = billing.publicUrl;
    this.now = now;
  }

  async createCheckout(input: CreateCheckoutInput): Promise<ProviderCheckout> {
    const params = new URLSearchParams({
      mode: sellsAsSubscription(input.item) ? "subscription" : "payment",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": input.currency.toLowerCase(),
      "line_items[0][price_data][unit_amount]": String(input.amountMinor),
      "line_items[0][price_data][product_data][name]":
        input.item === "sovereign-pilot" ? "Two-Week Sovereign Pilot" : "Team plan — monthly",
      success_url: `${this.publicUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${this.publicUrl}/billing/cancel`,
      client_reference_id: input.orderId,
      "metadata[orderId]": input.orderId,
      "metadata[workspaceId]": input.workspaceId,
      "metadata[item]": input.item,
      customer_email: input.customerEmail,
    });

    if (sellsAsSubscription(input.item)) {
      params.set("line_items[0][price_data][recurring][interval]", "month");
      params.set("subscription_data[metadata][orderId]", input.orderId);
      params.set("subscription_data[metadata][workspaceId]", input.workspaceId);
      params.set("subscription_data[metadata][item]", input.item);
    }

    let response: Response;
    try {
      response = await fetch(STRIPE_CHECKOUT_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.secret}`,
          "content-type": "application/x-www-form-urlencoded",
          "idempotency-key": input.orderId,
        },
        body: params.toString(),
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
    } catch {
      throw new BillingProviderError("provider_unavailable", "Stripe could not be reached");
    }
    if (!response.ok) {
      throw new BillingProviderError("provider_error", "Stripe rejected the checkout request");
    }
    const payload = (await response.json()) as unknown;
    if (!isRecord(payload)) {
      throw new BillingProviderError("provider_error", "Stripe returned an incomplete checkout session");
    }
    const sessionId = providerText(payload.id);
    const checkoutUrl = providerText(payload.url);
    if (!sessionId || !checkoutUrl) {
      throw new BillingProviderError("provider_error", "Stripe returned an incomplete checkout session");
    }
    return { externalId: sessionId, checkoutUrl, payload };
  }

  async createSubscription(): Promise<Record<string, unknown>> {
    return unsupported(this.id, "subscription creation");
  }

  async getSubscription(): Promise<Record<string, unknown>> {
    return unsupported(this.id, "subscription lookup");
  }

  async cancelSubscription(): Promise<Record<string, unknown>> {
    return unsupported(this.id, "subscription cancellation");
  }

  verifyWebhook(rawBody: string, signature: string): void {
    if (this.webhookSecret === null) {
      throw new BillingProviderError(
        "provider_unconfigured",
        "Stripe is not configured on this deployment",
        503,
      );
    }
    verifyStripeSignature(rawBody, signature, this.webhookSecret, Math.floor(this.now().getTime() / 1000));
  }

  parseWebhook(rawBody: string): ParsedWebhook {
    const event = parseWebhookBody(rawBody);
    return { eventId: providerText(event.id), eventType: providerText(event.type), event };
  }
}

/** Real Razorpay adapter; all calls still use the existing bounded HTTPS helpers. */
export class RazorpayBillingProvider implements BillingProvider {
  readonly id = "razorpay" as const;
  private readonly billing: BillingConfig;

  constructor(billing: BillingConfig) {
    this.billing = billing;
  }

  async createCheckout(input: CreateCheckoutInput): Promise<ProviderCheckout> {
    const keyId = this.billing.razorpayKeyId as string;
    const keySecret = this.billing.razorpayKeySecret as string;
    const basic = Buffer.from(`${keyId}:${keySecret}`, "utf8").toString("base64");
    let response: Response;
    try {
      response = await fetch(RAZORPAY_ORDER_URL, {
        method: "POST",
        headers: {
          authorization: `Basic ${basic}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          amount: input.amountMinor,
          currency: input.currency,
          receipt: input.orderId,
          notes: { orderId: input.orderId, workspaceId: input.workspaceId, item: input.item },
        }),
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
    } catch {
      throw new BillingProviderError("provider_unavailable", "Razorpay could not be reached");
    }
    if (!response.ok) {
      throw new BillingProviderError("provider_error", "Razorpay rejected the order request");
    }
    const payload = (await response.json()) as unknown;
    const razorpayOrderId = isRecord(payload) ? providerText(payload.id) : undefined;
    if (!razorpayOrderId) {
      throw new BillingProviderError("provider_error", "Razorpay returned an incomplete order");
    }
    return { externalId: razorpayOrderId, checkoutUrl: null, payload: payload as Record<string, unknown> };
  }

  async createSubscription(input: CreateSubscriptionInput): Promise<Record<string, unknown>> {
    return createRazorpaySubscription(this.billing, {
      planId: input.planId as string,
      workspaceId: input.workspaceId,
    });
  }

  async getSubscription(subscriptionId: string): Promise<Record<string, unknown>> {
    return fetchRazorpaySubscription(this.billing, subscriptionId);
  }

  async cancelSubscription(subscriptionId: string): Promise<Record<string, unknown>> {
    return cancelRazorpaySubscriptionAtCycleEnd(this.billing, subscriptionId);
  }

  verifyWebhook(rawBody: string, signature: string): void {
    verifyRazorpaySignature(rawBody, signature, this.billing.razorpayWebhookSecret as string);
  }

  parseWebhook(rawBody: string): ParsedWebhook {
    const event = parseWebhookBody(rawBody);
    return { eventType: providerText(event.event), event };
  }
}

