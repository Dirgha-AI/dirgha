/**
 * Workspace quotas: explicit, data-driven limits plus the arithmetic over real
 * rows.
 *
 * Members are bounded by the plan's seat entitlement (`workspace_plans.seats`,
 * the same number `workspaces/seats.ts` reports), while API tokens, traces per
 * UTC day and pending approvals carry their own per-plan numbers here. Usage is
 * always counted from the tables at the moment of the check, never cached, so a
 * delete frees a slot immediately and a quota cannot drift from reality.
 *
 * Callers enforce with `assertWithinQuota`, which fails closed with a `403
 * quota_exceeded` carrying the dimension, limit and current use. The helper is
 * deliberately separate from any one route: a slice that creates members,
 * tokens, traces or approvals calls it before the write.
 */

import type { Repository } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";

export type QuotaDimension = "members" | "apiTokens" | "tracesPerDay" | "pendingApprovals";

export const QUOTA_DIMENSIONS: readonly QuotaDimension[] = [
  "members",
  "apiTokens",
  "tracesPerDay",
  "pendingApprovals",
];

export interface WorkspaceQuotaLimits {
  /** Seats, from the plan entitlement. */
  members: number;
  apiTokens: number;
  /** Traces accepted per UTC calendar day. */
  tracesPerDay: number;
  pendingApprovals: number;
}

export interface WorkspaceQuotaUsage {
  members: number;
  apiTokens: number;
  tracesPerDay: number;
  pendingApprovals: number;
}

export interface QuotaCheck {
  dimension: QuotaDimension;
  limit: number;
  used: number;
  /** Units the caller intends to add on top of `used` (default 1). */
  requested: number;
  remaining: number;
  allowed: boolean;
}

export interface WorkspaceQuotaSnapshot {
  workspaceId: string;
  plan: string;
  limits: WorkspaceQuotaLimits;
  usage: WorkspaceQuotaUsage;
  remaining: WorkspaceQuotaUsage;
}

interface PlanQuota {
  apiTokens: number;
  tracesPerDay: number;
  pendingApprovals: number;
}

/**
 * The one place the non-seat limits are stated. An unknown plan gets the
 * community numbers rather than an unlimited tier, matching `seatLimitForPlan`.
 */
const PLAN_QUOTAS: Record<string, PlanQuota> = {
  community: { apiTokens: 10, tracesPerDay: 1_000, pendingApprovals: 25 },
  pilot: { apiTokens: 25, tracesPerDay: 5_000, pendingApprovals: 50 },
  team: { apiTokens: 100, tracesPerDay: 25_000, pendingApprovals: 200 },
  /** Large but finite: a quota that never trips is not a quota. */
  enterprise: { apiTokens: 1_000, tracesPerDay: 250_000, pendingApprovals: 1_000 },
};

const COMMUNITY_QUOTA = PLAN_QUOTAS.community as PlanQuota;

export function quotaLimitsForPlan(
  plan: string,
  seats: number,
  selfHostedSeatLimit: number | null = null,
): WorkspaceQuotaLimits {
  const quotas = PLAN_QUOTAS[plan] ?? COMMUNITY_QUOTA;
  const memberLimit =
    plan === "community" && selfHostedSeatLimit !== null ? selfHostedSeatLimit : seats;
  return {
    members: memberLimit,
    apiTokens: quotas.apiTokens,
    tracesPerDay: quotas.tracesPerDay,
    pendingApprovals: quotas.pendingApprovals,
  };
}

/** The plan row is read, not assumed, so an upgrade changes the limits at once. */
export function workspaceQuotaLimits(
  repo: Repository,
  workspaceId: string,
  nowIso: string,
  selfHostedSeatLimit: number | null = null,
): WorkspaceQuotaLimits {
  const plan = repo.ensureWorkspacePlan(workspaceId, nowIso);
  return quotaLimitsForPlan(plan.plan, plan.seats, selfHostedSeatLimit);
}

