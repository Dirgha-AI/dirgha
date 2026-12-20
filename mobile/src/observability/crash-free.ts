/**
 * Crash-free session metric plumbing.
 *
 * A crash reporter adapter records sessions and exceptions; this module owns
 * the arithmetic and the release gate. Crash-free rate is the share of
 * sessions that ended without a crash (a session with a crash count above zero
 * counts as crashed even if the boolean was not set). An empty fixture is
 * `insufficient-data`, never a passing 100%.
 */

export interface SessionRecord {
  readonly sessionId: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly crashed: boolean;
  readonly crashCount?: number;
}

export type CrashFreeStatus = "pass" | "fail" | "insufficient-data";

export interface CrashFreeGateResult {
  readonly totalSessions: number;
  readonly crashFreeSessions: number;
  readonly crashedSessions: number;
  /** Null when there is no data. Rounded to three decimals. */
  readonly ratePercent: number | null;
  readonly thresholdPercent: number;
  readonly status: CrashFreeStatus;
  readonly passed: boolean;
  readonly detail: string;
}

export const CRASH_FREE_THRESHOLD_PERCENT = 99.5;

function isCrashFree(session: SessionRecord): boolean {
  return !session.crashed && (session.crashCount ?? 0) === 0;
}

function isWellFormed(session: SessionRecord): boolean {
  if (session.sessionId.trim().length === 0) {
    return false;
  }
  if (Number.isNaN(Date.parse(session.startedAt))) {
    return false;
  }
  if (
    session.endedAt !== undefined &&
    (Number.isNaN(Date.parse(session.endedAt)) ||
      Date.parse(session.endedAt) < Date.parse(session.startedAt))
  ) {
    return false;
  }
  if (
    session.crashCount !== undefined &&
    (!Number.isInteger(session.crashCount) || session.crashCount < 0)
  ) {
    return false;
  }
  return true;
}

/** Deduplicates by session id (last record wins) and drops malformed rows. */
export function normalizeSessions(
  sessions: readonly SessionRecord[],
): SessionRecord[] {
  const byId = new Map<string, SessionRecord>();
  for (const session of sessions) {
    if (!isWellFormed(session)) {
      continue;
    }
    byId.set(session.sessionId, session);
  }
  return [...byId.values()];
}

export function computeCrashFreeRate(
  sessions: readonly SessionRecord[],
): number | null {
  const normalized = normalizeSessions(sessions);
  if (normalized.length === 0) {
    return null;
  }
  const crashFree = normalized.filter(isCrashFree).length;
  return Math.round((crashFree / normalized.length) * 100_000) / 1_000;
}

export function evaluateCrashFreeGate(
  sessions: readonly SessionRecord[],
  thresholdPercent: number = CRASH_FREE_THRESHOLD_PERCENT,
): CrashFreeGateResult {
  const normalized = normalizeSessions(sessions);
  const total = normalized.length;
  const crashFree = normalized.filter(isCrashFree).length;
  const crashed = total - crashFree;

  if (total === 0) {
    return {
      totalSessions: 0,
      crashFreeSessions: 0,
      crashedSessions: 0,
      ratePercent: null,
      thresholdPercent,
      status: "insufficient-data",
      passed: false,
      detail: "No session records: the crash-free gate cannot be claimed",
    };
  }

  // Integer comparison avoids binary floating-point drift at exactly 99.5%.
  const meetsThreshold = crashFree * 100 >= thresholdPercent * total;
  const ratePercent = Math.round((crashFree / total) * 100_000) / 1_000;

  return {
    totalSessions: total,
    crashFreeSessions: crashFree,
    crashedSessions: crashed,
    ratePercent,
    thresholdPercent,
    status: meetsThreshold ? "pass" : "fail",
    passed: meetsThreshold,
    detail: `${crashFree}/${total} sessions crash-free (${ratePercent}%), threshold ${thresholdPercent}%`,
  };
}

export interface CrashEvent {
  readonly error: unknown;
  readonly context?: Readonly<Record<string, string>>;
}

export interface CrashReporterAdapter {
  readonly kind: string;
  readonly available: boolean;
  captureException(event: CrashEvent): void;
  captureSession(session: SessionRecord): void;
  flush(): Promise<void>;
}

/** Honest no-op: reports unavailable and keeps nothing. */
export const unavailableCrashReporter: CrashReporterAdapter = Object.freeze({
  kind: "unavailable",
  available: false,
  captureException: () => undefined,
  captureSession: () => undefined,
  flush: async () => undefined,
});

export interface CrashFreeMonitorOptions {
  readonly reporter?: CrashReporterAdapter;
  readonly thresholdPercent?: number;
}

export interface CrashFreeMonitor {
  readonly reporterKind: string;
  readonly reporterAvailable: boolean;
  recordSession(session: SessionRecord): void;
  recordCrash(event: CrashEvent): void;
  sessions(): readonly SessionRecord[];
  gate(): CrashFreeGateResult;
  flush(): Promise<void>;
}

/**
 * Collects sessions for the local gate while forwarding them to an injected
 * reporter. A reporter that is unavailable still lets the gate run on
 * whatever sessions were recorded, and says so through reporterAvailable.
 */
export function createCrashFreeMonitor(
  options: CrashFreeMonitorOptions = {},
): CrashFreeMonitor {
  const reporter = options.reporter ?? unavailableCrashReporter;
  const thresholdPercent =
    options.thresholdPercent ?? CRASH_FREE_THRESHOLD_PERCENT;
  const recorded: SessionRecord[] = [];

  return Object.freeze({
    reporterKind: reporter.kind,
    reporterAvailable: reporter.available,
    recordSession: (session: SessionRecord) => {
      recorded.push(session);
      reporter.captureSession(session);
    },
    recordCrash: (event: CrashEvent) => {
      reporter.captureException(event);
    },
    sessions: () => [...recorded],
    gate: () => evaluateCrashFreeGate(recorded, thresholdPercent),
    flush: () => reporter.flush(),
  });
}
