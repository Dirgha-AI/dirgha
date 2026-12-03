/**
 * Lead capture for the marketing surfaces.
 *
 * One row per (email, source): a double submit returns the original row instead
 * of inserting a second one. The optional Resend confirmation for the requester
 * and the optional owner notification (when `LEADS_NOTIFY_TO` names someone)
 * are both best-effort — a failure is recorded on the row or logged, and never
 * fails the request.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { badRequest, tooManyRequests } from "../http/errors.ts";
import { SlidingWindowLimiter } from "../http/rate-limit.ts";
import { newId } from "../lib/crypto.ts";
import type { LeadRow } from "../types.ts";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SUBMIT_LIMIT = 5;
const SUBMIT_WINDOW_MS = 60_000;
const RESEND_TIMEOUT_MS = 8_000;
const MAX_NOTIFY_RECIPIENTS = 5;

export function normalizeLeadEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) throw badRequest("Enter a valid email address");
  return email;
}

export function normalizeSource(raw: string): string {
  const source = raw.trim().toLowerCase();
  if (!SOURCE_PATTERN.test(source)) {
    throw badRequest('Field "source" must be 1-40 characters of a-z, 0-9, "-" or "_"');
  }
  return source;
}

export interface DeliveryResult {
  status: "sent" | "skipped" | "failed";
  reason: string | null;
}

/**
 * Parse `LEADS_NOTIFY_TO` into distinct, validated addresses. A malformed entry
 * is dropped instead of being sent: one typo must not turn every lead into a
 * provider error, and the operator still gets mail at the valid addresses.
 */
export function notifyRecipients(raw: string | null): string[] {
  const recipients = new Set<string>();
  for (const part of raw?.split(",") ?? []) {
    const email = part.trim().toLowerCase();
    if (email.length > 254 || !EMAIL_PATTERN.test(email)) continue;
    if (recipients.size >= MAX_NOTIFY_RECIPIENTS) break;
    recipients.add(email);
  }
  return [...recipients];
}

/**
 * Post one message through Resend. Returns a reason rather than throwing: a
 * lead row or an approval is already stored and must survive a mail failure.
 * The provider's body is never read, because it can echo the recipient.
 */
