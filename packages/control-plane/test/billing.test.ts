/**
 * Billing slice tests. Everything is local: provider HTTP calls are stubbed,
 * signatures are HMAC fixtures generated here, and no live charge is ever made.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  registerUser,
  type AuthSession,
  type WorkspaceDto,
} from "./auth-helpers.ts";
import { SignatureError, verifyRazorpaySignature, verifyStripeSignature } from "../src/billing/verify.ts";
import { seatSummary } from "../src/workspaces/seats.ts";
import { isPaidWorkspace } from "../src/chat/quota.ts";
import { MIGRATIONS } from "../src/db/schema.ts";
import { Repository } from "../src/db/repository.ts";
import type { AppContext } from "../src/http/context.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A minimal AppContext: entitlement checks only read the repo and the clock. */
function entitlementContext(repo: Repository = server.repo): AppContext {
  return { repo, now: () => new Date() } as unknown as AppContext;
}

function daysFromNow(iso: string | null): number {
  assert.ok(iso, "expected an explicit term");
  return (new Date(iso).getTime() - Date.now()) / DAY_MS;
}

const STRIPE_WEBHOOK_SECRET = "whsec_local_fixture_not_real";
const RAZORPAY_WEBHOOK_SECRET = "rzp_webhook_local_fixture_not_real";
const RAZORPAY_KEY_ID = "rzp_test_local_fixture_not_real";

interface OrderDto {
  id: string;
  workspaceId: string;
  provider: string;
  kind: string;
  status: string;
  amountMinor: number;
  currency: string;
  externalId: string | null;
  checkoutUrl: string | null;
}

interface CheckoutBody {
  order: OrderDto;
  checkoutUrl?: string;
  razorpayOrderId?: string;
  razorpayKeyId?: string;
}

interface StatusBody {
  workspaceId: string;
  plan: string;
  status: string;
  expiresAt: string | null;
  providers: { stripe: boolean; razorpay: boolean };
  orders: OrderDto[];
}

interface WebhookBody {
  received: boolean;
  duplicate: boolean;
  processed: boolean;
}

let server: TestServer;
let providerCalls = 0;
/** Form bodies sent to Stripe, so checkout mode is asserted on the real request. */
const stripeCheckoutBodies: string[] = [];
const originalFetch = globalThis.fetch;

