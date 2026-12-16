import { describe, expect, it } from "vitest";
import {
  optimizeSchedule,
  SCHEDULE_OPTIMIZATION_SCHEMA,
  ScheduleOptimizationInputError,
  validateScheduleOptimization,
  type ScheduleAssignment,
  type ScheduleTask,
} from "../src/index.js";

function task(task_id: string, duration_s: number, instrument_id = "reader-1"): ScheduleTask {
  return { task_id, instrument_id, duration_s };
}

function loadByInstrument(assignments: readonly ScheduleAssignment[]): Map<string, number> {
  const loads = new Map<string, number>();
  for (const assignment of assignments) {
    loads.set(
      assignment.instrument_id,
      Math.max(loads.get(assignment.instrument_id) ?? 0, assignment.ends_at_s),
    );
  }
  return loads;
}

/** Independent naive list scheduler used to prove LPT comparison in tests. */
function naiveMakespan(tasks: readonly ScheduleTask[], instruments: number): number {
  const availability = Array.from({ length: instruments }, () => 0);
  for (const entry of tasks) {
    let selected = 0;
    for (let index = 1; index < availability.length; index += 1) {
      if (availability[index]! < availability[selected]!) selected = index;
    }
    availability[selected] = availability[selected]! + entry.duration_s;
  }
  return Math.max(...availability);
}

describe("optimizeSchedule", () => {
  it("schedules a single task", () => {
    const result = optimizeSchedule([task("t1", 5)], 1);

    expect(result.schema).toBe(SCHEDULE_OPTIMIZATION_SCHEMA);
    expect(result.makespan_s).toBe(5);
    expect(result.assignments).toEqual([{
      task_id: "t1",
      instrument_id: "reader-1",
      starts_at_s: 0,
      ends_at_s: 5,
    }]);
    expect(validateScheduleOptimization(result)).toEqual([]);
  });

  it("balances equal tasks across instruments", () => {
    const tasks = [task("t1", 10), task("t2", 10), task("t3", 10), task("t4", 10)];
    const result = optimizeSchedule(tasks, 2);

    expect(result.makespan_s).toBe(20);
    expect(result.assignments).toHaveLength(4);
    expect(result.assignments.filter((entry) => entry.starts_at_s === 0)).toHaveLength(2);
    expect([...loadByInstrument(result.assignments).values()]).toEqual([20, 20]);
    expect(validateScheduleOptimization(result)).toEqual([]);
  });

  it("never runs more tasks than instruments concurrently", () => {
    const tasks = [task("t1", 7), task("t2", 5), task("t3", 4), task("t4", 3), task("t5", 2)];
    const instruments = 2;
    const result = optimizeSchedule(tasks, instruments);

    const events = result.assignments.flatMap((entry) => [
      { at: entry.starts_at_s, delta: 1 },
      { at: entry.ends_at_s, delta: -1 },
    ]).sort((left, right) => left.at - right.at || left.delta - right.delta);
    let concurrent = 0;
    for (const event of events) {
      concurrent += event.delta;
      expect(concurrent).toBeLessThanOrEqual(instruments);
    }
  });

  it("is deterministic under input permutation when durations tie", () => {
    const tasks = [task("b", 4), task("a", 4), task("d", 4), task("c", 4)];
    const forward = optimizeSchedule(tasks, 2);
    const reversed = optimizeSchedule([...tasks].reverse(), 2);
    const shuffled = optimizeSchedule([tasks[2]!, tasks[0]!, tasks[3]!, tasks[1]!], 2);

    expect(forward).toEqual(reversed);
    expect(forward).toEqual(shuffled);
    expect(validateScheduleOptimization(forward)).toEqual([]);
  });

  it("returns the LPT plan when it beats input order", () => {
    // Input order 3,3,4,4,5,5 yields makespan 9; LPT yields 8.
    const tasks = [task("t1", 3), task("t2", 3), task("t3", 4), task("t4", 4), task("t5", 5), task("t6", 5)];
    expect(naiveMakespan(tasks, 3)).toBe(9);

    const result = optimizeSchedule(tasks, 3);
    expect(result.makespan_s).toBe(8);
    expect(validateScheduleOptimization(result)).toEqual([]);
  });

  it("returns the input-order plan when it beats LPT", () => {
    // Input order 2,3,2,3,2 yields makespan 6; LPT order 3,3,2,2,2 yields 7.
    const tasks = [task("t1", 2), task("t2", 3), task("t3", 2), task("t4", 3), task("t5", 2)];
    const result = optimizeSchedule(tasks, 2);

    expect(result.makespan_s).toBe(6);
    expect(validateScheduleOptimization(result)).toEqual([]);
  });

  it("supports fractional durations deterministically", () => {
    const tasks = [task("t1", 2.5), task("t2", 1.5), task("t3", 1)];
    const first = optimizeSchedule(tasks, 2);
    const second = optimizeSchedule(tasks, 2);

    expect(first).toEqual(second);
    expect(first.makespan_s).toBe(2.5);
    expect(validateScheduleOptimization(first)).toEqual([]);
  });

  it("keeps every task exactly once with ends equal to starts plus duration", () => {
    const tasks = [task("t1", 6), task("t2", 6), task("t3", 5), task("t4", 5), task("t5", 1)];
    const result = optimizeSchedule(tasks, 3);
    const durations = new Map(tasks.map((entry) => [entry.task_id, entry.duration_s]));

    expect(result.assignments.map((entry) => entry.task_id).sort()).toEqual(tasks.map((entry) => entry.task_id).sort());
    for (const assignment of result.assignments) {
      expect(assignment.ends_at_s - assignment.starts_at_s).toBe(durations.get(assignment.task_id));
    }
  });

  it("does not mutate its input", () => {
    const tasks = [task("t1", 3), task("t2", 2)];
    const snapshot = structuredClone(tasks);
    optimizeSchedule(tasks, 2);
    expect(tasks).toEqual(snapshot);
  });

  it.each([
    ["empty tasks", [], 1],
    ["zero instruments", [task("t1", 1)], 0],
    ["negative instruments", [task("t1", 1)], -1],
    ["fractional instruments", [task("t1", 1)], 1.5],
    ["NaN instruments", [task("t1", 1)], Number.NaN],
    ["duplicate task IDs", [task("t1", 1), task("t1", 2)], 2],
    ["zero duration", [task("t1", 0)], 1],
    ["negative duration", [task("t1", -1)], 1],
    ["NaN duration", [task("t1", Number.NaN)], 1],
    ["infinite duration", [task("t1", Number.POSITIVE_INFINITY)], 1],
    ["empty instrument ID", [task("t1", 1, " ")], 1],
    ["more instrument IDs than instruments", [task("t1", 1, "a"), task("t2", 1, "b")], 1],
    ["non-array tasks", "tasks", 1],
    ["null task", [null], 1],
  ])("fails closed on %s", (_label, tasks, instruments) => {
    expect(() => optimizeSchedule(tasks as never, instruments as never))
      .toThrow(ScheduleOptimizationInputError);
  });
});

