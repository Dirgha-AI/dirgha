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
import type { BillingOrderRow, WorkspacePlanRow } from "../types.ts";
import { SignatureError, verifyRazorpaySignature, verifyStripeSignature } from "./verify.ts";

type Provider = "stripe" | "razorpay";
type Item = "sovereign-pilot" | "team-monthly";
type Currency = "USD" | "EUR" | "INR";

const STRIPE_CHECKOUT_URL = "https://api.stripe.com/v1/checkout/sessions";
const RAZORPAY_ORDER_URL = "https://api.razorpay.com/v1/orders";
const PROVIDER_TIMEOUT_MS = 8_000;
const DAY_MS = 86_400_000;
/** The pilot is sold as a fixed two-week engagement. */
const PILOT_TERM_DAYS = 14;
/** A one-time team payment buys one month, not permanent access. */
const ONE_TIME_TEAM_TERM_DAYS = 30;
/**
 * A renewal webhook may arrive hours after the period it pays for, so a
 * subscription term runs this far past the provider's `current_period_end`
 * before a missed event can cost a paying workspace its access.
 */
const SUBSCRIPTION_GRACE_DAYS = 3;
/**
 * `checkout.session.completed` carries no period end, and not every API
 * version puts one on an invoice. A monthly subscription still needs a bounded
 * term, so fall back to one billing interval - refreshed by the next
 * `customer.subscription.*` or `invoice.paid` event that does carry it.
 */
const SUBSCRIPTION_FALLBACK_DAYS = 31;

/** Only the team plan is sold as a Stripe subscription; the pilot is one payment. */
function sellsAsSubscription(item: Item): boolean {
  return item === "team-monthly";
}

/**
 * Only a Stripe team session that actually produced a subscription renews by
 * itself. Everything else is a single payment, and a single payment must carry
 * a term - otherwise the workspace keeps paid entitlement forever. Requiring
 * the subscription id also keeps a pre-fix one-time session from being read as
 * a renewal.
 */
function isRenewingSubscription(item: Item, provider: Provider, subscriptionId: string | undefined): boolean {
  return sellsAsSubscription(item) && provider === "stripe" && subscriptionId !== undefined;
}

/** The instant a one-time purchase's entitlement lapses. */
function oneTimeExpiresAt(item: Item, nowMs: number): string {
  const days = item === "sovereign-pilot" ? PILOT_TERM_DAYS : ONE_TIME_TEAM_TERM_DAYS;
  return new Date(nowMs + days * DAY_MS).toISOString();
}

/** The instant a subscription term lapses, with grace past the paid period. */
function subscriptionExpiresAt(periodEndMs: number | null, nowMs: number): string {
  const base = periodEndMs ?? nowMs + SUBSCRIPTION_FALLBACK_DAYS * DAY_MS;
  return new Date(base + SUBSCRIPTION_GRACE_DAYS * DAY_MS).toISOString();
}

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
  // A renewal invoice does not inherit the checkout session's metadata; it
  // inherits `subscription_data[metadata]`, which surfaces under parent or
  // subscription_details depending on the API version.
  const parentDetails = record(record(object.parent).subscription_details);
  const invoiceDetails = record(object.subscription_details);

  const candidates = [
    idFromMetadata(metadata),
    idFromMetadata(notes),
    idFromMetadata(parentDetails.metadata),
    idFromMetadata(invoiceDetails.metadata),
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

/** Seconds-since-epoch or ISO string from a provider payload, in milliseconds. */
function timestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Stripe sends seconds; tolerate milliseconds without guessing wrong.
    return value > 1_000_000_000_000 ? value : value * 1000;
  }
  if (typeof value === "string" && value.length > 0) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return timestampMs(asNumber);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** The end of the paid period, wherever the current API version puts it. */
function currentPeriodEndMs(object: Record<string, unknown>): number | null {
  const lines = record(object.lines).data;
  const firstLine = Array.isArray(lines) && isRecord(lines[0]) ? lines[0] : undefined;
  const linePeriod = firstLine ? record(firstLine.period) : {};
  for (const candidate of [object.current_period_end, object.period_end, linePeriod.end]) {
    const ms = timestampMs(candidate);
    if (ms !== null) return ms;
  }
  return null;
}

/** The subscription id on a session, invoice or subscription - old and new shapes. */
function subscriptionIdOf(object: Record<string, unknown>): string | undefined {
  const parentDetails = record(record(object.parent).subscription_details);
  const invoiceDetails = record(object.subscription_details);
  return text(object.subscription) ?? text(parentDetails.subscription) ?? text(invoiceDetails.subscription);
}

/** The customer id on any of those objects. */
function customerIdOf(object: Record<string, unknown>): string | undefined {
  const notes = record(object.notes);
  return (
    text(record(object.metadata).customer) ??
    text(object.customer) ??
    text(notes.customer_id) ??
    text(object.customer_id)
  );
}

/**
 * Plan statuses that mean a paid term is over. The row deliberately keeps its
 * subscription id after a downgrade, so a late event can be matched to the dead
 * subscription instead of being treated as a new purchase.
 */
