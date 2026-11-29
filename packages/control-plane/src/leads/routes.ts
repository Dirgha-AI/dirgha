/**
 * Lead capture for the marketing surfaces.
 *
 * One row per (email, source): a double submit returns the original row instead
 * of inserting a second one. The optional Resend confirmation is best-effort —
 * a delivery failure is recorded on the row and never fails the request.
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

interface ConfirmationResult {
  status: "sent" | "skipped" | "failed";
  reason: string | null;
}

/**
 * Send the confirmation through Resend. Returns what happened rather than
 * throwing: the lead row is already stored and must survive a mail failure.
 */
export async function sendConfirmation(input: {
  apiKey: string | null;
  apiBase: string;
  from: string;
  email: string;
}): Promise<ConfirmationResult> {
  if (!input.apiKey) return { status: "skipped", reason: "resend_not_configured" };
  let response: Response;
  try {
    response = await fetch(`${input.apiBase}/emails`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: input.from,
        to: [input.email],
        subject: "You're on the Dirgha list",
        text:
          "Thanks for your interest in Dirgha.\n\n" +
          "We'll write when there is something real to show — early builds, changelogs and\n" +
          "field notes on running agents with offline-verifiable traces. Nothing else.\n\n" +
          "— Dirgha\nhello@dirgha.ai\n",
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    return { status: "failed", reason };
  }
  if (!response.ok) {
    // The provider's body can echo the recipient; keep only the status.
    return { status: "failed", reason: `http_${response.status}` };
  }
  return { status: "sent", reason: null };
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

    const result = await sendConfirmation({
      apiKey: request.config.resend.apiKey,
      apiBase: request.config.resend.apiBase,
      from: request.config.resend.from,
      email,
    });
    const stored = request.repo.recordLeadConfirmation(inserted.lead.id, result.status, result.reason);
    return { status: 201, body: { lead: leadView(stored ?? inserted.lead), duplicate: false } };
  });
}
