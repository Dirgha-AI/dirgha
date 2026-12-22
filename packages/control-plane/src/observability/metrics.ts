/**
 * In-process metrics registry with a hand-written Prometheus exposition.
 *
 * No new dependency: counters, gauges and histograms live in plain maps, and
 * `exposePrometheus` renders the text format directly. The registry is
 * per-process state on purpose — it answers "what has this process done since
 * it started", which is what a scrape or an SLO check wants. It also retains
 * when counting began, so a snapshot states its window instead of leaving it
 * unknown. Durable audit facts (the trace ledger's last entry) are refreshed
 * from the database on scrape by `routes.ts`, never stored only here.
 *
 * Cardinality guardrails, deliberate:
 *   - HTTP series are labelled by the matched route *pattern*
 *     (`/api/v1/workspaces/:id`), never the raw path, so ids and arbitrary
 *     URLs cannot explode the label space. Unmatched paths collapse to the
 *     single label `unmatched`.
 *   - Latency observations are kept in a bounded ring per histogram
 *     (oldest dropped past the cap) so a long-lived process cannot grow
 *     memory without bound. Quantiles are nearest-rank over the retained
 *     window — exact for the window, honestly not the process lifetime.
 *   - Per-workspace HTTP series (separate from the process snapshot) are
 *     keyed only by an internal workspace id supplied by authenticated/
 *     authorised code, capped at `MAX_WORKSPACE_SERIES` entries with LRU
 *     eviction, and each carries a bounded `Histogram`. They are never
 *     rendered by the unauthenticated Prometheus exposition, so tenant ids
 *     do not leak through `/metrics`.
 */

export type MetricLabels = Readonly<Record<string, string>>;

export interface RequestObservation {
  method?: string;
  /** Matched route pattern, or `unmatched`. Never a raw URL. */
  route: string;
  status: number;
  durationMs: number;
  /**
   * Internal workspace id proven by authentication/authorization for this
   * request. Never raw client input (a path, query or body value). Absent for
   * unauthenticated or non-workspace requests, which are counted only in the
   * process totals.
   */
  workspaceId?: string;
}

export interface AuditContinuityInput {
  /** Timestamp of the newest audit-ledger entry, or null when the ledger is empty. */
  lastEntryAt: Date | string | null;
  /** Chain head of that entry (the trace ledger's `chain_head`), if known. */
  lastEntryHash?: string | null;
  /** Total ledger entries, when the caller counted them. */
  entries?: number | null;
}

export interface AuditContinuitySnapshot {
  lastEntryAt: string | null;
  lastEntryHash: string | null;
  lastEntryAgeSeconds: number | null;
  entries: number | null;
}

export interface ReceiptSnapshot {
  valid: number;
  invalid: number;
  total: number;
  /** `null` until the first verification runs — no denominator, no rate. */
  successRate: number | null;
  byKind: Record<string, { valid: number; invalid: number }>;
}

/** How a reconciliation repair moved paid access: granted, revoked, or neither. */
export type BillingRepairDirection = "grant" | "revoke" | "update";

/** One completed reconciliation run, recorded by the billing reconciler. */
export interface BillingReconciliationInput {
  /** Rows whose provider state differed from the cached row (repaired + unresolved). */
  driftFound: number;
  /** Repairs by access direction; absent directions count as zero. */
  repairedByDirection: Partial<Record<BillingRepairDirection, number>>;
  /** Mismatches the run could not decide and flagged for a human. */
  unresolved: number;
  /** When the run finished. */
  lastRunAt: Date | string;
  /**
   * `last_synced_at` of the stalest cached entitlement after the run: rows a
   * run verified (repaired or confirmed) carry the run time, rows it could
   * not decide keep their old stamp. `null` only before the first run.
   */
  entitlementStalestLastSyncedAt: Date | string | null;
}

export interface BillingSnapshot {
  runsTotal: number;
  driftFoundTotal: number;
  driftRepairedTotal: number;
  unresolvedTotal: number;
  /** Unresolved mismatches at the latest run; `null` until the first run. */
  unresolvedMismatches: number | null;
  lastRunAt: string | null;
  entitlementStalestLastSyncedAt: string | null;
  /**
   * Age of that stalest stamp at snapshot time. It grows between runs and
   * resets when a run verifies every row — which is exactly how a dead
   * scheduler becomes visible. `null` until the first run.
   */
  entitlementAgeSeconds: number | null;
}

