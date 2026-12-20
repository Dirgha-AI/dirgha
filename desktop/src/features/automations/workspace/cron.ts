/**
 * Five-field cron for workspace automation schedules.
 *
 * The parser mirrors the server contract in
 * `packages/control-plane/src/automations/schedule.ts` so the editor refuses
 * exactly what the control plane would refuse: numeric fields only, `*`,
 * lists (`a,b`), ranges (`a-b`) and steps (`*`+`/n`, `a-b/n`). Day-of-week is
 * 0-6 with 0 as Sunday. Expressions are evaluated in UTC; the server stores
 * `nextRunAt` and stays authoritative, so this module only previews times and
 * validates input before a request is sent.
 *
 * Dependency-free and React-free: the panel imports it, and the unit tests
 * drive it directly.
 */

export interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
}

export type CronParseResult =
  | { ok: true; fields: CronFields }
  | { ok: false; message: string };

interface FieldSpec {
  key: keyof CronFields;
  name: string;
  min: number;
  max: number;
}

const FIELDS: readonly FieldSpec[] = [
  { key: "minute", name: "minute", min: 0, max: 59 },
  { key: "hour", name: "hour", min: 0, max: 23 },
  { key: "dayOfMonth", name: "day-of-month", min: 1, max: 31 },
  { key: "month", name: "month", min: 1, max: 12 },
  { key: "dayOfWeek", name: "day-of-week", min: 0, max: 6 },
];

/** Longest horizon searched for a preview: a year plus a day. */
export const CRON_PREVIEW_DAYS = 366;

function parseField(source: string, spec: FieldSpec): Set<number> | string {
  const values = new Set<number>();
  for (const item of source.split(",")) {
    if (item.length === 0) {
      return `Cron ${spec.name} has an empty list item.`;
    }
    const slash = item.indexOf("/");
    let base = item;
    let step = 1;
    if (slash >= 0) {
      base = item.slice(0, slash);
      const stepText = item.slice(slash + 1);
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        return `Cron ${spec.name} step "${stepText}" must be a positive whole number.`;
      }
      if (base !== "*" && !base.includes("-")) {
        return `Cron ${spec.name} step needs "*" or a range (a-b) before "/".`;
      }
      step = Number(stepText);
    }
    let low: number;
    let high: number;
    if (base === "*") {
      low = spec.min;
      high = spec.max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (
        bounds.length !== 2 ||
        !/^\d+$/.test(bounds[0] ?? "") ||
        !/^\d+$/.test(bounds[1] ?? "")
      ) {
        return `Cron ${spec.name} range "${base}" must look like a-b.`;
      }
      low = Number(bounds[0]);
      high = Number(bounds[1]);
    } else {
      if (!/^\d+$/.test(base)) {
        return `Cron ${spec.name} value "${base}" is not a number, "*" or a range.`;
      }
      low = Number(base);
      high = low;
    }
    if (low < spec.min || high > spec.max) {
      return `Cron ${spec.name} must be between ${spec.min} and ${spec.max} (got ${low}-${high}).`;
    }
    if (low > high) {
      return `Cron ${spec.name} range "${base}" starts after it ends.`;
    }
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return values;
}

/** Parse and validate a five-field cron expression. */
export function parseCron(expression: string): CronParseResult {
  const fields = expression.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) {
    return {
      ok: false,
      message: `Cron needs exactly 5 fields (minute hour day-of-month month day-of-week); got ${fields.length}.`,
    };
  }
  const parsed: Partial<CronFields> = {};
  for (let index = 0; index < FIELDS.length; index += 1) {
    const spec = FIELDS[index] as FieldSpec;
    const result = parseField(fields[index] as string, spec);
    if (typeof result === "string") return { ok: false, message: result };
    parsed[spec.key] = result;
  }
  return { ok: true, fields: parsed as CronFields };
}

function matches(fields: CronFields, date: Date): boolean {
  if (!fields.minute.has(date.getUTCMinutes())) return false;
  if (!fields.hour.has(date.getUTCHours())) return false;
  if (!fields.month.has(date.getUTCMonth() + 1)) return false;
  const dayOfMonth = date.getUTCDate();
  const dayOfWeek = date.getUTCDay();
  const domRestricted = fields.dayOfMonth.size < 31;
  const dowRestricted = fields.dayOfWeek.size < 7;
  const domMatches = fields.dayOfMonth.has(dayOfMonth);
  const dowMatches = fields.dayOfWeek.has(dayOfWeek);
  // Vixie cron: when both day fields are restricted, either one matching is
  // enough; otherwise every restricted field must match.
  if (domRestricted && dowRestricted) return domMatches || dowMatches;
  if (domRestricted) return domMatches;
  if (dowRestricted) return dowMatches;
  return true;
}

/**
 * First UTC minute strictly after `after` that matches, or null when the
 * expression never matches inside the preview horizon (e.g. `0 0 31 2 *`).
 */
export function nextCronOccurrence(
  expression: string,
  after: Date,
): Date | null {
  const parsed = parseCron(expression);
  if (!parsed.ok || Number.isNaN(after.getTime())) return null;
  const start = new Date(
    Date.UTC(
      after.getUTCFullYear(),
      after.getUTCMonth(),
      after.getUTCDate(),
      after.getUTCHours(),
      after.getUTCMinutes() + 1,
      0,
      0,
    ),
  );
  const horizon = start.getTime() + CRON_PREVIEW_DAYS * 24 * 60 * 60 * 1000;
  for (let time = start.getTime(); time <= horizon; time += 60_000) {
    const candidate = new Date(time);
    if (matches(parsed.fields, candidate)) return candidate;
  }
  return null;
}
