/**
 * Hosted-subscription entitlement truth.
 *
 * Razorpay owns the plan, the price, the mandate and every charge. This module
 * owns exactly one decision - "may this workspace use the paid features?" - and
 * the state machine that keeps the local mirror honest when signed events
 * arrive late, twice, or not at all.
 *
 * Three rules, each of which has a specific failure it prevents:
 *
 *  1. A missing `current_end` means no access. It can never read as "paid
 *     forever", which is the bug the Stripe-era code was hardened against.
 *  2. `cancelled` / `completed` / `expired` never extend: access runs to the
 *     paid period end and stops, with no grace added on top.
 *  3. Grace covers late deliveries (`pending`, `halted`, `active`), never a
 *     cancellation, so cancelling cannot accidentally buy two free days.
 */

import type { AppContext } from "../http/context.ts";
import type { WorkspaceEntitlementRow } from "../types.ts";

export const DEFAULT_GRACE_DAYS = 2;
const DAY_MS = 86_400_000;

/** Provider states after which the paid term cannot be extended. */
const NO_GRACE_STATUSES = new Set(["cancelled", "canceled", "completed", "expired"]);

function statusOf(entitlement: Pick<WorkspaceEntitlementRow, "providerStatus">): string {
  return entitlement.providerStatus.trim().toLowerCase();
}

function parsedMs(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The instant access stops for this row. `null` means "the provider has not
 * told us a paid period", which grants nothing.
 */
export function entitlementAccessEndsAtMs(
  entitlement: Pick<WorkspaceEntitlementRow, "providerStatus" | "currentEnd" | "graceDays"> | undefined,
): number | null {
  if (!entitlement) return null;
  const end = parsedMs(entitlement.currentEnd);
  if (end === null) return null;
  if (NO_GRACE_STATUSES.has(statusOf(entitlement))) return end;
  const graceDays =
    Number.isFinite(entitlement.graceDays) && entitlement.graceDays >= 0
      ? entitlement.graceDays
      : DEFAULT_GRACE_DAYS;
  return end + graceDays * DAY_MS;
}

/**
 * The only predicate that answers "may this workspace use the paid features?".
 * Callers pass the cached row; the provider is never consulted on the request
 * path, so a provider outage cannot revoke a paying customer mid-session.
 */
export function hasPaidAccess(
  entitlement: WorkspaceEntitlementRow | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!entitlement) return false;
  const endsAt = entitlementAccessEndsAtMs(entitlement);
  return endsAt !== null && nowMs < endsAt;
}

/** The subset of a row that a webhook transition reads. */
export interface EntitlementState {
  providerStatus: string;
  currentEnd: string | null;
  paidCount: number;
}