describe("validateScheduleOptimization", () => {
  it("accepts a generated plan", () => {
    expect(validateScheduleOptimization(optimizeSchedule([task("t1", 2), task("t2", 3)], 2)))
      .toEqual([]);
  });

  it("rejects a malformed container or schema", () => {
    expect(validateScheduleOptimization(null)).toEqual(["schedule optimization must be an object"]);
    expect(validateScheduleOptimization({ schema: "wrong", makespan_s: 1, assignments: [] }))
      .toEqual(expect.arrayContaining([
        `schema must be ${SCHEDULE_OPTIMIZATION_SCHEMA}`,
        "assignments must be a non-empty array",
      ]));
  });

  it("rejects overlapping assignments on one instrument", () => {
    const errors = validateScheduleOptimization({
      schema: SCHEDULE_OPTIMIZATION_SCHEMA,
      makespan_s: 10,
      assignments: [
        { task_id: "a", instrument_id: "i-1", starts_at_s: 0, ends_at_s: 6 },
        { task_id: "b", instrument_id: "i-1", starts_at_s: 5, ends_at_s: 10 },
      ],
    });
    expect(errors.some((error) => error.includes("overlap"))).toBe(true);
  });

  it("rejects a makespan that does not match the assignments", () => {
    const errors = validateScheduleOptimization({
      schema: SCHEDULE_OPTIMIZATION_SCHEMA,
      makespan_s: 5,
      assignments: [
        { task_id: "a", instrument_id: "i-1", starts_at_s: 0, ends_at_s: 10 },
      ],
    });
    expect(errors).toContain("makespan_s must equal the maximum ends_at_s");
  });

  it("rejects duplicate task IDs and empty intervals", () => {
    const errors = validateScheduleOptimization({
      schema: SCHEDULE_OPTIMIZATION_SCHEMA,
      makespan_s: 0,
      assignments: [
        { task_id: "a", instrument_id: "i-1", starts_at_s: 0, ends_at_s: 0 },
        { task_id: "a", instrument_id: "i-2", starts_at_s: 0, ends_at_s: 0 },
      ],
    });
    expect(errors.some((error) => error.includes("task_id must be unique"))).toBe(true);
    expect(errors.filter((error) => error.includes("ends_at_s must be after starts_at_s"))).toHaveLength(2);
  });
});
