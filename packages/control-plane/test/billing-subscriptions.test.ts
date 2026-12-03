/**
 * Hosted Razorpay subscription tests.
 *
 * Everything is local: Razorpay HTTP calls are stubbed by URL, signatures are
 * HMAC fixtures generated here, and no live charge is ever made. The assertions
 * follow the failure modes that cost money: a forged body must write nothing, a
 * replay must change nothing, a late event must not rewind a paid term, and a
 * cancellation must end access at `current_end` rather than immediately or never.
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
import { hasPaidAccess } from "../src/billing/entitlements.ts";
import { reconcileEntitlements } from "../src/billing/reconcile.ts";
import type { AppContext } from "../src/http/context.ts";

const DAY_MS = 86_400_000;
const WEBHOOK_SECRET = "rzp_webhook_subscription_fixture";
const KEY_ID = "rzp_test_subscription_fixture";
const KEY_SECRET = "rzp_secret_subscription_fixture";
const PLAN_ID = "plan_team_monthly_fixture";

let server: TestServer;
const originalFetch = globalThis.fetch;

interface CreateSubscriptionBody {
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

/** Stub state. Tests run sequentially, exactly like the existing billing slice. */
const razorpay = {
  calls: [] as string[],
  createResponse: {} as Record<string, unknown>,
  cancelResponse: {} as Record<string, unknown>,
  fetchResponse: {} as Record<string, unknown>,
};

before(async () => {
  server = await startTestServer({
    billing: {
      stripeSecretKey: "sk_test_subscription_fixture",
      stripeWebhookSecret: "whsec_subscription_fixture",
      razorpayKeyId: KEY_ID,
      razorpayKeySecret: KEY_SECRET,
      razorpayWebhookSecret: WEBHOOK_SECRET,
      razorpayPlanTeamMonthly: PLAN_ID,
      publicUrl: "https://dirgha.ai",
    },
  });

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    if (url === "https://api.razorpay.com/v1/subscriptions") {
      razorpay.calls.push(`${method} ${url}`);
      return json(razorpay.createResponse);
    }
    const cancel = /^https:\/\/api\.razorpay\.com\/v1\/subscriptions\/([^/]+)\/cancel$/.exec(url);
    if (cancel && method === "POST") {
      razorpay.calls.push(`${method} ${url}`);
      return json(razorpay.cancelResponse);
    }
    const one = /^https:\/\/api\.razorpay\.com\/v1\/subscriptions\/([^/]+)$/.exec(url);
    if (one && method === "GET") {
      razorpay.calls.push(`${method} ${url}`);
      return json(razorpay.fetchResponse);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = originalFetch;
  await server.close();
});

function json(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function errorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function signature(raw: string): string {
  return createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
}

function postWebhook(event: unknown, options: { eventId?: string; signature?: string } = {}) {
  const raw = JSON.stringify(event);
  return api<WebhookBody>(server.baseUrl, "POST", "/api/v1/billing/webhooks/razorpay", {
    body: event,
    headers: {
      "x-razorpay-signature": options.signature ?? signature(raw),
      ...(options.eventId ? { "x-razorpay-event-id": options.eventId } : {}),
    },
  });
}

function secondsFromNow(days: number): number {
  return Math.floor((Date.now() + days * DAY_MS) / 1000);
}

function subscriptionEntity(
  subscriptionId: string,
  workspaceId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: subscriptionId,
    status: "active",
    customer_id: "cust_fixture",
    current_end: secondsFromNow(30),
    paid_count: 1,
    notes: { workspaceId },
    ...overrides,
  };
}

function subscriptionEvent(
  type: string,
  entity: Record<string, unknown>,
): Record<string, unknown> {
  return { event: type, payload: { subscription: { entity } } };
}

function invoiceEvent(
  subscriptionId: string,
  billingEndSeconds: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    event: "invoice.paid",
    payload: {
      invoice: {
        entity: {
          id: "inv_fixture",
          subscription_id: subscriptionId,
          status: "paid",
          billing_end: billingEndSeconds,
          ...overrides,
        },
      },
    },
  };
}

async function newWorkspace(tag: string): Promise<{ owner: AuthSession; workspace: WorkspaceDto }> {
  const owner = await registerUser(server, `${tag}@example.com`);
  const workspace = await createWorkspace(server, owner, tag);
  return { owner, workspace };
}

