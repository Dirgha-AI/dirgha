/**
 * Explicit network-free billing provider for local checkout/webhook proofs.
 *
 * It never calls fetch, never reads real credentials and never charges money.
 * Ids are deterministic functions of the local order/workspace (plus a
 * per-workspace creation sequence for subscriptions), and every paid term is
 * bounded by an explicit period end.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { MockBillingConfig } from "../config.ts";
import { SignatureError } from "./verify.ts";
import {
  BillingProviderError,
  isRecord,
  parseWebhookBody,
  providerText,
  type BillingProvider,
  type CreateCheckoutInput,
  type CreateSubscriptionInput,
  type ParsedWebhook,
  type ProviderCheckout,
} from "./provider.ts";

const DAY_MS = 86_400_000;
const MOCK_TERM_DAYS = 30;

interface MockSubscriptionState {
  id: string;
  workspaceId: string;
  plan: string;
  status: string;
  currentEndMs: number;
  paidCount: number;
}

interface MockCheckoutState {
  id: string;
  orderId: string;
  workspaceId: string;
  subscriptionId?: string;
  status: string;
}

function timestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1_000_000_000_000 ? value : value * 1000;
  }
  if (typeof value === "string" && value.length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return timestampMs(numeric);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function configuredMock(config: MockBillingConfig | undefined): {
  enabled: true;
  webhookSecret: string;
  publicUrl: string;
} {
  if (
    config?.enabled !== true ||
    typeof config.webhookSecret !== "string" ||
    config.webhookSecret.trim().length === 0 ||
    typeof config.publicUrl !== "string" ||
    config.publicUrl.trim().length === 0
  ) {
    throw new BillingProviderError(
      "provider_unconfigured",
      "Mock billing is not configured on this deployment",
      503,
    );
  }
  return {
    enabled: true,
    webhookSecret: config.webhookSecret,
    publicUrl: config.publicUrl.replace(/\/+$/, ""),
  };
}

/** Hex HMAC-SHA256 over the exact raw body, with the same fail-closed error type. */
export function verifyMockSignature(rawBody: string, signatureHex: string, secret: string): void {
  if (typeof rawBody !== "string" || rawBody.length === 0) throw new SignatureError("missing_body");
  if (typeof signatureHex !== "string" || signatureHex.length === 0) throw new SignatureError("missing_header");
  if (typeof secret !== "string" || secret.length === 0) throw new SignatureError("missing_secret");
  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) throw new SignatureError("provided_digest_malformed");
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const provided = Buffer.from(signatureHex, "hex");
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    throw new SignatureError("signature_mismatch");
  }
}

export class MockBillingProvider implements BillingProvider {
  readonly id = "mock" as const;
  private readonly config: MockBillingConfig | undefined;
  private readonly now: () => Date;
  private readonly checkouts = new Map<string, MockCheckoutState>();
  private readonly subscriptions = new Map<string, MockSubscriptionState>();
  private readonly subscriptionSequences = new Map<string, number>();

  constructor(config: MockBillingConfig | undefined, now: () => Date = () => new Date()) {
    this.config = config;
    this.now = now;
  }

  async createCheckout(input: CreateCheckoutInput): Promise<ProviderCheckout> {
    const config = configuredMock(this.config);
    const id = `mock_cs_${input.orderId}`;
    const subscriptionId = input.item === "team-monthly" ? `mock_sub_${input.orderId}` : undefined;
    const currentPeriodEnd = this.now().getTime() + MOCK_TERM_DAYS * DAY_MS;
    this.checkouts.set(id, {
      id,
      orderId: input.orderId,
      workspaceId: input.workspaceId,
      subscriptionId,
      status: "pending",
    });
    if (subscriptionId) {
      this.subscriptions.set(subscriptionId, {
        id: subscriptionId,
        workspaceId: input.workspaceId,
        plan: "team",
        status: "created",
        currentEndMs: currentPeriodEnd,
        paidCount: 0,
      });
    }
    const checkoutUrl = `${config.publicUrl}/billing/mock/checkout?session_id=${encodeURIComponent(id)}`;
    const payload: Record<string, unknown> = {
      id,
      object: "checkout.session",
      status: "pending",
      url: checkoutUrl,
      client_reference_id: input.orderId,
      metadata: { orderId: input.orderId, workspaceId: input.workspaceId, item: input.item },
      amount_total: input.amountMinor,
      currency: input.currency.toLowerCase(),
      customer: `mock_cus_${input.workspaceId}`,
      ...(subscriptionId
        ? {
            subscription: subscriptionId,
            current_period_end: Math.floor(currentPeriodEnd / 1000),
          }
        : {}),
    };
    return { externalId: id, checkoutUrl, payload };
  }

