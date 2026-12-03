/**
 * Contact form intake for the marketing surfaces.
 *
 * Order matters and mirrors leads: validate, then spend rate-limit budget, then
 * classify spam, then store, then deliver. A typo is answered honestly and
 * costs the caller nothing; a bot that fills the honeypot is stored as a 'spam'
 * verdict and is never delivered, but its row still exists for audit. The row is
 * written before the webhook is attempted, so an outage leaves a retryable
 * submission instead of a lost message.
 *
 * The public response never carries the webhook URL, the signing key, the
 * delivery reason or the stored message. Delivery is reported as `sent` or
 * `queued` only, which is all a visitor needs to know.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { optionalString, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { badRequest, tooManyRequests } from "../http/errors.ts";
import { SlidingWindowLimiter } from "../http/rate-limit.ts";
import { newId, sha256Hex } from "../lib/crypto.ts";
import { normalizeLeadEmail, normalizeSource } from "../leads/routes.ts";
import { deliverContactWebhook } from "./webhook.ts";
import type { ContactSubmissionRow } from "../types.ts";

const NAME_MAX = 120;
const COMPANY_MAX = 120;
const MESSAGE_MIN = 10;
const MESSAGE_MAX = 4000;
const SOURCE_MAX = 40;
/** Contact messages are heavier than a lead: 3 per client per 10 minutes. */
const SUBMIT_LIMIT = 3;
const SUBMIT_WINDOW_MS = 10 * 60_000;
const MAX_LINKS = 3;
const LINK_PATTERN = /https?:\/\/|www\./gi;
/** Control characters except tab (0x09), newline (0x0a) and return (0x0d). */
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export interface ContactInput {
  name: string;
  email: string;
  company: string | null;
  message: string;
  source: string;
}

function singleLine(value: string, field: string, maxLength: number): string {
  if (value.length > maxLength) throw badRequest(`Field "${field}" exceeds ${maxLength} characters`);
  if (/[\r\n]/.test(value) || CONTROL_CHARS.test(value)) {
    throw badRequest(`Field "${field}" must be a single line`);
  }
  return value;
}

/** Validate and normalise a contact body. Throws `badRequest` with the field's rule. */
export function parseContactInput(body: unknown): ContactInput {
  const name = singleLine(requireString(body, "name", { maxLength: NAME_MAX }), "name", NAME_MAX);
  const email = normalizeLeadEmail(requireString(body, "email", { maxLength: 254 }));

  const companyRaw = optionalString(body, "company");
  const company = companyRaw ? singleLine(companyRaw, "company", COMPANY_MAX) : null;

  const message = requireString(body, "message", { maxLength: MESSAGE_MAX });
  if (message.length < MESSAGE_MIN) {
    throw badRequest(`Field "message" must be at least ${MESSAGE_MIN} characters`);
  }
  if (CONTROL_CHARS.test(message)) {
    throw badRequest('Field "message" contains unsupported control characters');
  }

  const sourceRaw = optionalString(body, "source");
  if (sourceRaw && sourceRaw.length > SOURCE_MAX) {
    throw badRequest(`Field "source" exceeds ${SOURCE_MAX} characters`);
  }
  const source = sourceRaw ? normalizeSource(sourceRaw) : "contact";

  return { name, email, company, message, source };
}

/**
 * Cheap, deterministic spam checks. `website` is the honeypot a real visitor
 * never sees; the link count catches the common SEO blast. Both return a stored
 * reason code, never the submitted value.
 */
export function spamReason(body: unknown, message: string): string | null {
  if (optionalString(body, "website")) return "spam_honeypot";
  const links = message.match(LINK_PATTERN) ?? [];
  if (links.length > MAX_LINKS) return "spam_link_flood";
  return null;
}

function clientIp(request: RequestContext): string {
  return request.req.socket.remoteAddress ?? "unknown";
}

/** Truncated hash: enough to correlate abuse, not enough to be an address. */
export function contactIpHash(ip: string): string {
  return sha256Hex(ip).slice(0, 16);
}

function userAgent(request: RequestContext): string | null {
  const value = request.req.headers["user-agent"];
  if (typeof value !== "string") return null;
  const trimmed = value.replace(CONTROL_CHARS, "").trim().slice(0, 200);
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The visitor-facing view. `status` is the intake result; `delivery` collapses
 * every non-success into `queued`, because the row is stored either way and a
 * failure detail is operator information.
 */
function contactView(row: ContactSubmissionRow): Record<string, unknown> {
  return {
    id: row.id,
    status: "received",
    delivery: row.status === "sent" ? "sent" : "queued",
    createdAt: row.createdAt,
  };
}

export function registerContactRoutes(router: Router, ctx: AppContext): void {
  const limiter = new SlidingWindowLimiter(SUBMIT_LIMIT, SUBMIT_WINDOW_MS);

  router.post("/api/contact", async (request) => {
    // Validation first: a typo is answered with the field's rule instead of
    // spending the caller's submission budget, which only counts real messages.
    const input = parseContactInput(request.body);
    if (!limiter.take(clientIp(request), request.now().getTime())) {
      throw tooManyRequests("Too many messages; try again in a few minutes");
    }

    const spam = spamReason(request.body, input.message);
    const nowIso = request.now().toISOString();
    const stored = request.repo.insertContactSubmission({
      id: newId("contact"),
      name: input.name,
      email: input.email,
      company: input.company,
      source: input.source,
      message: input.message,
      status: spam ? "spam" : "pending",
      deliveryReason: spam,
      ipHash: contactIpHash(clientIp(request)),
      userAgent: userAgent(request),
      createdAt: nowIso,
    });

    if (spam) {
      if (process.env.DIRGHA_CP_DEBUG === "1") {
        process.stderr.write(`[control-plane] contact ${stored.id} stored as spam (${spam})\n`);
      }
      return { status: 202, body: { submission: contactView(stored) } };
    }

    // Best-effort by contract: the row exists before this call and a failure is
    // recorded on it for a later retry, never surfaced as a request failure.
    const result = await deliverContactWebhook({ config: request.config.contact, submission: stored });
    if (process.env.DIRGHA_CP_DEBUG === "1") {
      // Delivery id and outcome only: no address, no message, no URL, no key.
      const reason = result.reason ? ` (${result.reason})` : "";
      process.stderr.write(`[control-plane] contact ${stored.id} delivery: ${result.status}${reason}\n`);
    }
    const updated =
      request.repo.recordContactDelivery(stored.id, result.status, result.reason, nowIso) ?? stored;
    return { status: 202, body: { submission: contactView(updated) } };
  });
}
