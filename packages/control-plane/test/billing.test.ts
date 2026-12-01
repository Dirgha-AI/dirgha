/**
 * Billing slice tests. Everything is local: provider HTTP calls are stubbed,
 * signatures are HMAC fixtures generated here, and no live charge is ever made.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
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

function stripeCompleted(orderId: string, sessionId: string) {
  return {
    id: "evt_test_completed",
    type: "checkout.session.completed",
    data: {
      object: {
        id: sessionId,
        client_reference_id: orderId,
        metadata: { orderId },
        amount_total: 14900,
        currency: "usd",
        customer: "cus_fixture",
        subscription: "sub_fixture",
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
