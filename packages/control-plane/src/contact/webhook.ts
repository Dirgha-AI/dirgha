/**
 * Contact webhook delivery: one outbound POST per submission.
 *
 * The webhook URL is configuration, not a secret *in transit* — it stays on the
 * server. The optional signing key signs the exact JSON bytes and travels only
 * inside the `x-dirgha-signature` header, never the payload. Delivery outcomes
 * are bounded codes so a failure can be stored and retried without ever keeping
 * the destination, a provider response body or a credential.
 */

import { createHmac } from "node:crypto";
import type { ContactConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import type { ContactSubmissionRow } from "../types.ts";

export interface DeliveryResult {
  status: "sent" | "skipped" | "failed";
  reason: string | null;
}

/** The exact payload the webhook receives — no delivery metadata, no secrets. */
export function contactWebhookPayload(submission: ContactSubmissionRow): Record<string, unknown> {
  return {
    id: submission.id,
    name: submission.name,
    email: submission.email,
    company: submission.company,
    source: submission.source,
    message: submission.message,
    createdAt: submission.createdAt,
  };
}

/** `sha256=<hex>` over the exact UTF-8 bytes that are being sent. */
export function signWebhookBody(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

/**
 * Post one submission to the configured webhook. Returns a reason rather than
 * throwing: the row is already stored and must survive a delivery failure.
 */
export async function deliverContactWebhook(input: {
  config: ContactConfig;
  submission: ContactSubmissionRow;
}): Promise<DeliveryResult> {
  const { config, submission } = input;
  if (!config.webhookUrl) return { status: "skipped", reason: "webhook_not_configured" };

  const rawBody = JSON.stringify(contactWebhookPayload(submission));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-dirgha-event": "contact.submitted",
    "x-dirgha-delivery": submission.id,
  };
  if (config.webhookSecret) headers["x-dirgha-signature"] = signWebhookBody(config.webhookSecret, rawBody);

  let response: Response;
  try {
    response = await fetch(config.webhookUrl, {
      method: "POST",
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    return { status: "failed", reason };
  }
  if (!response.ok) {
    // Never read the body: it can echo the submission back and it is not needed.
    return { status: "failed", reason: `http_${response.status}` };
  }
  return { status: "sent", reason: null };
}

export interface RetrySummary {
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
}

/**
 * Deliver every stored submission that has not succeeded yet. Safe to call from
 * an operator task after fixing the webhook: rows are updated one at a time and
 * a failure stays queued for the next pass.
 */
export async function retryPendingContactDeliveries(input: {
  config: ContactConfig;
  repo: Repository;
  limit?: number;
  now?: () => Date;
}): Promise<RetrySummary> {
  const now = input.now ?? (() => new Date());
  const rows = input.repo.pendingContactSubmissions(input.limit ?? 20);
  const summary: RetrySummary = { attempted: 0, sent: 0, failed: 0, skipped: 0 };
  for (const row of rows) {
    const result = await deliverContactWebhook({ config: input.config, submission: row });
    input.repo.recordContactDelivery(row.id, result.status, result.reason, now().toISOString());
    summary.attempted += 1;
    summary[result.status] += 1;
  }
  return summary;
}
