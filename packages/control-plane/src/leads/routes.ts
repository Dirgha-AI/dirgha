/**
 * Lead capture for the marketing surfaces.
 *
 * One row per (email, source): a double submit re-uses the original row instead
 * of inserting a second one. Consent is double opt-in: a new row starts pending
 * with a single-use token whose SHA-256 is stored, and a confirmation email
 * asks the visitor to confirm before any update is ever sent. Preferences can
 * be read/updated and the subscription can be unsubscribed with the same token.
 *
 * The optional Resend confirmation for the requester and the optional owner
 * notification (when `LEADS_NOTIFY_TO` names someone) are both best-effort — a
 * failure is recorded on the row or logged, and never fails the request.
 */

import { createHash, randomBytes } from "node:crypto";
import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { ApiError, badRequest, tooManyRequests } from "../http/errors.ts";
import { safeEqualHex } from "../http/guards.ts";
import { limiterFor, type SlidingWindowLimiter } from "../http/rate-limit.ts";
import { newId } from "../lib/crypto.ts";
import type { LeadInterest, LeadRow, LeadStatus } from "../types.ts";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const SUBMIT_LIMIT = 5;
const TOKEN_LIMIT = 30;
const WINDOW_MS = 60_000;
const TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1_000;
const RESEND_TIMEOUT_MS = 8_000;
const MAX_NOTIFY_RECIPIENTS = 5;

/** Stable display order for stored interests and preference views. */
export const ALLOWED_INTERESTS: readonly LeadInterest[] = [
  "security",
  "releases",
  "contributing",
  "roadmap",
  "partnerships",
];

export const DEFAULT_INTERESTS: LeadInterest[] = ["security", "releases"];

const INTEREST_LABELS: Record<LeadInterest, string> = {
  security: "Security advisories",
  releases: "Major releases",
  contributing: "Contributor calls",
  roadmap: "Roadmap and pilots",
  partnerships: "Partnerships",
};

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

/** Validate 1..5 unique allowed interests and return them in canonical order. */
export function normalizeInterests(raw: unknown): LeadInterest[] {
  const message = 'Field "interests" must be a non-empty array of unique allowed interests';
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > ALLOWED_INTERESTS.length) {
    throw badRequest(message);
  }
  const chosen = new Set<LeadInterest>();
  for (const item of raw) {
    if (typeof item !== "string" || !(ALLOWED_INTERESTS as readonly string[]).includes(item)) {
      throw badRequest(message);
    }
    const interest = item as LeadInterest;
    if (chosen.has(interest)) throw badRequest(message);
    chosen.add(interest);
  }
  return ALLOWED_INTERESTS.filter((interest) => chosen.has(interest));
}

function readOptionalInterests(body: unknown): LeadInterest[] | undefined {
  if (!isRecord(body) || !Object.prototype.hasOwnProperty.call(body, "interests")) return undefined;
  return normalizeInterests(body.interests);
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

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Mint a 64-hex token and the hash that is the only form stored at rest. */
export function mintLeadToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("hex");
  return { token, hash: hashToken(token) };
}

function invalidTokenError(): ApiError {
  return new ApiError(400, "invalid_token", "This link is invalid or has expired");
}

function requireToken(raw: unknown): string {
  if (typeof raw !== "string" || !TOKEN_PATTERN.test(raw)) throw invalidTokenError();
  return raw;
}

function tokenFromBody(body: unknown): string {
  return requireToken(isRecord(body) ? body.token : undefined);
}

function resolveToken(request: RequestContext, token: string): LeadRow | undefined {
  const hash = hashToken(token);
  const row = request.repo.leadByTokenHash(hash);
  if (!row?.confirmTokenHash) return undefined;
  return safeEqualHex(row.confirmTokenHash, hash) ? row : undefined;
}