export interface MetricsSnapshot {
  schemaVersion: 1;
  /** When this registry began counting; counters cover [startedAt, generatedAt]. */
  startedAt: string;
  /** Whole seconds from `startedAt` to `generatedAt`; 0 if the clock went backwards. */
  windowSeconds: number;
  generatedAt: string;
  requests: {
    total: number;
    /** HTTP status code as a string (`"200"`, `"404"`, …) → count. */
    byStatus: Record<string, number>;
    byRoute: Record<string, { total: number; errors5xx: number }>;
    errors5xx: number;
    /** 5xx share of all requests; `null` with no traffic yet. */
    errorRate: number | null;
    /** Non-5xx share of all requests; `null` with no traffic yet. */
    availability: number | null;
  };
  latency: {
    count: number;
    sumSeconds: number;
    p50Seconds: number | null;
    p95Seconds: number | null;
    p99Seconds: number | null;
  };
  audit: AuditContinuitySnapshot;
  receipts: ReceiptSnapshot;
  billing: BillingSnapshot;
}

/**
 * HTTP metrics for one workspace, counted only from requests whose
 * authenticated/authorised workspace was that workspace. This is a separate,
 * bounded structure so the process-wide `MetricsSnapshot` keeps its exact
 * schema.
 */
export interface WorkspaceRequestMetricsSnapshot {
  workspaceId: string;
  requests: {
    total: number;
    errors5xx: number;
    /** 5xx share of this workspace's requests; `null` with no requests. */
    errorRate: number | null;
    /** Non-5xx share of this workspace's requests; `null` with no requests. */
    availability: number | null;
  };
  latency: {
    count: number;
    sumSeconds: number;
    p50Seconds: number | null;
    p95Seconds: number | null;
    p99Seconds: number | null;
  };
}

interface WorkspaceSeries {
  total: number;
  errors5xx: number;
  latency: Histogram;
}

/**
 * Normalise an internal workspace id before it becomes a map key. Only
 * credential-derived/authorised ids reach here; rejecting anything outside
 * the id alphabet also keeps a buggy caller from turning a path or header
 * into a series label.
 */
function workspaceSeriesKey(workspaceId: unknown): string | null {
  if (typeof workspaceId !== "string") return null;
  const trimmed = workspaceId.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_WORKSPACE_ID_LENGTH) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(trimmed) ? trimmed : null;
}

export const DEFAULT_LATENCY_BUCKETS_SECONDS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

/** Retention cap per histogram series; oldest observations drop first. */
export const MAX_HISTOGRAM_OBSERVATIONS = 10_000;

/**
 * Maximum distinct workspaces retained in the per-workspace request map.
 * Entries are evicted least-recently-used first when a new workspace would
 * exceed the cap, so memory stays bounded even across many workspace ids.
 */
export const MAX_WORKSPACE_SERIES = 1_000;

/**
 * Retention cap for each workspace's latency histogram; oldest observations
 * drop first. Smaller than the process histogram because there can be up to
 * `MAX_WORKSPACE_SERIES` of them.
 */
export const MAX_WORKSPACE_HISTOGRAM_OBSERVATIONS = 1_000;

/** Maximum length of a workspace id accepted into the per-workspace map. */
const MAX_WORKSPACE_ID_LENGTH = 128;

interface Series {
  labels: MetricLabels;
  value: number;
}

/** A histogram that retains a bounded window so quantiles stay exact in-window. */
export class Histogram {
  private readonly observations: number[] = [];
  private sum = 0;
  private readonly maxObservations: number;

  readonly buckets: readonly number[];

  constructor(
    buckets: readonly number[] = DEFAULT_LATENCY_BUCKETS_SECONDS,
    maxObservations: number = MAX_HISTOGRAM_OBSERVATIONS,
  ) {
    this.buckets = buckets;
    this.maxObservations =
      Number.isFinite(maxObservations) && maxObservations >= 1
        ? Math.trunc(maxObservations)
        : MAX_HISTOGRAM_OBSERVATIONS;
  }

