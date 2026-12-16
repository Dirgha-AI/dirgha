import { describe, expect, it } from "vitest";
import {
  SCHEDULING_BENCHMARK_FIXTURE,
  evaluateSchedulingFixture,
  runSchedulingBenchmark,
  validateSchedulingFixture,
  type SchedulingFixture,
} from "../src/index.js";
import { canonicalJson } from "../src/canonical.js";

function fixture(overrides: Partial<SchedulingFixture> = {}): SchedulingFixture {
  return {
    fixture_id: "fixture",
    instrument_ids: ["instrument-a", "instrument-b"],
    tasks: [
      { task_id: "t01", duration_s: 3 },
      { task_id: "t02", duration_s: 1 },
      { task_id: "t03", duration_s: 4 },
      { task_id: "t04", duration_s: 1 },
      { task_id: "t05", duration_s: 5 },
      { task_id: "t06", duration_s: 9 },
      { task_id: "t07", duration_s: 2 },
      { task_id: "t08", duration_s: 6 },
    ],
    ...overrides,
  };
}

describe("scheduling benchmark", () => {
  it("matches hand-checked values for FIFO, SPT and LPT", () => {
    const fifo = evaluateSchedulingFixture(SCHEDULING_BENCHMARK_FIXTURE, "fifo");
    expect(fifo.makespan_s).toBe(17);
    expect(fifo.total_duration_s).toBe(31);
    expect(fifo.utilization).toBe(0.911765);
    expect(fifo.per_instrument).toEqual([
      { instrument_id: "instrument-a", busy_s: 17, idle_s: 0 },
      { instrument_id: "instrument-b", busy_s: 14, idle_s: 3 },
    ]);

    const spt = evaluateSchedulingFixture(SCHEDULING_BENCHMARK_FIXTURE, "spt");
    expect(spt.makespan_s).toBe(18);
    expect(spt.utilization).toBe(0.861111);
    expect(spt.per_instrument).toEqual([
      { instrument_id: "instrument-a", busy_s: 13, idle_s: 5 },
      { instrument_id: "instrument-b", busy_s: 18, idle_s: 0 },
    ]);

    const lpt = evaluateSchedulingFixture(SCHEDULING_BENCHMARK_FIXTURE, "lpt");
    expect(lpt.makespan_s).toBe(16);
    expect(lpt.utilization).toBe(0.96875);
    expect(lpt.per_instrument).toEqual([
      { instrument_id: "instrument-a", busy_s: 16, idle_s: 0 },
      { instrument_id: "instrument-b", busy_s: 15, idle_s: 1 },
    ]);
  });

  it("assigns each task once with consistent start and end times", () => {
    for (const policy of ["fifo", "spt", "lpt"] as const) {
      const result = evaluateSchedulingFixture(SCHEDULING_BENCHMARK_FIXTURE, policy);
      expect(result.assignment).toHaveLength(SCHEDULING_BENCHMARK_FIXTURE.tasks.length);
      expect(new Set(result.assignment.map((entry) => entry.task_id)).size).toBe(SCHEDULING_BENCHMARK_FIXTURE.tasks.length);
      for (const entry of result.assignment) {
        const task = SCHEDULING_BENCHMARK_FIXTURE.tasks.find((candidate) => candidate.task_id === entry.task_id);
        expect(task).toBeDefined();
        expect(entry.ends_at_s - entry.starts_at_s).toBe(task?.duration_s);
        expect(entry.starts_at_s).toBeGreaterThanOrEqual(0);
        expect(entry.ends_at_s).toBeLessThanOrEqual(result.makespan_s);
      }
      const busy = result.per_instrument.reduce((sum, entry) => sum + entry.busy_s, 0);
      expect(busy).toBe(result.total_duration_s);
    }
  });

  it("orders assignments by start time then task id", () => {
    const result = evaluateSchedulingFixture(SCHEDULING_BENCHMARK_FIXTURE, "lpt");
    expect(result.assignment.map((entry) => [entry.starts_at_s, entry.task_id])).toEqual([
      [0, "t06"],
      [0, "t08"],
      [6, "t05"],
      [9, "t03"],
      [11, "t01"],
      [13, "t07"],
      [14, "t02"],
      [15, "t04"],
    ]);
  });

  it("reports every policy sorted with the best makespan policy", () => {
    const section = runSchedulingBenchmark();
    expect(section.results.map((result) => result.policy)).toEqual(["fifo", "lpt", "spt"]);
    expect(section.best_makespan_policy).toBe("lpt");
    expect(section.fixture).toEqual(SCHEDULING_BENCHMARK_FIXTURE);
  });

  it("is deterministic and does not mutate the fixture", () => {
    const input = fixture();
    const snapshot = JSON.parse(JSON.stringify(input)) as SchedulingFixture;
    const first = runSchedulingBenchmark(input);
    const second = runSchedulingBenchmark(input);
    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(input).toEqual(snapshot);
  });

  it("breaks equal-duration ties by task id", () => {
    const result = evaluateSchedulingFixture(fixture(), "spt");
    const firstTwo = result.assignment.slice(0, 2).map((entry) => entry.task_id);
    expect(firstTwo).toEqual(["t02", "t04"]);
  });
});

describe("scheduling fixture validation", () => {
  it("accepts the canonical fixture", () => {
    expect(validateSchedulingFixture(SCHEDULING_BENCHMARK_FIXTURE)).toEqual([]);
  });

  it("rejects malformed fixtures with specific errors", () => {
    expect(validateSchedulingFixture(null)).toEqual(["fixture must be an object"]);
    expect(validateSchedulingFixture({ fixture_id: "", instrument_ids: [], tasks: [] })).toEqual(
      expect.arrayContaining([
        "fixture_id must be a non-empty string",
        "instrument_ids must be a non-empty array",
        "tasks must be a non-empty array",
      ]),
    );
    expect(validateSchedulingFixture(fixture({ instrument_ids: ["a", "a"] }))).toContain("instrument_ids[1] must be unique");
    expect(
      validateSchedulingFixture(fixture({ tasks: [{ task_id: "t", duration_s: 1 }, { task_id: "t", duration_s: 1 }] })),
    ).toContain("tasks[1].task_id must be unique");
    expect(validateSchedulingFixture(fixture({ tasks: [{ task_id: "t", duration_s: 0 }] }))).toContain(
      "tasks[0].duration_s must be a positive safe integer",
    );
    expect(validateSchedulingFixture(fixture({ tasks: [{ task_id: "t", duration_s: 1.5 }] }))).toContain(
      "tasks[0].duration_s must be a positive safe integer",
    );
  });

  it("throws instead of scheduling a malformed fixture", () => {
    const malformed = { fixture_id: "bad", instrument_ids: ["a"], tasks: [{ task_id: "t", duration_s: -1 }] } as unknown as SchedulingFixture;
    expect(() => evaluateSchedulingFixture(malformed, "fifo")).toThrow(/invalid scheduling fixture/);
    expect(() => runSchedulingBenchmark(malformed)).toThrow(/invalid scheduling fixture/);
  });

  it("rejects an unknown scheduling policy", () => {
    expect(() => evaluateSchedulingFixture(SCHEDULING_BENCHMARK_FIXTURE, "edd" as never)).toThrow(/unknown scheduling policy/);
  });
});