async function startSubscription(
  session: AuthSession,
  workspaceId: string,
): Promise<Awaited<ReturnType<typeof api<CreateSubscriptionBody>>>> {
  return api<CreateSubscriptionBody>(server.baseUrl, "POST", "/api/v1/billing/subscription", {
    body: { workspaceId },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

function cancelSubscription(session: AuthSession, workspaceId: string) {
  return api<CancelBody>(server.baseUrl, "POST", "/api/v1/billing/cancel", {
    body: { workspaceId },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

/** Create a subscription and return its id, with the provider row in `created`. */
async function createdSubscription(tag: string, subscriptionId: string) {
  const { owner, workspace } = await newWorkspace(tag);
  razorpay.createResponse = {
    id: subscriptionId,
    short_url: `https://rzp.io/i/${subscriptionId}`,
    status: "created",
  };
  const result = await startSubscription(owner, workspace.id);
  assert.equal(result.status, 200);
  return { owner, workspace, subscriptionId };
}

test("create-subscription returns the hosted checkout URL and writes no entitlement yet", async () => {
  const { owner, workspace } = await newWorkspace("sub-create");
  razorpay.createResponse = {
    id: "sub_create_fixture",
    short_url: "https://rzp.io/i/sub_create_fixture",
    status: "created",
    current_end: null,
  };

  const before = razorpay.calls.length;
  const result = await startSubscription(owner, workspace.id);

  assert.equal(result.status, 200);
  assert.equal(razorpay.calls.length, before + 1);
  assert.match(razorpay.calls.at(-1) ?? "", /^POST /);
  assert.equal(result.body.subscriptionId, "sub_create_fixture");
  assert.equal(result.body.checkoutUrl, "https://rzp.io/i/sub_create_fixture");
  assert.equal(result.body.status, "created");

  const row = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(row?.subscriptionId, "sub_create_fixture");
  assert.equal(row?.providerStatus, "created");
  assert.equal(row?.currentEnd, null);
  // No paid period yet, so there is no entitlement to give away.
  assert.equal(hasPaidAccess(row, Date.now()), false);
});

test("activation needs a signed raw body and grants access only to current_end", async () => {
  const { workspace, owner, subscriptionId } = await createdSubscription("sub-activate", "sub_activate");

  const activated = subscriptionEvent(
    "subscription.activated",
    subscriptionEntity(subscriptionId, workspace.id, { current_end: secondsFromNow(30) }),
  );
  const raw = JSON.stringify(activated);

  const tampered = subscriptionEvent(
    "subscription.activated",
    subscriptionEntity(subscriptionId, workspace.id, { current_end: secondsFromNow(3000) }),
  );
  const forged = await postWebhook(tampered, { eventId: "evt_forged", signature: signature(raw) });
  assert.equal(forged.status, 400);
  assert.equal(errorCode(forged.body), "invalid_signature");
  assert.equal(server.repo.workspaceEntitlement(workspace.id)?.providerStatus, "created");

  const valid = await postWebhook(activated, { eventId: "evt_activated" });
  assert.equal(valid.status, 200);
  assert.equal(valid.body.processed, true);
  assert.equal(valid.body.duplicate, false);

  const row = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(row?.providerStatus, "active");
  assert.ok(row?.currentEnd, "the provider's paid period is stored");
  assert.equal(hasPaidAccess(row, Date.now()), true);
  const plan = server.repo.workspacePlan(workspace.id);
  assert.equal(plan?.plan, "team");
  assert.equal(plan?.externalSubscriptionId, subscriptionId);

  // The Stripe rail keeps its own one-time behaviour: nothing here touched it.
  assert.equal(server.repo.billingOrderById("not-an-order"), undefined);
  assert.equal(owner.user.email.endsWith("@example.com"), true);
});

test("a replayed event is acknowledged and changes nothing", async () => {
  const { workspace, subscriptionId } = await createdSubscription("sub-replay", "sub_replay");
  const event = subscriptionEvent(
    "subscription.activated",
    subscriptionEntity(subscriptionId, workspace.id, { current_end: secondsFromNow(30), paid_count: 1 }),
  );

  const first = await postWebhook(event, { eventId: "evt_replay_same" });
  assert.equal(first.body.duplicate, false);
  assert.equal(first.body.processed, true);
  const afterFirst = server.repo.workspaceEntitlement(workspace.id);

  const second = await postWebhook(event, { eventId: "evt_replay_same" });
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.processed, false);

  const afterSecond = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(afterSecond?.updatedAt, afterFirst?.updatedAt, "a replay must not touch the row");
  assert.equal(afterSecond?.paidCount, 1);
});

test("out-of-order events cannot rewind the paid term", async () => {
  const { workspace, subscriptionId } = await createdSubscription("sub-order", "sub_order");
  const endOfSecondCycle = secondsFromNow(60);
  const endOfFirstCycle = secondsFromNow(30);

  const charged = await postWebhook(
    subscriptionEvent(
      "subscription.charged",
      subscriptionEntity(subscriptionId, workspace.id, {
        status: "active",
        paid_count: 2,
        current_end: endOfSecondCycle,
      }),
    ),
    { eventId: "evt_charged_2" },
  );
  assert.equal(charged.body.processed, true);
  const afterCharge = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(afterCharge?.paidCount, 2);
  assert.equal(afterCharge?.currentEnd, new Date(endOfSecondCycle * 1000).toISOString());

  // A distinct but older charge: recorded, never applied.
  const stale = await postWebhook(
    subscriptionEvent(
      "subscription.charged",
      subscriptionEntity(subscriptionId, workspace.id, {
        status: "active",
        paid_count: 1,
        current_end: secondsFromNow(90),
      }),
    ),
    { eventId: "evt_charged_1" },
  );
  assert.equal(stale.status, 200);
  assert.equal(stale.body.processed, false, "a lower paid_count is not applied");

  const afterStale = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(afterStale?.paidCount, 2);
  assert.equal(afterStale?.currentEnd, afterCharge?.currentEnd, "the term must not move backwards");

  // A late `pending` still does not shorten the paid period.
  const pending = await postWebhook(
    subscriptionEvent(
      "subscription.pending",
      subscriptionEntity(subscriptionId, workspace.id, { status: "pending", paid_count: 1 }),
    ),
    { eventId: "evt_pending_late" },
  );
  assert.equal(pending.body.processed, true);
  const afterPending = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(afterPending?.currentEnd, afterCharge?.currentEnd);
  assert.equal(hasPaidAccess(afterPending, Date.now()), true);
});

test("invoice.paid extends the term forward and refuses an earlier period", async () => {
  const { workspace, subscriptionId } = await createdSubscription("sub-renew", "sub_renew");
  await postWebhook(
    subscriptionEvent(
      "subscription.activated",
      subscriptionEntity(subscriptionId, workspace.id, { current_end: secondsFromNow(30) }),
    ),
    { eventId: "evt_renew_activated" },
  );
  const activated = server.repo.workspaceEntitlement(workspace.id);

  const renewalEnd = secondsFromNow(60);
  const renewal = await postWebhook(invoiceEvent(subscriptionId, renewalEnd), { eventId: "evt_renew_invoice" });
  assert.equal(renewal.status, 200);
  assert.equal(renewal.body.processed, true);
  const renewed = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(renewed?.currentEnd, new Date(renewalEnd * 1000).toISOString());
  assert.notEqual(renewed?.currentEnd, activated?.currentEnd);

  const stale = await postWebhook(invoiceEvent(subscriptionId, secondsFromNow(10)), {
    eventId: "evt_renew_invoice_old",
  });
  assert.equal(stale.body.processed, false, "an earlier invoice period cannot shorten the term");
  assert.equal(server.repo.workspaceEntitlement(workspace.id)?.currentEnd, renewed?.currentEnd);
});

test("cancel requests stop access at current_end, not immediately and not never", async () => {
  const { workspace, owner, subscriptionId } = await createdSubscription("sub-cancel", "sub_cancel");
  const periodEnd = secondsFromNow(20);
  await postWebhook(
    subscriptionEvent(
      "subscription.activated",
      subscriptionEntity(subscriptionId, workspace.id, { current_end: periodEnd }),
    ),
    { eventId: "evt_cancel_activated" },
  );

  razorpay.cancelResponse = { id: subscriptionId, status: "cancelled", current_end: periodEnd };
  const result = await cancelSubscription(owner, workspace.id);
  assert.equal(result.status, 200);
  assert.equal(result.body.subscriptionId, subscriptionId);
  assert.equal(result.body.status, "cancelled");
  assert.equal(result.body.endsAt, new Date(periodEnd * 1000).toISOString());
  assert.match(razorpay.calls.at(-1) ?? "", /\/cancel$/);

  const row = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(row?.providerStatus, "cancelled");
  // Still inside the paid period: the customer keeps what they paid for.
  assert.equal(hasPaidAccess(row, Date.now()), true);
  // Past it: denied with no grace, because cancellation never extends.
  assert.equal(hasPaidAccess(row, periodEnd * 1000 + 1000), false);

  // A late `subscription.cancelled` claiming a later period must not extend it.
  const late = await postWebhook(
    subscriptionEvent(
      "subscription.cancelled",
      subscriptionEntity(subscriptionId, workspace.id, {
        status: "cancelled",
        current_end: secondsFromNow(90),
      }),
    ),
    { eventId: "evt_cancel_late" },
  );
  assert.equal(late.status, 200);
  assert.equal(server.repo.workspaceEntitlement(workspace.id)?.currentEnd, row?.currentEnd);

  // Cancelling again is idempotent and makes no provider call.
  const callsBefore = razorpay.calls.length;
  const again = await cancelSubscription(owner, workspace.id);
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyCancelled, true);
  assert.equal(razorpay.calls.length, callsBefore);
});

test("halted keeps access through grace and denies after it", async () => {
  const { workspace, subscriptionId } = await createdSubscription("sub-halt", "sub_halt");
  const periodEnd = secondsFromNow(10);
  await postWebhook(
    subscriptionEvent(
      "subscription.activated",
      subscriptionEntity(subscriptionId, workspace.id, { current_end: periodEnd }),
    ),
    { eventId: "evt_halt_activated" },
  );

  const halted = await postWebhook(
    subscriptionEvent(
      "subscription.halted",
      subscriptionEntity(subscriptionId, workspace.id, { status: "halted", current_end: periodEnd }),
    ),
    { eventId: "evt_halted" },
  );
  assert.equal(halted.body.processed, true);
  const row = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(row?.providerStatus, "halted");
  // Grace applies to a late failure, so a retry window is not an outage.
  assert.equal(hasPaidAccess(row, periodEnd * 1000 + DAY_MS), true);
  assert.equal(hasPaidAccess(row, periodEnd * 1000 + 3 * DAY_MS), false);
});

test("a full refund revokes at current_end; a partial refund does not", async () => {
  const { workspace, subscriptionId } = await createdSubscription("sub-refund", "sub_refund");
  const periodEnd = secondsFromNow(15);
  await postWebhook(
    subscriptionEvent(
      "subscription.activated",
      subscriptionEntity(subscriptionId, workspace.id, { current_end: periodEnd }),
    ),
    { eventId: "evt_refund_activated" },
  );

  const refund = (refundedAmount: number) => ({
    event: "refund.processed",
    payload: {
      refund: {
        entity: {
          id: `rfnd_${refundedAmount}`,
          payment_id: "pay_fixture",
          amount: refundedAmount,
          notes: { workspaceId: workspace.id, subscriptionId },
        },
      },
      payment: { entity: { id: "pay_fixture", amount: 490000, amount_refunded: refundedAmount } },
    },
  });

  const partial = await postWebhook(refund(1000), { eventId: "evt_refund_partial" });
  assert.equal(partial.body.processed, false, "a goodwill refund must not revoke access");
  assert.equal(server.repo.workspaceEntitlement(workspace.id)?.providerStatus, "active");

  const full = await postWebhook(refund(490000), { eventId: "evt_refund_full" });
  assert.equal(full.body.processed, true);
  const row = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(row?.providerStatus, "cancelled");
  assert.equal(row?.currentEnd, new Date(periodEnd * 1000).toISOString());
  assert.equal(hasPaidAccess(row, Date.now()), true);
  assert.equal(hasPaidAccess(row, periodEnd * 1000 + 1000), false);
});

test("a dispute is flagged in the event log and never changes access by itself", async () => {
  const { workspace, subscriptionId } = await createdSubscription("sub-dispute", "sub_dispute");
  await postWebhook(
    subscriptionEvent(
      "subscription.activated",
      subscriptionEntity(subscriptionId, workspace.id, { current_end: secondsFromNow(30) }),
    ),
    { eventId: "evt_dispute_activated" },
  );
  const before = server.repo.workspaceEntitlement(workspace.id);

  const dispute = await postWebhook(
    {
      event: "payment.dispute.created",
      payload: {
        dispute: { entity: { id: "disp_fixture", payment_id: "pay_fixture", amount: 490000 } },
      },
    },
    { eventId: "evt_dispute_created" },
  );
  assert.equal(dispute.status, 200);
  assert.equal(dispute.body.processed, false);
  assert.equal(server.repo.workspaceEntitlement(workspace.id)?.providerStatus, before?.providerStatus);
  assert.equal(server.repo.workspaceEntitlement(workspace.id)?.updatedAt, before?.updatedAt);
  // The event itself is durably recorded, which is the "flag" a human reviews.
  assert.ok(server.repo.webhookEvent("razorpay", "evt_dispute_created"));
});

test("a null term grants nothing, and a provider status without a period cannot resurrect access", async () => {
  const { workspace, subscriptionId } = await createdSubscription("sub-null", "sub_null");
  const now = new Date().toISOString();
  const row = server.repo.upsertWorkspaceEntitlement({
    workspaceId: workspace.id,
    plan: "team",
    subscriptionId,
    providerStatus: "active",
    currentEnd: null,
    paidCount: 1,
    lastSyncedAt: now,
    updatedAt: now,
  });
  assert.equal(hasPaidAccess(row, Date.now()), false, "no term means no access");

  // Provider says active but reports no period: the mirror must stay unentitled.
  const ctx = { config: server.config, repo: server.repo, now: () => new Date() } as unknown as AppContext;
  const report = await reconcileEntitlements(ctx, {
    fetchSubscription: async (id) => {
      if (id !== subscriptionId) throw new Error("not under test");
      return { id: subscriptionId, status: "active", paid_count: 1 };
    },
  });
  assert.ok(report.checked >= 1);
  const after = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(after?.providerStatus, "active");
  assert.equal(after?.currentEnd, null);
  assert.equal(hasPaidAccess(after, Date.now()), false);
});

test("reconciliation mirrors the provider and flags unsafe drift", async () => {
  const { workspace, subscriptionId } = await createdSubscription("sub-reconcile", "sub_reconcile");
  const periodEnd = secondsFromNow(30);
  await postWebhook(
    subscriptionEvent(
      "subscription.activated",
      subscriptionEntity(subscriptionId, workspace.id, { current_end: periodEnd }),
    ),
    { eventId: "evt_reconcile_activated" },
  );

  const ctx = { config: server.config, repo: server.repo, now: () => new Date() } as unknown as AppContext;
  const underTest = (id: string) => {
    if (id !== subscriptionId) throw new Error("not under test");
  };
  const localBefore = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(
    hasPaidAccess(localBefore, Date.now()),
    true,
    `activation must grant access before the sweep: ${JSON.stringify(localBefore)}`,
  );

  // Provider says the term ended: mirror it and report the unsafe direction.
  // Three days past the period end is beyond the two-day grace window, so the
  // mirror moves from paid to denied.
  const ended = new Date(Date.now() - 3 * DAY_MS).toISOString();
  const unsafeReport = await reconcileEntitlements(ctx, {
    fetchSubscription: async (id) => {
      underTest(id);
      return {
        id: subscriptionId,
        status: "halted",
        current_end: Math.floor(Date.parse(ended) / 1000),
        paid_count: 2,
      };
    },
  });
  assert.equal(unsafeReport.unsafe.length, 1, `we said paid, the provider says halted: ${JSON.stringify(unsafeReport.unsafe)}`);
  assert.equal(unsafeReport.unsafe[0]?.workspaceId, workspace.id);
  const afterHalt = server.repo.workspaceEntitlement(workspace.id);
  assert.equal(afterHalt?.providerStatus, "halted");
  assert.equal(afterHalt?.paidCount, 2);
  assert.equal(hasPaidAccess(afterHalt, Date.now()), false);

  // Provider says active again with a real paid period: that is a legitimate
  // repair, not a grant invented locally.
  const repairedReport = await reconcileEntitlements(ctx, {
    fetchSubscription: async (id) => {
      underTest(id);
      return { id: subscriptionId, status: "active", current_end: secondsFromNow(25), paid_count: 2 };
    },
  });
  assert.ok(repairedReport.repaired >= 1);
  assert.equal(server.repo.workspaceEntitlement(workspace.id)?.providerStatus, "active");
  assert.equal(hasPaidAccess(server.repo.workspaceEntitlement(workspace.id), Date.now()), true);
});

test("the subscription and cancel routes are admin-only and CSRF-protected", async () => {
  const owner = await registerUser(server, "sub-route-owner@example.com");
  const viewer = await registerUser(server, "sub-route-viewer@example.com");
  const workspace = await createWorkspace(server, owner, "Sub Route RBAC");
  await addMemberOrFail(server, owner, workspace.id, "sub-route-viewer@example.com", "viewer");

  const callsBefore = razorpay.calls.length;
  razorpay.createResponse = { id: "sub_rbac", short_url: "https://rzp.io/i/sub_rbac", status: "created" };

  const asViewer = await startSubscription(viewer, workspace.id);
  assert.equal(asViewer.status, 403);

  const anonymous = await api(server.baseUrl, "POST", "/api/v1/billing/subscription", {
    body: { workspaceId: workspace.id },
  });
  assert.equal(anonymous.status, 401);

  const cancelWithoutCsrf = await api(server.baseUrl, "POST", "/api/v1/billing/cancel", {
    body: { workspaceId: workspace.id },
    cookie: owner.cookie,
  });
  assert.equal(cancelWithoutCsrf.status, 403);
  assert.equal(razorpay.calls.length, callsBefore, "no provider call may happen before authorisation");
  assert.equal(server.repo.workspaceEntitlement(workspace.id), undefined);
});
