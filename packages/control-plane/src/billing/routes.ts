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
import {
  billingCheckoutEnabled,
  billingMockEnabled,
  billingSubscriptionEnabled,
  billingWebhookEnabled,
} from "../config.ts";
import { newId } from "../lib/crypto.ts";
import type { BillingOrderRow, BillingProviderId, WorkspacePlanRow } from "../types.ts";
import { SignatureError } from "./verify.ts";
import {
  DEFAULT_GRACE_DAYS,
  entitlementView,
  hasPaidAccess,
  nextInvoiceState,
  nextSubscriptionState,
  recordEntitlement,
} from "./entitlements.ts";
import { MockBillingProvider } from "./mock-provider.ts";
import {
  RazorpayBillingProvider,
  StripeBillingProvider,
  billingProviderApiError,
  type BillingProvider,
} from "./provider.ts";
import { planQuotaSnapshot } from "../workspaces/quotas.ts";

type Provider = BillingProviderId;
type Item = "sovereign-pilot" | "team-monthly";
type Currency = "USD" | "EUR" | "INR";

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
  return (
    sellsAsSubscription(item) &&
    (provider === "stripe" || provider === "mock") &&
    subscriptionId !== undefined
  );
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
  return value === "stripe" || value === "razorpay" || value === "mock";
}

function isItem(value: unknown): value is Item {
  return value === "sovereign-pilot" || value === "team-monthly";
}

function isCurrency(value: unknown): value is Currency {
  return value === "USD" || value === "EUR" || value === "INR";
}

