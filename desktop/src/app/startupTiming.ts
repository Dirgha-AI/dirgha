/**
 * Desktop startup timing (W73): boot → connect → ready performance marks.
 *
 * Pure and safe when `performance` is undefined (SSR, older jsdom): every
 * helper in this module is a no-op / returns an empty value instead of
 * throwing, so instrumenting startup can never break first paint.
 *
 * The budgets below are targets until measured on the reference Linux host —
 * see docs/release/desktop-startup-budget.md. Never quote a p50/p95 that was
 * not recorded by a timing run.
 */

export const STARTUP_PHASES = ["boot", "connect", "ready"] as const;

export type StartupPhase = (typeof STARTUP_PHASES)[number];

export const STARTUP_MARK_PREFIX = "dirgha.startup.";

export function startupMarkName(phase: StartupPhase): string {
  return `${STARTUP_MARK_PREFIX}${phase}`;
}

/** Startup budgets (ms), targets until measured on the reference Linux host. */
export const STARTUP_BUDGET_MS = {
  /** p50 of boot → ready. */
  readyP50: 1500,
  /** p95 of boot → ready. */
  readyP95: 3000,
} as const;

export interface StartupMark {
  phase: StartupPhase;
  name: string;
  /** performance.now()-relative start time of the mark, in ms. */
  startTime: number;
}

export interface StartupSummary {
  count: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
}

function perf(): Performance | null {
  if (typeof performance === "undefined") return null;
  return performance;
}

/** Phases already marked this session: first mark wins (see below). */
const markedPhases = new Set<StartupPhase>();

/**
 * Record a startup phase mark. Idempotent per phase — the first mark wins, so
 * a reconnect (or StrictMode's double effect) cannot overwrite the boot →
 * ready window that the budget is measured against. Returns true when a mark
 * was recorded, false when performance is unavailable or already marked.
 */
export function markStartupPhase(phase: StartupPhase): boolean {
  if (markedPhases.has(phase)) return false;
  const timing = perf();
  if (!timing || typeof timing.mark !== "function") return false;
  try {
    timing.mark(startupMarkName(phase));
  } catch {
    return false;
  }
  markedPhases.add(phase);
  return true;
}

/** All recorded startup marks, oldest first. Empty when unavailable. */
export function getStartupMarks(): StartupMark[] {
  const timing = perf();
  if (!timing || typeof timing.getEntriesByType !== "function") return [];
  try {
    return timing
      .getEntriesByType("mark")
      .filter((entry) => entry.name.startsWith(STARTUP_MARK_PREFIX))
      .map((entry) => ({
        phase: entry.name.slice(STARTUP_MARK_PREFIX.length) as StartupPhase,
        name: entry.name,
        startTime: entry.startTime,
      }))
      .filter((mark) => (STARTUP_PHASES as readonly string[]).includes(mark.phase));
  } catch {
    return [];
  }
}

/** Milliseconds between two phase marks, or null when either is missing. */
export function getStartupDuration(
  from: StartupPhase,
  to: StartupPhase,
): number | null {
  const marks = getStartupMarks();
  const start = marks.find((mark) => mark.phase === from)?.startTime;
  const end = marks.find((mark) => mark.phase === to)?.startTime;
  if (start === undefined || end === undefined) return null;
  return Math.max(0, end - start);
}

function percentile(sorted: number[], rank: number): number {
  // Nearest-rank: the smallest value at or above `rank` of the sample.
  const index = Math.min(sorted.length - 1, Math.ceil(rank * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

/** p50 / p95 / max of a sample of durations. Nulls when the sample is empty. */
export function summarizeStartupDurations(
  samples: readonly number[],
): StartupSummary {
  if (samples.length === 0) {
    return { count: 0, p50: null, p95: null, max: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}

/**
 * Path of an optional JSON timing dump, from DIRGHA_STARTUP_TIMING_FILE.
 * Read through globalThis so the browser bundle needs no Node globals;
 * the Playwright timing run reads the same env var and writes the file.
 * Null when unset (the default: no output).
 */
export function getStartupTimingFile(): string | null {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const value = proc?.env?.DIRGHA_STARTUP_TIMING_FILE;
  return value && value.length > 0 ? value : null;
}

/**
 * JSON payload for a timing run: marks, phase durations, budgets, and when
 * it was captured. Safe to call at any point, including before `ready`.
 */
export function serializeStartupTiming(): string {
  return JSON.stringify(
    {
      measuredAt: new Date().toISOString(),
      marks: getStartupMarks(),
      durationsMs: {
        bootToConnect: getStartupDuration("boot", "connect"),
        connectToReady: getStartupDuration("connect", "ready"),
        bootToReady: getStartupDuration("boot", "ready"),
      },
      budgetMs: STARTUP_BUDGET_MS,
    },
    null,
    2,
  );
}

/** Test hook: forget which phases were marked (marks themselves stay visible). */
export function __resetStartupMarksForTests(): void {
  markedPhases.clear();
}
