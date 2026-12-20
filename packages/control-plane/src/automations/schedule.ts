/**
 * Automation schedule parsing: a pure, dependency-free validator and clock.
 *
 * Three trigger types share one column:
 *  - `interval` is a whole number of minutes in [5, 10080] (one week);
 *  - `cron` is the classic five-field expression
 *    `minute hour day-of-month month day-of-week`, numeric only, supporting
 *    `*`, lists (`a,b`), ranges (`a-b`) and steps (`* /n`, `a-b/n`);
 *  - `webhook` has no schedule at all; it runs when its hook is called.
 *
 * Day-of-month and day-of-week follow Vixie cron: when both are restricted the
 * day matches if either does, otherwise every field must match. All matching
 * is in the server's local time because `nextRunAt` receives a bare `Date`.
 */

export type AutomationTriggerType = "interval" | "cron" | "webhook";
export type CatchUpPolicy = "once" | "skip";

export const INTERVAL_MIN_MINUTES = 5;
export const INTERVAL_MAX_MINUTES = 10080;
/** The bounded cron search: a match that cannot happen within a year is null. */
export const CRON_SEARCH_LIMIT_DAYS = 366;
/** Small clock skew / tick jitter is treated as on time, not as a missed batch. */
export const CATCH_UP_GRACE_MS = 60_000;
export const CATCH_UP_POLICIES: readonly CatchUpPolicy[] = ["once", "skip"];

interface CronFieldSpec {
  name: string;
  min: number;
  max: number;
}

const CRON_FIELDS: readonly CronFieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 6 },
];

export interface ParsedCronSchedule {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  /** A field that starts with `*` is unrestricted, as in Vixie cron. */
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
}

function invalidCron(detail: string): Error {
  return new Error(`Invalid cron expression: ${detail}`);
}

/** Parse one field into the set of values it allows. Throws on malformed input. */
function parseField(raw: string, spec: CronFieldSpec): Set<number> {
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    if (part.length === 0) throw invalidCron(`${spec.name} has an empty list item`);

    let base = part;
    let step = 1;
    const slash = part.indexOf("/");
    if (slash >= 0) {
      base = part.slice(0, slash);
      const stepText = part.slice(slash + 1);
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        throw invalidCron(`${spec.name} step "${stepText}" must be a positive integer`);
      }
      step = Number(stepText);
    }

    let lo: number;
    let hi: number;
    if (base === "*") {
      lo = spec.min;
      hi = spec.max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0] ?? "") || !/^\d+$/.test(bounds[1] ?? "")) {
        throw invalidCron(`${spec.name} range "${base}" must look like a-b`);
      }
      lo = Number(bounds[0]);
      hi = Number(bounds[1]);
    } else {
      if (!/^\d+$/.test(base)) throw invalidCron(`${spec.name} value "${base}" is not a number, "*" or a range`);
      if (slash >= 0) throw invalidCron(`${spec.name} step needs "*" or a range before "/"`);
      lo = Number(base);
      hi = lo;
    }

    if (lo < spec.min || hi > spec.max) {
      throw invalidCron(`${spec.name} must be between ${spec.min} and ${spec.max} (got ${lo}-${hi})`);
    }
    if (lo > hi) throw invalidCron(`${spec.name} range "${base}" starts after it ends`);
    for (let value = lo; value <= hi; value += step) values.add(value);
  }
  return values;
}

/** Parse and validate a five-field cron expression. */
export function parseCronSchedule(expression: string): ParsedCronSchedule {
  const fields = expression.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) {
    throw invalidCron(`expected 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`);
  }
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [string, string, string, string, string];
  return {
    minute: parseField(minuteRaw, CRON_FIELDS[0] as CronFieldSpec),
    hour: parseField(hourRaw, CRON_FIELDS[1] as CronFieldSpec),
    dayOfMonth: parseField(domRaw, CRON_FIELDS[2] as CronFieldSpec),
    month: parseField(monthRaw, CRON_FIELDS[3] as CronFieldSpec),
    dayOfWeek: parseField(dowRaw, CRON_FIELDS[4] as CronFieldSpec),
    dayOfMonthRestricted: !domRaw.startsWith("*"),
    dayOfWeekRestricted: !dowRaw.startsWith("*"),
  };
}

