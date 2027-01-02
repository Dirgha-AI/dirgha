/**
 * Per-tenant rate limiting and token/cost budgets for the local gateway.
 *
 * A tenant is identified by the existing `x-dirgha-tenant` request header (the
 * gateway already defaults it to `"default"`). Each configured tenant has a
 * fixed window that enforces, in the same window:
 *
 *   - `requests`   — a hard cap on requests admitted before any upstream work,
 *   - `tokenBudget` — a cumulative cap on prompt+completion tokens,
 *   - `usdBudget`  — a cumulative cap on estimated USD cost.
 *
 * The request cap is enforced at admission time and is what produces `429 +
 * Retry-After`. Token and USD usage are metered after a request completes
 * (their totals are not known before the response), so an exhausting request
 * is detected — and any further request is denied — on the next admission.
 *
 * Fail closed: when enforcement is enabled and a tenant has no configured
 * limit, the `unknownTenant` policy decides. The default is `"deny"`, so an
 * unconfigured tenant is rejected rather than silently unbounded. Once any
 * request in the window records an unknown USD cost (`costUnknown`), further
 * USD-budgeted requests fail closed until the window rolls over, matching the
 * durable SQLite `BudgetStore`.
 *
 * Thread safety: every operation is synchronous with no interleaved awaits, so
 * a single-threaded Node process cannot observe a torn read-modify-write. The
 * clock is injectable for deterministic tests.
 */

export const UNKNOWN_COST = "unknown" as const;

export interface TenantLimit {
  /** Hard request cap within `windowMs`. */
  requests: number;
  /** Fixed-window duration in milliseconds. */
  windowMs: number;
  /** Cumulative prompt+completion token cap within the window (optional). */
  tokenBudget?: number;
  /** Cumulative estimated USD cap within the window (optional). */
  usdBudget?: number;
}

export interface BudgetPolicy {
  /** Per-tenant limits keyed by tenant id. */
  tenants: Readonly<Record<string, Readonly<TenantLimit>>>;
  /** Handling for tenants absent from `tenants`. Defaults to `"deny"`. */
  unknownTenant?: "allow" | "deny";
  /** Limit applied to unconfigured tenants when `unknownTenant` is `"allow"`. */
  defaultLimit?: Readonly<TenantLimit>;
}

export type BudgetDenyReason =
  | "unknown_tenant"
  | "rate_limited"
  | "token_budget_exceeded"
  | "cost_budget_exceeded"
  | "budget_store_busy";

export type BudgetDecision =
  | { allowed: true; tenant: string; reason: null }
  | { allowed: false; tenant: string; reason: BudgetDenyReason; retryAfterSec: number };

export interface UsageSnapshot {
  tenant: string;
  windowStartedAt: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  tokenBudget?: number;
  usdBudget?: number;
  costUsd: number;
  /** True when any completed request had an unknown cost (never attributed). */
  costUnknown: boolean;
  limit: TenantLimit;
}

interface TenantState {
  windowStartedAt: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  costUnknown: boolean;
}

export interface BudgetUsage {
  promptTokens: number | typeof UNKNOWN_COST;
  completionTokens: number | typeof UNKNOWN_COST;
  costUsd: number | typeof UNKNOWN_COST;
}

const DEFAULT_UNKNOWN_TENANT = "deny" as const;

function resolveLimit(policy: BudgetPolicy, tenant: string): TenantLimit | undefined {
  return policy.tenants[tenant] ?? (policy.unknownTenant === "allow" ? policy.defaultLimit : undefined);
}