function pendingTokenExpired(lead: LeadRow, nowMs: number): boolean {
  if (lead.status !== "pending") return false;
  if (!lead.tokenExpiresAt) return true;
  const expiresMs = Date.parse(lead.tokenExpiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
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
 * authorization header, never in the payload or the result. The plaintext token
 * appears only in the two links; it is never logged or stored.
 */
export async function sendConfirmation(input: {
  apiKey: string | null;
  apiBase: string;
  from: string;
  email: string;
  interests: LeadInterest[];
  token: string;
  webBaseUrl: string;
}): Promise<DeliveryResult> {
  if (!input.apiKey) return { status: "skipped", reason: "resend_not_configured" };
  const base = input.webBaseUrl.replace(/\/+$/, "");
  const confirmUrl = `${base}/subscribe/confirm?token=${input.token}`;
  const manageUrl = `${base}/subscribe/manage?token=${input.token}`;
  const labels = input.interests.map((interest) => `- ${INTEREST_LABELS[interest]}`).join("\n");
  const delivery = await postEmail({
    apiKey: input.apiKey,
    apiBase: input.apiBase,
    payload: {
      from: input.from,
      to: [input.email],
      subject: "Confirm your Dirgha updates",
      text:
        "You asked for these Dirgha updates:\n\n" +
        `${labels}\n\n` +
        "Nothing else is sent unless you confirm this address.\n\n" +
        `Confirm: ${confirmUrl}\n` +
        `Manage or unsubscribe: ${manageUrl}\n\n` +
        "If you did not request this, ignore this email.\n\n" +
        "— Dirgha\nhello@dirgha.ai\n",
      headers: { "List-Unsubscribe": `<${manageUrl}>` },
    },
  });
  return delivery.ok ? { status: "sent", reason: null } : { status: "failed", reason: delivery.reason };
}

/**
 * Tell the operator a lead arrived, when `LEADS_NOTIFY_TO` is configured.
 * Best-effort by contract: it cannot throw, cannot alter the stored row and is
 * not reflected in the public response, so a mail outage stays invisible to the
 * visitor while the lead is still captured. Never includes a token.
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
        `Email:     ${input.lead.email}\n` +
        `Source:    ${input.lead.source}\n` +
        `Status:    ${input.lead.status}\n` +
        `Interests: ${input.lead.interests.join(", ")}\n` +
        `Row:       ${input.lead.id}\n` +
        `At:        ${input.lead.createdAt}\n\n` +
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
    interests: lead.interests,
    status: lead.status,
    createdAt: lead.createdAt,
    confirmedAt: lead.confirmedAt,
    unsubscribedAt: lead.unsubscribedAt,
    confirmation: lead.confirmation,
    confirmationReason: lead.confirmationReason,
  };
}

function confirmView(lead: LeadRow): Record<string, unknown> {
  return {
    email: lead.email,
    source: lead.source,
    interests: lead.interests,
    status: lead.status,
    confirmedAt: lead.confirmedAt,
  };
}

export function maskLeadEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  return `${local.slice(0, 1)}***@${domain}`;
}

function preferencesView(lead: LeadRow): Record<string, unknown> {
  return {
    email: maskLeadEmail(lead.email),
    source: lead.source,
    interests: lead.interests,
    status: lead.status,
    confirmedAt: lead.confirmedAt,
    unsubscribedAt: lead.unsubscribedAt,
  };
}

function clientIp(request: RequestContext): string {
  return request.req.socket.remoteAddress ?? "unknown";
}

function settled(result: PromiseSettledResult<DeliveryResult>): DeliveryResult {
  return result.status === "fulfilled" ? result.value : { status: "failed", reason: "internal_error" };
}

function tokenLimiterGuard(
  limiter: SlidingWindowLimiter,
  request: RequestContext,
): void {
  if (!limiter.take(clientIp(request), request.now().getTime())) {
    throw tooManyRequests("Too many attempts; try again in a minute");
  }
}

export function registerLeadRoutes(router: Router, ctx: AppContext): void {
  const limiter = limiterFor(ctx, "leads.submit", SUBMIT_LIMIT, WINDOW_MS);
  const tokenLimiter = limiterFor(ctx, "leads.token", TOKEN_LIMIT, WINDOW_MS);

  router.post("/api/v1/leads", async (request) => {
    // Validate before counting: a typo is answered honestly instead of spending
    // the caller's budget, which only counts submissions we actually store.
    const email = normalizeLeadEmail(requireString(request.body, "email", { maxLength: 254 }));
    const source = normalizeSource(requireString(request.body, "source", { maxLength: 40 }));
    const suppliedInterests = readOptionalInterests(request.body);
    if (!limiter.take(clientIp(request), request.now().getTime())) {
      throw tooManyRequests("Too many submissions; try again in a minute");
    }

    const nowMs = request.now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + TOKEN_TTL_MS).toISOString();
    const minted = mintLeadToken();
    const inserted = request.repo.insertLead({
      id: newId("lead"),
      email,
      source,
      createdAt: nowIso,
      interests: suppliedInterests ?? DEFAULT_INTERESTS,
      confirmTokenHash: minted.hash,
      tokenExpiresAt: expiresIso,
    });

    if (!inserted.created) {
      const existing = request.repo.leadByEmailAndSource(email, source) ?? inserted.lead;
      if (existing.status === "confirmed") {
        const updated = suppliedInterests
          ? request.repo.updateLeadInterests(existing.id, suppliedInterests)
          : existing;
        return { body: { lead: leadView(updated ?? existing), duplicate: true } };
      }

      // Pending or unsubscribed: resubmitting restarts double opt-in with a
      // fresh token. No owner notification is sent for a repeat submission.
      const rotated = mintLeadToken();
      const reset = request.repo.updateLeadConsent(existing.id, {
        status: "pending",
        ...(suppliedInterests ? { interests: suppliedInterests } : {}),
        confirmTokenHash: rotated.hash,
        tokenExpiresAt: expiresIso,
        confirmedAt: null,
        unsubscribedAt: null,
        confirmation: "skipped",
        confirmationReason: "pending",
      });
      const current = reset ?? existing;
      const [confirmation] = await Promise.allSettled([
        sendConfirmation({
          apiKey: request.config.resend.apiKey,
          apiBase: request.config.resend.apiBase,
          from: request.config.resend.from,
          email: current.email,
          interests: current.interests,
          token: rotated.token,
          webBaseUrl: request.config.leads.webBaseUrl,
        }),
      ]);
      const result = settled(confirmation);
      const stored = request.repo.recordLeadConfirmation(current.id, result.status, result.reason);
      return { body: { lead: leadView(stored ?? current), duplicate: true } };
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
        interests: inserted.lead.interests,
        token: minted.token,
        webBaseUrl: request.config.leads.webBaseUrl,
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

  router.post("/api/v1/leads/confirm", async (request) => {
    tokenLimiterGuard(tokenLimiter, request);
    const token = tokenFromBody(request.body);
    const lead = resolveToken(request, token);
    if (!lead || lead.status === "unsubscribed") throw invalidTokenError();
    if (lead.status === "confirmed") {
      return { body: { lead: confirmView(lead) } };
    }
    const nowMs = request.now().getTime();
    if (pendingTokenExpired(lead, nowMs)) throw invalidTokenError();
    const updated = request.repo.updateLeadConsent(lead.id, {
      status: "confirmed" satisfies LeadStatus,
      confirmedAt: new Date(nowMs).toISOString(),
      tokenExpiresAt: null,
    });
    return { body: { lead: confirmView(updated ?? lead) } };
  });

  router.get("/api/v1/leads/preferences", async (request) => {
    tokenLimiterGuard(tokenLimiter, request);
    const token = requireToken(request.query.token);
    const lead = resolveToken(request, token);
    if (!lead) throw invalidTokenError();
    if (pendingTokenExpired(lead, request.now().getTime())) throw invalidTokenError();
    return { body: { preferences: preferencesView(lead) } };
  });

  router.patch("/api/v1/leads/preferences", async (request) => {
    tokenLimiterGuard(tokenLimiter, request);
    const token = tokenFromBody(request.body);
    const lead = resolveToken(request, token);
    if (!lead) throw invalidTokenError();
    if (pendingTokenExpired(lead, request.now().getTime())) throw invalidTokenError();
    if (lead.status === "unsubscribed") {
      throw new ApiError(
        409,
        "unsubscribed",
        "This subscription is unsubscribed. Sign up again to resubscribe.",
      );
    }
    const interests = normalizeInterests(isRecord(request.body) ? request.body.interests : undefined);
    const updated = request.repo.updateLeadInterests(lead.id, interests);
    return { body: { preferences: preferencesView(updated ?? lead) } };
  });

  router.post("/api/v1/leads/unsubscribe", async (request) => {
    tokenLimiterGuard(tokenLimiter, request);
    const token = tokenFromBody(request.body);
    const lead = resolveToken(request, token);
    if (!lead) throw invalidTokenError();
    const updated =
      lead.status === "unsubscribed"
        ? lead
        : request.repo.updateLeadConsent(lead.id, {
            status: "unsubscribed" satisfies LeadStatus,
            unsubscribedAt: new Date(request.now().getTime()).toISOString(),
          });
    const current = updated ?? lead;
    return {
      body: {
        lead: {
          email: maskLeadEmail(current.email),
          source: current.source,
          interests: current.interests,
          status: current.status,
          unsubscribedAt: current.unsubscribedAt,
        },
      },
    };
  });
}
