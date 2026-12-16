import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetStartupMarksForTests,
  getStartupDuration,
  getStartupMarks,
  getStartupTimingFile,
  markStartupPhase,
  serializeStartupTiming,
  STARTUP_BUDGET_MS,
  summarizeStartupDurations,
} from "./startupTiming";

interface FakeEntry {
  name: string;
  startTime: number;
}

function installPerformance(entries: FakeEntry[] = []) {
  let now = 100;
  const perf = {
    now: () => now,
    mark: vi.fn((name: string) => {
      entries.push({ name, startTime: now });
    }),
    getEntriesByType: vi.fn(() => [...entries]),
  };
  vi.stubGlobal("performance", perf);
  return {
    entries,
    perf,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

beforeEach(() => {
  __resetStartupMarksForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  __resetStartupMarksForTests();
});

describe("markStartupPhase", () => {
  it("records boot, connect and ready marks in order", () => {
    const fake = installPerformance();
    expect(markStartupPhase("boot")).toBe(true);
    fake.advance(120);
    expect(markStartupPhase("connect")).toBe(true);
    fake.advance(880);
    expect(markStartupPhase("ready")).toBe(true);

    expect(fake.perf.mark).toHaveBeenCalledWith("dirgha.startup.boot");
    expect(fake.perf.mark).toHaveBeenCalledWith("dirgha.startup.connect");
    expect(fake.perf.mark).toHaveBeenCalledWith("dirgha.startup.ready");
    expect(getStartupMarks().map((mark) => mark.phase)).toEqual([
      "boot",
      "connect",
      "ready",
    ]);
  });

  it("keeps the first mark per phase, so a reconnect cannot move ready", () => {
    const fake = installPerformance();
    markStartupPhase("ready");
    fake.advance(5000);
    expect(markStartupPhase("ready")).toBe(false);
    expect(fake.perf.mark).toHaveBeenCalledTimes(1);
    expect(getStartupMarks()).toHaveLength(1);
  });

  it("is a safe no-op when performance is undefined", () => {
    vi.stubGlobal("performance", undefined);
    expect(() => markStartupPhase("boot")).not.toThrow();
    expect(markStartupPhase("boot")).toBe(false);
    expect(getStartupMarks()).toEqual([]);
    expect(getStartupDuration("boot", "ready")).toBeNull();
  });

  it("is a safe no-op when performance.mark is unavailable", () => {
    vi.stubGlobal("performance", { now: () => 0 });
    expect(markStartupPhase("connect")).toBe(false);
    expect(getStartupMarks()).toEqual([]);
  });
});

describe("getStartupDuration", () => {
  it("measures boot → ready and each leg", () => {
    const fake = installPerformance();
    markStartupPhase("boot");
    fake.advance(200);
    markStartupPhase("connect");
    fake.advance(800);
    markStartupPhase("ready");

    expect(getStartupDuration("boot", "connect")).toBe(200);
    expect(getStartupDuration("connect", "ready")).toBe(800);
    expect(getStartupDuration("boot", "ready")).toBe(1000);
  });

  it("returns null when a mark is missing", () => {
    installPerformance();
    markStartupPhase("boot");
    expect(getStartupDuration("boot", "ready")).toBeNull();
    expect(getStartupDuration("connect", "ready")).toBeNull();
  });
});

describe("summarizeStartupDurations", () => {
  it("summarises p50, p95 and max with nearest-rank percentiles", () => {
    // 1..100: p50 = 50, p95 = 95, max = 100.
    const samples = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(summarizeStartupDurations(samples)).toEqual({
      count: 100,
      p50: 50,
      p95: 95,
      max: 100,
    });
  });

  it("handles a single sample and does not mutate the input", () => {
    const samples = [42];
    expect(summarizeStartupDurations(samples)).toEqual({
      count: 1,
      p50: 42,
      p95: 42,
      max: 42,
    });
    expect(samples).toEqual([42]);
  });

  it("returns nulls for an empty sample", () => {
    expect(summarizeStartupDurations([])).toEqual({
      count: 0,
      p50: null,
      p95: null,
      max: null,
    });
  });
});

describe("budgets and JSON output", () => {
  it("pins the startup budget targets", () => {
    expect(STARTUP_BUDGET_MS.readyP50).toBe(1500);
    expect(STARTUP_BUDGET_MS.readyP95).toBe(3000);
  });

  it("serialises marks, durations and budgets", () => {
    const fake = installPerformance();
    markStartupPhase("boot");
    fake.advance(300);
    markStartupPhase("connect");
    fake.advance(700);
    markStartupPhase("ready");

    const payload = JSON.parse(serializeStartupTiming());
    expect(payload.durationsMs).toEqual({
      bootToConnect: 300,
      connectToReady: 700,
      bootToReady: 1000,
    });
    expect(payload.budgetMs).toEqual({ readyP50: 1500, readyP95: 3000 });
    expect(payload.marks.map((mark: { phase: string }) => mark.phase)).toEqual([
      "boot",
      "connect",
      "ready",
    ]);
    expect(typeof payload.measuredAt).toBe("string");
  });

  it("reads DIRGHA_STARTUP_TIMING_FILE from the process env only", () => {
    vi.stubGlobal("process", { env: {} });
    expect(getStartupTimingFile()).toBeNull();
    vi.stubGlobal("process", {
      env: { DIRGHA_STARTUP_TIMING_FILE: "/tmp/startup.json" },
    });
    expect(getStartupTimingFile()).toBe("/tmp/startup.json");
    vi.stubGlobal("process", undefined);
    expect(getStartupTimingFile()).toBeNull();
  });
});
