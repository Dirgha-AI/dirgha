/**
 * Billing slices: checkout session creation and durable, HMAC-verified,
 * idempotent provider webhooks.
 *
 * Rules that matter here:
 *  - Provider calls use the real HTTPS APIs with a bounded timeout and never
 *    run when credentials are absent (clean 503, never a half-built order).
 *  - Webhooks verify `rawBody`, not a re-serialised object.
 *  - The idempotency row is inserted BEFORE any state mutation; a replayed
 *    event returns 200 `{ duplicate: true }` and changes nothing.
 *  - If processing fails after the marker is written, the marker is removed so
 *    the provider's retry can succeed.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { ApiError, badRequest } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { billingCheckoutEnabled, billingWebhookEnabled } from "../config.ts";
import { newId } from "../lib/crypto.ts";
import type { BillingOrderRow } from "../types.ts";
import { SignatureError, verifyRazorpaySignature, verifyStripeSignature } from "./verify.ts";

type Provider = "stripe" | "razorpay";
type Item = "sovereign-pilot" | "team-monthly";
type Currency = "USD" | "EUR" | "INR";

const STRIPE_CHECKOUT_URL = "https://api.stripe.com/v1/checkout/sessions";
const RAZORPAY_ORDER_URL = "https://api.razorpay.com/v1/orders";
const PROVIDER_TIMEOUT_MS = 8_000;

const ITEMS: Record<Item, { name: string; plan: string; prices: Record<Currency, number> }> = {
  "sovereign-pilot": {
    name: "Two-Week Sovereign Pilot",
    plan: "pilot",
    prices: { USD: 14900, EUR: 14900, INR: 1490000 },
  },
  "team-monthly": {
    name: "Team plan — monthly",
    plan: "team",
    prices: { USD: 4900, EUR: 4900, INR: 490000 },
  },
};

function isProvider(value: unknown): value is Provider {
  return value === "stripe" || value === "razorpay";
}

function isItem(value: unknown): value is Item {
  return value === "sovereign-pilot" || value === "team-monthly";
}

function isCurrency(value: unknown): value is Currency {
  return value === "USD" || value === "EUR" || value === "INR";
}

function providerUnconfigured(provider: Provider): ApiError {
  const name = provider === "stripe" ? "Stripe" : "Razorpay";
  return new ApiError(503, "provider_unconfigured", `${name} is not configured on this deployment`);
}

function orderView(order: BillingOrderRow): Record<string, unknown> {
  return {
    id: order.id,
    workspaceId: order.workspaceId,
    provider: order.provider,
    kind: order.kind,
    amountMinor: order.amountMinor,
    currency: order.currency,
    status: order.status,
    externalId: order.externalId,
    checkoutUrl: order.checkoutUrl,
    createdBy: order.createdBy,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

/** Mark a freshly created order as failed when the provider call goes wrong. */
function failOrder(request: RequestContext, id: string): void {
  try {
    request.repo.updateBillingOrder({ id, status: "failed", updatedAt: request.now().toISOString() });
  } catch {
    // The original provider error is the useful one; never mask it.
  }
}

