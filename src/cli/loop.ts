/**
 * In-session loop scheduler backing `/loop`.
 *
 * A loop re-submits a prompt on a fixed interval (`30s`, `5m`, `1h`) or a
 * five-field cron expression (`0 9 * * 1-5`). Every loop is bounded by
 * `maxIterations` so a forgotten loop cannot run forever, can be listed
 * and stopped by id, and is driven by an injectable clock so tests run
 * deterministically without real timers.
 *
 * Time is local wall-clock time for cron fields (minute hour day-of-month
 * month day-of-week), matching what a user typing `/loop 0 9 * * 1-5`
 * expects from their own machine.
 */

/** Timer seam: the real clock, or a fake one in tests. */
export interface LoopClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Default clock: wall clock + unref'd timers so loops never hold the process open. */
export const systemLoopClock: LoopClock = {
  now: () => Date.now(),
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export type LoopSchedule =
  | { kind: "interval"; intervalMs: number; label: string }
  | { kind: "cron"; expression: string; spec: CronSpec };

export interface LoopEntry {
  id: string;
  prompt: string;
  schedule: LoopSchedule;
  /** Runs completed so far. */
  iterations: number;
  /** Hard cap; the loop is removed when iterations reaches it. */
  maxIterations: number;
  createdAt: number;
  nextRunAt: number;
  lastError?: string;
}

/** Default cap for one loop: high enough to be useful, low enough to be safe. */
export const DEFAULT_MAX_LOOP_ITERATIONS = 100;
/** Absolute cap regardless of what the user asks for. */
export const MAX_LOOP_ITERATIONS = 1000;
/** Smallest interval accepted, to keep a typo like `0s` from busy-looping. */
export const MIN_LOOP_INTERVAL_MS = 1_000;
/** Largest interval accepted: a week. */
export const MAX_LOOP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1_000;

const INTERVAL_RE = /^(\d+)(s|m|h)$/i;

/** Parse `30s` / `5m` / `2h` into milliseconds, or null. */
export function parseLoopInterval(spec: string): number | null {
  const match = INTERVAL_RE.exec(spec.trim());
  if (!match) return null;
  const value = Number.parseInt(match[1]!, 10);
  const unit = match[2]!.toLowerCase();
  const factor = unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = value * factor;
  if (ms < MIN_LOOP_INTERVAL_MS || ms > MAX_LOOP_INTERVAL_MS) return null;
  return ms;
}

export interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** True when the field was `*` (needed for the DOM/DOW OR rule). */
  dayOfMonthWildcard: boolean;
  dayOfWeekWildcard: boolean;
  expression: string;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  fieldName: string,
): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const piece = part.trim();
    if (piece.length === 0) {
      throw new Error(`Empty ${fieldName} field in cron expression`);
    }
    const [rangePart, stepPart] = piece.split("/");
    const step = stepPart === undefined ? 1 : Number.parseInt(stepPart, 10);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid step "${stepPart}" in ${fieldName} field`);
    }
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart!.includes("-")) {
      const [a, b] = rangePart!.split("-");
      lo = Number.parseInt(a!, 10);
      hi = Number.parseInt(b!, 10);
    } else {
      lo = Number.parseInt(rangePart!, 10);
      hi = stepPart === undefined ? lo : max;
    }
    if (
      !Number.isInteger(lo) ||
      !Number.isInteger(hi) ||
      lo < min ||
      hi > max ||
      lo > hi
    ) {
      throw new Error(
        `Invalid range "${piece}" in ${fieldName} field (${min}-${max})`,
      );
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (out.size === 0) throw new Error(`Empty ${fieldName} field`);
  return out;
}

/** Parse a five-field cron expression. Throws on malformed input. */
export function parseCron(expression: string): CronSpec {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Cron expression needs 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    );
  }
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const daysOfWeek = parseCronField(dowRaw, 0, 7, "day-of-week");
  // 7 is Sunday in classic cron; normalise onto 0.
  if (daysOfWeek.has(7)) {
    daysOfWeek.delete(7);
    daysOfWeek.add(0);
  }
  return {
    minutes: parseCronField(minRaw, 0, 59, "minute"),
    hours: parseCronField(hourRaw, 0, 23, "hour"),
    daysOfMonth: parseCronField(domRaw, 1, 31, "day-of-month"),
    months: parseCronField(monthRaw, 1, 12, "month"),
    daysOfWeek,
    dayOfMonthWildcard: domRaw === "*",
    dayOfWeekWildcard: dowRaw === "*",
    expression: fields.join(" "),
  };
}

function cronDayMatches(spec: CronSpec, date: Date): boolean {
  const dom = spec.daysOfMonth.has(date.getDate());
  const dow = spec.daysOfWeek.has(date.getDay());
  if (spec.dayOfMonthWildcard && spec.dayOfWeekWildcard) return true;
  if (spec.dayOfMonthWildcard) return dow;
  if (spec.dayOfWeekWildcard) return dom;
  // Classic cron: when both are restricted, either match fires.
  return dom || dow;
}

/**
 * Next fire time strictly after `fromMs` (minute granularity), or throw
 * when the expression cannot fire within a year (e.g. `0 0 31 2 *`).
 */
export function nextCronTime(spec: CronSpec, fromMs: number): number {
  const date = new Date(fromMs);
  date.setSeconds(0, 0);
  date.setMinutes(date.getMinutes() + 1);
  const limit = fromMs + 366 * 24 * 60 * 60 * 1_000;

  while (date.getTime() <= limit) {
    if (!spec.months.has(date.getMonth() + 1)) {
      date.setMonth(date.getMonth() + 1, 1);
      date.setHours(0, 0, 0, 0);
      continue;
    }
    if (!cronDayMatches(spec, date)) {
      date.setDate(date.getDate() + 1);
      date.setHours(0, 0, 0, 0);
      continue;
    }
    if (!spec.hours.has(date.getHours())) {
      date.setHours(date.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!spec.minutes.has(date.getMinutes())) {
      date.setMinutes(date.getMinutes() + 1, 0, 0);
      continue;
    }
    return date.getTime();
  }
  throw new Error(`Cron expression "${spec.expression}" never fires within a year`);
}

/**
 * Parse a schedule token: an interval (`5m`) or five-field cron. The
 * cron form is unambiguous because it contains whitespace.
 */
export function parseLoopSchedule(spec: string): LoopSchedule {
  const trimmed = spec.trim();
  const intervalMs = parseLoopInterval(trimmed);
  if (intervalMs !== null) {
    return { kind: "interval", intervalMs, label: trimmed.toLowerCase() };
  }
  const cron = parseCron(trimmed);
  return { kind: "cron", expression: cron.expression, spec: cron };
}

/** Milliseconds until the schedule's next occurrence after `fromMs`. */
export function nextLoopDelayMs(schedule: LoopSchedule, fromMs: number): number {
  if (schedule.kind === "interval") return schedule.intervalMs;
  return Math.max(0, nextCronTime(schedule.spec, fromMs) - fromMs);
}

export function describeLoopSchedule(schedule: LoopSchedule): string {
  return schedule.kind === "interval"
    ? `every ${schedule.label}`
    : `cron "${schedule.expression}"`;
}

export interface LoopSchedulerOptions {
  /** Called when a loop fires. Errors are recorded on the entry, not thrown. */
  onFire: (entry: LoopEntry) => void | Promise<void>;
  clock?: LoopClock;
  idFactory?: () => string;
}

interface LoopSlot {
  entry: LoopEntry;
  timer: unknown;
}

/**
 * Owns the live loops for one session. All timers are cleared by
 * `dispose()`; the interactive REPL calls it on shutdown.
 */
export class LoopScheduler {
  private readonly loops = new Map<string, LoopSlot>();
  private readonly clock: LoopClock;
  private readonly idFactory: () => string;
  private disposed = false;

  constructor(private readonly opts: LoopSchedulerOptions) {
    this.clock = opts.clock ?? systemLoopClock;
    let counter = 0;
    this.idFactory = opts.idFactory ?? (() => `loop-${++counter}`);
  }

  /**
   * Start a loop. `maxIterations` is clamped to [1, MAX_LOOP_ITERATIONS];
   * the default cap is DEFAULT_MAX_LOOP_ITERATIONS.
   */
  start(
    scheduleSpec: string,
    prompt: string,
    opts: { maxIterations?: number } = {},
  ): LoopEntry {
    if (this.disposed) throw new Error("Loop scheduler is disposed");
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length === 0) throw new Error("Loop prompt is empty");
    const schedule = parseLoopSchedule(scheduleSpec);
    const requested = opts.maxIterations ?? DEFAULT_MAX_LOOP_ITERATIONS;
    if (!Number.isInteger(requested) || requested < 1) {
      throw new Error("maxIterations must be a positive integer");
    }
    const maxIterations = Math.min(requested, MAX_LOOP_ITERATIONS);

    let id = this.idFactory();
    while (this.loops.has(id)) id = this.idFactory();

    const now = this.clock.now();
    const entry: LoopEntry = {
      id,
      prompt: trimmedPrompt,
      schedule,
      iterations: 0,
      maxIterations,
      createdAt: now,
      nextRunAt: now + nextLoopDelayMs(schedule, now),
    };
    const timer = this.clock.setTimeout(() => {
      void this.fire(id);
    }, entry.nextRunAt - now);
    this.loops.set(id, { entry, timer });
    return { ...entry };
  }

  private async fire(id: string): Promise<void> {
    const slot = this.loops.get(id);
    if (!slot || this.disposed) return;
    slot.entry.iterations += 1;
    try {
      await this.opts.onFire(slot.entry);
    } catch (err) {
      slot.entry.lastError = err instanceof Error ? err.message : String(err);
    }
    if (!this.loops.has(id) || this.disposed) return; // stopped while firing
    if (slot.entry.iterations >= slot.entry.maxIterations) {
      this.loops.delete(id);
      return;
    }
    const now = this.clock.now();
    slot.entry.nextRunAt = now + nextLoopDelayMs(slot.entry.schedule, now);
    slot.timer = this.clock.setTimeout(() => {
      void this.fire(id);
    }, slot.entry.nextRunAt - now);
  }

  list(): LoopEntry[] {
    return [...this.loops.values()]
      .map((slot) => ({ ...slot.entry }))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  get(id: string): LoopEntry | undefined {
    const slot = this.loops.get(id);
    return slot ? { ...slot.entry } : undefined;
  }

  stop(id: string): boolean {
    const slot = this.loops.get(id);
    if (!slot) return false;
    this.clock.clearTimeout(slot.timer);
    this.loops.delete(id);
    return true;
  }

  stopAll(): number {
    const count = this.loops.size;
    for (const slot of this.loops.values()) {
      this.clock.clearTimeout(slot.timer);
    }
    this.loops.clear();
    return count;
  }

  dispose(): void {
    this.stopAll();
    this.disposed = true;
  }
}
