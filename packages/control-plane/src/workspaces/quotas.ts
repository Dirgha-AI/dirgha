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
 *
 * Two families of dimension live here and differ in what exceeding them means:
 *
 *  - *Capacity* (`members`, `apiTokens`, `tracesPerDay`, `pendingApprovals`)
 *    bounds a stored row count. Crossing it is a `403 quota_exceeded`: the
 *    workspace is full, and waiting does not help.
 *  - *Enforcement* (`requestsPerDay`, `runsPerDay`, `concurrentJobs`,
 *    `storageBytes`) bounds work the workspace asks the control plane to do.
 *    Crossing it is a `429 plan_quota_exceeded` with a reset hint, because the
 *    limit is a rate over a window: the same request succeeds after the window
 *    rolls. `enforcePlanQuota` refuses the work and states when to retry; it is
 *    called from the request path itself, from automation run admission and
 *    from artifact publish.
 *
 * Every limit is finite, including enterprise. A quota that never trips is not
 * a quota, and an unknown plan gets the community numbers rather than an
 * unlimited tier.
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
  /** Authenticated workspace requests accepted per UTC calendar day. */
  requestsPerDay: number;
  /** Automation (and other queued job) runs admitted per UTC calendar day. */
  runsPerDay: number;
  /** Runs executing (`running`) at the moment work is admitted. */
  concurrentJobs: number;
  /** Durable bytes the workspace uploaded (artifacts, evidence, run records). */
  storageBytes: number;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

/**
 * The one place the non-seat limits are stated. An unknown plan gets the
 * community numbers rather than an unlimited tier, matching `seatLimitForPlan`.
 * Enterprise is large but finite.
 */
