import { describe, expect, it, vi } from "vitest";
import {
  computeCrashFreeRate,
  createCrashFreeMonitor,
  CRASH_FREE_THRESHOLD_PERCENT,
  evaluateCrashFreeGate,
  normalizeSessions,
  unavailableCrashReporter,
  type CrashReporterAdapter,
  type SessionRecord,
} from "../observability/crash-free";

function session(index: number, crashed = false, crashCount?: number): SessionRecord {
  const startedAt = new Date(Date.UTC(2026, 11, 19, 0, 0, index)).toISOString();
  return {
    sessionId: `session-${index}`,
    startedAt,
    endedAt: new Date(Date.UTC(2026, 11, 19, 0, 1, index)).toISOString(),
    crashed,
    ...(crashCount === undefined ? {} : { crashCount }),
  };
}

describe("crash-free metric", () => {
  it("passes at exactly 99.5% (199 of 200 sessions)", () => {
    const sessions = [
      ...Array.from({ length: 199 }, (_, index) => session(index)),
      session(199, true),
    ];
    const result = evaluateCrashFreeGate(sessions);
    expect(CRASH_FREE_THRESHOLD_PERCENT).toBe(99.5);
    expect(result.status).toBe("pass");
    expect(result.passed).toBe(true);
    expect(result.ratePercent).toBe(99.5);
    expect(result.totalSessions).toBe(200);
    expect(result.crashedSessions).toBe(1);
    expect(computeCrashFreeRate(sessions)).toBe(99.5);
  });

  it("fails below 99.5% (198 of 200 sessions)", () => {
    const sessions = [
      ...Array.from({ length: 198 }, (_, index) => session(index)),
      session(198, true),
      session(199, true),
    ];
    const result = evaluateCrashFreeGate(sessions);
    expect(result.status).toBe("fail");
    expect(result.passed).toBe(false);
    expect(result.ratePercent).toBe(99);
  });

  it("treats a positive crash count as crashed even when the boolean is false", () => {
    const result = evaluateCrashFreeGate([
      session(1),
      session(2, false, 1),
    ]);
    expect(result.crashedSessions).toBe(1);
    expect(result.ratePercent).toBe(50);
    expect(result.passed).toBe(false);
  });

  it("returns insufficient-data for an empty fixture instead of a passing 100%", () => {
    const result = evaluateCrashFreeGate([]);
    expect(result.status).toBe("insufficient-data");
    expect(result.passed).toBe(false);
    expect(result.ratePercent).toBeNull();
    expect(computeCrashFreeRate([])).toBeNull();
  });

  it("deduplicates by session id (last wins) and drops malformed rows", () => {
    const rows: SessionRecord[] = [
      session(1, true),
      session(1, false),
      { sessionId: "  ", startedAt: "2026-12-19T00:00:00.000Z", crashed: false },
      { sessionId: "bad-time", startedAt: "not-a-date", crashed: false },
      {
        sessionId: "bad-end",
        startedAt: "2026-12-19T00:00:00.000Z",
        endedAt: "2026-12-18T00:00:00.000Z",
        crashed: false,
      },
      { sessionId: "bad-count", startedAt: "2026-12-19T00:00:00.000Z", crashed: false, crashCount: -1 },
    ];
    const normalized = normalizeSessions(rows);
    expect(normalized).toHaveLength(1);
    expect(normalized[0].sessionId).toBe("session-1");
    expect(normalized[0].crashed).toBe(false);
  });

  it("supports a custom threshold", () => {
    const sessions = Array.from({ length: 100 }, (_, index) => session(index, index === 0));
    expect(evaluateCrashFreeGate(sessions, 99).passed).toBe(true);
    expect(evaluateCrashFreeGate(sessions, 99.5).passed).toBe(false);
  });

  it("forwards sessions and crashes to an injected reporter and computes the gate", async () => {
    const captureSession = vi.fn();
    const captureException = vi.fn();
    const flush = vi.fn(async () => undefined);
    const reporter: CrashReporterAdapter = {
      kind: "fixture-reporter",
      available: true,
      captureSession,
      captureException,
      flush,
    };
    const monitor = createCrashFreeMonitor({ reporter });
    expect(monitor.reporterKind).toBe("fixture-reporter");
    expect(monitor.reporterAvailable).toBe(true);
    monitor.recordSession(session(1));
    monitor.recordSession(session(2, true));
    monitor.recordCrash({ error: new Error("boom"), context: { screen: "approvals" } });
    await monitor.flush();
    expect(captureSession).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledWith({
      error: expect.any(Error),
      context: { screen: "approvals" },
    });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(monitor.sessions()).toHaveLength(2);
    expect(monitor.gate().ratePercent).toBe(50);
    expect(monitor.gate().status).toBe("fail");
  });

  it("reports the reporter as unavailable honestly while still gating local sessions", async () => {
    expect(unavailableCrashReporter.available).toBe(false);
    const monitor = createCrashFreeMonitor();
    expect(monitor.reporterKind).toBe("unavailable");
    expect(monitor.reporterAvailable).toBe(false);
    monitor.recordSession(session(1));
    monitor.recordCrash({ error: "ignored" });
    await monitor.flush();
    expect(monitor.gate().status).toBe("pass");
  });
});
