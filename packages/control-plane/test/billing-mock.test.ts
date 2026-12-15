/**
 * Network-free billing proof: mock checkout -> signed webhook -> entitlement ->
 * status -> cancellation -> terminal state. The fetch guard fails any attempt
 * to leave the local test servers; real Stripe is stubbed only in the explicit
 * production-selection guard test.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { loadConfig, billingMockEnabled, type AppConfig } from "../src/config.ts";
import { hasPaidAccess } from "../src/billing/entitlements.ts";
import { MockBillingProvider } from "../src/billing/mock-provider.ts";
import { SignatureError } from "../src/billing/verify.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  createWorkspace,
  registerUser,
  type AuthSession,
  type WorkspaceDto,
} from "./auth-helpers.ts";

const DAY_MS = 86_400_000;
const MOCK_SECRET = "mock_webhook_local_fixture_not_real";
const MOCK_PUBLIC_URL = "https://mock.dirgha.test";
const originalFetch = globalThis.fetch;
const externalFetchCalls: string[] = [];
let stripeCalls = 0;

let mockServer: TestServer;
let bareServer: TestServer;
let productionServer: TestServer;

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
}

interface EntitlementDto {
  provider: string;
  subscriptionId: string | null;
  providerStatus: string;
  currentEnd: string | null;
  accessEndsAt: string | null;
  hasPaidAccess: boolean;
}

interface StatusBody {
  workspaceId: string;
  plan: string;
  status: string;
  expiresAt: string | null;
  provider: string | null;
  providers: { stripe: boolean; razorpay: boolean; mock?: boolean };
  subscriptions: boolean;
  entitlement: EntitlementDto | null;
  hasPaidAccess: boolean;
  orders: OrderDto[];
}

interface SubscriptionBody {
  workspaceId: string;
  plan: string;
  subscriptionId: string;
  status: string;
  checkoutUrl: string;
}

interface CancelBody {
  workspaceId: string;
  subscriptionId: string;
  status: string;
  endsAt: string | null;
  alreadyCancelled: boolean;
}

interface WebhookBody {
  received: boolean;
  duplicate: boolean;
  processed: boolean;
}

function mockBillingConfig(): AppConfig["billing"] {
  return {
    stripeSecretKey: null,
    stripeWebhookSecret: null,
    razorpayKeyId: null,
    razorpayKeySecret: null,
    razorpayWebhookSecret: null,
    publicUrl: "https://dirgha.ai",
    mock: { enabled: true, webhookSecret: MOCK_SECRET, publicUrl: MOCK_PUBLIC_URL },
  };
}

before(async () => {
  mockServer = await startTestServer({ billing: mockBillingConfig() });
  bareServer = await startTestServer();
  productionServer = await startTestServer({
    billing: {
      ...mockBillingConfig(),
      stripeSecretKey: "sk_test_local_fixture_not_real",
      stripeWebhookSecret: "whsec_local_fixture_not_real",
    },
  });

  const localOrigins = [mockServer.baseUrl, bareServer.baseUrl, productionServer.baseUrl];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (localOrigins.some((origin) => url.startsWith(origin))) return originalFetch(input, init);
    if (url === "https://api.stripe.com/v1/checkout/sessions") {
      stripeCalls += 1;
      return new Response(JSON.stringify({ id: "cs_test_fixture", url: "https://checkout.stripe.com/c/pay/fixture" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    externalFetchCalls.push(url);
    throw new Error(`Unexpected network call in mock billing test: ${url}`);
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = originalFetch;
  await Promise.all([mockServer.close(), bareServer.close(), productionServer.close()]);
});

function errorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function signature(raw: string): string {
  return createHmac("sha256", MOCK_SECRET).update(raw).digest("hex");
}

function checkout(session: AuthSession, workspaceId: string, provider: string | undefined, item: string) {
  return api<CheckoutBody>(mockServer.baseUrl, "POST", "/api/v1/billing/checkout", {
    body: { workspaceId, provider, item },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

function postWebhook(event: unknown, signed = true) {
  const raw = JSON.stringify(event);
  return api<WebhookBody>(mockServer.baseUrl, "POST", "/api/v1/billing/webhooks/mock", {
    body: event,
    headers: { "x-mock-signature": signed ? signature(raw) : "0".repeat(64) },
  });
}

function status(session: AuthSession, workspaceId: string) {
  return api<StatusBody>(
    mockServer.baseUrl,
    "GET",
    `/api/v1/billing/status?workspaceId=${encodeURIComponent(workspaceId)}`,
    { cookie: session.cookie },
  );
}

function cancel(session: AuthSession, workspaceId: string) {
  return api<CancelBody>(mockServer.baseUrl, "POST", "/api/v1/billing/cancel", {
    body: { workspaceId },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

function startSubscription(session: AuthSession, workspaceId: string) {
  return api<SubscriptionBody>(mockServer.baseUrl, "POST", "/api/v1/billing/subscription", {
    body: { workspaceId },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

function completedCheckout(order: OrderDto, workspaceId: string, eventId = `evt_mock_${order.id}_paid`) {
  const subscription = order.kind === "team-monthly" ? `mock_sub_${order.id}` : undefined;
  return {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: order.externalId,
        client_reference_id: order.id,
        metadata: { orderId: order.id, workspaceId, item: order.kind },
        amount_total: order.amountMinor,
        currency: order.currency.toLowerCase(),
        customer: `mock_cus_${workspaceId}`,
        ...(subscription
          ? {
              subscription,
              current_period_end: Math.floor((Date.now() + 30 * DAY_MS) / 1000),
            }
          : {}),
      },
    },
  };
}

async function newWorkspace(tag: string): Promise<{ owner: AuthSession; workspace: WorkspaceDto }> {
  const owner = await registerUser(mockServer, `${tag}@example.com`);
  const workspace = await createWorkspace(mockServer, owner, tag);
  return { owner, workspace };
}

function daysFromNow(iso: string | null): number {
  assert.ok(iso, "expected an explicit bounded term");
  return (Date.parse(iso) - Date.now()) / DAY_MS;
}

test("mock config is explicit, complete, and disabled by default", async () => {
  const unset = loadConfig({} as NodeJS.ProcessEnv);
  assert.equal(billingMockEnabled(unset), false);

  const incomplete = loadConfig({ DIRGHA_BILLING_MOCK: "1" } as NodeJS.ProcessEnv);
  assert.equal(incomplete.billing.mock?.enabled, true);
  assert.equal(billingMockEnabled(incomplete), false);

  const configured = loadConfig({
    DIRGHA_BILLING_MOCK: "1",
    DIRGHA_BILLING_MOCK_WEBHOOK_SECRET: MOCK_SECRET,
    DIRGHA_BILLING_MOCK_PUBLIC_URL: `${MOCK_PUBLIC_URL}/`,
  } as NodeJS.ProcessEnv);
  assert.equal(billingMockEnabled(configured), true);
  assert.deepEqual(configured.billing.mock, {
    enabled: true,
    webhookSecret: MOCK_SECRET,
    publicUrl: MOCK_PUBLIC_URL,
  });
});

test("missing mock configuration returns 503 before any order or webhook write", async () => {
  const owner = await registerUser(bareServer, "mock-bare@example.com");
  const workspace = await createWorkspace(bareServer, owner, "Mock Bare");

  const purchase = await api(bareServer.baseUrl, "POST", "/api/v1/billing/checkout", {
    body: { workspaceId: workspace.id, provider: "mock", item: "team-monthly" },
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });
  assert.equal(purchase.status, 503);
  assert.equal(errorCode(purchase.body), "provider_unconfigured");
  assert.equal(bareServer.repo.listBillingOrders(workspace.id).length, 0);

  const webhook = await api(bareServer.baseUrl, "POST", "/api/v1/billing/webhooks/mock", {
    body: { id: "evt_mock_missing", type: "checkout.session.completed", data: { object: {} } },
    headers: { "x-mock-signature": "0".repeat(64) },
  });
  assert.equal(webhook.status, 503);
  assert.equal(errorCode(webhook.body), "provider_unconfigured");
  assert.equal(bareServer.repo.webhookEvent("mock", "evt_mock_missing"), undefined);
});

test("mock checkout -> signed webhook -> paid entitlement -> status -> cancel -> terminal", async () => {
  const { owner, workspace } = await newWorkspace("mock-e2e");
  const externalBefore = externalFetchCalls.length;
  const stripeBefore = stripeCalls;

  // The request says Razorpay, but explicit server config selects mock. A client
  // field therefore cannot override the deployment's provider selection.
  const purchase = await checkout(owner, workspace.id, "razorpay", "team-monthly");
  assert.equal(purchase.status, 200);
  assert.equal(purchase.body.order.provider, "mock");
  assert.equal(purchase.body.order.status, "pending");
  assert.equal(purchase.body.order.amountMinor, 4900);
  assert.equal(purchase.body.order.currency, "USD");
  assert.equal(purchase.body.order.externalId, `mock_cs_${purchase.body.order.id}`);
  assert.equal(
    purchase.body.checkoutUrl,
    `${MOCK_PUBLIC_URL}/billing/mock/checkout?session_id=mock_cs_${purchase.body.order.id}`,
  );

  const event = completedCheckout(purchase.body.order, workspace.id);
  const forged = await postWebhook(event, false);
  assert.equal(forged.status, 400);
  assert.equal(errorCode(forged.body), "invalid_signature");
  assert.equal(mockServer.repo.billingOrderById(purchase.body.order.id)?.status, "pending");
  assert.equal(mockServer.repo.ensureWorkspacePlan(workspace.id, new Date().toISOString()).plan, "community");

  const paid = await postWebhook(event);
  assert.equal(paid.status, 200);
  assert.deepEqual(paid.body, { received: true, duplicate: false, processed: true });
  assert.equal(mockServer.repo.billingOrderById(purchase.body.order.id)?.status, "paid");

  const paidStatus = await status(owner, workspace.id);
  assert.equal(paidStatus.status, 200);
  assert.equal(paidStatus.body.plan, "team");
  assert.equal(paidStatus.body.provider, "mock");
  assert.equal(paidStatus.body.providers.mock, true);
  assert.equal(paidStatus.body.subscriptions, true);
  assert.equal(paidStatus.body.hasPaidAccess, true);
  assert.equal(paidStatus.body.entitlement?.providerStatus, "active");
  assert.equal(paidStatus.body.entitlement?.subscriptionId, `mock_sub_${purchase.body.order.id}`);
  assert.ok(daysFromNow(paidStatus.body.expiresAt) > 32.9, "the paid term is one month plus bounded grace");
  assert.ok(daysFromNow(paidStatus.body.expiresAt) <= 33);

  const entitlementBeforeReplay = mockServer.repo.workspaceEntitlement(workspace.id);
  const orderBeforeReplay = mockServer.repo.billingOrderById(purchase.body.order.id);
  const replay = await postWebhook(event);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { received: true, duplicate: true, processed: false });
  assert.equal(
    mockServer.repo.workspaceEntitlement(workspace.id)?.updatedAt,
    entitlementBeforeReplay?.updatedAt,
    "a replay must not touch the entitlement",
  );
  assert.equal(mockServer.repo.billingOrderById(purchase.body.order.id)?.updatedAt, orderBeforeReplay?.updatedAt);

  const cancelled = await cancel(owner, workspace.id);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, "cancelled");
  assert.equal(cancelled.body.alreadyCancelled, false);
  assert.equal(cancelled.body.endsAt, entitlementBeforeReplay?.currentEnd);

  const terminal = mockServer.repo.workspaceEntitlement(workspace.id);
  assert.equal(terminal?.providerStatus, "cancelled");
  assert.ok(terminal?.currentEnd);
  assert.equal(hasPaidAccess(terminal, Date.parse(terminal.currentEnd as string) + 1), false);

  // A distinct late activation cannot revive the cancelled mock subscription.
  const late = {
    id: "evt_mock_late_activation",
    type: "customer.subscription.updated",
    data: {
      object: {
        id: `mock_sub_${purchase.body.order.id}`,
        status: "active",
        current_period_end: Math.floor((Date.now() + 90 * DAY_MS) / 1000),
      },
    },
  };
  const lateResult = await postWebhook(late);
  assert.equal(lateResult.status, 200);
  assert.equal(lateResult.body.processed, false);
  assert.equal(mockServer.repo.workspaceEntitlement(workspace.id)?.providerStatus, "cancelled");
  assert.equal(mockServer.repo.workspaceEntitlement(workspace.id)?.currentEnd, terminal?.currentEnd);

  const again = await cancel(owner, workspace.id);
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyCancelled, true);
  assert.equal(externalFetchCalls.length, externalBefore, "mock checkout/webhook/cancel made no external fetch");
  assert.equal(stripeCalls, stripeBefore, "mock mode never fell through to a real provider");
});

test("mock subscription lookup/cancellation is deterministic, signed, bounded, and network-free", async () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const provider = new MockBillingProvider(
    { enabled: true, webhookSecret: MOCK_SECRET, publicUrl: MOCK_PUBLIC_URL },
    () => now,
  );
  const externalBefore = externalFetchCalls.length;
  const input = {
    orderId: "order_fixed",
    workspaceId: "ws_fixed",
    item: "team-monthly" as const,
    amountMinor: 4900,
    currency: "USD" as const,
    customerEmail: "mock@example.com",
  };
  const first = await provider.createCheckout(input);
  const second = await provider.createCheckout(input);
  assert.equal(first.externalId, second.externalId);
  assert.equal(first.externalId, "mock_cs_order_fixed");
  assert.equal(first.payload.subscription, "mock_sub_order_fixed");

  const one = await provider.createSubscription({ workspaceId: "ws_sequence", planId: null });
  const two = await provider.createSubscription({ workspaceId: "ws_sequence", planId: null });
  assert.equal(one.id, "mock_sub_ws_sequence_1");
  assert.equal(two.id, "mock_sub_ws_sequence_2");
  const lookup = await provider.getSubscription("mock_sub_ws_sequence_1");
  assert.equal(lookup.current_end, Math.floor((now.getTime() + 30 * DAY_MS) / 1000));

  const activation = {
    id: "evt_mock_unit_activation",
    type: "customer.subscription.updated",
    data: {
      object: {
        id: "mock_sub_ws_sequence_1",
        status: "active",
        current_period_end: lookup.current_end,
      },
    },
  };
  const raw = JSON.stringify(activation);
  provider.verifyWebhook(raw, signature(raw));
  assert.throws(() => provider.verifyWebhook(raw, "0".repeat(64)), SignatureError);
  provider.parseWebhook(raw);
  assert.equal((await provider.getSubscription("mock_sub_ws_sequence_1")).status, "active");

  const cancelled = await provider.cancelSubscription("mock_sub_ws_sequence_1");
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await provider.getSubscription("mock_sub_ws_sequence_1")).status, "cancelled");
  assert.equal(externalFetchCalls.length, externalBefore, "MockBillingProvider methods made no external fetch");
});

test("mock subscription route writes no paid access until a signed bounded activation", async () => {
  const { owner, workspace } = await newWorkspace("mock-subscription");
  const created = await startSubscription(owner, workspace.id);
  assert.equal(created.status, 200);
  assert.equal(created.body.subscriptionId, `mock_sub_${workspace.id}_1`);
  assert.equal(created.body.status, "created");
  assert.equal(created.body.checkoutUrl, `${MOCK_PUBLIC_URL}/billing/mock/subscription?subscription_id=mock_sub_${workspace.id}_1`);
  assert.equal(mockServer.repo.workspaceEntitlement(workspace.id)?.currentEnd, null);
  assert.equal(hasPaidAccess(mockServer.repo.workspaceEntitlement(workspace.id), Date.now()), false);

  const periodEnd = Math.floor((Date.now() + 30 * DAY_MS) / 1000);
  const activated = {
    id: "evt_mock_subscription_activated",
    type: "customer.subscription.updated",
    data: { object: { id: created.body.subscriptionId, status: "active", current_period_end: periodEnd } },
  };
  const result = await postWebhook(activated);
  assert.equal(result.status, 200);
  assert.equal(result.body.processed, true);

  const current = await status(owner, workspace.id);
  assert.equal(current.body.plan, "team");
  assert.equal(current.body.provider, "mock");
  assert.equal(current.body.entitlement?.providerStatus, "active");
  assert.equal(current.body.entitlement?.currentEnd, new Date(periodEnd * 1000).toISOString());
  assert.equal(current.body.hasPaidAccess, true);

  const cancelled = await cancel(owner, workspace.id);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, "cancelled");
  assert.equal(cancelled.body.endsAt, new Date(periodEnd * 1000).toISOString());
});

test("a mock one-time pilot still receives a bounded 14-day term", async () => {
  const { owner, workspace } = await newWorkspace("mock-pilot");
  const purchase = await checkout(owner, workspace.id, undefined, "sovereign-pilot");
  assert.equal(purchase.status, 200);
  assert.equal(purchase.body.order.provider, "mock");

  const event = completedCheckout(purchase.body.order, workspace.id);
  const paid = await postWebhook(event);
  assert.equal(paid.body.processed, true);

  const current = await status(owner, workspace.id);
  assert.equal(current.body.plan, "pilot");
  assert.equal(current.body.provider, "mock");
  assert.ok(daysFromNow(current.body.expiresAt) > 13.9);
  assert.ok(daysFromNow(current.body.expiresAt) <= 14);
  assert.equal(current.body.entitlement, null);
});

test("a signed mock event cannot mint a permanent or uncapped paid term", async () => {
  const { owner, workspace } = await newWorkspace("mock-term-cap");
  const purchase = await checkout(owner, workspace.id, "mock", "team-monthly");
  assert.equal(purchase.status, 200);
  const event = completedCheckout(purchase.body.order, workspace.id, "evt_mock_uncapped");
  event.data.object.current_period_end = Math.floor((Date.now() + 3_650 * DAY_MS) / 1000);

  const paid = await postWebhook(event);
  assert.equal(paid.status, 200);
  assert.equal(paid.body.processed, true);
  const current = await status(owner, workspace.id);
  assert.equal(current.body.plan, "team");
  assert.ok(daysFromNow(current.body.expiresAt) > 33.9, "mock falls back to one bounded monthly interval");
  assert.ok(daysFromNow(current.body.expiresAt) <= 34, "mock never accepts an uncapped provider term");
});

test("a request cannot select mock when a real production rail is configured", async () => {
  const owner = await registerUser(productionServer, "mock-production@example.com");
  const workspace = await createWorkspace(productionServer, owner, "Mock Production Guard");
  const stripeBefore = stripeCalls;

  const attemptedMock = await api(productionServer.baseUrl, "POST", "/api/v1/billing/checkout", {
    body: { workspaceId: workspace.id, provider: "mock", item: "team-monthly" },
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });
  assert.equal(attemptedMock.status, 503);
  assert.equal(errorCode(attemptedMock.body), "provider_unconfigured");
  assert.equal(stripeCalls, stripeBefore);
  assert.equal(productionServer.repo.listBillingOrders(workspace.id).length, 0);

  const real = await api<CheckoutBody>(productionServer.baseUrl, "POST", "/api/v1/billing/checkout", {
    body: { workspaceId: workspace.id, provider: "stripe", item: "sovereign-pilot" },
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });
  assert.equal(real.status, 200);
  assert.equal(real.body.order.provider, "stripe");
  assert.equal(stripeCalls, stripeBefore + 1);

  const current = await api<StatusBody>(
    productionServer.baseUrl,
    "GET",
    `/api/v1/billing/status?workspaceId=${encodeURIComponent(workspace.id)}`,
    { cookie: owner.cookie },
  );
  assert.deepEqual(current.body.providers, { stripe: true, razorpay: false });
});