export interface SubscriptionTransition {
  /** False when the event is real but must not move the local state. */
  applied: boolean;
  reason?: string;
  state: EntitlementState;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function integer(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/** Seconds-since-epoch or ISO string from a provider payload, in milliseconds. */
function timestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1_000_000_000_000 ? value : value * 1000;
  }
  if (typeof value === "string" && value.length > 0) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return timestampMs(asNumber);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** The paid cycle end on a Razorpay subscription object. */
function subscriptionEndMs(entity: Record<string, unknown>): number | null {
  for (const candidate of [entity.current_end, entity.period_end, entity.charge_at_end]) {
    const ms = timestampMs(candidate);
    if (ms !== null) return ms;
  }
  return null;
}

/** The paid cycle end on a Razorpay invoice object. */
export function invoiceEndMs(entity: Record<string, unknown>): number | null {
  const period = record(entity.period);
  for (const candidate of [entity.billing_end, entity.current_end, entity.period_end, period.end]) {
    const ms = timestampMs(candidate);
    if (ms !== null) return ms;
  }
  return null;
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** Later of two optional instants; never moves a stored term backwards. */
function latestMs(localIso: string | null, candidateMs: number | null): number | null {
  const localMs = parsedMs(localIso);
  if (localMs === null) return candidateMs;
  if (candidateMs === null) return localMs;
  return Math.max(localMs, candidateMs);
}

const STATUS_BY_EVENT: Record<string, string> = {
  "subscription.authenticated": "authenticated",
  "subscription.activated": "active",
  "subscription.charged": "active",
  "subscription.pending": "pending",
  "subscription.halted": "halted",
  "subscription.paused": "paused",
  "subscription.resumed": "active",
  "subscription.cancelled": "cancelled",
  "subscription.completed": "completed",
};

/**
 * The §6.2 table as a pure function.
 *
 * `local` is the row before the event. `entity` is the Razorpay subscription
 * object. The returned state is only written when `applied` is true; a stale
 * `subscription.charged` still gets recorded by the webhook log but must never
 * rewind `paid_count` or `current_end`.
 */
export function nextSubscriptionState(input: {
  eventType: string;
  entity: Record<string, unknown>;
  local?: EntitlementState;
}): SubscriptionTransition {
  const { eventType, entity, local } = input;
  const payloadStatus = text(entity.status)?.toLowerCase();
  const localStatus = local?.providerStatus ?? "";
  const candidateEnd = subscriptionEndMs(entity);
  const payloadPaid = integer(entity.paid_count);
  const localPaid = local?.paidCount ?? 0;

  // `updated` refreshes fields without changing the state we act on.
  const nextStatus =
    eventType === "subscription.updated"
      ? localStatus || payloadStatus || "updated"
      : STATUS_BY_EVENT[eventType] ?? payloadStatus;

  if (!nextStatus) {
    return {
      applied: false,
      reason: "unknown_subscription_event",
      state: { providerStatus: localStatus || "unknown", currentEnd: local?.currentEnd ?? null, paidCount: localPaid },
    };
  }

  const state = (overrides: Partial<EntitlementState>): EntitlementState => ({
    providerStatus: nextStatus,
    currentEnd: local?.currentEnd ?? null,
    paidCount: localPaid,
    ...overrides,
  });

  switch (eventType) {
    case "subscription.charged": {
      // The only monotonic field Razorpay gives us. A lower count means this
      // event is older than one already applied.
      if (payloadPaid !== null && payloadPaid <= localPaid) {
        return { applied: false, reason: "stale_paid_count", state: state({}) };
      }
      return {
        applied: true,
        state: state({
          providerStatus: "active",
          currentEnd: isoOrNull(latestMs(local?.currentEnd ?? null, candidateEnd)),
          paidCount: payloadPaid ?? localPaid,
        }),
      };
    }
    case "subscription.authenticated": {
      return {
        applied: true,
        state: state({
          currentEnd: isoOrNull(latestMs(local?.currentEnd ?? null, candidateEnd)),
          paidCount: payloadPaid === null ? localPaid : Math.max(localPaid, payloadPaid),
        }),
      };
    }
    case "subscription.activated":
    case "subscription.resumed":
    case "subscription.updated": {
      return {
        applied: true,
        state: state({
          currentEnd: isoOrNull(latestMs(local?.currentEnd ?? null, candidateEnd)),
          paidCount: payloadPaid === null ? localPaid : Math.max(localPaid, payloadPaid),
        }),
      };
    }
    case "subscription.pending":
    case "subscription.halted": {
      // Never shorten a term that was already paid for: a late failure notice
      // must not cut off a customer mid-cycle.
      return {
        applied: true,
        state: state({
          currentEnd: isoOrNull(latestMs(local?.currentEnd ?? null, candidateEnd)),
        }),
      };
    }
    case "subscription.paused": {
      // Pause bounds access; it does not buy extra time.
      return { applied: true, state: state({ currentEnd: local?.currentEnd ?? null }) };
    }
    case "subscription.cancelled":
    case "subscription.completed": {
      // Cancellation ends access at the period already paid for and never
      // extends it, even if the payload carries a later date.
      const end = parsedMs(local?.currentEnd ?? null) === null
        ? isoOrNull(candidateEnd)
        : local?.currentEnd ?? null;
      return { applied: true, state: state({ currentEnd: end }) };
    }
    default:
      return { applied: false, reason: "unhandled_subscription_event", state: state({}) };
  }
}

/**
 * `invoice.paid` only corroborates a term: it can move `current_end` forward,
 * never backwards, and it never changes the subscription status.
 */
export function nextInvoiceState(input: {
  entity: Record<string, unknown>;
  local: EntitlementState;
}): SubscriptionTransition {
  const candidateEnd = invoiceEndMs(input.entity);
  const localEnd = parsedMs(input.local.currentEnd);
  if (candidateEnd === null || (localEnd !== null && candidateEnd <= localEnd)) {
    return { applied: false, reason: "invoice_term_not_later", state: input.local };
  }
  return {
    applied: true,
    state: {
      providerStatus: input.local.providerStatus,
      currentEnd: isoOrNull(candidateEnd),
      paidCount: input.local.paidCount,
    },
  };
}

/** The status a lapsed/ended subscription leaves on the workspace plan row. */
export function downgradedPlanStatus(providerStatus: string): string {
  const normalized = providerStatus.trim().toLowerCase();
  if (normalized === "cancelled" || normalized === "canceled") return "canceled";
  return "expired";
}

/**
 * Write the entitlement and mirror it onto `workspace_plans`, which is still
 * what seat caps and the chat quota gate read.
 *
 * The mirror only runs once the provider has told us a term. A subscription in
 * `created` has no paid period yet, and downgrading the workspace on that basis
 * would silently cancel an unrelated pilot the same workspace had bought.
 */
export function recordEntitlement(
  ctx: AppContext,
  input: Parameters<AppContext["repo"]["upsertWorkspaceEntitlement"]>[0],
): WorkspaceEntitlementRow {
  // The mirror and the plan row must move together: a crash between them would
  // leave a workspace paid in one table and community in the other until the
  // next reconciliation sweep.
  const db = ctx.repo.db;
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = ctx.repo.upsertWorkspaceEntitlement(input);
    syncPlanFromEntitlement(ctx, row);
    db.exec("COMMIT");
    return row;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // transaction was already closed
    }
    throw error;
  }
}