function headerString(request: RequestContext, name: string): string | undefined {
  const value = request.req.headers[name];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function idFromMetadata(value: unknown): string | undefined {
  return text(record(value).orderId);
}

/** Map a provider event back to the order created at checkout. */
function findOrder(
  request: RequestContext,
  provider: Provider,
  object: Record<string, unknown>,
): BillingOrderRow | undefined {
  const metadata = record(object.metadata);
  const notes = record(object.notes);
  const lines = record(object.lines).data;
  const firstLine = Array.isArray(lines) && isRecord(lines[0]) ? lines[0] : undefined;

  const candidates = [
    idFromMetadata(metadata),
    idFromMetadata(notes),
    text(object.client_reference_id),
    text(object.receipt),
    firstLine ? idFromMetadata(firstLine.metadata) : undefined,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const order = request.repo.billingOrderById(candidate);
    if (order && order.provider === provider) return order;
  }

  const external = text(object.id) ?? text(object.order_id) ?? text(object.payment_intent);
  if (external) {
    const order = request.repo.billingOrderByExternalId(provider, external);
    if (order) return order;
  }
  return undefined;
}

function upgradeFromEvent(
  request: RequestContext,
  provider: Provider,
  order: BillingOrderRow,
  object: Record<string, unknown>,
): void {
  const metadata = record(object.metadata);
  const notes = record(object.notes);
  const customer =
    text(metadata.customer) ?? text(object.customer) ?? text(notes.customer_id) ?? text(object.customer_id);
  const subscription =
    text(metadata.subscription) ?? text(object.subscription) ?? text(notes.subscription_id);
  request.repo.upgradeWorkspacePlan({
    workspaceId: order.workspaceId,
    plan: ITEMS[order.kind as Item]?.plan ?? "pilot",
    provider,
    externalCustomerId: customer ?? null,
    externalSubscriptionId: subscription ?? null,
    updatedAt: request.now().toISOString(),
  });
}

function razorpayEntity(event: Record<string, unknown>): Record<string, unknown> {
  const payload = record(event.payload);
  if (event.event === "order.paid") return record(record(payload.order).entity);
  return record(record(payload.payment).entity);
}

/**
 * Stripe always sends `id`; Razorpay does not. For Razorpay, the entity id plus
 * the event name is the natural key for the durable dedupe table.
 */
function eventIdentity(provider: Provider, event: Record<string, unknown>): string | undefined {
  const explicit = text(event.id);
  if (explicit) return explicit;
  if (provider === "razorpay") {
    const entity = razorpayEntity(event);
    const entityId = text(entity.id) ?? text(entity.order_id);
    if (entityId) return `${text(event.event) ?? "unknown"}:${entityId}`;
  }
  return undefined;
}

/** Returns true when the event actually paid an order and changed a plan. */
function processEvent(
  request: RequestContext,
  provider: Provider,
  eventType: string,
  event: Record<string, unknown>,
): boolean {
  const accepted =
    provider === "stripe"
      ? eventType === "checkout.session.completed" || eventType === "invoice.paid"
      : eventType === "payment.captured" || eventType === "order.paid";
  if (!accepted) return false;

  const object = provider === "stripe" ? record(record(event.data).object) : razorpayEntity(event);
  const order = findOrder(request, provider, object);
  if (!order) return false;

  const paidAmount = Number(provider === "stripe" ? object.amount_total : object.amount);
  const paidCurrency = text(object.currency)?.toUpperCase();
  if (!Number.isSafeInteger(paidAmount) || paidAmount !== order.amountMinor || paidCurrency !== order.currency) {
    throw new ApiError(409, "billing_amount_mismatch", "The provider payment does not match the order");
  }

  request.repo.markBillingOrderPaid({
    id: order.id,
    externalId: text(object.id) ?? null,
    updatedAt: request.now().toISOString(),
  });
  upgradeFromEvent(request, provider, order, object);
  return true;
}

async function handleWebhook(
  request: RequestContext,
  provider: Provider,
  verify: (rawBody: string, header: string) => boolean,
): Promise<{ body: Record<string, unknown> }> {
  // A missing signing secret is a deployment problem, not a client error.
  if (!billingWebhookEnabled(request.config, provider)) throw providerUnconfigured(provider);
  const headerName = provider === "stripe" ? "stripe-signature" : "x-razorpay-signature";
  const header = headerString(request, headerName);
  const rawBody = request.rawBody;
  if (!header || rawBody === undefined) throw badRequest(`Missing ${headerName} header or request body`);

  try {
    verify(rawBody, header);
  } catch (error) {
    if (error instanceof SignatureError) {
      throw new ApiError(400, "invalid_signature", `Invalid ${provider} webhook signature`, {
        reason: error.reason,
      });
    }
    throw error;
  }

  const event = record(request.body);
  const eventId = eventIdentity(provider, event);
  const eventType = text(provider === "stripe" ? event.type : event.event);
  if (!eventId) throw badRequest("Webhook event is missing an id");

  const markerId = newId("whe");
  const firstDelivery = request.repo.recordWebhookEvent({
    id: markerId,
    provider,
    eventId,
    eventType: eventType ?? "unknown",
    receivedAt: request.now().toISOString(),
  });
  if (!firstDelivery) {
    return { body: { received: true, duplicate: true, processed: false } };
  }

  try {
    const processed = processEvent(request, provider, eventType ?? "", event);
    return { body: { received: true, duplicate: false, processed } };
  } catch (error) {
    // Let the provider retry: drop the marker so the replay can be processed.
    request.repo.deleteWebhookEvent(markerId);
    throw error;
  }
}

export function registerBillingRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/billing/status", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = text(request.query.workspaceId);
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(request, identity, workspaceId, "viewer");

    const plan = request.repo.ensureWorkspacePlan(workspaceId, request.now().toISOString());
    return {
      body: {
        workspaceId,
        plan: plan.plan,
        status: plan.status,
        provider: plan.provider,
        providers: {
          stripe: billingCheckoutEnabled(request.config, "stripe"),
          razorpay: billingCheckoutEnabled(request.config, "razorpay"),
        },
        orders: request.repo.listBillingOrders(workspaceId).map(orderView),
      },
    };
  });

  router.post("/api/v1/billing/checkout", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);

    const body = record(request.body);
    const workspaceId = text(body.workspaceId);
    if (!workspaceId) throw badRequest('Field "workspaceId" is required');
    requireWorkspaceRole(request, identity, workspaceId, "admin");

    const provider = body.provider;
    if (!isProvider(provider)) throw badRequest('Field "provider" must be "stripe" or "razorpay"');
    const item = body.item;
    if (!isItem(item)) throw badRequest('Field "item" must be "sovereign-pilot" or "team-monthly"');

    const requestedCurrency = body.currency;
    if (requestedCurrency !== undefined && !isCurrency(requestedCurrency)) {
      throw badRequest('Field "currency" must be one of USD, EUR, INR');
    }
    const currency: Currency = requestedCurrency ?? (provider === "razorpay" ? "INR" : "USD");

    if (body.amountMinor !== undefined) {
      throw badRequest('Field "amountMinor" is not accepted: prices are set by the server');
    }
    const amountMinor = ITEMS[item].prices[currency];

    if (!billingCheckoutEnabled(request.config, provider)) throw providerUnconfigured(provider);

    const nowIso = request.now().toISOString();
    const order = request.repo.createBillingOrder({
      id: newId("bill"),
      workspaceId,
      provider,
      kind: item,
      amountMinor,
      currency,
      createdBy: identity.userId,
      createdAt: nowIso,
    });

    if (provider === "stripe") {
      const secret = request.config.billing.stripeSecretKey as string;
      const publicUrl = request.config.billing.publicUrl;
      const params = new URLSearchParams({
        mode: "payment",
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": currency.toLowerCase(),
        "line_items[0][price_data][unit_amount]": String(amountMinor),
        "line_items[0][price_data][product_data][name]": ITEMS[item].name,
        success_url: `${publicUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${publicUrl}/billing/cancel`,
        client_reference_id: order.id,
        "metadata[orderId]": order.id,
        "metadata[workspaceId]": workspaceId,
        "metadata[item]": item,
        customer_email: identity.email,
      });

      let response: Response;
      try {
        response = await fetch(STRIPE_CHECKOUT_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/x-www-form-urlencoded",
            "idempotency-key": order.id,
          },
          body: params.toString(),
          signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        });
      } catch {
        failOrder(request, order.id);
        throw new ApiError(502, "provider_unavailable", "Stripe could not be reached");
      }
      if (!response.ok) {
        failOrder(request, order.id);
        throw new ApiError(502, "provider_error", "Stripe rejected the checkout request");
      }
      const payload = record(await response.json());
      const sessionId = text(payload.id);
      const checkoutUrl = text(payload.url);
      if (!sessionId || !checkoutUrl) {
        failOrder(request, order.id);
        throw new ApiError(502, "provider_error", "Stripe returned an incomplete checkout session");
      }
      const updated = request.repo.updateBillingOrder({
        id: order.id,
        externalId: sessionId,
        checkoutUrl,
        updatedAt: request.now().toISOString(),
      }) as BillingOrderRow;
      return { body: { order: orderView(updated), checkoutUrl } };
    }

    const keyId = request.config.billing.razorpayKeyId as string;
    const keySecret = request.config.billing.razorpayKeySecret as string;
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
          amount: amountMinor,
          currency,
          receipt: order.id,
          notes: { orderId: order.id, workspaceId, item },
        }),
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
    } catch {
      failOrder(request, order.id);
      throw new ApiError(502, "provider_unavailable", "Razorpay could not be reached");
    }
    if (!response.ok) {
      failOrder(request, order.id);
      throw new ApiError(502, "provider_error", "Razorpay rejected the order request");
    }
    const payload = record(await response.json());
    const razorpayOrderId = text(payload.id);
    if (!razorpayOrderId) {
      failOrder(request, order.id);
      throw new ApiError(502, "provider_error", "Razorpay returned an incomplete order");
    }
    const updated = request.repo.updateBillingOrder({
      id: order.id,
      externalId: razorpayOrderId,
      updatedAt: request.now().toISOString(),
    }) as BillingOrderRow;
    return { body: { order: orderView(updated), razorpayOrderId, razorpayKeyId: keyId } };
  });

  // Public endpoints: verified by HMAC over raw bytes, never by session or CSRF.
  router.post("/api/v1/billing/webhooks/stripe", async (request) =>
    handleWebhook(request, "stripe", (rawBody, header) =>
      verifyStripeSignature(
        rawBody,
        header,
        request.config.billing.stripeWebhookSecret as string,
        Math.floor(request.now().getTime() / 1000),
      ),
    ),
  );

  router.post("/api/v1/billing/webhooks/razorpay", async (request) =>
    handleWebhook(request, "razorpay", (rawBody, header) =>
      verifyRazorpaySignature(rawBody, header, request.config.billing.razorpayWebhookSecret as string),
    ),
  );
}