function providerUnconfigured(provider: Provider): ApiError {
  const name = provider === "stripe" ? "Stripe" : provider === "razorpay" ? "Razorpay" : "Mock billing";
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

/** Mock terms are explicitly capped; a synthetic event cannot mint permanent access. */
function billingPeriodEndMs(provider: Provider, object: Record<string, unknown>, nowMs: number): number | null {
  const reported = currentPeriodEndMs(object);
  if (provider !== "mock") return reported;
  const bounded = nowMs + SUBSCRIPTION_FALLBACK_DAYS * DAY_MS;
  return reported === null ? bounded : Math.min(reported, bounded);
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

/** A mock mirror that has ended must never be revived by a later signed event. */
function terminalMockEntitlement(
  request: RequestContext,
  provider: Provider,
  subscriptionId: string | undefined,
): boolean {
  if (provider !== "mock" || !subscriptionId) return false;
  const entitlement = request.repo.workspaceEntitlementBySubscriptionId(provider, subscriptionId);
  return entitlement !== undefined && TERMINAL_ENTITLEMENT_STATUSES.has(entitlement.providerStatus.toLowerCase());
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
  if (terminalMockEntitlement(request, provider, subscriptionId)) return false;

  const paidAmount = Number(provider === "razorpay" ? object.amount : object.amount_total);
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
  const periodEndMs = billingPeriodEndMs(provider, object, nowMs);
  const expiresAt = isRenewingSubscription(item, provider, subscriptionId)
    ? subscriptionExpiresAt(periodEndMs, nowMs)
    : oneTimeExpiresAt(item, nowMs);
  applyPaidPlan(request, {
    workspaceId: order.workspaceId,
    item,
    provider,
    customerId: customerIdOf(object),
    subscriptionId,
    expiresAt,
  });
  if (provider === "mock" && subscriptionId) {
    const nowIso = request.now().toISOString();
    recordEntitlement(request, {
      workspaceId: order.workspaceId,
      provider,
      plan: ITEMS[item].plan,
      subscriptionId,
      providerStatus: "active",
      currentEnd: new Date(periodEndMs ?? nowMs + SUBSCRIPTION_FALLBACK_DAYS * DAY_MS).toISOString(),
      paidCount: 1,
      graceDays: SUBSCRIPTION_GRACE_DAYS,
      lastEventId: null,
      lastSyncedAt: nowIso,
      updatedAt: nowIso,
    });
  }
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
  if (terminalMockEntitlement(request, provider, subscriptionId)) return false;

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
    expiresAt: subscriptionExpiresAt(
      billingPeriodEndMs(provider, object, request.now().getTime()),
      request.now().getTime(),
    ),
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
  const mockEntitlement =
    provider === "mock"
      ? request.repo.workspaceEntitlementBySubscriptionId(provider, subscriptionId)
      : undefined;
  const plan =
    request.repo.workspacePlanByExternalSubscriptionId(provider, subscriptionId) ??
    (mockEntitlement ? request.repo.workspacePlan(mockEntitlement.workspaceId) : undefined);
  if (!mockEntitlement && (!plan || plan.plan === "community")) return false;
  if (terminalMockEntitlement(request, provider, subscriptionId)) return false;
  const periodEnd = billingPeriodEndMs(provider, object, request.now().getTime());
  if (periodEnd === null) return false;
  const workspaceId = plan?.workspaceId ?? mockEntitlement?.workspaceId;
  const planName = mockEntitlement?.plan ?? plan?.plan;
  if (!workspaceId || !planName) return false;

  if (provider === "mock") {
    const nowIso = request.now().toISOString();
    const local = request.repo.workspaceEntitlementBySubscriptionId(provider, subscriptionId);
    recordEntitlement(request, {
      workspaceId,
      provider,
      plan: planName,
      subscriptionId,
      providerStatus: (text(object.status) ?? "active").toLowerCase(),
      currentEnd: new Date(periodEnd).toISOString(),
      paidCount: Math.max(local?.paidCount ?? 0, 1),
      graceDays: local?.graceDays ?? SUBSCRIPTION_GRACE_DAYS,
      lastEventId: text(event.id) ?? null,
      lastSyncedAt: nowIso,
      updatedAt: nowIso,
    });
  }

  request.repo.upgradeWorkspacePlan({
    workspaceId,
    plan: planName,
    provider,
    externalCustomerId: text(object.customer) ?? plan?.externalCustomerId,
    externalSubscriptionId: subscriptionId,
    expiresAt: subscriptionExpiresAt(periodEnd, request.now().getTime()),
    updatedAt: request.now().toISOString(),
  });
  return true;
}

function razorpayEntity(event: Record<string, unknown>): Record<string, unknown> {
  const payload = record(event.payload);
  if (event.event === "order.paid") return record(record(payload.order).entity);
  if (event.event === "payment_link.paid") {
    // A link event's own entity carries no amount; the payment does.
    const payment = record(record(payload.payment).entity);
    if (Object.keys(payment).length > 0) return payment;
    return record(record(payload.payment_link).entity);
  }
  return record(record(payload.payment).entity);
}

/** The subscription object a `subscription.*` webhook attaches. */
function razorpaySubscriptionEntity(event: Record<string, unknown>): Record<string, unknown> {
  const payload = record(event.payload);
  return record(record(payload.subscription).entity);
}

/** The invoice object an `invoice.*` webhook attaches. */
function razorpayInvoiceEntity(event: Record<string, unknown>): Record<string, unknown> {
  const payload = record(event.payload);
  const invoice = record(payload.invoice).entity;
  return record(invoice ?? record(payload));
}

function razorpayRefundEntity(event: Record<string, unknown>): Record<string, unknown> {
  const payload = record(event.payload);
  return record(record(payload.refund).entity);
}

/**
 * The provider id of the subscription an event belongs to. Subscription events
 * name it as the entity id; invoice events name it as `subscription_id`.
 */
function razorpaySubscriptionIdOf(
  eventType: string,
  entity: Record<string, unknown>,
): string | undefined {
  if (eventType.startsWith("subscription.")) return text(entity.id) ?? text(entity.subscription_id);
  return (
    text(entity.subscription_id) ??
    text(record(entity.subscription).id) ??
    text(record(entity.notes).subscription_id)
  );
}

/** Razorpay's dispute webhooks; access never changes on one without a human. */
function isDisputeEvent(eventType: string): boolean {
  return eventType.includes("dispute");
}

/**
 * Stripe always sends `id`. Razorpay sends the event id in
 * `x-razorpay-event-id`; older deliveries carried it nowhere, so fall back to
 * the entity id plus event name for those.
 */
function eventIdentity(
  provider: Provider,
  event: Record<string, unknown>,
  headerEventId?: string,
): string | undefined {
  if (provider === "razorpay" && headerEventId) return headerEventId;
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
  if (provider === "stripe" || provider === "mock") return record(record(event.data).object);
  const payload = record(event.payload);
  return record(record(payload.subscription).entity ?? record(payload.payment).entity);
}

/**
 * Whether a Stripe event ends a paid term: `customer.subscription.deleted`, or
 * an update to a terminal status. Razorpay subscriptions no longer end here -
 * they are mirrored in `workspace_entitlements` and lapse at `current_end`.
 */
function isStripeSubscriptionEnd(eventType: string, object: Record<string, unknown>): boolean {
  if (eventType === "customer.subscription.deleted") return true;
  if (eventType !== "customer.subscription.updated") return false;
  return TERMINAL_SUBSCRIPTION_STATUSES.has((text(object.status) ?? "").toLowerCase());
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
  if (!isStripeSubscriptionEnd(eventType, object)) return false;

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
 * Apply one `subscription.*` event to the entitlement mirror.
 *
 * The workspace is resolved from the cached row first, then from the
 * subscription's own notes (written when the subscription was created). An
 * event that names no workspace we know is acknowledged but not applied: it is
 * never safe to invent an entitlement from an unattributable payload.
 */
function applyRazorpaySubscriptionEvent(
  request: RequestContext,
  eventType: string,
  eventId: string | undefined,
  event: Record<string, unknown>,
): boolean {
  const entity = razorpaySubscriptionEntity(event);
  const subscriptionId = razorpaySubscriptionIdOf(eventType, entity);
  if (!subscriptionId) return false;

  const local = request.repo.workspaceEntitlementBySubscriptionId("razorpay", subscriptionId);
  const workspaceId = local?.workspaceId ?? text(record(entity.notes).workspaceId);
  if (!workspaceId) return false;

  const transition = nextSubscriptionState({
    eventType,
    entity,
    local: local
      ? { providerStatus: local.providerStatus, currentEnd: local.currentEnd, paidCount: local.paidCount }
      : undefined,
  });
  // A real event that must not move the state (a stale charge, an unknown
  // action) is recorded by the webhook log and changes nothing here.
  if (!transition.applied) return false;

  const nowIso = request.now().toISOString();
  recordEntitlement(request, {
    workspaceId,
    provider: "razorpay",
    plan: local?.plan ?? "team",
    subscriptionId,
    providerStatus: transition.state.providerStatus,
    currentEnd: transition.state.currentEnd,
    paidCount: transition.state.paidCount,
    graceDays: local?.graceDays ?? DEFAULT_GRACE_DAYS,
    lastEventId: eventId ?? null,
    lastSyncedAt: nowIso,
    updatedAt: nowIso,
  });
  return true;
}

/**
 * `invoice.paid` corroborates a renewal. It only moves `current_end` forward and
 * only for a subscription that already has an entitlement row - an invoice
 * cannot create access on its own.
 */
function applyRazorpayInvoiceEvent(
  request: RequestContext,
  eventId: string | undefined,
  event: Record<string, unknown>,
): boolean {
  const entity = razorpayInvoiceEntity(event);
  const subscriptionId = razorpaySubscriptionIdOf("invoice.paid", entity);
  if (!subscriptionId) return false;
  const local = request.repo.workspaceEntitlementBySubscriptionId("razorpay", subscriptionId);
  if (!local) return false;

  const transition = nextInvoiceState({
    entity,
    local: { providerStatus: local.providerStatus, currentEnd: local.currentEnd, paidCount: local.paidCount },
  });
  if (!transition.applied) return false;

  const nowIso = request.now().toISOString();
  recordEntitlement(request, {
    workspaceId: local.workspaceId,
    provider: local.provider,
    plan: local.plan,
    subscriptionId,
    providerStatus: transition.state.providerStatus,
    currentEnd: transition.state.currentEnd,
    paidCount: transition.state.paidCount,
    graceDays: local.graceDays,
    lastEventId: eventId ?? null,
    lastSyncedAt: nowIso,
    updatedAt: nowIso,
  });
  return true;
}

function integerAmount(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * A refund revokes only when the whole payment came back. Partial refunds and
 * refund events that do not carry the payment amount are logged for a human;
 * revoking a paying customer on a goodwill refund is the error to avoid.
 */
function isFullRefund(event: Record<string, unknown>): boolean {
  const payload = record(event.payload);
  const refund = record(record(payload.refund).entity);
  const payment = record(record(payload.payment).entity);
  const paid = integerAmount(payment.amount);
  if (paid === null || paid <= 0) return false;
  const refunded = integerAmount(refund.amount);
  if (refunded !== null && refunded >= paid) return true;
  const totalRefunded = integerAmount(payment.amount_refunded);
  return totalRefunded !== null && totalRefunded >= paid;
}

/**
 * `refund.processed` on a full refund ends access at the current period end,
 * never immediately and never later. `refund.created` / `.failed` /
 * `.speed_changed` are audit-only.
 */
function applyRazorpayRefundEvent(
  request: RequestContext,
  eventType: string,
  eventId: string | undefined,
  event: Record<string, unknown>,
): boolean {
  if (eventType !== "refund.processed") return false;
  if (!isFullRefund(event)) return false;

  const payload = record(event.payload);
  const refund = record(record(payload.refund).entity);
  const payment = record(record(payload.payment).entity);
  const notes = { ...record(payment.notes), ...record(refund.notes) };
  const subscriptionId = text(notes.subscriptionId);
  const local = subscriptionId
    ? request.repo.workspaceEntitlementBySubscriptionId("razorpay", subscriptionId)
    : undefined;
  const workspaceId = local?.workspaceId ?? text(notes.workspaceId);
  if (!workspaceId) return false;
  const target = local ?? request.repo.workspaceEntitlement(workspaceId);
  if (!target) return false;

  const nowIso = request.now().toISOString();
  recordEntitlement(request, {
    workspaceId: target.workspaceId,
    provider: target.provider,
    plan: target.plan,
    subscriptionId: target.subscriptionId,
    providerStatus: "cancelled",
    currentEnd: target.currentEnd,
    paidCount: target.paidCount,
    graceDays: target.graceDays,
    lastEventId: eventId ?? null,
    lastSyncedAt: nowIso,
    updatedAt: nowIso,
  });
  return true;
}

/**
 * Returns true when the event changed entitlement state: paid an order,
 * extended a renewal, refreshed a period end, or ended a paid term.
 *
 * Event routing is deliberate. `checkout.session.completed` is the only Stripe
 * event that creates an entitlement; `invoice.paid` only extends one; the
 * `customer.subscription.*` family owns the period end and cancellation. On
 * Razorpay, the `subscription.*` family owns the mirror and a full refund can
 * end a term; disputes are flagged only and always wait for a human.
 */
function processEvent(
  request: RequestContext,
  provider: Provider,
  eventType: string,
  event: Record<string, unknown>,
  eventId: string | undefined,
): boolean {
  if (provider === "razorpay") {
    if (eventType.startsWith("subscription.")) {
      return applyRazorpaySubscriptionEvent(request, eventType, eventId, event);
    }
    if (eventType === "invoice.paid") return applyRazorpayInvoiceEvent(request, eventId, event);
    if (eventType.startsWith("refund.")) {
      return applyRazorpayRefundEvent(request, eventType, eventId, event);
    }
    // A chargeback is a human decision: the event is durably logged above and
    // access must not change on the strength of an automated signal alone.
    if (isDisputeEvent(eventType)) return false;
    if (eventType === "payment.failed") return false;
    if (
      eventType === "payment.captured" ||
      eventType === "order.paid" ||
      eventType === "payment_link.paid"
    ) {
      const object = razorpayEntity(event);
      const order = findOrder(request, provider, object);
      return order ? activateFromEvent(request, provider, order, object) : false;
    }
    return false;
  }

  if (provider === "stripe" || provider === "mock") {
    if (endSubscriptionFromEvent(request, provider, eventType, event)) return true;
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
  adapter: BillingProvider,
): Promise<{ body: Record<string, unknown> }> {
  const provider = adapter.id;
  // A missing signing secret is a deployment problem, not a client error.
  if (!billingWebhookEnabled(request.config, provider)) throw providerUnconfigured(provider);
  const headerName =
    provider === "stripe" ? "stripe-signature" : provider === "razorpay" ? "x-razorpay-signature" : "x-mock-signature";
  const header = headerString(request, headerName);
  const rawBody = request.rawBody;
  if (!header || rawBody === undefined) throw badRequest(`Missing ${headerName} header or request body`);

  try {
    adapter.verifyWebhook(rawBody, header);
  } catch (error) {
    if (error instanceof SignatureError) {
      throw new ApiError(400, "invalid_signature", `Invalid ${provider} webhook signature`, {
        reason: error.reason,
      });
    }
    throw error;
  }

  // Identity is read from the already-parsed request only to claim the
  // idempotency marker. Provider parsing (and mock synthetic-state changes)
  // happens after that claim, so a replay changes nothing anywhere.
  const candidate = record(request.body);
  const headerEventId =
    provider === "razorpay" ? headerString(request, "x-razorpay-event-id") : undefined;
  const eventId = eventIdentity(provider, candidate, headerEventId);
  const eventType = text(provider === "razorpay" ? candidate.event : candidate.type);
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
    const parsed = adapter.parseWebhook(rawBody);
    const processed = processEvent(request, provider, parsed.eventType ?? eventType ?? "", parsed.event, eventId);
    return { body: { received: true, duplicate: false, processed } };
  } catch (error) {
    // Let the provider retry: drop the marker so the replay can be processed.
    request.repo.deleteWebhookEvent(markerId);
    throw error;
  }
}

/** Razorpay subscription states after which no further charge can arrive. */
const TERMINAL_ENTITLEMENT_STATUSES = new Set(["cancelled", "canceled", "completed", "expired"]);

/** Earlier of two optional instants, so a cancel request never extends a term. */
function earliestIso(a: string | null, b: string | null): string | null {
  const aMs = a === null ? null : Date.parse(a);
  const bMs = b === null ? null : Date.parse(b);
  if (aMs === null || !Number.isFinite(aMs)) return b;
  if (bMs === null || !Number.isFinite(bMs)) return a;
  return aMs <= bMs ? a : b;
}

export function registerBillingRoutes(router: Router, ctx: AppContext): void {
  const providers: Record<Provider, BillingProvider> = {
    stripe: new StripeBillingProvider(ctx.config.billing, () => ctx.now()),
    razorpay: new RazorpayBillingProvider(ctx.config.billing),
    mock: new MockBillingProvider(ctx.config.billing.mock, () => ctx.now()),
  };
  /** Mock is selected by server config only; a request field cannot enable or override it. */
  const checkoutProvider = (requested: Provider): Provider =>
    billingMockEnabled(ctx.config) ? "mock" : requested;

  router.get("/api/v1/billing/status", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = text(request.query.workspaceId);
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(request, identity, workspaceId, "viewer");

    const plan = request.repo.ensureWorkspacePlan(workspaceId, request.now().toISOString());
    const entitlement = request.repo.workspaceEntitlement(workspaceId);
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
          ...(billingMockEnabled(request.config) ? { mock: true } : {}),
        },
        /** Whether the configured hosted subscription rail is available. */
        subscriptions: billingSubscriptionEnabled(
          request.config,
          billingMockEnabled(request.config) ? "mock" : "razorpay",
        ),
        // The hosted subscription mirror, read-only. `hasPaidAccess` is the
        // same predicate the webhook writes are judged by.
        entitlement: entitlementView(entitlement, request.now().getTime()),
        hasPaidAccess: hasPaidAccess(entitlement, request.now().getTime()),
        orders: request.repo.listBillingOrders(workspaceId).map(orderView),
        /**
         * Per-plan quotas, counted from rows at this instant: requests and runs
         * for today, jobs in flight, stored bytes, and the instant the daily
         * window rolls. The console reports these numbers and never computes
         * them, so a limit change takes effect without a client release.
         */
        quota: planQuotaSnapshot(request.repo, workspaceId, request.now().toISOString()),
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

    let requestedProvider: Provider;
    if (body.provider === undefined && billingMockEnabled(request.config)) {
      requestedProvider = "mock";
    } else if (!isProvider(body.provider)) {
      throw badRequest('Field "provider" must be "stripe" or "razorpay"');
    } else {
      requestedProvider = body.provider;
    }
    const provider = checkoutProvider(requestedProvider);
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

    let checkout: Awaited<ReturnType<BillingProvider["createCheckout"]>>;
    try {
      checkout = await providers[provider].createCheckout({
        orderId: order.id,
        workspaceId,
        item,
        amountMinor,
        currency,
        customerEmail: identity.email,
      });
    } catch (error) {
      failOrder(request, order.id);
      billingProviderApiError(error);
    }
    const updated = request.repo.updateBillingOrder({
      id: order.id,
      externalId: checkout.externalId,
      checkoutUrl: checkout.checkoutUrl,
      updatedAt: request.now().toISOString(),
    }) as BillingOrderRow;
    if (provider === "razorpay") {
      return {
        body: {
          order: orderView(updated),
          razorpayOrderId: checkout.externalId,
          razorpayKeyId: request.config.billing.razorpayKeyId as string,
        },
      };
    }
    return { body: { order: orderView(updated), checkoutUrl: checkout.checkoutUrl } };
  });

  /**
   * Create a hosted subscription. Razorpay owns the plan, the amount and the
   * authorisation page; this route only creates the subscription and returns
   * its `short_url`, so no price and no card field ever passes through here.
   */
  router.post("/api/v1/billing/subscription", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);

    const body = record(request.body);
    const workspaceId = text(body.workspaceId);
    if (!workspaceId) throw badRequest('Field "workspaceId" is required');
    requireWorkspaceRole(request, identity, workspaceId, "admin");

    const provider: Provider = billingMockEnabled(request.config) ? "mock" : "razorpay";
    if (!billingSubscriptionEnabled(request.config, provider)) throw providerUnconfigured(provider);
    const planId = provider === "razorpay" ? (request.config.billing.razorpayPlanTeamMonthly as string) : null;

    const existing = request.repo.workspaceEntitlement(workspaceId);
    if (
      existing?.subscriptionId &&
      !TERMINAL_ENTITLEMENT_STATUSES.has(existing.providerStatus.toLowerCase())
    ) {
      throw new ApiError(409, "subscription_exists", "This workspace already has a subscription");
    }

    let payload: Record<string, unknown>;
    try {
      payload = await providers[provider].createSubscription({ planId, workspaceId });
    } catch (error) {
      billingProviderApiError(error);
    }
    const subscriptionId = text(payload.id);
    const checkoutUrl = text(payload.short_url);
    if (!subscriptionId || !checkoutUrl) {
      throw new ApiError(
        502,
        "provider_error",
        `${provider === "razorpay" ? "Razorpay" : "Mock billing"} returned an incomplete subscription`,
      );
    }

    const endMs = timestampMs(payload.current_end);
    const nowIso = request.now().toISOString();
    const row = recordEntitlement(request, {
      workspaceId,
      provider,
      plan: "team",
      subscriptionId,
      providerStatus: (text(payload.status) ?? "created").toLowerCase(),
      currentEnd: endMs === null ? null : new Date(endMs).toISOString(),
      paidCount: 0,
      graceDays: DEFAULT_GRACE_DAYS,
      lastEventId: null,
      lastSyncedAt: nowIso,
      updatedAt: nowIso,
    });

    return {
      body: {
        workspaceId,
        plan: row.plan,
        subscriptionId,
        status: row.providerStatus,
        checkoutUrl,
      },
    };
  });

  /**
   * The cancel request that stands in for a customer portal Razorpay does not
   * have. Razorpay executes the cancellation at the cycle end and emits
   * `subscription.cancelled`; access then ends at `current_end`, not now and
   * not never.
   */
  router.post("/api/v1/billing/cancel", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);

    const body = record(request.body);
    const workspaceId = text(body.workspaceId);
    if (!workspaceId) throw badRequest('Field "workspaceId" is required');
    requireWorkspaceRole(request, identity, workspaceId, "admin");

    const configuredProvider: Provider = billingMockEnabled(request.config) ? "mock" : "razorpay";
    if (!billingCheckoutEnabled(request.config, configuredProvider)) {
      throw providerUnconfigured(configuredProvider);
    }

    const entitlement = request.repo.workspaceEntitlement(workspaceId);
    if (!entitlement?.subscriptionId) {
      throw new ApiError(
        409,
        "no_subscription",
        `This workspace has no ${configuredProvider === "mock" ? "mock" : "Razorpay"} subscription to cancel`,
      );
    }
    const provider: Provider = entitlement.provider === "mock" ? "mock" : "razorpay";
    if (!billingCheckoutEnabled(request.config, provider)) throw providerUnconfigured(provider);
    if (TERMINAL_ENTITLEMENT_STATUSES.has(entitlement.providerStatus.toLowerCase())) {
      return {
        body: {
          workspaceId,
          subscriptionId: entitlement.subscriptionId,
          status: entitlement.providerStatus,
          endsAt: entitlement.currentEnd,
          alreadyCancelled: true,
        },
      };
    }

    let payload: Record<string, unknown>;
    try {
      payload = await providers[provider].cancelSubscription(entitlement.subscriptionId);
    } catch (error) {
      billingProviderApiError(error);
    }

    const providerEndMs = timestampMs(payload.current_end);
    const providerEnd = providerEndMs === null ? null : new Date(providerEndMs).toISOString();
    const nowIso = request.now().toISOString();
    const row = recordEntitlement(request, {
      workspaceId,
      provider: entitlement.provider,
      plan: entitlement.plan || "team",
      subscriptionId: entitlement.subscriptionId,
      providerStatus: (text(payload.status) ?? "cancelled").toLowerCase(),
      currentEnd: earliestIso(entitlement.currentEnd, providerEnd),
      paidCount: entitlement.paidCount,
      graceDays: entitlement.graceDays,
      lastEventId: null,
      lastSyncedAt: nowIso,
      updatedAt: nowIso,
    });

    return {
      body: {
        workspaceId,
        subscriptionId: row.subscriptionId,
        status: row.providerStatus,
        endsAt: row.currentEnd,
        alreadyCancelled: false,
      },
    };
  });

  // Public endpoints: verified by HMAC over raw bytes, never by session or CSRF.
  //
  // Required subscription on the provider side:
  //   Stripe   - checkout.session.completed, invoice.paid,
  //              customer.subscription.created, customer.subscription.updated,
  //              customer.subscription.deleted
  //   Razorpay - payment.captured, order.paid, subscription.authenticated,
  //              subscription.activated, subscription.charged,
  //              subscription.pending, subscription.halted,
  //              subscription.cancelled, subscription.paused,
  //              subscription.resumed, subscription.completed,
  //              subscription.updated, invoice.paid, refund.processed,
  //              payment.dispute.*
  // A missing `subscription.*` there is not caught by the provider: without the
  // period end and the cancellation, a lapsed subscription is only bounded by
  // the term this module stores, and cancellation is missed entirely. A missing
  // `payment.dispute.*` means chargebacks stay invisible until reconciliation.
  router.post("/api/v1/billing/webhooks/stripe", async (request) =>
    handleWebhook(request, providers.stripe),
  );

  router.post("/api/v1/billing/webhooks/razorpay", async (request) =>
    handleWebhook(request, providers.razorpay),
  );

  router.post("/api/v1/billing/webhooks/mock", async (request) =>
    handleWebhook(request, providers.mock),
  );
}