const TERMINAL_PLAN_STATUSES = new Set(["canceled", "expired"]);

/**
 * A late activation event for a subscription that was already cancelled or has
 * lapsed must not make the workspace paid again. A genuine repurchase produces
 * a new subscription id, which this comparison deliberately allows.
 */
function wouldResurrect(plan: WorkspacePlanRow | undefined, subscriptionId: string | undefined): boolean {
  return (
    subscriptionId !== undefined &&
    plan !== undefined &&
    TERMINAL_PLAN_STATUSES.has(plan.status) &&
    plan.externalSubscriptionId === subscriptionId
  );
}

function applyPaidPlan(
  request: RequestContext,
  input: {
    workspaceId: string;
    item: Item;
    provider: Provider;
    customerId?: string;
    subscriptionId?: string;
    expiresAt: string;
  },
): void {
  request.repo.upgradeWorkspacePlan({
    workspaceId: input.workspaceId,
    plan: ITEMS[input.item].plan,
    provider: input.provider,
    externalCustomerId: input.customerId ?? null,
    externalSubscriptionId: input.subscriptionId ?? null,
    expiresAt: input.expiresAt,
    updatedAt: request.now().toISOString(),
  });
}

/** Payment confirmation for an order: the one event that creates an entitlement. */
function activateFromEvent(
  request: RequestContext,
  provider: Provider,
  order: BillingOrderRow,
  object: Record<string, unknown>,
): boolean {
  const item: Item = isItem(order.kind) ? order.kind : "sovereign-pilot";
  const subscriptionId = subscriptionIdOf(object);
  const plan =
    (subscriptionId
      ? request.repo.workspacePlanByExternalSubscriptionId(provider, subscriptionId)
      : undefined) ?? request.repo.workspacePlan(order.workspaceId);
  // R2: a signed activation event cannot undo a cancellation it arrives after.
  if (wouldResurrect(plan, subscriptionId)) return false;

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

  const nowMs = request.now().getTime();
  applyPaidPlan(request, {
    workspaceId: order.workspaceId,
    item,
    provider,
    customerId: customerIdOf(object),
    subscriptionId,
    expiresAt: isRenewingSubscription(item, provider, subscriptionId)
      ? subscriptionExpiresAt(currentPeriodEndMs(object), nowMs)
      : oneTimeExpiresAt(item, nowMs),
  });
  return true;
}

/**
 * A renewal invoice extends a term that already exists; it never creates one.
 * The order is resolved through `subscription_data[metadata]` (written at
 * checkout) with the plan row that owns the subscription id as fallback. The
 * order row is not touched: `external_id` must keep naming the checkout
 * session, and the paid transition belongs to the activation event.
 */
function renewFromInvoice(request: RequestContext, provider: Provider, event: Record<string, unknown>): boolean {
  const object = record(record(event.data).object);
  const subscriptionId = subscriptionIdOf(object);
  if (!subscriptionId) return false;

  const order = findOrder(request, provider, object);
  const plan = request.repo.workspacePlanByExternalSubscriptionId(provider, subscriptionId);
  const workspaceId = order?.workspaceId ?? plan?.workspaceId;
  if (!workspaceId) return false;
  // R2: a cancelled or lapsed subscription is not revived by a late invoice.
  if (wouldResurrect(plan, subscriptionId)) return false;
  // Neither activation path has run for this subscription yet, so there is no
  // term to extend and nothing to confirm.
  if (!order && (!plan || plan.plan === "community")) return false;

  const item: Item =
    order && isItem(order.kind) ? order.kind : plan?.plan === "pilot" ? "sovereign-pilot" : "team-monthly";
  applyPaidPlan(request, {
    workspaceId,
    item,
    provider,
    customerId: text(object.customer) ?? plan?.externalCustomerId ?? undefined,
    subscriptionId,
    expiresAt: subscriptionExpiresAt(currentPeriodEndMs(object), request.now().getTime()),
  });
  return true;
}

/**
 * `customer.subscription.created` / `.updated` carry `current_period_end`.
 * Storing it keeps the term truthful between renewal invoices, so a missed
 * `customer.subscription.deleted` fails closed at the period end instead of
 * leaving the workspace paid forever. A terminal status is downgraded before
 * this runs; a community row is never revived here.
 */
