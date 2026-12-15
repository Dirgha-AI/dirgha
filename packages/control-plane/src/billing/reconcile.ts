/**
 * Subscription reconciliation: the sweep that makes a hosted billing rail safe.
 *
 * A webhook endpoint that fails for 24 hours is disabled by Razorpay, and a
 * renewal that never arrives is indistinguishable from a customer who stopped
 * paying. Each run fetches every cached subscription and compares it with the
 * provider's authoritative state. The provider always wins — with three
 * exceptions, where guessing would be worse than flagging:
 *
 *  1. The payload does not provably describe the subscription we asked about
 *     (a different or missing id): it is flagged, never applied. A swapped
 *     payload must not be able to cancel a paying customer.
 *  2. The provider status is missing or not a status we know: flagged. An
 *     unrecognised string is not evidence either way about entitlement.
 *  3. An entitled status (`active`/`authenticated`) arrives with no paid
 *     period while the cached row has one: the term cannot be verified, so
 *     the cached term is neither extended nor cut — flagged for a human.
 *
 * Every decided repair, every flag, and every failed provider read writes one
 * append-only audit record (`billing_reconciliation_audit`). A decidable
 * no-drift check writes no audit row, but does refresh `last_synced_at`: that
 * stamp is what entitlement-age metrics/alerts measure, so a row the sweep
 * verified today must not look stale tomorrow. Run on a schedule by
 * `scheduler.ts`; safe to call on demand because a second run over unchanged
 * provider state repairs and flags nothing new.
 */

import type { AppContext } from "../http/context.ts";
import type {
  BillingReconciliationAuditRow,
  BillingReconciliationDirection,
  WorkspaceEntitlementRow,
} from "../types.ts";
import { newId } from "../lib/crypto.ts";
import { hasPaidAccess, recordEntitlement } from "./entitlements.ts";
import { RazorpayApiError, fetchRazorpaySubscription } from "./razorpay-api.ts";

export interface EntitlementDrift {
  workspaceId: string;
  subscriptionId: string;
  fromStatus: string;
  toStatus: string;
  fromCurrentEnd: string | null;
  toCurrentEnd: string | null;
  /** How the repair moved paid access at repair time. */
  direction: BillingReconciliationDirection;
}

/** A provider/local disagreement the reconciler must not guess at. */
export interface ReconciliationMismatch {
  workspaceId: string;
  subscriptionId: string;
  /** Bounded code: `subscription_id_mismatch`, `provider_status_unknown`, … */
  reason: string;
  localStatus: string;
  providerStatus: string | null;
  localCurrentEnd: string | null;
  providerCurrentEnd: string | null;
}

export interface ReconciliationReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  checked: number;
  repaired: number;
  /** Rows whose provider state differed from the cache: repairs + unresolved flags. */
  drifted: number;
  /** Drift in the unsafe direction: we said paid, the provider did not. */
  unsafe: EntitlementDrift[];
  failed: Array<{ workspaceId: string; subscriptionId: string; error: string }>;
  /** Mismatches flagged for a human; the cached row was left untouched. */
  unresolved: ReconciliationMismatch[];
  /** Audit records written by this run, in the order they were appended. */
  audits: BillingReconciliationAuditRow[];
}

export interface ReconcileOptions {
  /** Injectable for tests; defaults to the live Razorpay GET. */
  fetchSubscription?: (subscriptionId: string) => Promise<Record<string, unknown>>;
}

/** Provider statuses after which the paid term cannot be extended. */
const TERMINAL_PROVIDER_STATUSES = new Set(["cancelled", "canceled", "completed", "expired"]);

/** Statuses that claim a paid period exists; without one reported, the term is unverifiable. */
const TERM_REQUIRING_STATUSES = new Set(["active", "authenticated"]);