function count(sql: string, repo: Repository, workspaceId: string, ...params: string[]): number {
  const row = repo.db
    .prepare(sql)
    .get(workspaceId, ...params) as Record<string, unknown> | undefined;
  const total = Number(row?.total ?? 0);
  return Number.isFinite(total) && total > 0 ? Math.trunc(total) : 0;
}

/** UTC day boundaries for the `tracesPerDay` window; ISO strings sort as instants. */
export function utcDayBounds(nowIso: string): { start: string; end: string } {
  const now = new Date(nowIso);
  const start = new Date(now.getTime());
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start.getTime());
  end.setUTCDate(end.getUTCDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

export function workspaceQuotaUsage(
  repo: Repository,
  workspaceId: string,
  nowIso: string,
): WorkspaceQuotaUsage {
  const day = utcDayBounds(nowIso);
  return {
    members: repo.countMembers(workspaceId),
    apiTokens: count(
      "SELECT COUNT(*) AS total FROM api_tokens WHERE workspace_id = ? AND revoked_at IS NULL",
      repo,
      workspaceId,
    ),
    tracesPerDay: count(
      "SELECT COUNT(*) AS total FROM traces WHERE workspace_id = ? AND created_at >= ? AND created_at < ?",
      repo,
      workspaceId,
      day.start,
      day.end,
    ),
    pendingApprovals: count(
      "SELECT COUNT(*) AS total FROM approvals WHERE workspace_id = ? AND status = 'pending'",
      repo,
      workspaceId,
    ),
  };
}

export function checkQuota(
  repo: Repository,
  workspaceId: string,
  dimension: QuotaDimension,
  nowIso: string,
  options: { requested?: number; selfHostedSeatLimit?: number | null } = {},
): QuotaCheck {
  const requested = Math.max(Math.trunc(options.requested ?? 1), 0);
  const limits = workspaceQuotaLimits(repo, workspaceId, nowIso, options.selfHostedSeatLimit ?? null);
  const usage = workspaceQuotaUsage(repo, workspaceId, nowIso);
  const limit = limits[dimension];
  const used = usage[dimension];
  return {
    dimension,
    limit,
    used,
    requested,
    remaining: Math.max(limit - used, 0),
    allowed: used + requested <= limit,
  };
}

/**
 * Fail closed when the write would exceed the quota. `requested` defaults to
 * one; pass the batch size when adding several rows at once.
 */
export function assertWithinQuota(
  repo: Repository,
  workspaceId: string,
  dimension: QuotaDimension,
  nowIso: string,
  options: { requested?: number; selfHostedSeatLimit?: number | null } = {},
): QuotaCheck {
  const check = checkQuota(repo, workspaceId, dimension, nowIso, options);
  if (!check.allowed) {
    throw new ApiError(
      403,
      "quota_exceeded",
      `Workspace ${dimension} quota exceeded (${check.used}/${check.limit})`,
      {
        dimension,
        limit: check.limit,
        used: check.used,
        requested: check.requested,
      },
    );
  }
  return check;
}

export function quotaSnapshot(
  repo: Repository,
  workspaceId: string,
  nowIso: string,
  selfHostedSeatLimit: number | null = null,
): WorkspaceQuotaSnapshot {
  const plan = repo.ensureWorkspacePlan(workspaceId, nowIso);
  const limits = quotaLimitsForPlan(plan.plan, plan.seats, selfHostedSeatLimit);
  const usage = workspaceQuotaUsage(repo, workspaceId, nowIso);
  return {
    workspaceId,
    plan: plan.plan,
    limits,
    usage,
    remaining: {
      members: Math.max(limits.members - usage.members, 0),
      apiTokens: Math.max(limits.apiTokens - usage.apiTokens, 0),
      tracesPerDay: Math.max(limits.tracesPerDay - usage.tracesPerDay, 0),
      pendingApprovals: Math.max(limits.pendingApprovals - usage.pendingApprovals, 0),
    },
  };
}
