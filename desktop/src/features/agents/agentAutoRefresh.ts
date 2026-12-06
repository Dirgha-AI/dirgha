/**
 * Agent panel auto-refresh (dirgha-M25) — bounded polling over the existing
 * transport. No push, no SSE, no new backend: one `setTimeout` loop that
 * re-reads the same CLI JSON the M20 panel already reads.
 *
 * Semantics (mirrored in docs/desktop-agent-panel.md):
 *
 *  - The interval is a preference: 5 s, 15 s (default), 60 s, or off.
 *  - Polling runs only while the panel is mounted AND the document is
 *    visible. `visibilitychange` clears the pending timer; becoming visible
 *    arms it again. Unmount clears it too (no leak).
 *  - The next tick is scheduled from the END of the previous attempt, never
 *    from a fixed wall clock, so a slow read can never queue a burst of
 *    catch-up reads. A tick that does find a read in flight (a manual
 *    Refresh or a post-send reload started the read) is skipped and counted.
 *  - Consecutive failures double the delay (15 s → 30 s → 60 s → 120 s →
 *    240 s) up to a 5-minute cap; the first success resets it and records
 *    `lastSuccessAt`, which the panel always displays so staleness is
 *    visible rather than implied.
 *
 * Integrate-first (POLICY.md, checked before building):
 *
 * | Candidate | Licence / maintenance | Verdict |
 * |---|---|---|
 * | TanStack Query | MIT, actively maintained | Rejected: refetch is a fixed interval plus retry delays inside one fetch; it cannot express "the poll interval itself doubles 15→30→60 s on failure", and its cache dedupe has no "skipped tick counted" concept the brief requires. Adopting it would also restructure the transport layer (no transport semantics changes allowed). |
 * | SWR | MIT, actively maintained | Rejected for the same interval reason (`refreshInterval` is fixed; error retry is per-fetch backoff). |
 * | react-use (`useInterval`, `useDocumentVisibility`) | MIT, maintained | Rejected: it wraps `setInterval`/`visibilitychange`, which are two stdlib calls here, and adds a dependency for no behaviour the brief asks for. |
 *
 * POLICY's supply-chain rule ("standard library first"; "no dynamic installs
 * by agents") wins: the timer and visibility API are platform primitives, the
 * backoff policy is the panel's own semantics, and so no package earns a
 * place and no NOTICE obligation is created. React itself (already pinned) is
 * the only imported component.
 */

import { useCallback, useEffect, useRef, useState } from "react";

/** The user-selectable poll intervals, in milliseconds. `0` means off. */
export const REFRESH_INTERVAL_OPTIONS = [5_000, 15_000, 60_000, 0] as const;

export type RefreshIntervalMs = (typeof REFRESH_INTERVAL_OPTIONS)[number];

export const DEFAULT_REFRESH_INTERVAL_MS: RefreshIntervalMs = 15_000;

/** Failure backoff never waits longer than this. */
export const BACKOFF_CAP_MS = 5 * 60_000;

/** Per-machine preference, following the `composerBehavior` house pattern. */
const STORAGE_KEY = "deepcode.desktop.agents.refresh.v1";

export function isRefreshInterval(value: unknown): value is RefreshIntervalMs {
  return (
    typeof value === "number" &&
    (REFRESH_INTERVAL_OPTIONS as readonly number[]).includes(value)
  );
}

export function readRefreshInterval(): RefreshIntervalMs {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (typeof raw === "object" && raw !== null) {
      const stored = (raw as { intervalMs?: unknown }).intervalMs;
      if (isRefreshInterval(stored)) return stored;
    }
  } catch {
    // A preference must never block the panel; fall through to the default.
  }
  return DEFAULT_REFRESH_INTERVAL_MS;
}

export function writeRefreshInterval(intervalMs: RefreshIntervalMs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ intervalMs }));
  } catch {
    // Quota or private mode: the choice still applies for this session.
  }
}

/**
 * Delay before the next attempt after `consecutiveFailures` failed reads:
 * one interval for success, then 2×, 4×, … capped. Both arguments are numbers
 * so the schedule stays explicit and testable.
 */
export function backoffDelayMs(
  intervalMs: number,
  consecutiveFailures: number,
  capMs: number = BACKOFF_CAP_MS,
): number {
  if (intervalMs <= 0) return 0;
  if (consecutiveFailures <= 0) return intervalMs;
  // Clamp the exponent before multiplying: 2 ** 1000 is Infinity and would
  // turn a recoverable failure counter into a permanent stall.
  const factor = 2 ** Math.min(consecutiveFailures, 16);
  return Math.min(intervalMs * factor, capMs);
}

/** True unless the document is explicitly hidden (no `document` = visible). */
export function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/**
 * Merge a re-read list into the one already on screen, keyed by id.
 *
 * Existing order is kept so the DOM nodes (and therefore the reader's scroll
 * position) never move underneath them; fields are refreshed in place; ids the
 * read no longer returns are dropped; genuinely new ids are appended in the
 * order the source returned. `previous` may be null on the first read.
 */