  observe(valueSeconds: number): void {
    if (!Number.isFinite(valueSeconds) || valueSeconds < 0) return;
    this.observations.push(valueSeconds);
    this.sum += valueSeconds;
    if (this.observations.length > this.maxObservations) {
      const drop = Math.max(1, Math.floor(this.maxObservations / 4));
      this.sum -= this.observations.splice(0, drop).reduce((acc, v) => acc + v, 0);
    }
  }

  count(): number {
    return this.observations.length;
  }

  sumSeconds(): number {
    return this.sum;
  }

  /** Cumulative count at or below `le` (`+Inf` when `le` is not finite). */
  bucketCount(le: number): number {
    if (!Number.isFinite(le)) return this.observations.length;
    let total = 0;
    for (const value of this.observations) if (value <= le) total += 1;
    return total;
  }

  /** Nearest-rank quantile; `null` when nothing has been observed. */
  quantile(q: number): number | null {
    if (this.observations.length === 0) return null;
    const sorted = [...this.observations].sort((a, b) => a - b);
    const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
    return sorted[rank - 1] as number;
  }
}

function labelKey(labels: MetricLabels): string {
  return Object.keys(labels)
    .sort()
    .map((name) => `${name}=${labels[name]}`)
    .join("\n");
}

/** Escape a label value per the Prometheus text format. */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Render `{k="v",…}` (entries sorted by name), or nothing for no labels. */
export function formatLabels(labels: MetricLabels): string {
  const names = Object.keys(labels).sort();
  if (names.length === 0) return "";
  return `{${names.map((name) => `${name}="${escapeLabelValue(String(labels[name]))}"`).join(",")}}`;
}

