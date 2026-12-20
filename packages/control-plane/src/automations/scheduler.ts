/**
 * Priority, weighted fairness, concurrency-cap and capability helpers for the
 * durable automation-run scheduler.
 *
 * The scheduler is deliberately simple and deterministic: each workspace has
 * a weight and an optional concurrent-run cap, stored in
 * `workspace_scheduler_settings`; the cross-workspace claim picks the
 * highest-priority eligible run, breaking ties by lowest weighted virtual
 * runtime (1 / weight per slot) so long-run slot shares track the weights.
 * Priority aging and a bounded high-priority streak keep queued lower-priority
 * work from starving. Nothing here touches timers or wall-clock state beyond
 * the explicit `nowIso`/`nowMs` values passed in, so tests can drive a fake
 * clock.
 */

import type { Repository } from "../db/repository.ts";

export const PRIORITY_LOW = 0;
export const PRIORITY_NORMAL = 1;
export const PRIORITY_HIGH = 2;
export const PRIORITY_CRITICAL = 3;
export const PRIORITY_MIN = PRIORITY_LOW;
export const PRIORITY_MAX = PRIORITY_CRITICAL;
export const PRIORITY_DEFAULT = PRIORITY_NORMAL;

/** Waiting this long promotes a queued run one priority level, up to max. */
export const PRIORITY_AGING_INTERVAL_MS = 60_000;
/** After this many claims at a higher priority, the oldest lower-priority run wins a slot. */
export const STARVATION_STREAK_LIMIT = 4;

export const DEFAULT_SCHEDULER_WEIGHT = 1;
export const MAX_SCHEDULER_WEIGHT = 100;
/** 0 means unlimited; positive values cap concurrently running leases per workspace. */
export const DEFAULT_MAX_CONCURRENT_RUNS = 0;
export const MAX_CONCURRENT_RUNS_LIMIT = 1_000;
export const MAX_REQUIRED_CAPABILITIES = 32;

export class SchedulerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchedulerValidationError";
  }
}

export interface WorkspaceSchedulerSettings {
  workspaceId: string;
  weight: number;
  maxConcurrentRuns: number;
  /** Weighted-fair virtual runtime: incremented by 1 / weight per slot. */
  virtualRuntime: number;
  /** Consecutive claims that skipped a queued lower-priority run. */
  priorityStreak: number;
  updatedAt: string | null;
}

type Row = Record<string, unknown>;

function num(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value ?? fallback);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Validate a priority level (0 low .. 3 critical). */
export function validatePriority(value: unknown, field = "priority"): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < PRIORITY_MIN ||
    value > PRIORITY_MAX
  ) {
    throw new SchedulerValidationError(
      `Field "${field}" must be an integer between ${PRIORITY_MIN} and ${PRIORITY_MAX}`,
    );
  }
  return value;
}

/** Validate and normalise a capability list: bounded, non-empty, de-duplicated. */
export function validateCapabilities(value: unknown, field = "capabilities"): string[] {
  if (!Array.isArray(value)) {
    throw new SchedulerValidationError(`Field "${field}" must be an array of strings`);
  }
  if (value.length > MAX_REQUIRED_CAPABILITIES) {
    throw new SchedulerValidationError(`Field "${field}" may contain at most ${MAX_REQUIRED_CAPABILITIES} entries`);
  }
  const capabilities: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new SchedulerValidationError(`Field "${field}" must be an array of non-empty strings`);
    }
    const trimmed = item.trim();
    if (!capabilities.includes(trimmed)) capabilities.push(trimmed);
  }
  return capabilities;
}

/** Parse `capabilities_json`/`required_capabilities_json`, degrading to `[]`. */
export function parseCapabilitiesJson(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const capabilities: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed.length > 0 && !capabilities.includes(trimmed)) capabilities.push(trimmed);
    }
    return capabilities;
  } catch {
    return [];
  }
}

/** A run with no required capabilities matches any runner; otherwise every requirement must be declared. */
export function requiredCapabilitiesMatch(required: readonly string[], capabilities: readonly string[]): boolean {
  if (required.length === 0) return true;
  const available = new Set(capabilities);
  return required.every((capability) => available.has(capability));
}

/** Priority plus one level per full aging interval waited, capped at max. */
export function effectivePriority(priority: number, createdAt: string, nowMs: number): number {
  const base = Math.min(PRIORITY_MAX, Math.max(PRIORITY_MIN, Math.trunc(priority)));
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs) || !Number.isFinite(nowMs)) return base;
  const ageMs = Math.max(0, nowMs - createdMs);
  const boost = Math.floor(ageMs / PRIORITY_AGING_INTERVAL_MS);
  return Math.min(PRIORITY_MAX, base + boost);
}

/** Next virtual runtime after a workspace receives one slot; heavier weights advance slower. */
export function nextVirtualRuntime(current: number, weight: number): number {
  const safeCurrent = Number.isFinite(current) ? current : 0;
  const safeWeight = Number.isFinite(weight) && weight >= 1 ? Math.floor(weight) : DEFAULT_SCHEDULER_WEIGHT;
  return safeCurrent + 1 / safeWeight;
}

export interface SchedulerCandidate {
  workspaceId: string;
  priority: number;
  effectivePriority: number;
  virtualRuntime: number;
}