before(async () => {
  server = await startTestServer({
    billing: {
      stripeSecretKey: "sk_test_local_fixture_not_real",
      stripeWebhookSecret: STRIPE_WEBHOOK_SECRET,
      razorpayKeyId: RAZORPAY_KEY_ID,
      razorpayKeySecret: "rzp_secret_local_fixture_not_real",
      razorpayWebhookSecret: RAZORPAY_WEBHOOK_SECRET,
      publicUrl: "https://dirgha.ai",
    },
  });

  // Stub only provider hosts. Local test-server traffic uses the real fetch.
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://api.stripe.com/v1/checkout/sessions") {
      providerCalls += 1;
      stripeCheckoutBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response(JSON.stringify({ id: "cs_test_fixture", url: "https://checkout.stripe.com/c/pay/fixture" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://api.razorpay.com/v1/orders") {
      providerCalls += 1;
      return new Response(JSON.stringify({ id: "order_db_fixture" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = originalFetch;
  await server.close();
});

function errorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errorReason(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const detail = (error as { details?: unknown }).details;
  if (typeof detail !== "object" || detail === null) return undefined;
  const reason = (detail as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : undefined;
}

function stripeHeader(raw: string, timestamp: number): string {
  const digest = createHmac("sha256", STRIPE_WEBHOOK_SECRET).update(`${timestamp}.${raw}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

function razorpaySignature(raw: string): string {
  return createHmac("sha256", RAZORPAY_WEBHOOK_SECRET).update(raw).digest("hex");
}

function checkout(
  session: AuthSession,
  workspaceId: string,
  provider: "stripe" | "razorpay",
  item: "sovereign-pilot" | "team-monthly",
) {
  return api<CheckoutBody>(server.baseUrl, "POST", "/api/v1/billing/checkout", {
    body: { workspaceId, provider, item },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

function stripeCompleted(
  orderId: string,
  sessionId: string,
  overrides: { eventId?: string; amountMinor?: number; currency?: string; subscription?: string } = {},
) {
  return {
    id: overrides.eventId ?? "evt_test_completed",
    type: "checkout.session.completed",
    data: {
      object: {
        id: sessionId,
        client_reference_id: orderId,
        metadata: { orderId },
        amount_total: overrides.amountMinor ?? 14900,
        currency: overrides.currency ?? "usd",
        customer: "cus_fixture",
        subscription: overrides.subscription ?? "sub_fixture",
      },
    },
  };
}

/** A `customer.subscription.*` lifecycle event for the team subscription. */
function stripeSubscription(eventId: string, type: string, subscriptionId: string, status: string) {
  return {
    id: eventId,
    type,
    data: { object: { id: subscriptionId, object: "subscription", status, customer: "cus_fixture" } },
  };
}

/** A `customer.subscription.updated` that carries the paid period end. */
function stripeSubscriptionTerm(eventId: string, subscriptionId: string, periodEndSeconds: number) {
  return {
    id: eventId,
    type: "customer.subscription.updated",
    data: {
      object: {
        id: subscriptionId,
        object: "subscription",
        status: "active",
        customer: "cus_fixture",
        current_period_end: periodEndSeconds,
      },
    },
  };
}

/**
 * An `invoice.paid` in the shape current Stripe API versions send: the
 * subscription id and its metadata live under `parent.subscription_details`,
 * and the period end is on the line item.
 */
function stripeInvoicePaid(
  orderId: string | undefined,
  subscriptionId: string,
  periodEndSeconds: number,
  overrides: { eventId?: string; amountMinor?: number } = {},
) {
  const metadata: Record<string, string> = {};
  if (orderId !== undefined) metadata.orderId = orderId;
  return {
    id: overrides.eventId ?? "evt_invoice_paid",
    type: "invoice.paid",
    data: {
      object: {
        id: "in_fixture",
        object: "invoice",
        amount_total: overrides.amountMinor ?? 4900,
        currency: "usd",
        customer: "cus_fixture",
        parent: {
          type: "subscription_details",
          subscription_details: { subscription: subscriptionId, metadata },
        },
        lines: { data: [{ period: { start: periodEndSeconds - 30 * 86_400, end: periodEndSeconds } }] },
      },
    },
  };
}

function razorpayCaptured(orderId: string, paymentId: string) {
  return {
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: "order_db_fixture",
          amount: 490000,
          currency: "INR",
          notes: { orderId },
        },
      },
    },
  };
}

function postStripeWebhook(event: unknown, signature: string) {
  return api<WebhookBody>(server.baseUrl, "POST", "/api/v1/billing/webhooks/stripe", {
    body: event,
    headers: { "stripe-signature": signature },
  });
}

function postRazorpayWebhook(event: unknown, signature: string) {
  return api<WebhookBody>(server.baseUrl, "POST", "/api/v1/billing/webhooks/razorpay", {
    body: event,
    headers: { "x-razorpay-signature": signature },
  });
}

test("Stripe checkout creates an order and returns the hosted checkout URL", async () => {
  const owner = await registerUser(server, "billing-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Billing One");

  const result = await checkout(owner, workspace.id, "stripe", "sovereign-pilot");
  assert.equal(result.status, 200);
  assert.equal(result.body.order.workspaceId, workspace.id);
  assert.equal(result.body.order.provider, "stripe");
  assert.equal(result.body.order.kind, "sovereign-pilot");
  assert.equal(result.body.order.status, "pending");
  assert.equal(result.body.order.amountMinor, 14900);
  assert.equal(result.body.order.currency, "USD");
  assert.equal(result.body.order.externalId, "cs_test_fixture");
  assert.equal(result.body.checkoutUrl, "https://checkout.stripe.com/c/pay/fixture");

  const stored = server.repo.billingOrderById(result.body.order.id);
  assert.equal(stored?.checkoutUrl, result.body.checkoutUrl);
  assert.equal(stored?.createdBy, owner.user.id);
});

test("checkout rejects client-supplied prices before contacting a provider", async () => {
  const owner = await registerUser(server, "billing-price-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Billing Price");
  const callsBefore = providerCalls;

  const result = await api(server.baseUrl, "POST", "/api/v1/billing/checkout", {
    body: { workspaceId: workspace.id, provider: "stripe", item: "team-monthly", amountMinor: 1 },
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });

  assert.equal(result.status, 400);
  assert.equal(errorCode(result.body), "invalid_request");
  assert.equal(providerCalls, callsBefore);
  assert.equal(server.repo.listBillingOrders(workspace.id).length, 0);
});

test("a signed payment for the wrong amount cannot upgrade a workspace", async () => {
  const owner = await registerUser(server, "billing-amount-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Billing Amount");
  const purchase = await checkout(owner, workspace.id, "stripe", "sovereign-pilot");
  const event = stripeCompleted(purchase.body.order.id, "cs_test_fixture");
  event.data.object.amount_total = 1;
  const raw = JSON.stringify(event);

  const result = await postStripeWebhook(event, stripeHeader(raw, Math.floor(Date.now() / 1000)));

  assert.equal(result.status, 409);
  assert.equal(errorCode(result.body), "billing_amount_mismatch");
  assert.equal(server.repo.billingOrderById(purchase.body.order.id)?.status, "pending");
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).plan, "community");
});

test("a valid Stripe webhook upgrades the plan once; a replay is a clean duplicate", async () => {
  const owner = await registerUser(server, "stripe-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Stripe Idempotency");
  const purchase = await checkout(owner, workspace.id, "stripe", "sovereign-pilot");
  const orderId = purchase.body.order.id;

  const event = stripeCompleted(orderId, "cs_test_fixture");
  const raw = JSON.stringify(event);
  const signature = stripeHeader(raw, Math.floor(Date.now() / 1000));

  const first = await postStripeWebhook(event, signature);
  assert.equal(first.status, 200);
  assert.equal(first.body.duplicate, false);
  assert.equal(first.body.processed, true);

  const planAfter = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(planAfter.plan, "pilot");
  assert.equal(planAfter.provider, "stripe");
  assert.equal(planAfter.externalSubscriptionId, "sub_fixture");
  assert.equal(server.repo.billingOrderById(orderId)?.status, "paid");

  const replay = await postStripeWebhook(event, signature);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal(replay.body.processed, false);

  const planAfterReplay = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(planAfterReplay.plan, "pilot");
  assert.equal(planAfterReplay.updatedAt, planAfter.updatedAt);
  assert.equal(server.repo.listBillingOrders(workspace.id).length, 1);
});

test("Stripe webhooks reject a tampered body and a stale timestamp", async () => {
  const owner = await registerUser(server, "stripe-bad@example.com");
  const workspace = await createWorkspace(server, owner, "Stripe Rejection");
  const purchase = await checkout(owner, workspace.id, "stripe", "sovereign-pilot");
  const orderId = purchase.body.order.id;
  const original = stripeCompleted(orderId, "cs_test_fixture");

  const tampered = {
    ...original,
    data: { object: { ...original.data.object, metadata: { orderId, amount: "tampered" } } },
  };
  const now = Math.floor(Date.now() / 1000);

  const badBody = await postStripeWebhook(tampered, stripeHeader(JSON.stringify(original), now));
  assert.equal(badBody.status, 400);
  assert.equal(errorCode(badBody.body), "invalid_signature");
  assert.equal(server.repo.billingOrderById(orderId)?.status, "pending");
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).plan, "community");

  const stale = await postStripeWebhook(tampered, stripeHeader(JSON.stringify(tampered), now - 1000));
  assert.equal(stale.status, 400);
  assert.equal(errorCode(stale.body), "invalid_signature");
  assert.equal(errorReason(stale.body), "timestamp_out_of_tolerance");
  assert.equal(server.repo.billingOrderById(orderId)?.status, "pending");
});

test("Razorpay checkout and webhook verify the raw-body HMAC and deduplicate", async () => {
  const owner = await registerUser(server, "razorpay-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Razorpay Flow");
  const purchase = await checkout(owner, workspace.id, "razorpay", "team-monthly");
  assert.equal(purchase.status, 200);
  assert.equal(purchase.body.order.provider, "razorpay");
  assert.equal(purchase.body.order.status, "pending");
  assert.equal(purchase.body.order.currency, "INR");
  assert.equal(purchase.body.razorpayOrderId, "order_db_fixture");
  assert.equal(purchase.body.razorpayKeyId, RAZORPAY_KEY_ID);

  const event = razorpayCaptured(purchase.body.order.id, "pay_fixture");
  const raw = JSON.stringify(event);

  const invalid = await postRazorpayWebhook(event, "0".repeat(64));
  assert.equal(invalid.status, 400);
  assert.equal(errorCode(invalid.body), "invalid_signature");
  assert.equal(server.repo.billingOrderById(purchase.body.order.id)?.status, "pending");

  const valid = await postRazorpayWebhook(event, razorpaySignature(raw));
  assert.equal(valid.status, 200);
  assert.equal(valid.body.duplicate, false);
  assert.equal(valid.body.processed, true);
  assert.equal(server.repo.billingOrderById(purchase.body.order.id)?.status, "paid");
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).plan, "team");

  const replay = await postRazorpayWebhook(event, razorpaySignature(raw));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).plan, "team");
});

test("Stripe team-monthly is a recurring subscription; the pilot stays one-time", async () => {
  const owner = await registerUser(server, "stripe-mode-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Stripe Modes");

  const beforeBodies = stripeCheckoutBodies.length;
  const pilot = await checkout(owner, workspace.id, "stripe", "sovereign-pilot");
  assert.equal(pilot.status, 200);
  const team = await checkout(owner, workspace.id, "stripe", "team-monthly");
  assert.equal(team.status, 200);

  const params = stripeCheckoutBodies.slice(beforeBodies).map((body) => new URLSearchParams(body));
  assert.equal(params.length, 2);
  assert.equal(params[0]?.get("mode"), "payment", "the pilot is a single payment");
  assert.equal(params[0]?.get("line_items[0][price_data][recurring][interval]"), null);
  assert.equal(params[1]?.get("mode"), "subscription", "team is a recurring subscription");
  assert.equal(params[1]?.get("line_items[0][price_data][recurring][interval]"), "month");
  assert.equal(params[1]?.get("line_items[0][price_data][unit_amount]"), "4900");
});

test("a pilot purchase expires after 14 days instead of becoming permanent", async () => {
  const owner = await registerUser(server, "pilot-term-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Pilot Term");
  const purchase = await checkout(owner, workspace.id, "stripe", "sovereign-pilot");
  const event = stripeCompleted(purchase.body.order.id, "cs_pilot_term", {
    eventId: "evt_pilot_term",
    subscription: "sub_pilot_term",
  });

  const result = await postStripeWebhook(event, stripeHeader(JSON.stringify(event), Math.floor(Date.now() / 1000)));
  assert.equal(result.status, 200);
  assert.equal(result.body.processed, true);

  const plan = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(plan.plan, "pilot");
  const days = daysFromNow(plan.expiresAt);
  assert.ok(days > 13.9 && days <= 14, `expected a 14-day pilot term, got ${days} days`);
  // A term in the future is still an entitlement.
  assert.equal(isPaidWorkspace(entitlementContext(), workspace.id, plan), true);
});

test("a one-time team payment gets a 30-day term, not permanent access", async () => {
  const owner = await registerUser(server, "team-term-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Team Term");
  const purchase = await checkout(owner, workspace.id, "razorpay", "team-monthly");
  const event = razorpayCaptured(purchase.body.order.id, "pay_one_time_team");

  const result = await postRazorpayWebhook(event, razorpaySignature(JSON.stringify(event)));
  assert.equal(result.body.processed, true);

  const plan = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(plan.plan, "team");
  const days = daysFromNow(plan.expiresAt);
  assert.ok(days > 29.9 && days <= 30, `expected a 30-day team term, got ${days} days`);

  // A Stripe team session that produced no subscription is a one-time payment
  // too (including any session created before team moved to subscription mode).
  const stripeOwner = await registerUser(server, "team-one-time-stripe@example.com");
  const stripeWorkspace = await createWorkspace(server, stripeOwner, "Team One Time");
  const stripePurchase = await checkout(stripeOwner, stripeWorkspace.id, "stripe", "team-monthly");
  const oneTime = {
    id: "evt_team_one_time_stripe",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_team_one_time",
        client_reference_id: stripePurchase.body.order.id,
        metadata: { orderId: stripePurchase.body.order.id },
        amount_total: 4900,
        currency: "usd",
        customer: "cus_team_one_time",
      },
    },
  };
  const oneTimeResult = await postStripeWebhook(
    oneTime,
    stripeHeader(JSON.stringify(oneTime), Math.floor(Date.now() / 1000)),
  );
  assert.equal(oneTimeResult.body.processed, true);

  const oneTimePlan = server.repo.ensureWorkspacePlan(stripeWorkspace.id, new Date().toISOString());
  assert.equal(oneTimePlan.plan, "team");
  const oneTimeDays = daysFromNow(oneTimePlan.expiresAt);
  assert.ok(oneTimeDays > 29.9 && oneTimeDays <= 30, `expected a 30-day team term, got ${oneTimeDays} days`);
  assert.equal(oneTimePlan.externalSubscriptionId, null);
});

test("a pre-fix paid row is migrated to a plan-appropriate grace term, not permanent access", () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-legacy-"));
  const dbPath = join(dir, "legacy.sqlite");
  const legacy = new DatabaseSync(dbPath);
  try {
    // Seed fast: one transaction with synchronous OFF. The default rollback
    // journal syncs every statement, which costs ~30s on this host and would
    // stall the shared test server's event loop.
    legacy.exec("PRAGMA journal_mode = WAL");
    legacy.exec("PRAGMA synchronous = OFF");
    // Exactly the pre-term schema: the 13 migrations that existed before
    // `expires_at`, with rows written the way the old code wrote them.
    legacy.exec("BEGIN");
    for (const migration of MIGRATIONS.slice(0, 13)) legacy.exec(migration);
    legacy.exec("PRAGMA user_version = 13");
    const old = new Date(Date.now() - 90 * DAY_MS).toISOString();
    const insert = legacy.prepare(
      `INSERT INTO workspace_plans
         (workspace_id, plan, status, provider, external_customer_id, external_subscription_id, updated_at)
       VALUES (?, ?, 'active', ?, NULL, ?, ?)`,
    );
    insert.run("ws_legacy_team", "team", "stripe", "sub_legacy", old);
    insert.run("ws_legacy_team_oneshot", "team", "stripe", null, old);
    insert.run("ws_legacy_pilot", "pilot", "stripe", null, old);
    insert.run("ws_legacy_pilot_sub", "pilot", "stripe", "sub_legacy_pilot", old);
    insert.run("ws_legacy_community", "community", null, null, old);
    legacy.exec("COMMIT");
  } finally {
    legacy.close();
  }

  let teamTerm: string | null = null;
  const repo = new Repository(dbPath);
  try {
    assert.equal(
      Number((repo.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version),
      MIGRATIONS.length,
      "the backfill is a normal migration",
    );

    const team = repo.workspacePlan("ws_legacy_team");
    assert.ok(team?.expiresAt, "a legacy paid row must not stay permanently entitled");
    const teamDays = daysFromNow(team.expiresAt);
    // R-55: a legacy row tied to a live subscription gets a full billing cycle
    // plus slack, so it cannot lapse before its next invoice.paid lands.
    assert.ok(
      teamDays > 36.9 && teamDays <= 37,
      `expected a 37-day subscription grace term, got ${teamDays} days`,
    );
    teamTerm = team.expiresAt;

    const oneShot = repo.workspacePlan("ws_legacy_team_oneshot");
    const oneShotDays = daysFromNow(oneShot?.expiresAt ?? null);
    assert.ok(
      oneShotDays > 29.9 && oneShotDays <= 30,
      `expected a 30-day one-time grace term, got ${oneShotDays} days`,
    );

    const pilot = repo.workspacePlan("ws_legacy_pilot");
    const pilotDays = daysFromNow(pilot?.expiresAt ?? null);
    assert.ok(pilotDays > 13.9 && pilotDays <= 14, `expected a 14-day pilot grace term, got ${pilotDays} days`);

    // The pilot term wins over the longer subscription term.
    const pilotSub = repo.workspacePlan("ws_legacy_pilot_sub");
    const pilotSubDays = daysFromNow(pilotSub?.expiresAt ?? null);
    assert.ok(
      pilotSubDays > 13.9 && pilotSubDays <= 14,
      `expected a 14-day pilot grace term even with a subscription, got ${pilotSubDays} days`,
    );

    assert.equal(repo.workspacePlan("ws_legacy_community")?.expiresAt, null, "community is never given a term");
    assert.equal(isPaidWorkspace(entitlementContext(repo), "ws_legacy_team", team), true);
  } finally {
    repo.close();
  }

  // Opening the same file again must not push the grace window forward.
  const reopened = new Repository(dbPath);
  try {
    assert.equal(reopened.workspacePlan("ws_legacy_team")?.expiresAt, teamTerm);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expired plan is downgraded on read and refused by entitlement checks", async () => {
  const owner = await registerUser(server, "expired-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Expired Plan");
  const past = new Date(Date.now() - 1_000).toISOString();

  server.repo.upgradeWorkspacePlan({
    workspaceId: workspace.id,
    plan: "team",
    provider: "stripe",
    externalSubscriptionId: "sub_expired",
    expiresAt: past,
    updatedAt: past,
  });

  const plan = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(plan.plan, "community", "a lapsed term is not a team plan");
  assert.equal(plan.status, "expired");
  assert.equal(plan.seats, 5);
  assert.equal(plan.expiresAt, null, "the downgrade clears the term so it happens once");

  const seats = seatSummary(server.repo, workspace.id, new Date().toISOString());
  assert.equal(seats.plan, "community");
  assert.equal(seats.limit, 5);

  assert.equal(isPaidWorkspace(entitlementContext(), workspace.id), false);
  // A row read before it lapsed is refused too, not trusted because status says active.
  assert.equal(
    isPaidWorkspace(entitlementContext(), workspace.id, {
      workspaceId: workspace.id,
      plan: "team",
      status: "active",
      provider: "stripe",
      externalCustomerId: null,
      externalSubscriptionId: "sub_expired",
      seats: 25,
      expiresAt: past,
      updatedAt: past,
    }),
    false,
  );

  const status = await api<StatusBody>(
    server.baseUrl,
    "GET",
    `/api/v1/billing/status?workspaceId=${encodeURIComponent(workspace.id)}`,
    { cookie: owner.cookie },
  );
  assert.equal(status.body.plan, "community");
  assert.equal(status.body.status, "expired");
  assert.equal(status.body.expiresAt, null);
});

test("a cancelled subscription downgrades the plan and the webhook replay changes nothing", async () => {
  const owner = await registerUser(server, "cancel-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Cancel Workspace");
  const purchase = await checkout(owner, workspace.id, "stripe", "team-monthly");

  const paid = stripeCompleted(purchase.body.order.id, "cs_team_cancel", {
    eventId: "evt_team_cancel_paid",
    amountMinor: 4900,
    subscription: "sub_team_cancel",
  });
  const paidResult = await postStripeWebhook(
    paid,
    stripeHeader(JSON.stringify(paid), Math.floor(Date.now() / 1000)),
  );
  assert.equal(paidResult.body.processed, true);

  const upgraded = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(upgraded.plan, "team");
  assert.ok(upgraded.expiresAt, "a subscription carries a bounded term, not permanent access");
  assert.ok(daysFromNow(upgraded.expiresAt) <= 34, "the term is one fallback interval, not permanent");
  assert.equal(upgraded.externalSubscriptionId, "sub_team_cancel");

  // An update that keeps the subscription alive must not downgrade anything.
  const stillActive = stripeSubscription(
    "evt_team_cancel_active",
    "customer.subscription.updated",
    "sub_team_cancel",
    "active",
  );
  const activeResult = await postStripeWebhook(
    stillActive,
    stripeHeader(JSON.stringify(stillActive), Math.floor(Date.now() / 1000)),
  );
  assert.equal(activeResult.status, 200);
  assert.equal(activeResult.body.processed, false);
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).plan, "team");

  const deleted = stripeSubscription(
    "evt_team_cancel_deleted",
    "customer.subscription.deleted",
    "sub_team_cancel",
    "canceled",
  );
  const raw = JSON.stringify(deleted);
  const signature = stripeHeader(raw, Math.floor(Date.now() / 1000));
  const first = await postStripeWebhook(deleted, signature);
  assert.equal(first.status, 200);
  assert.equal(first.body.duplicate, false);
  assert.equal(first.body.processed, true);

  const downgraded = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(downgraded.plan, "community");
  assert.equal(downgraded.status, "canceled");
  assert.equal(downgraded.seats, 5);
  assert.equal(isPaidWorkspace(entitlementContext(), workspace.id, downgraded), false);
  assert.equal(seatSummary(server.repo, workspace.id, new Date().toISOString()).limit, 5);

  const replay = await postStripeWebhook(deleted, signature);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal(replay.body.processed, false);
  assert.equal(
    server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).updatedAt,
    downgraded.updatedAt,
    "a replay must not touch the plan row",
  );
});

test("a late invoice cannot resurrect a cancelled or expired subscription", async () => {
  const owner = await registerUser(server, "resurrect-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Resurrect Workspace");
  const purchase = await checkout(owner, workspace.id, "stripe", "team-monthly");
  const orderId = purchase.body.order.id;

  const paid = stripeCompleted(orderId, "cs_resurrect", {
    eventId: "evt_resurrect_paid",
    amountMinor: 4900,
    subscription: "sub_resurrect",
  });
  const paidResult = await postStripeWebhook(paid, stripeHeader(JSON.stringify(paid), Math.floor(Date.now() / 1000)));
  assert.equal(paidResult.body.processed, true);

  const deleted = stripeSubscription("evt_resurrect_deleted", "customer.subscription.deleted", "sub_resurrect", "canceled");
  const deletedResult = await postStripeWebhook(
    deleted,
    stripeHeader(JSON.stringify(deleted), Math.floor(Date.now() / 1000)),
  );
  assert.equal(deletedResult.body.processed, true);
  const cancelled = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(cancelled.status, "canceled");
  assert.equal(cancelled.plan, "community");

  // A real renewal invoice, with the order metadata that would otherwise
  // resolve and with a period end in the future: the subscription is dead, so
  // it must be refused rather than reactivating the workspace.
  const invoice = stripeInvoicePaid(orderId, "sub_resurrect", Math.floor(Date.now() / 1000) + 30 * 86_400, {
    eventId: "evt_resurrect_invoice",
  });
  const invoiceResult = await postStripeWebhook(
    invoice,
    stripeHeader(JSON.stringify(invoice), Math.floor(Date.now() / 1000)),
  );
  assert.equal(invoiceResult.status, 200);
  assert.equal(invoiceResult.body.processed, false, "a cancelled subscription is not revived by a late invoice");

  const afterInvoice = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(afterInvoice.plan, "community");
  assert.equal(afterInvoice.status, "canceled");
  assert.equal(afterInvoice.expiresAt, null);
  assert.equal(isPaidWorkspace(entitlementContext(), workspace.id, afterInvoice), false);

  // The same guard covers a late checkout event for the dead subscription.
  const lateCheckout = stripeCompleted(orderId, "cs_resurrect_late", {
    eventId: "evt_resurrect_late_checkout",
    amountMinor: 4900,
    subscription: "sub_resurrect",
  });
  const lateResult = await postStripeWebhook(
    lateCheckout,
    stripeHeader(JSON.stringify(lateCheckout), Math.floor(Date.now() / 1000)),
  );
  assert.equal(lateResult.body.processed, false, "a late activation cannot undo a cancellation either");
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).plan, "community");

  // A lapsed (expired) subscription is refused on the same terms.
  const past = new Date(Date.now() - 1_000).toISOString();
  server.repo.upgradeWorkspacePlan({
    workspaceId: workspace.id,
    plan: "team",
    provider: "stripe",
    externalSubscriptionId: "sub_lapsed",
    expiresAt: past,
    updatedAt: past,
  });
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).status, "expired");

  const lapsedInvoice = stripeInvoicePaid(orderId, "sub_lapsed", Math.floor(Date.now() / 1000) + 30 * 86_400, {
    eventId: "evt_lapsed_invoice",
  });
  const lapsedResult = await postStripeWebhook(
    lapsedInvoice,
    stripeHeader(JSON.stringify(lapsedInvoice), Math.floor(Date.now() / 1000)),
  );
  assert.equal(lapsedResult.body.processed, false, "an expired subscription is not revived by a late invoice");
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).plan, "community");
});

test("a renewal invoice resolves the order from subscription metadata and extends the term", async () => {
  const owner = await registerUser(server, "renewal-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Renewal Workspace");
  const beforeBodies = stripeCheckoutBodies.length;
  const purchase = await checkout(owner, workspace.id, "stripe", "team-monthly");
  const orderId = purchase.body.order.id;

  // The subscription must carry the order id, otherwise the renewal invoice
  // inherits no metadata and can never be resolved back to a workspace.
  const params = new URLSearchParams(stripeCheckoutBodies[beforeBodies] ?? "");
  assert.equal(params.get("subscription_data[metadata][orderId]"), orderId);
  assert.equal(params.get("subscription_data[metadata][workspaceId]"), workspace.id);
  assert.equal(params.get("subscription_data[metadata][item]"), "team-monthly");

  const activated = stripeCompleted(orderId, "cs_test_fixture", {
    eventId: "evt_team_renew_activated",
    amountMinor: 4900,
    subscription: "sub_team_renew",
  });
  const activatedResult = await postStripeWebhook(
    activated,
    stripeHeader(JSON.stringify(activated), Math.floor(Date.now() / 1000)),
  );
  assert.equal(activatedResult.body.processed, true);

  const initial = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(initial.plan, "team");
  const fallbackDays = daysFromNow(initial.expiresAt);
  assert.ok(fallbackDays > 33.9 && fallbackDays <= 34, `expected the 34-day fallback term, got ${fallbackDays}`);

  const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86_400;
  const invoice = stripeInvoicePaid(orderId, "sub_team_renew", periodEnd, { eventId: "evt_team_renew_invoice" });
  const renewal = await postStripeWebhook(
    invoice,
    stripeHeader(JSON.stringify(invoice), Math.floor(Date.now() / 1000)),
  );
  assert.equal(renewal.status, 200);
  assert.equal(renewal.body.processed, true, "a real renewal invoice must not be dead code");

  const renewed = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(renewed.plan, "team");
  assert.equal(renewed.externalSubscriptionId, "sub_team_renew");
  const renewedDays = daysFromNow(renewed.expiresAt);
  assert.ok(renewedDays > 32.9 && renewedDays <= 33, `expected the period end plus grace, got ${renewedDays}`);
  // The renewal must not rewrite the order's external id with an invoice id.
  assert.equal(server.repo.billingOrderById(orderId)?.externalId, "cs_test_fixture");
  assert.equal(server.repo.billingOrderById(orderId)?.status, "paid");
});

test("a subscription term is refreshed by current_period_end and fails closed without it", async () => {
  const owner = await registerUser(server, "term-refresh-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Term Refresh");
  const purchase = await checkout(owner, workspace.id, "stripe", "team-monthly");
  const orderId = purchase.body.order.id;

  const activated = stripeCompleted(orderId, "cs_term_refresh", {
    eventId: "evt_term_refresh_activated",
    amountMinor: 4900,
    subscription: "sub_term_refresh",
  });
  await postStripeWebhook(activated, stripeHeader(JSON.stringify(activated), Math.floor(Date.now() / 1000)));

  const initial = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.ok(initial.expiresAt, "activation always stores a term, so a missed cancellation still lapses");
  assert.ok(daysFromNow(initial.expiresAt) <= 34);

  const periodEnd = Math.floor(Date.now() / 1000) + 20 * 86_400;
  const updated = stripeSubscriptionTerm("evt_term_refresh_updated", "sub_term_refresh", periodEnd);
  const updateResult = await postStripeWebhook(
    updated,
    stripeHeader(JSON.stringify(updated), Math.floor(Date.now() / 1000)),
  );
  assert.equal(updateResult.body.processed, true);

  const refreshed = server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString());
  assert.equal(refreshed.plan, "team");
  const refreshedDays = daysFromNow(refreshed.expiresAt);
  assert.ok(
    refreshedDays > 22.9 && refreshedDays <= 23,
    `expected the new period end plus grace, got ${refreshedDays}`,
  );

  // An update with no period end changes nothing, and an unknown subscription
  // cannot invent a plan.
  const noPeriod = stripeSubscription("evt_term_refresh_no_period", "customer.subscription.updated", "sub_term_refresh", "active");
  const noPeriodResult = await postStripeWebhook(
    noPeriod,
    stripeHeader(JSON.stringify(noPeriod), Math.floor(Date.now() / 1000)),
  );
  assert.equal(noPeriodResult.body.processed, false);
  assert.equal(server.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).updatedAt, refreshed.updatedAt);

  const unknown = stripeSubscriptionTerm("evt_term_refresh_unknown", "sub_never_seen", periodEnd);
  const unknownResult = await postStripeWebhook(
    unknown,
    stripeHeader(JSON.stringify(unknown), Math.floor(Date.now() / 1000)),
  );
  assert.equal(unknownResult.body.processed, false);
});

test("viewers and anonymous callers cannot create a checkout", async () => {
  const owner = await registerUser(server, "rbac-owner@example.com");
  const viewer = await registerUser(server, "rbac-viewer@example.com");
  const workspace = await createWorkspace(server, owner, "RBAC Billing");
  await addMemberOrFail(server, owner, workspace.id, "rbac-viewer@example.com", "viewer");

  const asViewer = await checkout(viewer, workspace.id, "stripe", "sovereign-pilot");
  assert.equal(asViewer.status, 403);

  const anonymous = await api(server.baseUrl, "POST", "/api/v1/billing/checkout", {
    body: { workspaceId: workspace.id, provider: "stripe", item: "sovereign-pilot" },
  });
  assert.equal(anonymous.status, 401);
  assert.equal(server.repo.listBillingOrders(workspace.id).length, 0);
});

test("status returns plan, provider availability and the workspace order list", async () => {
  const owner = await registerUser(server, "status-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Status Workspace");

  const initial = await api<StatusBody>(
    server.baseUrl,
    "GET",
    `/api/v1/billing/status?workspaceId=${encodeURIComponent(workspace.id)}`,
    { cookie: owner.cookie },
  );
  assert.equal(initial.status, 200);
  assert.equal(initial.body.workspaceId, workspace.id);
  assert.equal(initial.body.plan, "community");
  assert.equal(initial.body.status, "active");
  assert.deepEqual(initial.body.providers, { stripe: true, razorpay: true });
  assert.equal(initial.body.orders.length, 0);

  const purchase = await checkout(owner, workspace.id, "stripe", "team-monthly");
  const after = await api<StatusBody>(
    server.baseUrl,
    "GET",
    `/api/v1/billing/status?workspaceId=${encodeURIComponent(workspace.id)}`,
    { cookie: owner.cookie },
  );
  assert.equal(after.status, 200);
  assert.equal(after.body.orders.length, 1);
  assert.equal(after.body.orders[0]?.id, purchase.body.order.id);
  assert.equal(after.body.orders[0]?.kind, "team-monthly");

  const missingWorkspace = await api(server.baseUrl, "GET", "/api/v1/billing/status", { cookie: owner.cookie });
  assert.equal(missingWorkspace.status, 400);
});

test("unconfigured providers return a clean 503 without calling out", async () => {
  const bare = await startTestServer();
  try {
    const owner = await registerUser(bare, "bare-owner@example.com");
    const workspace = await createWorkspace(bare, owner, "Bare Deployment");

    const result = await api(bare.baseUrl, "POST", "/api/v1/billing/checkout", {
      body: { workspaceId: workspace.id, provider: "stripe", item: "sovereign-pilot" },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(result.status, 503);
    assert.equal(errorCode(result.body), "provider_unconfigured");
    assert.equal(bare.repo.listBillingOrders(workspace.id).length, 0);

    const webhook = await api(bare.baseUrl, "POST", "/api/v1/billing/webhooks/stripe", {
      body: {},
      headers: { "stripe-signature": `t=1,v1=${"0".repeat(64)}` },
    });
    assert.equal(webhook.status, 503);
    assert.equal(errorCode(webhook.body), "provider_unconfigured");
  } finally {
    await bare.close();
  }
});

test("the HMAC helpers themselves fail closed on malformed input", () => {
  const now = Math.floor(Date.now() / 1000);
  const raw = '{"id":"evt_probe"}';
  const validStripe = stripeHeader(raw, now);
  assert.equal(verifyStripeSignature(raw, validStripe, STRIPE_WEBHOOK_SECRET, now), true);
  assert.throws(() => verifyStripeSignature(raw, "v1=not-a-digest", STRIPE_WEBHOOK_SECRET, now), SignatureError);
  assert.throws(() => verifyStripeSignature(raw, validStripe, STRIPE_WEBHOOK_SECRET, now - 600), SignatureError);

  assert.equal(verifyRazorpaySignature(raw, razorpaySignature(raw), RAZORPAY_WEBHOOK_SECRET), true);
  assert.throws(() => verifyRazorpaySignature(raw, "deadbeef", RAZORPAY_WEBHOOK_SECRET), SignatureError);
});
