/**
 * Deterministic parallel-machine scheduling for Dirgha Lab instrument pools.
 *
 * Tasks are scheduled on a pool of interchangeable instrument units. Two list
 * scheduling heuristics are evaluated - longest processing time first (LPT)
 * and input order - and the plan with the smaller makespan is returned. Ties
 * go to LPT, so the result is reproducible. No clock, randomness, I/O, or
 * hardware is involved.
 */

export const SCHEDULE_OPTIMIZATION_SCHEMA = "dirgha.lab.schedule-optimization/1" as const;

export interface ScheduleTask {
  readonly task_id: string;
  readonly instrument_id: string;
  /** Positive finite duration in seconds. */
  readonly duration_s: number;
}

export interface ScheduleAssignment {
  readonly task_id: string;
  readonly instrument_id: string;
  readonly starts_at_s: number;
  readonly ends_at_s: number;
}

export interface ScheduleOptimization {
  readonly schema: typeof SCHEDULE_OPTIMIZATION_SCHEMA;
  readonly makespan_s: number;
  readonly assignments: readonly ScheduleAssignment[];
}

export type ScheduleHeuristic = "lpt" | "input-order";

/** Raised when tasks or instrument count cannot produce a schedule. */
export class ScheduleOptimizationInputError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Invalid schedule optimization input: ${errors.join("; ")}`);
    this.name = "ScheduleOptimizationInputError";
    this.errors = [...errors];
  }
}

interface HeuristicPlan {
  readonly heuristic: ScheduleHeuristic;
  readonly makespan_s: number;
  readonly assignments: readonly ScheduleAssignment[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function validateInput(tasks: unknown, instruments: unknown): string[] {
  const errors: string[] = [];
  if (typeof instruments !== "number" || !Number.isSafeInteger(instruments) || instruments < 1) {
    errors.push("instruments must be a positive safe integer");
  }
  if (!Array.isArray(tasks) || tasks.length === 0) {
    errors.push("tasks must be a non-empty array");
    return errors;
  }

  const taskIds = new Set<string>();
  const instrumentIds = new Set<string>();
  tasks.forEach((task, index) => {
    const path = `tasks[${index}]`;
    if (!isRecord(task)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (!isNonEmptyString(task.task_id)) errors.push(`${path}.task_id must be a non-empty string`);
    else if (taskIds.has(task.task_id)) errors.push(`${path}.task_id must be unique`);
    else taskIds.add(task.task_id);
    if (!isNonEmptyString(task.instrument_id)) errors.push(`${path}.instrument_id must be a non-empty string`);
    else instrumentIds.add(task.instrument_id);
    if (!isPositiveFinite(task.duration_s)) errors.push(`${path}.duration_s must be a positive finite number`);
  });

  if (
    typeof instruments === "number"
    && Number.isSafeInteger(instruments)
    && instruments >= 1
    && instrumentIds.size > instruments
  ) {
    errors.push(
      `instruments must cover every distinct instrument_id (${instrumentIds.size} required, ${instruments} given)`,
    );
  }
  return errors;
}

/**
 * Deterministic unit labels: the tasks' distinct instrument IDs in sorted
 * order, padded with unused `instrument-<n>` labels up to the pool size.
 */
function instrumentPool(tasks: readonly ScheduleTask[], instruments: number): string[] {
  const pool = [...new Set(tasks.map((task) => task.instrument_id))].sort(compareStrings);
  let suffix = 1;
  while (pool.length < instruments) {
    const label = `instrument-${suffix}`;
    if (!pool.includes(label)) pool.push(label);
    suffix += 1;
  }
  return pool.sort(compareStrings);
}

function sortAssignments(assignments: readonly ScheduleAssignment[]): ScheduleAssignment[] {
  return [...assignments].sort((left, right) =>
    left.starts_at_s - right.starts_at_s
    || compareStrings(left.instrument_id, right.instrument_id)
    || compareStrings(left.task_id, right.task_id));
}

function runListScheduling(
  tasks: readonly ScheduleTask[],
  pool: readonly string[],
  heuristic: ScheduleHeuristic,
): HeuristicPlan {
  const order = heuristic === "lpt"
    ? [...tasks].sort((left, right) =>
      right.duration_s - left.duration_s || compareStrings(left.task_id, right.task_id))
    : [...tasks];

  const availability = pool.map(() => 0);
  const assignments: ScheduleAssignment[] = [];

  for (const task of order) {
    let selected = 0;
    for (let index = 1; index < pool.length; index += 1) {
      if (availability[index]! < availability[selected]!) selected = index;
    }
    // Among equally idle units, keep the task on its own instrument when possible.
    const earliest = availability[selected]!;
    const own = pool.indexOf(task.instrument_id);
    if (own >= 0 && availability[own] === earliest) selected = own;

    const startsAt = availability[selected]!;
    const endsAt = startsAt + task.duration_s;
    availability[selected] = endsAt;
    assignments.push({
      task_id: task.task_id,
      instrument_id: pool[selected]!,
      starts_at_s: normalizeZero(startsAt),
      ends_at_s: normalizeZero(endsAt),
    });
  }

  return {
    heuristic,
    makespan_s: normalizeZero(availability.reduce((maximum, value) => Math.max(maximum, value), 0)),
    assignments: sortAssignments(assignments),
  };
}

/**
 * Schedule tasks on `instruments` interchangeable units, comparing LPT and
 * input-order list scheduling and returning the plan with the smaller
 * makespan. LPT wins ties.
 */
export function optimizeSchedule(
  tasks: readonly ScheduleTask[],
  instruments: number,
): ScheduleOptimization {
  const errors = validateInput(tasks, instruments);
  if (errors.length > 0) throw new ScheduleOptimizationInputError(errors);

  const normalizedTasks = tasks as readonly ScheduleTask[];
  const pool = instrumentPool(normalizedTasks, instruments);
  const lpt = runListScheduling(normalizedTasks, pool, "lpt");
  const inputOrder = runListScheduling(normalizedTasks, pool, "input-order");
  const best = inputOrder.makespan_s < lpt.makespan_s ? inputOrder : lpt;

  return {
    schema: SCHEDULE_OPTIMIZATION_SCHEMA,
    makespan_s: best.makespan_s,
    assignments: best.assignments,
  };
}

/** Structural validation for optimizeSchedule output. */
export function validateScheduleOptimization(raw: unknown): string[] {
  if (!isRecord(raw)) return ["schedule optimization must be an object"];
  const errors: string[] = [];
  if (raw.schema !== SCHEDULE_OPTIMIZATION_SCHEMA) {
    errors.push(`schema must be ${SCHEDULE_OPTIMIZATION_SCHEMA}`);
  }
  if (!isNonNegativeFinite(raw.makespan_s)) errors.push("makespan_s must be a non-negative finite number");
  if (!Array.isArray(raw.assignments) || raw.assignments.length === 0) {
    errors.push("assignments must be a non-empty array");
    return errors;
  }

  const taskIds = new Set<string>();
  const byInstrument = new Map<string, { starts_at_s: number; ends_at_s: number; task_id: string }[]>();
  let computedMakespan = 0;

  raw.assignments.forEach((entry, index) => {
    const path = `assignments[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (!isNonEmptyString(entry.task_id)) errors.push(`${path}.task_id must be a non-empty string`);
    else if (taskIds.has(entry.task_id)) errors.push(`${path}.task_id must be unique`);
    else taskIds.add(entry.task_id);
    if (!isNonEmptyString(entry.instrument_id)) errors.push(`${path}.instrument_id must be a non-empty string`);
    if (!isNonNegativeFinite(entry.starts_at_s)) errors.push(`${path}.starts_at_s must be a non-negative finite number`);
    if (!isNonNegativeFinite(entry.ends_at_s)) errors.push(`${path}.ends_at_s must be a non-negative finite number`);
    if (isNonNegativeFinite(entry.starts_at_s) && isNonNegativeFinite(entry.ends_at_s)) {
      if (entry.ends_at_s <= entry.starts_at_s) errors.push(`${path}.ends_at_s must be after starts_at_s`);
      computedMakespan = Math.max(computedMakespan, entry.ends_at_s);
      if (isNonEmptyString(entry.instrument_id) && isNonEmptyString(entry.task_id)) {
        const queue = byInstrument.get(entry.instrument_id) ?? [];
        queue.push({ starts_at_s: entry.starts_at_s, ends_at_s: entry.ends_at_s, task_id: entry.task_id });
        byInstrument.set(entry.instrument_id, queue);
      }
    }
  });

  if (isNonNegativeFinite(raw.makespan_s) && raw.makespan_s !== computedMakespan) {
    errors.push("makespan_s must equal the maximum ends_at_s");
  }

  for (const [instrumentId, queue] of byInstrument) {
    const ordered = [...queue].sort((left, right) =>
      left.starts_at_s - right.starts_at_s || compareStrings(left.task_id, right.task_id));
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = ordered[index - 1]!;
      const current = ordered[index]!;
      if (current.starts_at_s < previous.ends_at_s) {
        errors.push(
          `assignments for ${instrumentId} overlap: ${previous.task_id} and ${current.task_id}`,
        );
      }
    }
  }
  return errors;
}
