/**
 * Daily reconciliation: the step that makes a hosted billing rail safe.
 *
 * A webhook endpoint that fails for 24 hours is disabled by Razorpay, and a
 * renewal that never arrives is indistinguishable from a customer who stopped
 * paying. Once a day, fetch every subscription we cache and mirror the
 * provider's own status and paid period. The provider always wins; the local
 * row never gains a term the provider did not report.
 */

import type { AppContext } from "../http/context.ts";
import type { WorkspaceEntitlementRow } from "../types.ts";
import { hasPaidAccess, recordEntitlement } from "./entitlements.ts";
import { RazorpayApiError, fetchRazorpaySubscription } from "./razorpay-api.ts";

export interface EntitlementDrift {
  workspaceId: string;
  subscriptionId: string;
  fromStatus: string;
  toStatus: string;
  fromCurrentEnd: string | null;
  toCurrentEnd: string | null;
}

export interface ReconciliationReport {
  checked: number;
  repaired: number;
  drifted: number;
  /** Drift in the unsafe direction: we said paid, the provider did not. */
  unsafe: EntitlementDrift[];
  failed: Array<{ workspaceId: string; subscriptionId: string; error: string }>;
}

export interface ReconcileOptions {
  /** Injectable for tests; defaults to the live Razorpay GET. */
  fetchSubscription?: (subscriptionId: string) => Promise<Record<string, unknown>>;
}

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

function paidCountOf(entity: Record<string, unknown>): number {
  const value = entity.paid_count;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return 0;
}

/**
 * Mirror provider state into one cached row.
 *
 * Status always follows the provider. The term is adopted only when the
 * provider reports one, so an `active` subscription with no period end cannot
 * resurrect access that a missing term already denied.
 */
function reconcileOne(
  ctx: AppContext,
  local: WorkspaceEntitlementRow,
  entity: Record<string, unknown>,
): { row: WorkspaceEntitlementRow; drift: EntitlementDrift | null } {
  const providerPeriodEnd = providerEnd(entity);
  const providerStatus = (text(entity.status) ?? local.providerStatus).toLowerCase();
  const nextEnd = providerPeriodEnd ?? local.currentEnd;
  const nextPaid = Math.max(local.paidCount, paidCountOf(entity));
  // Grace covers a late event, never a period the provider says has already
  // ended. Mirroring a closed term with local grace would keep granting access
  // after the provider stopped paying for it.
  const nextGraceDays =
    providerPeriodEnd !== null && Date.parse(providerPeriodEnd) <= ctx.now().getTime()
      ? 0
      : local.graceDays;

  const statusChanged = providerStatus !== local.providerStatus;
  const endChanged = nextEnd !== local.currentEnd;
  const paidChanged = nextPaid !== local.paidCount;

  if (!statusChanged && !endChanged && !paidChanged) {
    return { row: local, drift: null };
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
    lastSyncedAt: ctx.now().toISOString(),
    updatedAt: ctx.now().toISOString(),
  });

  return {
    row,
    drift: {
      workspaceId: local.workspaceId,
      subscriptionId: local.subscriptionId ?? "",
      fromStatus: local.providerStatus,
      toStatus: providerStatus,
      fromCurrentEnd: local.currentEnd,
      toCurrentEnd: nextEnd,
    },
  };
}

/**
 * Run the sweep. Safe to call on a schedule; it never throws for one bad row,
 * because a reconciler that dies on the first provider hiccup is worse than
 * none at all.
 */
export async function reconcileEntitlements(
  ctx: AppContext,
  options: ReconcileOptions = {},
): Promise<ReconciliationReport> {
  const fetchSubscription =
    options.fetchSubscription ??
    ((id: string) => fetchRazorpaySubscription(ctx.config.billing, id));

  const report: ReconciliationReport = { checked: 0, repaired: 0, drifted: 0, unsafe: [], failed: [] };
  const rows = ctx.repo.listWorkspaceEntitlementsWithSubscription();

  for (const local of rows) {
    const subscriptionId = local.subscriptionId;
    if (!subscriptionId) continue;
    report.checked += 1;
    const accessBefore = hasPaidAccess(local, ctx.now().getTime());
    try {
      const entity = record(await fetchSubscription(subscriptionId));
      const result = reconcileOne(ctx, local, entity);
      if (!result.drift) continue;
      report.repaired += 1;
      report.drifted += 1;
      const accessAfter = hasPaidAccess(result.row, ctx.now().getTime());
      if (accessBefore && !accessAfter) report.unsafe.push(result.drift);
    } catch (error) {
      report.failed.push({
        workspaceId: local.workspaceId,
        subscriptionId,
        error: error instanceof RazorpayApiError ? error.code : error instanceof Error ? error.message : String(error),
      });
    }
  }

  return report;
}