function clampNonNegative(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function buildSnapshot(tenant: string, state: TenantState, limit: TenantLimit): UsageSnapshot {
  return {
    tenant,
    windowStartedAt: state.windowStartedAt,
    requests: state.requests,
    promptTokens: state.promptTokens,
    completionTokens: state.completionTokens,
    tokenBudget: limit.tokenBudget,
    usdBudget: limit.usdBudget,
    costUsd: state.costUsd,
    costUnknown: state.costUnknown,
    limit,
  };
}

export class TenantBudgetManager {
  private readonly policy: BudgetPolicy;
  private readonly now: () => number;
  private readonly state = new Map<string, TenantState>();

  constructor(policy: BudgetPolicy, options: { now?: () => number } = {}) {
    if (!policy.tenants || typeof policy.tenants !== "object") {
      throw new Error("Budget policy must provide a tenants map.");
    }
    this.policy = policy;
    this.now = options.now ?? (() => Date.now());
  }

  /** Whether any tenant limit is configured (false when enforcement is off). */
  enabled(): boolean {
    return Object.keys(this.policy.tenants).length > 0 || this.policy.unknownTenant === "deny";
  }

  /**
   * Admits one request for a tenant. Returns `allowed: false` with a
   * `retryAfterSec` (for the `429` + `Retry-After` response) when the tenant is
   * unconfigured and fail-closed, over its request cap, or already over its
   * token or USD budget.
   */
  admit(tenant: string): BudgetDecision {
    const limit = resolveLimit(this.policy, tenant);
    if (!limit) {
      return { allowed: false, tenant, reason: "unknown_tenant", retryAfterSec: 60 };
    }
    const nowMs = this.now();
    const state = this.advance(tenant, limit, nowMs);

    if (state.requests >= limit.requests) {
      return {
        allowed: false,
        tenant,
        reason: "rate_limited",
        retryAfterSec: Math.max(1, Math.ceil((state.windowStartedAt + limit.windowMs - nowMs) / 1000)),
      };
    }
    if (limit.tokenBudget !== undefined && state.promptTokens + state.completionTokens >= limit.tokenBudget) {
      return {
        allowed: false,
        tenant,
        reason: "token_budget_exceeded",
        retryAfterSec: Math.max(1, Math.ceil((state.windowStartedAt + limit.windowMs - nowMs) / 1000)),
      };
    }
    // Fail closed when any prior request in the window had an unknown cost,
    // matching durable BudgetStore semantics (SANC-798).
    if (limit.usdBudget !== undefined && (state.costUnknown || state.costUsd >= limit.usdBudget)) {
      return {
        allowed: false,
        tenant,
        reason: "cost_budget_exceeded",
        retryAfterSec: Math.max(1, Math.ceil((state.windowStartedAt + limit.windowMs - nowMs) / 1000)),
      };
    }

    state.requests += 1;
    return { allowed: true, tenant, reason: null };
  }

  /**
   * Meters completed usage for a tenant (call after a request finishes). Token
   * and USD totals are updated; a future `admit` will deny once a budget is
   * crossed. Unknown token counts or costs are preserved as unknown and are
   * never treated as zero.
   */
  record(tenant: string, usage: BudgetUsage): void {
    const limit = resolveLimit(this.policy, tenant);
    if (!limit) return; // Never meter tenants that have no configured policy.
    const nowMs = this.now();
    const state = this.advance(tenant, limit, nowMs);
    if (usage.promptTokens !== UNKNOWN_COST) state.promptTokens += clampNonNegative(usage.promptTokens);
    if (usage.completionTokens !== UNKNOWN_COST) state.completionTokens += clampNonNegative(usage.completionTokens);
    if (usage.costUsd === UNKNOWN_COST) {
      state.costUnknown = true;
    } else {
      state.costUsd += clampNonNegative(usage.costUsd);
    }
  }

  /** Current usage snapshot for a tenant (for diagnostics / `/metrics`). */
  usage(tenant: string): UsageSnapshot | undefined {
    const limit = resolveLimit(this.policy, tenant);
    if (!limit) return undefined;
    const state = this.advance(tenant, limit, this.now());
    return buildSnapshot(tenant, state, limit);
  }

  /**
   * Snapshot of every tenant with active (not-yet-rolled-over) usage, for the
   * `/metrics` endpoint. Tenants are read from tracked state only so a rolled
   * or pruned window is not resurrected.
   */
  allUsage(): UsageSnapshot[] {
    const nowMs = this.now();
    const snapshots: UsageSnapshot[] = [];
    for (const [tenant, state] of this.state) {
      const limit = resolveLimit(this.policy, tenant);
      if (!limit) continue;
      if (state.windowStartedAt + limit.windowMs <= nowMs) continue;
      snapshots.push(buildSnapshot(tenant, state, limit));
    }
    return snapshots;
  }

  /**
   * Drops tenant state whose window has fully elapsed. Called opportunistically
   * on every operation; public so operators/tests can force a sweep.
   */
  prune(nowMs: number = this.now()): number {
    let removed = 0;
    for (const [tenant, state] of this.state) {
      const limit = resolveLimit(this.policy, tenant);
      if (!limit || state.windowStartedAt + limit.windowMs <= nowMs) {
        this.state.delete(tenant);
        removed += 1;
      }
    }
    return removed;
  }

  private advance(tenant: string, limit: TenantLimit, nowMs: number): TenantState {
    const existing = this.state.get(tenant);
    if (existing && existing.windowStartedAt + limit.windowMs > nowMs) return existing;
    const state: TenantState = {
      windowStartedAt: nowMs,
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      costUnknown: false,
    };
    this.state.set(tenant, state);
    return state;
  }
}

/**
 * Parses a budget policy from a JSON string (e.g. `DIRGHA_TENANT_BUDGETS`).
 * Returns undefined on malformed input so callers can fail closed rather than
 * enabling a broken policy. The default unknown-tenant policy is always
 * fail-closed (`"deny"`) unless an explicit `"allow"` with a default limit is
 * supplied.
 */
export function parseBudgetPolicy(raw: unknown): BudgetPolicy | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const unknownTenant = value.unknownTenant === "allow" || value.unknownTenant === "deny"
    ? value.unknownTenant
    : DEFAULT_UNKNOWN_TENANT;
  const defaultLimit = parseTenantLimit(value.defaultLimit);
  if (value.defaultLimit !== undefined && value.defaultLimit !== null && !defaultLimit) return undefined;
  if (unknownTenant === "allow" && !defaultLimit) return undefined;

  const tenantsRaw = value.tenants;
  if (!tenantsRaw || typeof tenantsRaw !== "object" || Array.isArray(tenantsRaw)) return undefined;
  const tenants: Record<string, TenantLimit> = {};
  for (const [tenant, rawLimit] of Object.entries(tenantsRaw as Record<string, unknown>)) {
    const limit = parseTenantLimit(rawLimit);
    if (!limit) return undefined;
    tenants[tenant] = limit;
  }
  return { tenants, unknownTenant, defaultLimit };
}

function parseTenantLimit(raw: unknown): TenantLimit | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.requests !== "number" || !Number.isFinite(value.requests) || value.requests < 0) {
    return undefined;
  }
  if (typeof value.windowMs !== "number" || !Number.isFinite(value.windowMs) || value.windowMs <= 0) {
    return undefined;
  }
  const limit: TenantLimit = { requests: Math.floor(value.requests), windowMs: Math.floor(value.windowMs) };
  if (value.tokenBudget !== undefined) {
    if (typeof value.tokenBudget !== "number" || !Number.isFinite(value.tokenBudget) || value.tokenBudget < 0) {
      return undefined;
    }
    limit.tokenBudget = Math.floor(value.tokenBudget);
  }
  if (value.usdBudget !== undefined) {
    if (typeof value.usdBudget !== "number" || !Number.isFinite(value.usdBudget) || value.usdBudget < 0) {
      return undefined;
    }
    limit.usdBudget = value.usdBudget;
  }
  return limit;
}