function formatValue(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

function toTimeMs(value: Date | string): number | null {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export interface MetricsRegistryOptions {
  /** When counting starts; defaults to construction time. Tests pin it. */
  startedAt?: Date | string;
  /** Cap on distinct per-workspace series (LRU eviction). Defaults to `MAX_WORKSPACE_SERIES`. */
  maxWorkspaceSeries?: number;
  /** Latency observations retained per workspace. Defaults to `MAX_WORKSPACE_HISTOGRAM_OBSERVATIONS`. */
  maxWorkspaceHistogramObservations?: number;
}

export class MetricsRegistry {
  private readonly counters = new Map<string, Map<string, Series>>();
  private readonly gauges = new Map<string, Map<string, Series>>();
  private readonly histograms = new Map<string, Map<string, { labels: MetricLabels; histogram: Histogram }>>();
  /**
   * Bounded per-workspace HTTP request series (insertion order = LRU order).
   * Separate from the public `MetricsSnapshot`/Prometheus families so the
   * process-wide exposition and schema stay unchanged, and so tenant ids are
   * never rendered on the unauthenticated `/metrics` endpoint.
   */
  private readonly workspaceRequests = new Map<string, WorkspaceSeries>();
  private readonly maxWorkspaceSeries: number;
  private readonly maxWorkspaceHistogramObservations: number;
  /**
   * Epoch ms when this registry began counting. One registry lives per
   * process, so in the server this is process start; `reset` re-bases it so a
   * cleared registry never claims a window older than its data.
   */
  private startMs: number;
  private audit: Required<AuditContinuityInput> = { lastEntryAt: null, lastEntryHash: null, entries: null };
  private billing: {
    runsTotal: number;
    driftFoundTotal: number;
    driftRepairedTotal: number;
    unresolvedTotal: number;
    unresolvedMismatches: number | null;
    lastRunAt: string | null;
    entitlementStalestLastSyncedAt: string | null;
  } = {
    runsTotal: 0,
    driftFoundTotal: 0,
    driftRepairedTotal: 0,
    unresolvedTotal: 0,
    unresolvedMismatches: null,
    lastRunAt: null,
    entitlementStalestLastSyncedAt: null,
  };

  constructor(options: MetricsRegistryOptions = {}) {
    this.startMs = options.startedAt === undefined ? Date.now() : toTimeMs(options.startedAt) ?? Date.now();
    this.maxWorkspaceSeries =
      options.maxWorkspaceSeries !== undefined &&
      Number.isFinite(options.maxWorkspaceSeries) &&
      options.maxWorkspaceSeries >= 1
        ? Math.trunc(options.maxWorkspaceSeries)
        : MAX_WORKSPACE_SERIES;
    this.maxWorkspaceHistogramObservations =
      options.maxWorkspaceHistogramObservations !== undefined &&
      Number.isFinite(options.maxWorkspaceHistogramObservations) &&
      options.maxWorkspaceHistogramObservations >= 1
        ? Math.trunc(options.maxWorkspaceHistogramObservations)
        : MAX_WORKSPACE_HISTOGRAM_OBSERVATIONS;
  }

  /** ISO timestamp of the start of the window this registry's counters cover. */
  get startedAt(): string {
    return new Date(this.startMs).toISOString();
  }

  /** Whole seconds of that window at `now`; clamped at 0 when `now` predates the start. */
  windowSeconds(now: Date = new Date()): number {
    return Math.max(0, Math.floor((now.getTime() - this.startMs) / 1000));
  }

  reset(now: Date = new Date()): void {
    this.counters.clear();
    this.gauges.clear();
    this.histograms.clear();
    this.workspaceRequests.clear();
    this.startMs = now.getTime();
    this.audit = { lastEntryAt: null, lastEntryHash: null, entries: null };
    this.billing = {
      runsTotal: 0,
      driftFoundTotal: 0,
      driftRepairedTotal: 0,
      unresolvedTotal: 0,
      unresolvedMismatches: null,
      lastRunAt: null,
      entitlementStalestLastSyncedAt: null,
    };
  }

  // ── generic primitives ───────────────────────────────────────────────────

  incCounter(name: string, labels: MetricLabels = {}, by = 1): void {
    if (!Number.isFinite(by)) return;
    const family = this.family(this.counters, name);
    const key = labelKey(labels);
    const series = family.get(key) ?? { labels: { ...labels }, value: 0 };
    series.value += by;
    family.set(key, series);
  }

  setGauge(name: string, value: number, labels: MetricLabels = {}): void {
    if (!Number.isFinite(value)) return;
    const family = this.family(this.gauges, name);
    family.set(labelKey(labels), { labels: { ...labels }, value });
  }

  observeHistogram(name: string, labels: MetricLabels, valueSeconds: number): void {
    this.histogram(name, labels).observe(valueSeconds);
  }

  counterValue(name: string, labels: MetricLabels = {}): number {
    return this.counters.get(name)?.get(labelKey(labels))?.value ?? 0;
  }

  private family(store: Map<string, Map<string, Series>>, name: string): Map<string, Series> {
    let family = store.get(name);
    if (!family) {
      family = new Map();
      store.set(name, family);
    }
    return family;
  }

  private histogram(name: string, labels: MetricLabels): Histogram {
    let family = this.histograms.get(name);
    if (!family) {
      family = new Map();
      this.histograms.set(name, family);
    }
    const key = labelKey(labels);
    let entry = family.get(key);
    if (!entry) {
      entry = { labels: { ...labels }, histogram: new Histogram() };
      family.set(key, entry);
    }
    return entry.histogram;
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────

  recordRequest(observation: RequestObservation): void {
    const method = (observation.method?.trim() || "GET").toUpperCase();
    const route = observation.route.trim() || "unmatched";
    const status = String(Math.trunc(observation.status));
    const labels = { method, route, status };
    this.incCounter("dirgha_http_requests_total", labels);
    if (observation.status >= 500) {
      this.incCounter("dirgha_http_errors_total", { method, route });
    }
    const seconds = Math.max(0, observation.durationMs / 1000);
    this.observeHistogram("dirgha_http_request_duration_seconds", { method, route }, seconds);
    this.observeHistogram("dirgha_http_request_duration_seconds", {}, seconds);
    this.recordWorkspaceRequest(observation.workspaceId, observation.status, seconds);
  }

  /**
   * Record one request against a workspace's bounded series. The process
   * totals above are already recorded regardless; an absent, invalid or
   * evicted workspace id simply means no per-workspace attribution.
   */
  private recordWorkspaceRequest(workspaceId: unknown, status: number, seconds: number): void {
    const key = workspaceSeriesKey(workspaceId);
    if (key === null) return;
    let series = this.workspaceRequests.get(key);
    if (series) {
      // Refresh insertion order: the map is LRU, oldest key evicted first.
      this.workspaceRequests.delete(key);
    } else {
      if (this.workspaceRequests.size >= this.maxWorkspaceSeries) {
        const oldest = this.workspaceRequests.keys().next().value;
        if (oldest !== undefined) this.workspaceRequests.delete(oldest);
      }
      series = {
        total: 0,
        errors5xx: 0,
        latency: new Histogram(undefined, this.maxWorkspaceHistogramObservations),
      };
    }
    series.total += 1;
    if (status >= 500) series.errors5xx += 1;
    series.latency.observe(seconds);
    this.workspaceRequests.set(key, series);
  }

  /**
   * Per-workspace HTTP request counts and latency for `workspaceId`, or
   * `null` when no series is retained (no attributable traffic, or the series
   * was evicted by the `maxWorkspaceSeries` LRU cap). Latency quantiles cover
   * the bounded per-workspace observation window only.
   */
  workspaceRequestMetrics(workspaceId: string): WorkspaceRequestMetricsSnapshot | null {
    const key = workspaceSeriesKey(workspaceId);
    if (key === null) return null;
    const series = this.workspaceRequests.get(key);
    if (!series) return null;
    return {
      workspaceId: key,
      requests: {
        total: series.total,
        errors5xx: series.errors5xx,
        errorRate: series.total === 0 ? null : series.errors5xx / series.total,
        availability: series.total === 0 ? null : 1 - series.errors5xx / series.total,
      },
      latency: {
        count: series.latency.count(),
        sumSeconds: series.latency.sumSeconds(),
        p50Seconds: series.latency.quantile(0.5),
        p95Seconds: series.latency.quantile(0.95),
        p99Seconds: series.latency.quantile(0.99),
      },
    };
  }

  // ── Offline receipt verification ─────────────────────────────────────────

  /**
   * One offline receipt verification verdict. `kind` distinguishes the
   * verifier (`trace` bundles today; audit-export bundles are verified
   * client-side and can be recorded with their own kind when wired).
   */
  recordReceiptVerification(valid: boolean, kind = "trace"): void {
    this.incCounter("dirgha_receipt_verifications_total", {
      kind,
      result: valid ? "valid" : "invalid",
    });
  }

  // ── Billing reconciliation ───────────────────────────────────────────────

  /**
   * One completed reconciliation run. Counters are cumulative for the process;
   * `unresolvedMismatches` and the stalest-sync stamp describe the latest run
   * only, so the gauges answer "is anything waiting on a human right now" and
   * "how stale is the stalest cached entitlement" instead of lifetime sums.
   * Direction is a closed three-value label set — never a workspace or
   * subscription id, which would explode cardinality.
   */
  recordBillingReconciliation(input: BillingReconciliationInput): void {
    const driftFound = Math.max(0, Math.trunc(input.driftFound));
    const unresolved = Math.max(0, Math.trunc(input.unresolved));
    const directions: BillingRepairDirection[] = ["grant", "revoke", "update"];
    let repairedTotal = 0;
    for (const direction of directions) {
      const count = Math.max(0, Math.trunc(input.repairedByDirection[direction] ?? 0));
      repairedTotal += count;
      if (count > 0) {
        this.incCounter("dirgha_billing_reconciliation_drift_repaired_total", { direction }, count);
      }
    }
    this.incCounter("dirgha_billing_reconciliation_runs_total", {}, 1);
    if (driftFound > 0) {
      this.incCounter("dirgha_billing_reconciliation_drift_found_total", {}, driftFound);
    }
    if (unresolved > 0) {
      this.incCounter("dirgha_billing_reconciliation_unresolved_total", {}, unresolved);
    }
    const lastRunMs = toTimeMs(input.lastRunAt);
    const stalestMs =
      input.entitlementStalestLastSyncedAt === null ? null : toTimeMs(input.entitlementStalestLastSyncedAt);
    this.billing = {
      runsTotal: this.billing.runsTotal + 1,
      driftFoundTotal: this.billing.driftFoundTotal + driftFound,
      driftRepairedTotal: this.billing.driftRepairedTotal + repairedTotal,
      unresolvedTotal: this.billing.unresolvedTotal + unresolved,
      unresolvedMismatches: unresolved,
      lastRunAt: lastRunMs === null ? null : new Date(lastRunMs).toISOString(),
      entitlementStalestLastSyncedAt:
        stalestMs === null ? null : new Date(stalestMs).toISOString(),
    };
  }

  billingSnapshot(now: Date = new Date()): BillingSnapshot {
    const stalestMs =
      this.billing.entitlementStalestLastSyncedAt === null
        ? null
        : toTimeMs(this.billing.entitlementStalestLastSyncedAt);
    return {
      runsTotal: this.billing.runsTotal,
      driftFoundTotal: this.billing.driftFoundTotal,
      driftRepairedTotal: this.billing.driftRepairedTotal,
      unresolvedTotal: this.billing.unresolvedTotal,
      unresolvedMismatches: this.billing.unresolvedMismatches,
      lastRunAt: this.billing.lastRunAt,
      entitlementStalestLastSyncedAt: this.billing.entitlementStalestLastSyncedAt,
      // A future-dated stamp (clock skew) reads as age 0, never negative.
      entitlementAgeSeconds:
        stalestMs === null ? null : Math.max(0, Math.floor((now.getTime() - stalestMs) / 1000)),
    };
  }

  // ── Audit continuity ─────────────────────────────────────────────────────

  recordAuditContinuity(input: AuditContinuityInput): void {
    this.audit = {
      lastEntryAt: input.lastEntryAt,
      lastEntryHash: input.lastEntryHash ?? null,
      entries: input.entries ?? null,
    };
  }

  auditSnapshot(now: Date = new Date()): AuditContinuitySnapshot {
    const lastMs = this.audit.lastEntryAt === null ? null : toTimeMs(this.audit.lastEntryAt);
    return {
      lastEntryAt: lastMs === null ? null : new Date(lastMs).toISOString(),
      lastEntryHash: this.audit.lastEntryHash,
      // A future-dated entry reads as age 0, never negative.
      lastEntryAgeSeconds: lastMs === null ? null : Math.max(0, Math.floor((now.getTime() - lastMs) / 1000)),
      entries: this.audit.entries,
    };
  }

  // ── Snapshot ─────────────────────────────────────────────────────────────

  snapshot(now: Date = new Date()): MetricsSnapshot {
    const byStatus: Record<string, number> = {};
    const byRoute: Record<string, { total: number; errors5xx: number }> = {};
    let total = 0;
    for (const series of this.counters.get("dirgha_http_requests_total")?.values() ?? []) {
      total += series.value;
      const status = String(series.labels.status ?? "unknown");
      byStatus[status] = (byStatus[status] ?? 0) + series.value;
      const route = String(series.labels.route ?? "unmatched");
      const bucket = byRoute[route] ?? (byRoute[route] = { total: 0, errors5xx: 0 });
      bucket.total += series.value;
      if (Number(status) >= 500) bucket.errors5xx += series.value;
    }
    const errors5xx = this.counterSum("dirgha_http_errors_total");
    const globalLatency = this.histograms.get("dirgha_http_request_duration_seconds")?.get(labelKey({}))?.histogram;

    let valid = 0;
    let invalid = 0;
    const byKind: ReceiptSnapshot["byKind"] = {};
    for (const series of this.counters.get("dirgha_receipt_verifications_total")?.values() ?? []) {
      const kind = String(series.labels.kind ?? "trace");
      const bucket = byKind[kind] ?? (byKind[kind] = { valid: 0, invalid: 0 });
      if (series.labels.result === "valid") {
        valid += series.value;
        bucket.valid += series.value;
      } else if (series.labels.result === "invalid") {
        invalid += series.value;
        bucket.invalid += series.value;
      }
    }
    const receiptTotal = valid + invalid;

    return {
      schemaVersion: 1,
      startedAt: this.startedAt,
      windowSeconds: this.windowSeconds(now),
      generatedAt: now.toISOString(),
      requests: {
        total,
        byStatus,
        byRoute,
        errors5xx,
        errorRate: total === 0 ? null : errors5xx / total,
        availability: total === 0 ? null : 1 - errors5xx / total,
      },
      latency: {
        count: globalLatency?.count() ?? 0,
        sumSeconds: globalLatency?.sumSeconds() ?? 0,
        p50Seconds: globalLatency?.quantile(0.5) ?? null,
        p95Seconds: globalLatency?.quantile(0.95) ?? null,
        p99Seconds: globalLatency?.quantile(0.99) ?? null,
      },
      audit: this.auditSnapshot(now),
      receipts: {
        valid,
        invalid,
        total: receiptTotal,
        successRate: receiptTotal === 0 ? null : valid / receiptTotal,
        byKind,
      },
      billing: this.billingSnapshot(now),
    };
  }

  private counterSum(name: string): number {
    let total = 0;
    for (const series of this.counters.get(name)?.values() ?? []) total += series.value;
    return total;
  }

  // ── Prometheus exposition ────────────────────────────────────────────────

  /** Hand-written Prometheus text format (version 0.0.4); no dependency. */
  exposePrometheus(now: Date = new Date()): string {
    const lines: string[] = [];
    const sortedSeries = (store: Map<string, Map<string, Series>>, name: string): Series[] =>
      [...(store.get(name)?.values() ?? [])].sort((a, b) =>
        labelKey(a.labels) < labelKey(b.labels) ? -1 : labelKey(a.labels) > labelKey(b.labels) ? 1 : 0,
      );

    lines.push("# HELP dirgha_http_requests_total Total HTTP requests by route pattern, method and status.");
    lines.push("# TYPE dirgha_http_requests_total counter");
    for (const series of sortedSeries(this.counters, "dirgha_http_requests_total")) {
      lines.push(`dirgha_http_requests_total${formatLabels(series.labels)} ${formatValue(series.value)}`);
    }

    lines.push("# HELP dirgha_http_errors_total Total HTTP requests answered with a 5xx status.");
    lines.push("# TYPE dirgha_http_errors_total counter");
    for (const series of sortedSeries(this.counters, "dirgha_http_errors_total")) {
      lines.push(`dirgha_http_errors_total${formatLabels(series.labels)} ${formatValue(series.value)}`);
    }

    lines.push("# HELP dirgha_http_request_duration_seconds HTTP request latency in seconds.");
    lines.push("# TYPE dirgha_http_request_duration_seconds histogram");
    const histogramFamily = this.histograms.get("dirgha_http_request_duration_seconds");
    const histogramSeries = [...(histogramFamily?.values() ?? [])].sort((a, b) =>
      labelKey(a.labels) < labelKey(b.labels) ? -1 : labelKey(a.labels) > labelKey(b.labels) ? 1 : 0,
    );
    for (const { labels, histogram } of histogramSeries) {
      for (const bucket of histogram.buckets) {
        lines.push(
          `dirgha_http_request_duration_seconds_bucket${formatLabels({ ...labels, le: String(bucket) })} ${histogram.bucketCount(bucket)}`,
        );
      }
      lines.push(
        `dirgha_http_request_duration_seconds_bucket${formatLabels({ ...labels, le: "+Inf" })} ${histogram.count()}`,
      );
      lines.push(
        `dirgha_http_request_duration_seconds_sum${formatLabels(labels)} ${formatValue(histogram.sumSeconds())}`,
      );
      lines.push(
        `dirgha_http_request_duration_seconds_count${formatLabels(labels)} ${histogram.count()}`,
      );
    }

    lines.push(
      "# HELP dirgha_receipt_verifications_total Offline receipt verifications by kind and result.",
    );
    lines.push("# TYPE dirgha_receipt_verifications_total counter");
    for (const series of sortedSeries(this.counters, "dirgha_receipt_verifications_total")) {
      lines.push(`dirgha_receipt_verifications_total${formatLabels(series.labels)} ${formatValue(series.value)}`);
    }

    for (const name of [...this.counters.keys()].sort()) {
      if (name.startsWith("dirgha_http_") || name.startsWith("dirgha_receipt_")) continue;
      lines.push(`# HELP ${name} Custom counter.`);
      lines.push(`# TYPE ${name} counter`);
      for (const series of sortedSeries(this.counters, name)) {
        lines.push(`${name}${formatLabels(series.labels)} ${formatValue(series.value)}`);
      }
    }

    lines.push("# HELP dirgha_audit_last_entry_age_seconds Age of the newest audit-ledger entry in seconds.");
    lines.push("# TYPE dirgha_audit_last_entry_age_seconds gauge");
    const audit = this.auditSnapshot(now);
    if (audit.lastEntryAgeSeconds !== null) {
      lines.push(`dirgha_audit_last_entry_age_seconds ${audit.lastEntryAgeSeconds}`);
    }
    lines.push("# HELP dirgha_audit_last_entry_timestamp_seconds Unix seconds of the newest audit-ledger entry.");
    lines.push("# TYPE dirgha_audit_last_entry_timestamp_seconds gauge");
    if (audit.lastEntryAt !== null) {
      lines.push(`dirgha_audit_last_entry_timestamp_seconds ${Math.floor(Date.parse(audit.lastEntryAt) / 1000)}`);
    }
    lines.push("# HELP dirgha_audit_ledger_entries Entries in the audit (trace) ledger.");
    lines.push("# TYPE dirgha_audit_ledger_entries gauge");
    if (audit.entries !== null) {
      lines.push(`dirgha_audit_ledger_entries ${audit.entries}`);
    }
    lines.push("# HELP dirgha_audit_last_entry_hash_info Chain head of the newest audit-ledger entry.");
    lines.push("# TYPE dirgha_audit_last_entry_hash_info gauge");
    if (audit.lastEntryHash) {
      lines.push(`dirgha_audit_last_entry_hash_info${formatLabels({ chain_head: audit.lastEntryHash })} 1`);
    }

    // Billing reconciliation gauges describe the latest run only, so they are
    // rendered from registry state (with age computed at scrape time) rather
    // than stored as series a later run would have to overwrite. The lifetime
    // counters above/below carry the cumulative totals.
    const billing = this.billingSnapshot(now);
    lines.push(
      "# HELP dirgha_billing_reconciliation_unresolved_mismatches Unresolved mismatches at the latest reconciliation run.",
    );
    lines.push("# TYPE dirgha_billing_reconciliation_unresolved_mismatches gauge");
    if (billing.unresolvedMismatches !== null) {
      lines.push(`dirgha_billing_reconciliation_unresolved_mismatches ${billing.unresolvedMismatches}`);
    }
    lines.push(
      "# HELP dirgha_billing_entitlement_age_seconds Age of the stalest cached entitlement since it was last verified with the provider.",
    );
    lines.push("# TYPE dirgha_billing_entitlement_age_seconds gauge");
    if (billing.entitlementAgeSeconds !== null) {
      lines.push(`dirgha_billing_entitlement_age_seconds ${billing.entitlementAgeSeconds}`);
    }
    lines.push(
      "# HELP dirgha_billing_reconciliation_last_run_timestamp_seconds Unix seconds when the latest reconciliation run finished.",
    );
    lines.push("# TYPE dirgha_billing_reconciliation_last_run_timestamp_seconds gauge");
    if (billing.lastRunAt !== null) {
      lines.push(
        `dirgha_billing_reconciliation_last_run_timestamp_seconds ${Math.floor(Date.parse(billing.lastRunAt) / 1000)}`,
      );
    }

    for (const name of [...this.gauges.keys()].sort()) {
      lines.push(`# HELP ${name} Custom gauge.`);
      lines.push(`# TYPE ${name} gauge`);
      for (const series of sortedSeries(this.gauges, name)) {
        lines.push(`${name}${formatLabels(series.labels)} ${formatValue(series.value)}`);
      }
    }

    return `${lines.join("\n")}\n`;
  }
}