/** Every Razorpay subscription status this reconciler can decide about. */
const KNOWN_PROVIDER_STATUSES = new Set([
  "created",
  "authenticated",
  "active",
  "pending",
  "halted",
  "paused",
  "cancelled",
  "canceled",
  "completed",
  "expired",
]);

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parsedMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1_000_000_000_000 ? value : value * 1000;
  }
  if (typeof value === "string" && value.length > 0) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return parsedMs(asNumber);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function providerEnd(entity: Record<string, unknown>): string | null {
  // `current_end` is the paid cycle. `end_at` on a Razorpay subscription is the
  // end of the whole mandate (up to 1200 cycles) and must never be used as a
  // paid period, or reconciliation would mint decades of access.
  for (const candidate of [entity.current_end, entity.period_end]) {
    const ms = parsedMs(candidate);
    if (ms !== null) return new Date(ms).toISOString();
  }
  return null;
}

function paidCountOrNull(entity: Record<string, unknown>): number | null {
  const value = entity.paid_count;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

function paidCountOf(entity: Record<string, unknown>): number {
  return paidCountOrNull(entity) ?? 0;
}

type ReconcileOutcome =
  | { kind: "unchanged"; row: WorkspaceEntitlementRow }
  | {
      kind: "repaired";
      row: WorkspaceEntitlementRow;
      drift: EntitlementDrift;
      reason: string;
    }
  | { kind: "unresolved"; mismatch: ReconciliationMismatch; providerPaidCount: number | null };

function unresolved(
  local: WorkspaceEntitlementRow,
  reason: string,
  providerStatus: string | null,
  providerCurrentEnd: string | null,
  providerPaidCount: number | null,
): ReconcileOutcome {
  return {
    kind: "unresolved",
    providerPaidCount,
    mismatch: {
      workspaceId: local.workspaceId,
      subscriptionId: local.subscriptionId ?? "",
      reason,
      localStatus: local.providerStatus,
      providerStatus,
      localCurrentEnd: local.currentEnd,
      providerCurrentEnd,
    },
  };
}

/**
 * Decide one cached row against the provider entity.
 *
 * Status always follows the provider when the payload is decidable. The term
 * is adopted only when the provider reports one for a terminal/non-terminal
 * status where a missing period has a safe meaning (terminal: access ends at
 * the already-paid end; halted/pending/paused/created: the cached end stands,
 * never extended). An entitled status with no reported period and a cached
 * period present is the undecidable case: neither extending nor cutting a
 * term the provider did not confirm.
 */
function reconcileOne(
  ctx: AppContext,
  local: WorkspaceEntitlementRow,
  entity: Record<string, unknown>,
  nowMs: number,
  nowIso: string,
): ReconcileOutcome {
  const subscriptionId = local.subscriptionId ?? "";
  const providerId = text(entity.id);
  const providerPaidCount = paidCountOrNull(entity);
  const periodEnd = providerEnd(entity);
  const rawStatus = text(entity.status);
  const providerStatus = rawStatus?.toLowerCase() ?? null;

  // Identity first: a payload that does not provably describe this
  // subscription is untrusted in every field, status included.
  if (providerId === undefined) {
    return unresolved(local, "provider_subscription_id_missing", providerStatus, periodEnd, providerPaidCount);
  }
  if (providerId !== subscriptionId) {
    return unresolved(local, "subscription_id_mismatch", providerStatus, periodEnd, providerPaidCount);
  }
  if (providerStatus === null) {
    return unresolved(local, "provider_status_missing", null, periodEnd, providerPaidCount);
  }
  if (!KNOWN_PROVIDER_STATUSES.has(providerStatus)) {
    return unresolved(local, "provider_status_unknown", providerStatus, periodEnd, providerPaidCount);
  }
  if (
    TERM_REQUIRING_STATUSES.has(providerStatus) &&
    periodEnd === null &&
    local.currentEnd !== null
  ) {
    return unresolved(local, "provider_period_missing", providerStatus, null, providerPaidCount);
  }

  const nextEnd = periodEnd ?? local.currentEnd;
  const nextPaid = Math.max(local.paidCount, paidCountOf(entity));
  // Grace covers a late event, never a period the provider says has already
  // ended. Mirroring a closed term with local grace would keep granting access
  // after the provider stopped paying for it.
  const nextGraceDays =
    periodEnd !== null && Date.parse(periodEnd) <= nowMs ? 0 : local.graceDays;

  const statusChanged = providerStatus !== local.providerStatus;
  const endChanged = nextEnd !== local.currentEnd;
  const paidChanged = nextPaid !== local.paidCount;

  if (!statusChanged && !endChanged && !paidChanged) {
    // Verified against the provider just now: refresh the sync stamp so
    // entitlement age measures time since verification, not time since the
    // row last happened to change. No audit row — nothing was decided.
    if (local.lastSyncedAt === nowIso) return { kind: "unchanged", row: local };
    const row = recordEntitlement(ctx, {
      workspaceId: local.workspaceId,
      provider: local.provider,
      plan: local.plan,
      subscriptionId: local.subscriptionId,
      providerStatus: local.providerStatus,
      currentEnd: local.currentEnd,
      paidCount: local.paidCount,
      graceDays: local.graceDays,
      lastSyncedAt: nowIso,
      updatedAt: nowIso,
    });
    return { kind: "unchanged", row };
  }

  const row = recordEntitlement(ctx, {
    workspaceId: local.workspaceId,
    provider: local.provider,
    plan: local.plan,
    subscriptionId: local.subscriptionId,
    providerStatus,
    currentEnd: nextEnd,
    paidCount: nextPaid,
    graceDays: nextGraceDays,
    lastSyncedAt: nowIso,
    updatedAt: nowIso,
  });

  const accessBefore = hasPaidAccess(local, nowMs);
  const accessAfter = hasPaidAccess(row, nowMs);
  const direction: BillingReconciliationDirection =
    !accessBefore && accessAfter ? "grant" : accessBefore && !accessAfter ? "revoke" : "update";
  const reason = statusChanged
    ? "provider_status_changed"
    : endChanged
      ? "provider_period_end_changed"
      : "provider_paid_count_changed";

  return {
    kind: "repaired",
    row,
    reason,
    drift: {
      workspaceId: local.workspaceId,
      subscriptionId,
      fromStatus: local.providerStatus,
      toStatus: providerStatus,
      fromCurrentEnd: local.currentEnd,
      toCurrentEnd: nextEnd,
      direction,
    },
  };
}

function writeAudit(
  ctx: AppContext,
  runId: string,
  checkedAt: string,
  audits: BillingReconciliationAuditRow[],
  input: Omit<BillingReconciliationAuditRow, "id" | "runId" | "checkedAt" | "createdAt">,
): BillingReconciliationAuditRow {
  const row = ctx.repo.recordBillingReconciliationAudit({
    ...input,
    id: newId("bra"),
    runId,
    checkedAt,
    createdAt: checkedAt,
  });
  audits.push(row);
  return row;
}

/**
 * Run the sweep. Safe to call on a schedule; it never throws for one bad row,
 * because a reconciler that dies on the first provider hiccup is worse than
 * none at all. A completed run records itself into the metrics registry when
 * the context carries one, so `/metrics` and the billing alerts always have a
 * last-run timestamp and an entitlement-age stamp to read.
 */
export async function reconcileEntitlements(
  ctx: AppContext,
  options: ReconcileOptions = {},
): Promise<ReconciliationReport> {
  const fetchSubscription =
    options.fetchSubscription ??
    ((id: string) => fetchRazorpaySubscription(ctx.config.billing, id));

  const runId = newId("brc");
  const startedAt = ctx.now();
  const nowMs = startedAt.getTime();
  const nowIso = startedAt.toISOString();
  const report: ReconciliationReport = {
    runId,
    startedAt: nowIso,
    finishedAt: nowIso,
    checked: 0,
    repaired: 0,
    drifted: 0,
    unsafe: [],
    failed: [],
    unresolved: [],
    audits: [],
  };
  const repairedByDirection: Record<BillingReconciliationDirection, number> = {
    grant: 0,
    revoke: 0,
    update: 0,
  };
  // Stalest verification stamp across rows after this run. Rows the run
  // verified (repaired or confirmed unchanged) carry `nowIso`; rows it could
  // not decide or could not read keep their previous stamp, so their age
  // keeps growing until a run finally decides them.
  let stalestMs: number | null = null;
  const considerStalest = (iso: string | null): void => {
    if (iso === null) return;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return;
    stalestMs = stalestMs === null ? ms : Math.min(stalestMs, ms);
  };

  const rows = ctx.repo.listWorkspaceEntitlementsWithSubscription();

  for (const local of rows) {
    const subscriptionId = local.subscriptionId;
    if (!subscriptionId) continue;
    report.checked += 1;
    const localSyncedIso = local.lastSyncedAt ?? local.updatedAt;
    try {
      const entity = record(await fetchSubscription(subscriptionId));
      const outcome = reconcileOne(ctx, local, entity, nowMs, nowIso);
      if (outcome.kind === "unresolved") {
        const mismatch = outcome.mismatch;
        writeAudit(ctx, runId, nowIso, report.audits, {
          workspaceId: local.workspaceId,
          provider: local.provider,
          subscriptionId,
          action: "unresolved",
          direction: null,
          reason: mismatch.reason,
          fromStatus: local.providerStatus,
          toStatus: mismatch.providerStatus,
          fromCurrentEnd: local.currentEnd,
          toCurrentEnd: mismatch.providerCurrentEnd,
          fromPaidCount: local.paidCount,
          toPaidCount: outcome.providerPaidCount,
        });
        report.unresolved.push(mismatch);
        report.drifted += 1;
        considerStalest(localSyncedIso);
        continue;
      }
      if (outcome.kind === "unchanged") {
        considerStalest(nowIso);
        continue;
      }
      writeAudit(ctx, runId, nowIso, report.audits, {
        workspaceId: local.workspaceId,
        provider: local.provider,
        subscriptionId,
        action: "repaired",
        direction: outcome.drift.direction,
        reason: outcome.reason,
        fromStatus: outcome.drift.fromStatus,
        toStatus: outcome.drift.toStatus,
        fromCurrentEnd: outcome.drift.fromCurrentEnd,
        toCurrentEnd: outcome.drift.toCurrentEnd,
        fromPaidCount: local.paidCount,
        toPaidCount: outcome.row.paidCount,
      });
      report.repaired += 1;
      report.drifted += 1;
      repairedByDirection[outcome.drift.direction] += 1;
      if (outcome.drift.direction === "revoke") report.unsafe.push(outcome.drift);
      considerStalest(nowIso);
    } catch (error) {
      const code =
        error instanceof RazorpayApiError
          ? error.code
          : error instanceof Error
            ? error.message
            : String(error);
      report.failed.push({ workspaceId: local.workspaceId, subscriptionId, error: code });
      try {
        writeAudit(ctx, runId, nowIso, report.audits, {
          workspaceId: local.workspaceId,
          provider: local.provider,
          subscriptionId,
          action: "failed",
          direction: null,
          reason: code.slice(0, 200),
          fromStatus: local.providerStatus,
          toStatus: null,
          fromCurrentEnd: local.currentEnd,
          toCurrentEnd: null,
          fromPaidCount: local.paidCount,
          toPaidCount: null,
        });
      } catch {
        // The sweep must not die because its own audit write did; the failed
        // provider read is already on the report and in the metrics run count.
      }
      considerStalest(localSyncedIso);
    }
  }

  const finishedAt = ctx.now().toISOString();
  report.finishedAt = finishedAt;
  const stalestIso =
    stalestMs === null ? finishedAt : new Date(stalestMs).toISOString();
  ctx.metrics?.recordBillingReconciliation({
    driftFound: report.drifted,
    repairedByDirection,
    unresolved: report.unresolved.length,
    entitlementStalestLastSyncedAt: stalestIso,
    lastRunAt: finishedAt,
  });

  return report;
}
