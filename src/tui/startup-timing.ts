/**
 * Startup / time-to-first-draw instrumentation.
 *
 * `performance.now()` in Node is relative to process start, so the default
 * timer reports absolute milliseconds since the process booted. Tests can
 * inject a monotonic clock to exercise percentile/budget math without
 * relying on wall-clock timing.
 */

export interface StartupTimingSnapshot {
  /** Milliseconds from process start (or injected origin) to first frame. */
  firstDrawMs?: number;
  /** Milliseconds from process start to logo/banner write. */
  logoMs?: number;
  /** Milliseconds from process start to Ink mount call. */
  mountMs?: number;
  /** Milliseconds spent inside the first Ink render pass. */
  firstRenderTimeMs?: number;
}

export interface StartupTimer {
  mark(name: "logo" | "mount" | "firstDraw"): number;
  setFirstRenderTime(ms: number): void;
  snapshot(): StartupTimingSnapshot;
}

export function createStartupTimer(opts: {
  startMs?: number;
  now?: () => number;
} = {}): StartupTimer {
  const startMs = opts.startMs ?? 0;
  const now = opts.now ?? (() => performance.now());
  const marks: Partial<Record<"logo" | "mount" | "firstDraw", number>> = {};
  let firstRenderTimeMs: number | undefined;

  return {
    mark(name) {
      const elapsed = Math.max(0, now() - startMs);
      marks[name] = elapsed;
      return elapsed;
    },
    setFirstRenderTime(ms) {
      firstRenderTimeMs = ms;
    },
    snapshot() {
      return {
        ...(marks.logo !== undefined ? { logoMs: marks.logo } : {}),
        ...(marks.mount !== undefined ? { mountMs: marks.mount } : {}),
        ...(marks.firstDraw !== undefined ? { firstDrawMs: marks.firstDraw } : {}),
        ...(firstRenderTimeMs !== undefined
          ? { firstRenderTimeMs }
          : {}),
      };
    },
  };
}

export function isStartupTimingEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env["DIRGHA_DEBUG_TIMING"]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

export function formatStartupTiming(
  snapshot: StartupTimingSnapshot,
  budgetMs: number = FIRST_DRAW_BUDGET_MS,
): string {
  const first = snapshot.firstDrawMs;
  if (first === undefined) return "[startup] first-draw —";
  const render =
    snapshot.firstRenderTimeMs !== undefined
      ? ` render=${snapshot.firstRenderTimeMs.toFixed(1)}ms`
      : "";
  const budget =
    first <= budgetMs ? `budget=${budgetMs}ms ok` : `budget=${budgetMs}ms exceeded`;
  return `[startup] first-draw ${first.toFixed(1)}ms${render} (${budget})`;
}

/**
 * Budget for the first Ink frame on a shared 2-core host, measured from
 * process start. Chosen with headroom above the observed p95 in
 * `src/__tests__/tui-render-perf.test.ts` so CI noise does not flake.
 */
export const FIRST_DRAW_BUDGET_MS = 750;

export function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const clamped = Math.min(1, Math.max(0, p));
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * clamped) - 1),
  );
  return sorted[idx] ?? 0;
}

export interface TimingSummary {
  count: number;
  min: number;
  median: number;
  p95: number;
  max: number;
}

export function summarizeTimings(samples: number[]): TimingSummary {
  if (samples.length === 0) {
    return { count: 0, min: 0, median: 0, p95: 0, max: 0 };
  }
  return {
    count: samples.length,
    min: Math.min(...samples),
    median: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    max: Math.max(...samples),
  };
}

export function withinBudget(
  summary: TimingSummary,
  budgetMs: number = FIRST_DRAW_BUDGET_MS,
): boolean {
  return summary.count > 0 && summary.p95 <= budgetMs;
}

let _lastStartupTiming: StartupTimingSnapshot | null = null;

export function recordStartupTiming(snapshot: StartupTimingSnapshot): void {
  _lastStartupTiming = snapshot;
}

export function getLastStartupTiming(): StartupTimingSnapshot | null {
  return _lastStartupTiming;
}