function parseIntervalMinutes(schedule: string): number {
  if (!/^\d+$/.test(schedule)) throw new Error("Interval schedule must be a whole number of minutes");
  const minutes = Number(schedule);
  if (minutes < INTERVAL_MIN_MINUTES || minutes > INTERVAL_MAX_MINUTES) {
    throw new Error(`Interval must be between ${INTERVAL_MIN_MINUTES} and ${INTERVAL_MAX_MINUTES} minutes (got ${minutes})`);
  }
  return minutes;
}

/**
 * Validate `schedule` for `triggerType`. Webhooks accept anything: they have no
 * schedule to be wrong. Every other problem is a plain Error whose message can
 * be shown to the caller as a 400.
 */
export function validateSchedule(triggerType: string, schedule: string | null | undefined): void {
  if (triggerType === "webhook") return;
  const value = typeof schedule === "string" ? schedule.trim() : "";
  if (triggerType === "interval") {
    if (!value) throw new Error('Field "schedule" is required for interval triggers');
    parseIntervalMinutes(value);
    return;
  }
  if (triggerType === "cron") {
    if (!value) throw new Error('Field "schedule" is required for cron triggers');
    parseCronSchedule(value);
    return;
  }
  throw new Error(`Unknown trigger type "${triggerType}"`);
}

/**
 * Validate a catch-up policy for an automation. `once` queues a single run for
 * any overdue occurrence and jumps straight to the next future occurrence;
 * `skip` drops a missed batch (more than one overdue occurrence beyond the
 * grace window) and resumes at the next future occurrence.
 */
export function validateCatchUpPolicy(value: unknown): CatchUpPolicy {
  if (value === undefined || value === null) return "once";
  if (typeof value !== "string" || !(CATCH_UP_POLICIES as readonly string[]).includes(value)) {
    throw new Error(`Catch-up policy must be one of ${CATCH_UP_POLICIES.join(", ")}`);
  }
  return value as CatchUpPolicy;
}

function dayMatches(cron: ParsedCronSchedule, day: Date): boolean {
  if (!cron.month.has(day.getMonth() + 1)) return false;
  const dom = cron.dayOfMonth.has(day.getDate());
  const dow = cron.dayOfWeek.has(day.getDay());
  if (cron.dayOfMonthRestricted && cron.dayOfWeekRestricted) return dom || dow;
  return dom && dow;
}

/**
 * The next run strictly after `from`: `from + minutes` for an interval, the
 * next matching minute for cron (searching at most `CRON_SEARCH_LIMIT_DAYS`),
 * and null for a webhook. Invalid schedules throw rather than silently never
 * running; the routes validate before they store, so a throw here is a bug.
 */
export function nextRunAt(triggerType: string, schedule: string | null | undefined, from: Date): Date | null {
  if (triggerType === "webhook") return null;
  validateSchedule(triggerType, schedule);
  const value = (schedule as string).trim();

  if (triggerType === "interval") {
    return new Date(from.getTime() + parseIntervalMinutes(value) * 60_000);
  }

  const cron = parseCronSchedule(value);
  // Strictly after `from`, at the next whole minute: returning the minute we
  // are already in would make a due run due again forever.
  const start = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
  for (let offset = 0; offset <= CRON_SEARCH_LIMIT_DAYS; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    if (!dayMatches(cron, day)) continue;
    for (let hour = 0; hour < 24; hour += 1) {
      if (!cron.hour.has(hour)) continue;
      for (let minute = 0; minute < 60; minute += 1) {
        if (!cron.minute.has(minute)) continue;
        const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
        if (candidate.getTime() >= start.getTime()) return candidate;
      }
    }
  }
  return null;
}
