/**
 * Crash-free / ANR release gates.
 *
 * Rates are computed from session records (a session is one app launch).
 * A crashed session breaks crash-free; an ANR session breaks the ANR gate
 * independently - an ANR is not a crash, but both block release.
 *
 * Gates fail closed: no sessions means no evidence, which is a failure, not a
 * pass. Boundary rules: crash-free must be >= the floor (exactly 99.5 passes)
 * and ANR must be strictly below the ceiling (exactly 0.5 fails).
 */

export interface SessionRecord {
  id: string;
  startedAt?: number;
  endedAt?: number;
  /** The session ended with an unhandled crash. */
  crashed: boolean;
  /** The session hit an application-not-responding threshold. */
  anr: boolean;
}

export interface ReliabilityStats {
  sessions: number;
  crashedSessions: number;
  anrSessions: number;
  cleanSessions: number;
  /** Percentage 0..100, or null when there are no sessions. */
  crashFreeRate: number | null;
  /** Percentage 0..100, or null when there are no sessions. */
  anrRate: number | null;
}

export function computeReliability(
  sessions: readonly SessionRecord[],
): ReliabilityStats {
  const total = sessions.length;
  const crashed = sessions.filter((session) => session.crashed).length;
  const anr = sessions.filter((session) => session.anr).length;
  return {
    sessions: total,
    crashedSessions: crashed,
    anrSessions: anr,
    cleanSessions: sessions.filter(
      (session) => !session.crashed && !session.anr,
    ).length,
    crashFreeRate: total === 0 ? null : ((total - crashed) / total) * 100,
    anrRate: total === 0 ? null : (anr / total) * 100,
  };
}

export interface ReliabilityThresholds {
  /** Minimum crash-free sessions percentage (inclusive). */
  minCrashFreePercent?: number;
  /** Maximum ANR percentage (exclusive). */
  maxAnrPercent?: number;
  /** Minimum sessions before the gate can pass at all. */
  minSessions?: number;
}

export const DEFAULT_RELIABILITY_THRESHOLDS: Required<ReliabilityThresholds> =
  {
    minCrashFreePercent: 99.5,
    maxAnrPercent: 0.5,
    minSessions: 100,
  };

export interface GateCheck {
  id: "data-sufficiency" | "crash-free" | "anr";
  pass: boolean;
  actual: number | null;
  required: string;
  detail: string;
}

export interface ReliabilityGateResult {
  pass: boolean;
  stats: ReliabilityStats;
  checks: GateCheck[];
}

export function evaluateReliabilityGate(
  sessions: readonly SessionRecord[],
  thresholds: ReliabilityThresholds = {},
): ReliabilityGateResult {
  const limits = { ...DEFAULT_RELIABILITY_THRESHOLDS, ...thresholds };
  const stats = computeReliability(sessions);

  const enoughData = stats.sessions >= limits.minSessions;
  const crashFreePass =
    stats.crashFreeRate !== null &&
    stats.crashFreeRate >= limits.minCrashFreePercent;
  const anrPass = stats.anrRate !== null && stats.anrRate < limits.maxAnrPercent;

  const checks: GateCheck[] = [
    {
      id: "data-sufficiency",
      pass: enoughData,
      actual: stats.sessions,
      required: `>= ${limits.minSessions} sessions`,
      detail: enoughData
        ? `${stats.sessions} sessions observed`
        : `only ${stats.sessions} sessions; not enough evidence to gate`,
    },
    {
      id: "crash-free",
      pass: crashFreePass,
      actual: stats.crashFreeRate,
      required: `>= ${limits.minCrashFreePercent}%`,
      detail:
        stats.crashFreeRate === null
          ? "no sessions"
          : `${stats.crashedSessions}/${stats.sessions} crashed (${formatRate(stats.crashFreeRate)}% crash-free)`,
    },
    {
      id: "anr",
      pass: anrPass,
      actual: stats.anrRate,
      required: `< ${limits.maxAnrPercent}%`,
      detail:
        stats.anrRate === null
          ? "no sessions"
          : `${stats.anrSessions}/${stats.sessions} ANR (${formatRate(stats.anrRate)}%)`,
    },
  ];

  return {
    pass: checks.every((check) => check.pass),
    stats,
    checks,
  };
}

export function formatRate(value: number): string {
  return value.toFixed(2);
}