async function postEmail(input: {
  apiKey: string;
  apiBase: string;
  payload: Record<string, unknown>;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  let response: Response;
  try {
    response = await fetch(`${input.apiBase}/emails`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(input.payload),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    return { ok: false, reason };
  }
  if (!response.ok) {
    // The provider's body can echo the recipient; keep only the status.
    return { ok: false, reason: `http_${response.status}` };
  }
  return { ok: true };
}

/**
 * Send the confirmation through Resend. The API key travels only in the
 * authorization header, never in the payload or the result.
 */
export async function sendConfirmation(input: {
  apiKey: string | null;
  apiBase: string;
  from: string;
  email: string;
}): Promise<DeliveryResult> {
  if (!input.apiKey) return { status: "skipped", reason: "resend_not_configured" };
  const delivery = await postEmail({
    apiKey: input.apiKey,
    apiBase: input.apiBase,
    payload: {
      from: input.from,
      to: [input.email],
      subject: "You're on the Dirgha list",
      text:
        "Thanks for your interest in Dirgha.\n\n" +
        "We'll write when there is something real to show — early builds, changelogs and\n" +
        "field notes on running agents with offline-verifiable traces. Nothing else.\n\n" +
        "— Dirgha\nhello@dirgha.ai\n",
    },
  });
  return delivery.ok ? { status: "sent", reason: null } : { status: "failed", reason: delivery.reason };
}

/**
 * Tell the operator a lead arrived, when `LEADS_NOTIFY_TO` is configured.
 * Best-effort by contract: it cannot throw, cannot alter the stored row and is
 * not reflected in the public response, so a mail outage stays invisible to the
 * visitor while the lead is still captured.
 */
export async function sendOwnerNotification(input: {
  apiKey: string | null;
  apiBase: string;
  from: string;
  notifyTo: string | null;
  lead: LeadRow;
}): Promise<DeliveryResult> {
  const recipients = notifyRecipients(input.notifyTo);
  if (recipients.length === 0) {
    return {
      status: "skipped",
      reason: input.notifyTo?.trim() ? "invalid_notify_address" : "notify_not_configured",
    };
  }
  if (!input.apiKey) return { status: "skipped", reason: "resend_not_configured" };

  const delivery = await postEmail({
    apiKey: input.apiKey,
    apiBase: input.apiBase,
    payload: {
      from: input.from,
      to: recipients,
      reply_to: [input.lead.email],
      subject: `New lead: ${input.lead.source}`,
      text:
        "A new lead came in.\n\n" +
        `Email:  ${input.lead.email}\n` +
        `Source: ${input.lead.source}\n` +
        `Row:    ${input.lead.id}\n` +
        `At:     ${input.lead.createdAt}\n\n` +
        "Reply to this message to answer them.\n\n" +
        "— Dirgha\nhello@dirgha.ai\n",
    },
  });
  return delivery.ok ? { status: "sent", reason: null } : { status: "failed", reason: delivery.reason };
}

function leadView(lead: LeadRow): Record<string, unknown> {
  return {
    id: lead.id,
    email: lead.email,
    source: lead.source,
    createdAt: lead.createdAt,
    confirmation: lead.confirmation,
    confirmationReason: lead.confirmationReason,
  };
}

function clientIp(request: RequestContext): string {
  return request.req.socket.remoteAddress ?? "unknown";
}

function settled(result: PromiseSettledResult<DeliveryResult>): DeliveryResult {
  return result.status === "fulfilled" ? result.value : { status: "failed", reason: "internal_error" };
}

export function registerLeadRoutes(router: Router, ctx: AppContext): void {
  const limiter = new SlidingWindowLimiter(SUBMIT_LIMIT, SUBMIT_WINDOW_MS);

  router.post("/api/v1/leads", async (request) => {
    // Validate before counting: a typo is answered honestly instead of spending
    // the caller's budget, which only counts submissions we actually store.
    const email = normalizeLeadEmail(requireString(request.body, "email", { maxLength: 254 }));
    const source = normalizeSource(requireString(request.body, "source", { maxLength: 40 }));
    if (!limiter.take(clientIp(request), request.now().getTime())) {
      throw tooManyRequests("Too many submissions; try again in a minute");
    }

    const nowIso = request.now().toISOString();
    const inserted = request.repo.insertLead({ id: newId("lead"), email, source, createdAt: nowIso });
    if (!inserted.created) {
      const existing = request.repo.leadByEmailAndSource(email, source) ?? inserted.lead;
      return { body: { lead: leadView(existing), duplicate: true } };
    }

    // The two mails are independent: neither may decide the request's outcome,
    // and neither needs the other's result. `allSettled` keeps an unexpected
    // throw in one send from cancelling the other.
    const [confirmation, notification] = await Promise.allSettled([
      sendConfirmation({
        apiKey: request.config.resend.apiKey,
        apiBase: request.config.resend.apiBase,
        from: request.config.resend.from,
        email,
      }),
      sendOwnerNotification({
        apiKey: request.config.resend.apiKey,
        apiBase: request.config.resend.apiBase,
        from: request.config.resend.from,
        notifyTo: request.config.resend.notifyTo,
        lead: inserted.lead,
      }),
    ]);
    const result = settled(confirmation);
    if (process.env.DIRGHA_CP_DEBUG === "1") {
      // The row id and outcome only: no address, no key, no provider body.
      const notify = settled(notification);
      const reason = notify.reason ? ` (${notify.reason})` : "";
      process.stderr.write(
        `[control-plane] lead ${inserted.lead.id} owner notification: ${notify.status}${reason}\n`,
      );
    }
    const stored = request.repo.recordLeadConfirmation(inserted.lead.id, result.status, result.reason);
    return { status: 201, body: { lead: leadView(stored ?? inserted.lead), duplicate: false } };
  });
}