/** Provider truth → local plan row. Never grants a term the provider did not report. */
export function syncPlanFromEntitlement(ctx: AppContext, row: WorkspaceEntitlementRow): void {
  const nowMs = ctx.now().getTime();
  const endsAt = entitlementAccessEndsAtMs(row);
  if (endsAt === null) return;
  const updatedAt = ctx.now().toISOString();
  if (nowMs < endsAt) {
    ctx.repo.upgradeWorkspacePlan({
      workspaceId: row.workspaceId,
      plan: row.plan || "team",
      provider: row.provider,
      externalSubscriptionId: row.subscriptionId,
      expiresAt: new Date(endsAt).toISOString(),
      updatedAt,
    });
    return;
  }
  ctx.repo.downgradeWorkspacePlan({
    workspaceId: row.workspaceId,
    status: downgradedPlanStatus(row.providerStatus),
    updatedAt,
  });
}

/** Read-only shape for the billing status panel. */
export function entitlementView(entitlement: WorkspaceEntitlementRow | undefined, nowMs: number) {
  if (!entitlement) return null;
  return {
    plan: entitlement.plan,
    provider: entitlement.provider,
    subscriptionId: entitlement.subscriptionId,
    providerStatus: entitlement.providerStatus,
    currentEnd: entitlement.currentEnd,
    paidCount: entitlement.paidCount,
    graceDays: entitlement.graceDays,
    accessEndsAt:
      entitlementAccessEndsAtMs(entitlement) === null
        ? null
        : new Date(entitlementAccessEndsAtMs(entitlement) as number).toISOString(),
    hasPaidAccess: hasPaidAccess(entitlement, nowMs),
    lastEventId: entitlement.lastEventId,
    lastSyncedAt: entitlement.lastSyncedAt,
    updatedAt: entitlement.updatedAt,
  };
}