const PLAN_QUOTAS: Record<string, PlanQuota> = {
  community: {
    apiTokens: 10,
    tracesPerDay: 1_000,
    pendingApprovals: 25,
    requestsPerDay: 25_000,
    runsPerDay: 200,
    concurrentJobs: 4,
    storageBytes: 32 * MB,
  },
  pilot: {
    apiTokens: 25,
    tracesPerDay: 5_000,
    pendingApprovals: 50,
    requestsPerDay: 100_000,
    runsPerDay: 1_000,
    concurrentJobs: 10,
    storageBytes: 1 * GB,
  },
  team: {
    apiTokens: 100,
    tracesPerDay: 25_000,
    pendingApprovals: 200,
    requestsPerDay: 500_000,
    runsPerDay: 5_000,
    concurrentJobs: 25,
    storageBytes: 8 * GB,
  },
  /** Large but finite: a quota that never trips is not a quota. */
  enterprise: {
    apiTokens: 1_000,
    tracesPerDay: 250_000,
    pendingApprovals: 1_000,
    requestsPerDay: 2_000_000,
    runsPerDay: 50_000,
    concurrentJobs: 100,
    storageBytes: 64 * GB,
  },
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

// ── Enforcement dimensions ──────────────────────────────────────────────────

export type PlanQuotaDimension = "requestsPerDay" | "runsPerDay" | "concurrentJobs" | "storageBytes";

export const PLAN_QUOTA_DIMENSIONS: readonly PlanQuotaDimension[] = [
  "requestsPerDay",
  "runsPerDay",
  "concurrentJobs",
  "storageBytes",
];

export interface PlanQuotaLimits {
  requestsPerDay: number;
  runsPerDay: number;
  concurrentJobs: number;
  storageBytes: number;
}

export interface PlanQuotaUsage {
  requestsPerDay: number;
  runsPerDay: number;
  concurrentJobs: number;
  storageBytes: number;
}

export interface PlanQuotaCheck {
  dimension: PlanQuotaDimension;
  limit: number;
  used: number;
  requested: number;
  remaining: number;
  allowed: boolean;
  /** Start of the window the count covers; `null` for a level, not a rate. */
  windowStartsAt: string | null;
  /** When the window rolls and the allowance resets; `null` for a level. */
  resetsAt: string | null;
  /**
   * Seconds a caller should wait before retrying, or `null` when waiting is
   * not what frees the slot (concurrency frees when a job finishes, storage
   * frees when the workspace deletes a payload).
   */
  retryAfterSeconds: number | null;
}

export interface PlanQuotaSnapshot {
  workspaceId: string;
  plan: string;
  limits: PlanQuotaLimits;
  usage: PlanQuotaUsage;
  remaining: PlanQuotaLimits;
  windowStartsAt: string;
  resetsAt: string;
  /** Dimensions already at or over their limit; empty when the workspace is clear. */
  overLimit: PlanQuotaDimension[];
}

/** The plan's enforcement limits. The plan row is read by the callers below. */
export function planQuotaLimitsForPlan(plan: string): PlanQuotaLimits {
  const quotas = PLAN_QUOTAS[plan] ?? COMMUNITY_QUOTA;
  return {
    requestsPerDay: quotas.requestsPerDay,
    runsPerDay: quotas.runsPerDay,
    concurrentJobs: quotas.concurrentJobs,
    storageBytes: quotas.storageBytes,
  };
}

export function planQuotaLimits(repo: Repository, workspaceId: string, nowIso: string): PlanQuotaLimits {
  const plan = repo.ensureWorkspacePlan(workspaceId, nowIso);
  return planQuotaLimitsForPlan(plan.plan);
}

/** `YYYY-MM-DD` in UTC: the key of the daily counter row. */
export function utcDayKey(nowIso: string): string {
  return new Date(nowIso).toISOString().slice(0, 10);
}

/**
 * Durable bytes the workspace uploaded. Payload columns only — text is measured
 * as bytes (`CAST … AS BLOB`), so the number matches what the tables actually
 * hold rather than a JavaScript string length.
 *
 * The trace ledger is deliberately not counted: `tracesPerDay` already bounds
 * how many traces a workspace may add in a day, and counting the same rows
 * twice would make an active-but-legitimate workspace look over its storage.
 */
export function workspaceStorageBytes(repo: Repository, workspaceId: string): number {
  const row = repo.db
    .prepare(
      `SELECT
         (SELECT COALESCE(SUM(LENGTH(CAST(code AS BLOB))), 0)
            FROM published_artifacts WHERE workspace_id = ?1) +
         (SELECT COALESCE(SUM(LENGTH(CAST(bundle_json AS BLOB))), 0)
            FROM evidence_bundles WHERE workspace_id = ?1) +
         (SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0)
            FROM desktop_evidence WHERE workspace_id = ?1) +
         (SELECT COALESCE(SUM(
                   LENGTH(CAST(COALESCE(transcript, '') AS BLOB)) +
                   LENGTH(CAST(artifacts_json AS BLOB))), 0)
            FROM run_records WHERE workspace_id = ?1)
       AS total`,
    )
    .get(workspaceId) as Record<string, unknown> | undefined;
  const total = Number(row?.total ?? 0);
  return Number.isFinite(total) && total > 0 ? Math.trunc(total) : 0;
}

export function planQuotaUsage(
  repo: Repository,
  workspaceId: string,
  nowIso: string,
): PlanQuotaUsage {
  const day = utcDayBounds(nowIso);
  const dayKey = utcDayKey(nowIso);
  const requests = repo.db
    .prepare("SELECT request_count FROM workspace_request_usage WHERE workspace_id = ? AND day = ?")
    .get(workspaceId, dayKey) as { request_count?: number } | undefined;
  const requestsPerDay = Number(requests?.request_count ?? 0);
  return {
    requestsPerDay: Number.isFinite(requestsPerDay) && requestsPerDay > 0 ? requestsPerDay : 0,
    runsPerDay: count(
      `SELECT COUNT(*) AS total FROM automation_runs
        WHERE workspace_id = ? AND created_at >= ? AND created_at < ?`,
      repo,
      workspaceId,
      day.start,
      day.end,
    ),
    concurrentJobs: count(
      "SELECT COUNT(*) AS total FROM automation_runs WHERE workspace_id = ? AND status = 'running'",
      repo,
      workspaceId,
    ),
    storageBytes: workspaceStorageBytes(repo, workspaceId),
  };
}

export function checkPlanQuota(
  repo: Repository,
  workspaceId: string,
  dimension: PlanQuotaDimension,
  nowIso: string,
  options: { requested?: number } = {},
): PlanQuotaCheck {
  const requested = Math.max(Math.trunc(options.requested ?? 1), 0);
  const limits = planQuotaLimits(repo, workspaceId, nowIso);
  const usage = planQuotaUsage(repo, workspaceId, nowIso);
  const limit = limits[dimension];
  const used = usage[dimension];
  const day = utcDayBounds(nowIso);
  const daily = dimension === "requestsPerDay" || dimension === "runsPerDay";
  const resetMs = daily ? Date.parse(day.end) : null;
  const nowMs = Date.parse(nowIso);
  const retryAfterSeconds =
    resetMs !== null && Number.isFinite(nowMs)
      ? Math.max(Math.ceil((resetMs - nowMs) / 1000), 1)
      : null;
  return {
    dimension,
    limit,
    used,
    requested,
    remaining: Math.max(limit - used, 0),
    allowed: used + requested <= limit,
    windowStartsAt: daily ? day.start : null,
    resetsAt: resetMs !== null ? new Date(resetMs).toISOString() : null,
    retryAfterSeconds,
  };
}

/**
 * Refuse work that would cross an enforcement limit. The error code is stable
 * (`plan_quota_exceeded`), the status is `429`, and the response carries both a
 * `Retry-After` header and the reset instant, so an agent can wait rather than
 * poll blindly. Concurrency and storage are levels, not rates: their refusal
 * says so by carrying `retryAfterSeconds: null`.
 */
export function enforcePlanQuota(
  repo: Repository,
  workspaceId: string,
  dimension: PlanQuotaDimension,
  nowIso: string,
  options: { requested?: number } = {},
): PlanQuotaCheck {
  const check = checkPlanQuota(repo, workspaceId, dimension, nowIso, options);
  if (check.allowed) return check;
  const details = {
    dimension,
    limit: check.limit,
    used: check.used,
    requested: check.requested,
    remaining: check.remaining,
    resetsAt: check.resetsAt,
    retryAfterSeconds: check.retryAfterSeconds,
  };
  const message =
    check.retryAfterSeconds === null
      ? `Plan ${dimension} limit reached (${check.used}/${check.limit}); this frees up when the workspace releases capacity`
      : `Plan ${dimension} limit reached (${check.used}/${check.limit}); retry after ${check.resetsAt}`;
  throw new ApiError(
    429,
    "plan_quota_exceeded",
    message,
    details,
    check.retryAfterSeconds === null ? undefined : { "retry-after": String(check.retryAfterSeconds) },
  );
}

/**
 * Count one authenticated, workspace-attributed request against today's
 * allowance, refusing when the allowance is already spent.
 *
 * The counter is a durable row, not process memory, so a restart does not hand
 * a runaway client a fresh window. It is written only after the request is
 * admitted, which keeps the rejection decision a read.
 */
export function consumeWorkspaceRequest(
  repo: Repository,
  workspaceId: string,
  nowIso: string,
): PlanQuotaCheck {
  const check = enforcePlanQuota(repo, workspaceId, "requestsPerDay", nowIso);
  repo.db
    .prepare(
      `INSERT INTO workspace_request_usage (workspace_id, day, request_count, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(workspace_id, day) DO UPDATE
         SET request_count = request_count + 1, updated_at = excluded.updated_at`,
    )
    .run(workspaceId, utcDayKey(nowIso), nowIso);
  return check;
}

/** Automation run admission: the daily run allowance and the in-flight level. */
export function enforceAutomationRunQuota(repo: Repository, workspaceId: string, nowIso: string): void {
  enforcePlanQuota(repo, workspaceId, "runsPerDay", nowIso);
  enforcePlanQuota(repo, workspaceId, "concurrentJobs", nowIso);
}

export function planQuotaSnapshot(
  repo: Repository,
  workspaceId: string,
  nowIso: string,
): PlanQuotaSnapshot {
  const plan = repo.ensureWorkspacePlan(workspaceId, nowIso);
  const limits = planQuotaLimitsForPlan(plan.plan);
  const usage = planQuotaUsage(repo, workspaceId, nowIso);
  const day = utcDayBounds(nowIso);
  const remaining = {
    requestsPerDay: Math.max(limits.requestsPerDay - usage.requestsPerDay, 0),
    runsPerDay: Math.max(limits.runsPerDay - usage.runsPerDay, 0),
    concurrentJobs: Math.max(limits.concurrentJobs - usage.concurrentJobs, 0),
    storageBytes: Math.max(limits.storageBytes - usage.storageBytes, 0),
  };
  return {
    workspaceId,
    plan: plan.plan,
    limits,
    usage,
    remaining,
    windowStartsAt: day.start,
    resetsAt: day.end,
    overLimit: PLAN_QUOTA_DIMENSIONS.filter((dimension) => usage[dimension] >= limits[dimension]),
  };
}