function refreshSubscriptionFromEvent(
  request: RequestContext,
  provider: Provider,
  event: Record<string, unknown>,
): boolean {
  const object = lifecycleEntity(provider, event);
  const subscriptionId = text(object.id);
  if (!subscriptionId) return false;
  const plan = request.repo.workspacePlanByExternalSubscriptionId(provider, subscriptionId);
  if (!plan || plan.plan === "community") return false;
  const periodEnd = currentPeriodEndMs(object);
  if (periodEnd === null) return false;

  request.repo.upgradeWorkspacePlan({
    workspaceId: plan.workspaceId,
    plan: plan.plan,
    provider,
    externalCustomerId: text(object.customer) ?? plan.externalCustomerId,
    externalSubscriptionId: subscriptionId,
    expiresAt: subscriptionExpiresAt(periodEnd, request.now().getTime()),
    updatedAt: request.now().toISOString(),
  });
  return true;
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

/** Subscription statuses that mean the paid term is over. */
const TERMINAL_SUBSCRIPTION_STATUSES = new Set([
  "canceled",
  "cancelled",
  "unpaid",
  "incomplete_expired",
  "halted",
  "completed",
]);

/** The entity a provider attaches to a lifecycle event. */
function lifecycleEntity(provider: Provider, event: Record<string, unknown>): Record<string, unknown> {
  if (provider === "stripe") return record(record(event.data).object);
  const payload = record(event.payload);
  return record(record(payload.subscription).entity ?? record(payload.payment).entity);
}

/**
 * Whether the event ends a paid term. Stripe signals cancellation as
 * `customer.subscription.deleted` (or an update to a terminal status);
 * Razorpay uses `subscription.cancelled` / `halted` / `completed`.
 */
function isSubscriptionEnd(provider: Provider, eventType: string, object: Record<string, unknown>): boolean {
  if (provider === "stripe") {
    if (eventType === "customer.subscription.deleted") return true;
    if (eventType !== "customer.subscription.updated") return false;
    return TERMINAL_SUBSCRIPTION_STATUSES.has((text(object.status) ?? "").toLowerCase());
  }
  return (
    eventType === "subscription.cancelled" ||
    eventType === "subscription.halted" ||
    eventType === "subscription.completed"
  );
}

/**
 * Cancellation downgrades the workspace instead of leaving it paid forever.
 * Returning false means the event is not a lifecycle end (or names no plan),
 * so nothing changed.
 */
function endSubscriptionFromEvent(
  request: RequestContext,
  provider: Provider,
  eventType: string,
  event: Record<string, unknown>,
): boolean {
  const object = lifecycleEntity(provider, event);
  if (!isSubscriptionEnd(provider, eventType, object)) return false;

  const subscriptionId = text(object.id) ?? text(object.subscription_id);
  const customerId = text(object.customer) ?? text(object.customer_id);
  const plan =
    (subscriptionId ? request.repo.workspacePlanByExternalSubscriptionId(provider, subscriptionId) : undefined) ??
    (customerId ? request.repo.workspacePlanByExternalCustomerId(provider, customerId) : undefined);
  // A workspace that never paid has nothing to downgrade.
  if (!plan || plan.plan === "community") return false;
  // A late event for an old subscription must not cancel a newer plan.
  if (subscriptionId && plan.externalSubscriptionId !== null && plan.externalSubscriptionId !== subscriptionId) {
    return false;
  }

  request.repo.downgradeWorkspacePlan({
    workspaceId: plan.workspaceId,
    status: "canceled",
    updatedAt: request.now().toISOString(),
  });
  return true;
}

/**
 * Returns true when the event changed entitlement state: paid an order,
 * extended a renewal, refreshed a period end, or ended a paid term.
 *
 * Event routing is deliberate. `checkout.session.completed` is the only event
 * that creates an entitlement; `invoice.paid` only extends one; the
 * `customer.subscription.*` family owns the period end and cancellation.
 */
function processEvent(
  request: RequestContext,
  provider: Provider,
  eventType: string,
  event: Record<string, unknown>,
): boolean {
  if (endSubscriptionFromEvent(request, provider, eventType, event)) return true;

  if (provider === "razorpay") {
    if (eventType !== "payment.captured" && eventType !== "order.paid") return false;
    const object = razorpayEntity(event);
    const order = findOrder(request, provider, object);
    return order ? activateFromEvent(request, provider, order, object) : false;
  }

  if (eventType === "checkout.session.completed") {
    const object = record(record(event.data).object);
    const order = findOrder(request, provider, object);
    return order ? activateFromEvent(request, provider, order, object) : false;
  }
  if (eventType === "invoice.paid") return renewFromInvoice(request, provider, event);
  if (eventType === "customer.subscription.created" || eventType === "customer.subscription.updated") {
    return refreshSubscriptionFromEvent(request, provider, event);
  }
  return false;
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
        expiresAt: plan.expiresAt,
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
        mode: sellsAsSubscription(item) ? "subscription" : "payment",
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

      // Team is a real recurring subscription; the pilot stays a single payment.
      if (sellsAsSubscription(item)) {
        params.set("line_items[0][price_data][recurring][interval]", "month");
        // A renewal invoice inherits the subscription's metadata, never the
        // session's. Without this the order cannot be resolved on renewal, so
        // `invoice.paid` would be a no-op forever.
        params.set("subscription_data[metadata][orderId]", order.id);
        params.set("subscription_data[metadata][workspaceId]", workspaceId);
        params.set("subscription_data[metadata][item]", item);
      }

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
  //
  // Required subscription on the provider side (see README "Billing webhooks"):
  //   Stripe   - checkout.session.completed, invoice.paid,
  //              customer.subscription.created, customer.subscription.updated,
  //              customer.subscription.deleted
  //   Razorpay - payment.captured, order.paid
  // A missing `customer.subscription.*` there is not caught by the provider:
  // without the period end and the cancellation, a lapsed subscription is only
  // bounded by the term this module stores, and cancellation is missed entirely.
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
