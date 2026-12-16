/**
 * Deterministic list-scheduling benchmarks over identical lab instruments.
 *
 * Tasks are non-preemptive: each task runs start-to-finish on exactly one
 * instrument. A policy only decides task priority; every task is then placed
 * on the instrument that becomes free first, and ties go to the
 * lexicographically smallest instrument id. All arithmetic is integer-based,
 * so a fixture and policy always produce exactly the same result.
 */

export const SCHEDULING_POLICIES = ["fifo", "spt", "lpt"] as const;
export type SchedulingPolicyName = (typeof SCHEDULING_POLICIES)[number];

export interface SchedulingTask {
  readonly task_id: string;
  readonly duration_s: number;
}

export interface SchedulingFixture {
  readonly fixture_id: string;
  readonly instrument_ids: readonly string[];
  readonly tasks: readonly SchedulingTask[];
}

export interface SchedulingAssignment {
  readonly task_id: string;
  readonly instrument_id: string;
  readonly starts_at_s: number;
  readonly ends_at_s: number;
}

export interface SchedulingInstrumentMetrics {
  readonly instrument_id: string;
  readonly busy_s: number;
  readonly idle_s: number;
}

export interface SchedulingResult {
  readonly policy: SchedulingPolicyName;
  readonly makespan_s: number;
  readonly utilization: number;
  readonly total_duration_s: number;
  readonly per_instrument: readonly SchedulingInstrumentMetrics[];
  readonly assignment: readonly SchedulingAssignment[];
}

export interface SchedulingBenchmarkSection {
  readonly fixture: SchedulingFixture;
  readonly results: readonly SchedulingResult[];
  readonly best_makespan_policy: SchedulingPolicyName | null;
}

/**
 * Hand-checked mixed-duration fixture. Two identical instruments run eight
 * tasks totalling 31 s: FIFO finishes at 17 s, SPT at 18 s, LPT at 16 s.
 */
export const SCHEDULING_BENCHMARK_FIXTURE: SchedulingFixture = {
  fixture_id: "mixed-duration-2-instrument",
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
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Structural validation for a scheduling fixture. Never throws. */
export function validateSchedulingFixture(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["fixture must be an object"];
  if (!isNonEmptyString(raw.fixture_id)) errors.push("fixture_id must be a non-empty string");
  if (!Array.isArray(raw.instrument_ids) || raw.instrument_ids.length === 0) {
    errors.push("instrument_ids must be a non-empty array");
  } else {
    const instruments = new Set<string>();
    raw.instrument_ids.forEach((id, index) => {
      if (!isNonEmptyString(id)) errors.push(`instrument_ids[${index}] must be a non-empty string`);
      else if (instruments.has(id)) errors.push(`instrument_ids[${index}] must be unique`);
      else instruments.add(id);
    });
  }
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    errors.push("tasks must be a non-empty array");
  } else {
    const taskIds = new Set<string>();
    raw.tasks.forEach((task, index) => {
      if (!isRecord(task)) {
        errors.push(`tasks[${index}] must be an object`);
        return;
      }
      if (!isNonEmptyString(task.task_id)) errors.push(`tasks[${index}].task_id must be a non-empty string`);
      else if (taskIds.has(task.task_id)) errors.push(`tasks[${index}].task_id must be unique`);
      else taskIds.add(task.task_id);
      if (typeof task.duration_s !== "number" || !Number.isSafeInteger(task.duration_s) || task.duration_s <= 0) {
        errors.push(`tasks[${index}].duration_s must be a positive safe integer`);
      }
    });
  }
  return errors;
}

export function assertSchedulingFixture(fixture: SchedulingFixture): void {
  const errors = validateSchedulingFixture(fixture);
  if (errors.length > 0) throw new Error(`invalid scheduling fixture: ${errors.join("; ")}`);
}

function orderedTasks(fixture: SchedulingFixture, policy: SchedulingPolicyName): SchedulingTask[] {
  const tasks = [...fixture.tasks];
  if (policy === "spt") {
    return tasks.sort((left, right) => left.duration_s - right.duration_s || compareIds(left.task_id, right.task_id));
  }
  if (policy === "lpt") {
    return tasks.sort((left, right) => right.duration_s - left.duration_s || compareIds(left.task_id, right.task_id));
  }
  return tasks;
}

/**
 * Evaluate one scheduling policy on a fixture. Returns makespan, utilization
 * (busy time over instrument-count times makespan, rounded to 6 decimals),
 * per-instrument busy/idle seconds sorted by instrument id, and the full
 * assignment sorted by start time then task id.
 */
export function evaluateSchedulingFixture(fixture: SchedulingFixture, policy: SchedulingPolicyName): SchedulingResult {
  assertSchedulingFixture(fixture);
  if (!(SCHEDULING_POLICIES as readonly string[]).includes(policy)) {
    throw new Error(`unknown scheduling policy: ${String(policy)}`);
  }

  const instruments = [...fixture.instrument_ids].sort(compareIds);
  const freeAt = new Map<string, number>(instruments.map((id) => [id, 0]));
  const assignment: SchedulingAssignment[] = [];
  let totalDuration = 0;

  for (const task of orderedTasks(fixture, policy)) {
    let chosen: string | undefined;
    let chosenFree = Number.POSITIVE_INFINITY;
    for (const instrumentId of instruments) {
      const free = freeAt.get(instrumentId) ?? 0;
      if (free < chosenFree) {
        chosen = instrumentId;
        chosenFree = free;
      }
    }
    if (chosen === undefined) throw new Error("fixture has no instruments");
    assignment.push({
      task_id: task.task_id,
      instrument_id: chosen,
      starts_at_s: chosenFree,
      ends_at_s: chosenFree + task.duration_s,
    });
    freeAt.set(chosen, chosenFree + task.duration_s);
    totalDuration += task.duration_s;
  }

  const makespan = Math.max(...freeAt.values());
  const sortedAssignment = [...assignment].sort(
    (left, right) => left.starts_at_s - right.starts_at_s || compareIds(left.task_id, right.task_id),
  );
  const perInstrument = instruments.map((instrumentId) => {
    const busy = freeAt.get(instrumentId) ?? 0;
    return { instrument_id: instrumentId, busy_s: busy, idle_s: makespan - busy };
  });

  return {
    policy,
    makespan_s: makespan,
    utilization: round6(totalDuration / (instruments.length * makespan)),
    total_duration_s: totalDuration,
    per_instrument: perInstrument,
    assignment: sortedAssignment,
  };
}

/** Evaluate every scheduling policy on a fixture, sorted by policy name. */
export function runSchedulingBenchmark(fixture: SchedulingFixture = SCHEDULING_BENCHMARK_FIXTURE): SchedulingBenchmarkSection {
  assertSchedulingFixture(fixture);
  const results = [...SCHEDULING_POLICIES]
    .sort(compareIds)
    .map((policy) => evaluateSchedulingFixture(fixture, policy));
  const best = [...results].sort((left, right) => left.makespan_s - right.makespan_s || compareIds(left.policy, right.policy))[0];
  return {
    fixture: {
      fixture_id: fixture.fixture_id,
      instrument_ids: [...fixture.instrument_ids],
      tasks: fixture.tasks.map((task) => ({ task_id: task.task_id, duration_s: task.duration_s })),
    },
    results,
    best_makespan_policy: best?.policy ?? null,
  };
}