export function mergeById<T extends { id: string }>(
  previous: readonly T[] | null,
  incoming: readonly T[],
): T[] {
  if (previous === null) return [...incoming];
  const byId = new Map(incoming.map((item) => [item.id, item]));
  const merged: T[] = [];
  for (const item of previous) {
    const next = byId.get(item.id);
    if (next !== undefined) merged.push(next);
  }
  const seen = new Set(merged.map((item) => item.id));
  for (const item of incoming) {
    if (!seen.has(item.id)) merged.push(item);
  }
  return merged;
}

/** Ids present in `incoming` but not in `previous` (a new-message count). */
export function countNewById<T extends { id: string }>(
  previous: readonly T[] | null,
  incoming: readonly T[],
): number {
  if (previous === null) return 0;
  const known = new Set(previous.map((item) => item.id));
  let count = 0;
  for (const item of incoming) if (!known.has(item.id)) count += 1;
  return count;
}

export interface RefreshRunOptions {
  /** True for a first read (shows loading, replaces instead of merging). */
  initial: boolean;
}

export interface AgentAutoRefreshOptions {
  intervalMs: RefreshIntervalMs;
  /** Reads the transport and updates the panel; rejects on failure. */
  run(options: RefreshRunOptions): Promise<void>;
}

export interface AgentAutoRefreshState {
  consecutiveFailures: number;
  /** Ticks that arrived while a read was already in flight. */
  skippedTicks: number;
  lastSuccessAt: number | null;
  visible: boolean;
  /**
   * Start one read now. `initial` replaces the lists (session switches and
   * retries); `force` lets that first read supersede one already in flight
   * instead of being skipped — the panel's serial guard then discards the
   * superseded answer.
   */
  refresh(options?: { initial?: boolean; force?: boolean }): Promise<void>;
}

interface ArmedTick {
  /** Interval the delay was computed for, so a preference change re-arms. */
  interval: number;
  delay: number | null;
  nonce: number;
}

export function useAgentAutoRefresh({
  intervalMs,
  run,
}: AgentAutoRefreshOptions): AgentAutoRefreshState {
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);
  const [skippedTicks, setSkippedTicks] = useState(0);
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null);
  const [visible, setVisible] = useState(isDocumentVisible);
  const [armed, setArmed] = useState<ArmedTick>({
    interval: intervalMs,
    delay: null,
    nonce: 0,
  });

  const runRef = useRef(run);
  runRef.current = run;
  const intervalRef = useRef(intervalMs);
  intervalRef.current = intervalMs;
  const failuresRef = useRef(0);
  // A counter, not a boolean: a forced first read may coexist with the read
  // it supersedes while that one unwinds.
  const readsInFlightRef = useRef(0);

  // Pause/resume without polling: no timer runs while the document is hidden.
  useEffect(() => {
    const onVisibilityChange = () => setVisible(isDocumentVisible());
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  const scheduleNext = useCallback((delay: number | null) => {
    setArmed((previous) => ({
      interval: intervalRef.current,
      delay,
      nonce: previous.nonce + 1,
    }));
  }, []);

  /**
   * One read attempt: the only place a fetch starts, so "in flight" is a
   * single shared fact for manual Refresh, post-send reloads and poll ticks.
   */
  const refresh = useCallback(
    async (options?: { initial?: boolean; force?: boolean }): Promise<void> => {
      if (readsInFlightRef.current > 0 && !options?.force) {
        setSkippedTicks((count) => count + 1);
        return;
      }
      readsInFlightRef.current += 1;
      try {
        await runRef.current({ initial: options?.initial ?? false });
        failuresRef.current = 0;
        setConsecutiveFailures(0);
        setLastSuccessAt(Date.now());
        scheduleNext(intervalRef.current);
      } catch {
        failuresRef.current += 1;
        setConsecutiveFailures(failuresRef.current);
        scheduleNext(backoffDelayMs(intervalRef.current, failuresRef.current));
      } finally {
        readsInFlightRef.current -= 1;
      }
    },
    [scheduleNext],
  );

  // Arm one timer for the next tick. Every completion (and every preference
  // or visibility change) re-runs this effect, which clears the old timer.
  useEffect(() => {
    if (intervalMs <= 0 || !visible) return;
    const delay =
      armed.interval === intervalMs ? (armed.delay ?? intervalMs) : intervalMs;
    if (delay <= 0) return;
    const handle = setTimeout(() => {
      void refresh();
    }, delay);
    return () => clearTimeout(handle);
  }, [armed, intervalMs, visible, refresh]);

  return {
    consecutiveFailures,
    skippedTicks,
    lastSuccessAt,
    visible,
    refresh,
  };
}