export function chooseWeightedWorkspace<T extends SchedulerCandidate>(
  candidates: readonly T[],
): T | undefined {
  let best: T | undefined;
  for (const candidate of candidates) {
    if (best === undefined) {
      best = candidate;
      continue;
    }
    if (candidate.effectivePriority !== best.effectivePriority) {
      if (candidate.effectivePriority > best.effectivePriority) best = candidate;
      continue;
    }
    if (candidate.priority !== best.priority) {
      if (candidate.priority > best.priority) best = candidate;
      continue;
    }
    if (candidate.virtualRuntime !== best.virtualRuntime) {
      if (candidate.virtualRuntime < best.virtualRuntime) best = candidate;
      continue;
    }
    if (candidate.workspaceId < best.workspaceId) best = candidate;
  }
  return best;
}

export function schedulerSettings(repo: Repository, workspaceId: string): WorkspaceSchedulerSettings {
  const row = repo.db
    .prepare("SELECT * FROM workspace_scheduler_settings WHERE workspace_id = ?")
    .get(workspaceId) as Row | undefined;
  if (!row) {
    return {
      workspaceId,
      weight: DEFAULT_SCHEDULER_WEIGHT,
      maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS,
      virtualRuntime: 0,
      priorityStreak: 0,
      updatedAt: null,
    };
  }
  return {
    workspaceId,
    weight: Math.max(1, Math.floor(num(row.weight, DEFAULT_SCHEDULER_WEIGHT))),
    maxConcurrentRuns: Math.max(0, Math.floor(num(row.max_concurrent_runs, DEFAULT_MAX_CONCURRENT_RUNS))),
    virtualRuntime: num(row.virtual_runtime, 0),
    priorityStreak: Math.max(0, Math.floor(num(row.priority_streak, 0))),
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
  };
}

/** Public scheduler configuration shape; virtual runtime and streaks stay internal. */
export function schedulerSettingsDto(settings: WorkspaceSchedulerSettings): Record<string, unknown> {
  return {
    workspaceId: settings.workspaceId,
    weight: settings.weight,
    maxConcurrentRuns: settings.maxConcurrentRuns,
    updatedAt: settings.updatedAt,
  };
}

export interface UpdateSchedulerSettingsInput {
  weight?: number;
  maxConcurrentRuns?: number;
  nowIso: string;
}

export function updateSchedulerSettings(
  repo: Repository,
  workspaceId: string,
  input: UpdateSchedulerSettingsInput,
): WorkspaceSchedulerSettings {
  const current = schedulerSettings(repo, workspaceId);
  const weight = input.weight ?? current.weight;
  if (!Number.isInteger(weight) || weight < 1 || weight > MAX_SCHEDULER_WEIGHT) {
    throw new SchedulerValidationError(
      `Field "weight" must be an integer between 1 and ${MAX_SCHEDULER_WEIGHT}`,
    );
  }
  const maxConcurrentRuns = input.maxConcurrentRuns ?? current.maxConcurrentRuns;
  if (
    !Number.isInteger(maxConcurrentRuns) ||
    maxConcurrentRuns < 0 ||
    maxConcurrentRuns > MAX_CONCURRENT_RUNS_LIMIT
  ) {
    throw new SchedulerValidationError(
      `Field "maxConcurrentRuns" must be an integer between 0 and ${MAX_CONCURRENT_RUNS_LIMIT}`,
    );
  }
  repo.db
    .prepare(
      `INSERT INTO workspace_scheduler_settings
         (workspace_id, weight, max_concurrent_runs, virtual_runtime, priority_streak, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         weight = excluded.weight,
         max_concurrent_runs = excluded.max_concurrent_runs,
         updated_at = excluded.updated_at`,
    )
    .run(
      workspaceId,
      weight,
      maxConcurrentRuns,
      current.virtualRuntime,
      current.priorityStreak,
      input.nowIso,
    );
  return schedulerSettings(repo, workspaceId);
}

export interface SchedulerRuntimePatch {
  virtualRuntime?: number;
  priorityStreak?: number;
}

/** Persist scheduler runtime counters without touching configured weight/cap. */
export function updateSchedulerRuntime(
  repo: Repository,
  workspaceId: string,
  patch: SchedulerRuntimePatch,
  nowIso: string,
): void {
  const current = schedulerSettings(repo, workspaceId);
  const virtualRuntime = patch.virtualRuntime ?? current.virtualRuntime;
  const priorityStreak = patch.priorityStreak ?? current.priorityStreak;
  repo.db
    .prepare(
      `INSERT INTO workspace_scheduler_settings
         (workspace_id, weight, max_concurrent_runs, virtual_runtime, priority_streak, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         virtual_runtime = excluded.virtual_runtime,
         priority_streak = excluded.priority_streak,
         updated_at = excluded.updated_at`,
    )
    .run(
      workspaceId,
      current.weight,
      current.maxConcurrentRuns,
      virtualRuntime,
      priorityStreak,
      nowIso,
    );
}

/** Workspace-scoped settings lookup; unknown workspaces read as defaults. */
export function schedulerSettingsForWorkspace(repo: Repository, workspaceId: string): WorkspaceSchedulerSettings {
  const exists = repo.db.prepare("SELECT id FROM workspaces WHERE id = ?").get(workspaceId) as Row | undefined;
  if (!exists) throw new SchedulerValidationError("Workspace not found");
  return schedulerSettings(repo, workspaceId);
}