  async createSubscription(input: CreateSubscriptionInput): Promise<Record<string, unknown>> {
    const config = configuredMock(this.config);
    const sequence = (this.subscriptionSequences.get(input.workspaceId) ?? 0) + 1;
    this.subscriptionSequences.set(input.workspaceId, sequence);
    const id = `mock_sub_${input.workspaceId}_${sequence}`;
    const currentEndMs = this.now().getTime() + MOCK_TERM_DAYS * DAY_MS;
    this.subscriptions.set(id, {
      id,
      workspaceId: input.workspaceId,
      plan: "team",
      status: "created",
      currentEndMs,
      paidCount: 0,
    });
    return {
      id,
      object: "subscription",
      status: "created",
      short_url: `${config.publicUrl}/billing/mock/subscription?subscription_id=${encodeURIComponent(id)}`,
      plan_id: input.planId,
      notes: { workspaceId: input.workspaceId, plan: "team" },
      // Creation is not payment. The route must not mirror a paid period until
      // a signed activation webhook supplies this bounded term.
      current_end: null,
    };
  }

  async getSubscription(subscriptionId: string): Promise<Record<string, unknown>> {
    configuredMock(this.config);
    const state = this.subscriptions.get(subscriptionId);
    if (!state) {
      throw new BillingProviderError("subscription_not_found", "Mock subscription was not found", 404);
    }
    return {
      id: state.id,
      object: "subscription",
      status: state.status,
      current_end: Math.floor(state.currentEndMs / 1000),
      paid_count: state.paidCount,
      notes: { workspaceId: state.workspaceId, plan: state.plan },
    };
  }

  async cancelSubscription(subscriptionId: string): Promise<Record<string, unknown>> {
    configuredMock(this.config);
    const state = this.subscriptions.get(subscriptionId);
    if (!state) {
      throw new BillingProviderError("subscription_not_found", "Mock subscription was not found", 404);
    }
    state.status = "cancelled";
    return {
      id: state.id,
      object: "subscription",
      status: state.status,
      current_end: Math.floor(state.currentEndMs / 1000),
      paid_count: state.paidCount,
    };
  }

  verifyWebhook(rawBody: string, signature: string): void {
    const config = configuredMock(this.config);
    verifyMockSignature(rawBody, signature, config.webhookSecret);
  }

  parseWebhook(rawBody: string): ParsedWebhook {
    configuredMock(this.config);
    const event = parseWebhookBody(rawBody);
    const eventType = providerText(event.type);
    const object = isRecord(event.data) && isRecord(event.data.object) ? event.data.object : undefined;
    const maxPeriodEndMs = this.now().getTime() + MOCK_TERM_DAYS * DAY_MS;

    // Parsing happens only after HMAC verification, so these transitions are
    // synthetic provider state changes driven by authenticated local events.
    if (object && eventType === "checkout.session.completed") {
      const checkout = this.checkouts.get(providerText(object.id) ?? "");
      if (checkout) {
        checkout.status = "paid";
        const subscription = checkout.subscriptionId
          ? this.subscriptions.get(checkout.subscriptionId)
          : undefined;
        if (subscription && !["cancelled", "canceled", "completed", "expired"].includes(subscription.status)) {
          subscription.status = "active";
          subscription.paidCount = 1;
          const end = timestampMs(object.current_period_end);
          if (end !== null) subscription.currentEndMs = Math.min(end, maxPeriodEndMs);
        }
      }
    } else if (
      object &&
      (eventType === "customer.subscription.created" ||
        eventType === "customer.subscription.updated" ||
        eventType === "customer.subscription.deleted")
    ) {
      const subscription = this.subscriptions.get(providerText(object.id) ?? "");
      if (subscription && !["cancelled", "canceled", "completed", "expired"].includes(subscription.status)) {
        subscription.status =
          eventType === "customer.subscription.deleted"
            ? "canceled"
            : (providerText(object.status)?.toLowerCase() ?? subscription.status);
        const end = timestampMs(object.current_period_end);
        if (end !== null) subscription.currentEndMs = Math.min(end, maxPeriodEndMs);
        if (eventType !== "customer.subscription.deleted" && subscription.status === "active") {
          subscription.paidCount = Math.max(1, subscription.paidCount);
        }
      }
    }

    return { eventId: providerText(event.id), eventType, event };
  }
}
