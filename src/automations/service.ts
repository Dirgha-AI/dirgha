/**
 * Durable automations store and tick engine (W1-03 first slice).
 *
 * An automation is a named five-field cron schedule in a persisted UTC/IANA
 * timezone plus a command. The store is a single atomically written JSON file
 * (`~/.dirgha/automations/automations.json` by default). `tick(nowMs)` is the
 * only execution entry point: it is driven by an injectable clock, never by
 * real timers, so every case (DST, missed runs, overlap, bounded retry) is
 * deterministic in tests.
 *
 * Guarantees:
 *  - schedule and timezone are validated at add time; an unknown IANA zone or
 *    a cron that never fires within a year is rejected;
 *  - a missed slot follows the record's `missedRun` policy (`skip` default,
 *    or `run-once`);
 *  - an in-flight run is not started twice (`overlap: "skip"` default; the
 *    optional `"queue"` waits for the in-flight run first);
 *  - a run id is derived from the automation id and the scheduled slot, so a
 *    retry or a repeated tick reuses the same idempotency key;
 *  - failures retry at most `maxRetries` times and record the error;
 *  - a corrupt store fails closed with an error instead of starting empty.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nextCronTime, parseCron, type CronSpec } from "../cli/loop.js";

export const AUTOMATIONS_SCHEMA = "dirgha.automations.v1" as const;
export const AUTOMATION_DEFAULT_TIMEZONE = "UTC";
export const AUTOMATION_DEFAULT_MAX_RETRIES = 1;

export type AutomationOverlapPolicy = "skip" | "queue";
export type AutomationMissedPolicy = "skip" | "run-once";
export type AutomationRunStatus = "ok" | "error" | "skipped-overlap" | "skipped-missed";

export interface AutomationRecord {
  id: string;
  name: string;
  schedule: string;
  timezone: string;
  command: string;
  enabled: boolean;
  overlap: AutomationOverlapPolicy;
  missedRun: AutomationMissedPolicy;
  maxRetries: number;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastRunId?: string;
  lastStatus?: AutomationRunStatus;
  lastError?: string;
  pausedAt?: string;
  idempotencyKey?: string;
}

export interface AutomationsState {
  schema: typeof AUTOMATIONS_SCHEMA;
  seq: number;
  automations: AutomationRecord[];
}

export interface AutomationRunResult {
  automationId: string;
  runId: string;
  sessionId: string;
  scheduledFor: string;
  startedAt: string;
  finishedAt: string;
  status: AutomationRunStatus;
  attempts: number;
  error?: string;
  skipped?: "overlap" | "missed";
  dryRun?: boolean;
}

export type AutomationRunner = (input: {
  automation: AutomationRecord;
  runId: string;
  sessionId: string;
  scheduledFor: string;
}) => void | Promise<void>;

export interface AutomationServiceOptions {
  filePath?: string;
  now?: () => number;
  runner?: AutomationRunner;
  idFactory?: (seq: number) => string;
}

export class AutomationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationError";
  }
}

export function automationsPath(): string {
  return join(homedir(), ".dirgha", "automations", "automations.json");
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidTimezone(timeZone: string): boolean {
  if (!timeZone || timeZone.trim() === "") return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number;
}

function zonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms));
  const map: Record<string, string> = {};
  for (const part of parts) if (part.type !== "literal") map[part.type] = part.value;
  const weekday = WEEKDAYS.indexOf((map.weekday ?? "Sun") as (typeof WEEKDAYS)[number]);
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    dow: weekday < 0 ? 0 : weekday,
  };
}

function zonedWallToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(guess, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const diff = target - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  const check = zonedParts(guess, timeZone);
  if (
    check.year !== year ||
    check.month !== month ||
    check.day !== day ||
    check.hour !== hour ||
    check.minute !== minute
  ) {
    return Number.NaN;
  }
  return guess;
}

/**
 * Next fire time strictly after `fromMs` in the given IANA timezone (or UTC),
 * minute granularity. Throws when the expression cannot fire within a year.
 */
export function nextCronTimeInZone(spec: CronSpec, fromMs: number, timeZone: string): number {
  if (timeZone === "UTC") return nextCronTime(spec, fromMs);
  const start = zonedParts(fromMs, timeZone);
  const baseDayUtc = Date.UTC(start.year, start.month - 1, start.day);
  const hours = [...spec.hours].sort((a, b) => a - b);
  const minutes = [...spec.minutes].sort((a, b) => a - b);
  for (let offset = 0; offset <= 366; offset++) {
    const dayDate = new Date(baseDayUtc + offset * 86_400_000);
    const year = dayDate.getUTCFullYear();
    const month = dayDate.getUTCMonth() + 1;
    const day = dayDate.getUTCDate();
    const dow = dayDate.getUTCDay();
    if (!spec.months.has(month)) continue;
    const domMatch = spec.daysOfMonth.has(day);
    const dowMatch = spec.daysOfWeek.has(dow);
    let dayMatches: boolean;
    if (spec.dayOfMonthWildcard && spec.dayOfWeekWildcard) dayMatches = true;
    else if (spec.dayOfMonthWildcard) dayMatches = dowMatch;
    else if (spec.dayOfWeekWildcard) dayMatches = domMatch;
    else dayMatches = domMatch || dowMatch;
    if (!dayMatches) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const utc = zonedWallToUtc(year, month, day, hour, minute, timeZone);
        if (!Number.isFinite(utc) || utc <= fromMs) continue;
        return utc;
      }
    }
  }
  throw new AutomationError(
    `Cron expression "${spec.expression}" never fires within a year in ${timeZone}`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateRecord(value: unknown): AutomationRecord {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.schedule !== "string" ||
    typeof value.timezone !== "string" ||
    typeof value.command !== "string" ||
    typeof value.enabled !== "boolean" ||
    (value.overlap !== "skip" && value.overlap !== "queue") ||
    (value.missedRun !== "skip" && value.missedRun !== "run-once") ||
    typeof value.maxRetries !== "number" ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    typeof value.nextRunAt !== "string"
  ) {
    throw new AutomationError("automations store contains a malformed record");
  }
  return value as unknown as AutomationRecord;
}

function validateState(value: unknown): AutomationsState {
  if (!isRecord(value) || value.schema !== AUTOMATIONS_SCHEMA) {
    throw new AutomationError("automations store has an unsupported schema");
  }
  if (typeof value.seq !== "number" || !Number.isFinite(value.seq)) {
    throw new AutomationError("automations store has an invalid sequence counter");
  }
  if (!Array.isArray(value.automations)) {
    throw new AutomationError("automations store has no automations array");
  }
  return {
    schema: AUTOMATIONS_SCHEMA,
    seq: value.seq,
    automations: value.automations.map(validateRecord),
  };
}

function runIdFor(automationId: string, scheduledFor: string): string {
  const compact = scheduledFor.replace(/[^0-9]/g, "").slice(0, 14);
  return `run_${automationId}_${compact}`;
}

function sessionIdFor(automationId: string, scheduledFor: string): string {
  const compact = scheduledFor.replace(/[^0-9]/g, "").slice(0, 14);
  return `ses_${automationId}_${compact}`;
}

export interface AddAutomationInput {
  name: string;
  schedule: string;
  command: string;
  timezone?: string;
  overlap?: AutomationOverlapPolicy;
  missedRun?: AutomationMissedPolicy;
  maxRetries?: number;
  enabled?: boolean;
  idempotencyKey?: string;
}

export class AutomationService {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly runner?: AutomationRunner;
  private readonly idFactory: (seq: number) => string;
  private state: AutomationsState;
  private readonly inFlight = new Map<string, Promise<AutomationRunResult>>();

  constructor(options: AutomationServiceOptions = {}) {
    this.filePath = options.filePath ?? automationsPath();
    this.now = options.now ?? (() => Date.now());
    this.runner = options.runner;
    this.idFactory = options.idFactory ?? ((seq) => `auto_${String(seq).padStart(3, "0")}`);
    this.state = this.load();
  }

  private load(): AutomationsState {
    if (!existsSync(this.filePath)) {
      return { schema: AUTOMATIONS_SCHEMA, seq: 0, automations: [] };
    }
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      throw new AutomationError(
        `cannot read automations store: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new AutomationError(
        `automations store is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return validateState(parsed);
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    renameSync(tmp, this.filePath);
  }

  private replace(record: AutomationRecord): void {
    this.state = {
      ...this.state,
      automations: this.state.automations.map((a) => (a.id === record.id ? record : a)),
    };
    this.persist();
  }

  private nextRun(schedule: string, timezone: string, fromMs: number): string {
    const spec = parseCron(schedule);
    return new Date(nextCronTimeInZone(spec, fromMs, timezone)).toISOString();
  }

  list(): AutomationRecord[] {
    return this.state.automations.map((a) => ({ ...a }));
  }

  get(id: string): AutomationRecord | undefined {
    const record = this.state.automations.find((a) => a.id === id || a.name === id);
    return record ? { ...record } : undefined;
  }

  add(input: AddAutomationInput): AutomationRecord {
    const name = input.name?.trim();
    const command = input.command?.trim();
    if (!name) throw new AutomationError("automation name is required");
    if (!command) throw new AutomationError("automation command is required");
    const key = input.idempotencyKey;
    if (key !== undefined) {
      const existing = this.state.automations.find((a) => a.idempotencyKey === key);
      if (existing) return { ...existing };
    }
    let spec: CronSpec;
    try {
      spec = parseCron(input.schedule);
    } catch (error) {
      throw new AutomationError(
        `invalid schedule: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const timezone = input.timezone ?? AUTOMATION_DEFAULT_TIMEZONE;
    if (!isValidTimezone(timezone)) {
      throw new AutomationError(`invalid timezone: ${timezone}`);
    }
    const nowMs = this.now();
    let nextRunAt: string;
    try {
      nextRunAt = new Date(nextCronTimeInZone(spec, nowMs, timezone)).toISOString();
    } catch (error) {
      throw new AutomationError(error instanceof Error ? error.message : String(error));
    }
    const maxRetries = input.maxRetries ?? AUTOMATION_DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      throw new AutomationError("maxRetries must be an integer between 0 and 10");
    }
    const seq = this.state.seq + 1;
    const at = new Date(nowMs).toISOString();
    const record: AutomationRecord = {
      id: this.idFactory(seq),
      name,
      schedule: spec.expression,
      timezone,
      command,
      enabled: input.enabled !== false,
      overlap: input.overlap === "queue" ? "queue" : "skip",
      missedRun: input.missedRun === "run-once" ? "run-once" : "skip",
      maxRetries,
      createdAt: at,
      updatedAt: at,
      nextRunAt,
      ...(key !== undefined ? { idempotencyKey: key } : {}),
    };
    this.state = { schema: AUTOMATIONS_SCHEMA, seq, automations: [...this.state.automations, record] };
    this.persist();
    return { ...record };
  }

  remove(idOrName: string): AutomationRecord {
    const record = this.get(idOrName);
    if (!record) throw new AutomationError(`automation not found: ${idOrName}`);
    this.state = {
      ...this.state,
      automations: this.state.automations.filter((a) => a.id !== record.id),
    };
    this.persist();
    return record;
  }

  pause(idOrName: string): AutomationRecord {
    const record = this.get(idOrName);
    if (!record) throw new AutomationError(`automation not found: ${idOrName}`);
    const at = new Date(this.now()).toISOString();
    const next: AutomationRecord = { ...record, enabled: false, pausedAt: at, updatedAt: at };
    this.replace(next);
    return { ...next };
  }

  resume(idOrName: string): AutomationRecord {
    const record = this.get(idOrName);
    if (!record) throw new AutomationError(`automation not found: ${idOrName}`);
    const at = new Date(this.now()).toISOString();
    const nextRunAt = this.nextRun(record.schedule, record.timezone, this.now());
    const next: AutomationRecord = { ...record, enabled: true, pausedAt: undefined, nextRunAt, updatedAt: at };
    delete next.pausedAt;
    this.replace(next);
    return { ...next };
  }

  private async execute(
    record: AutomationRecord,
    scheduledFor: string,
    nowMs: number,
  ): Promise<AutomationRunResult> {
    const startedMs = this.now();
    const runId = runIdFor(record.id, scheduledFor);
    const sessionId = sessionIdFor(record.id, scheduledFor);
    const attemptsAllowed = record.maxRetries + 1;
    let attempts = 0;
    let error: string | undefined;
    let status: AutomationRunStatus = "ok";
    while (attempts < attemptsAllowed) {
      attempts += 1;
      try {
        if (this.runner) {
          await this.runner({ automation: { ...record }, runId, sessionId, scheduledFor });
        }
        error = undefined;
        status = "ok";
        break;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        status = "error";
      }
    }
    const finishedAt = new Date(this.now()).toISOString();
    const latest = this.get(record.id) ?? record;
    const nextRunAt = latest.enabled
      ? this.nextRun(latest.schedule, latest.timezone, Math.max(nowMs, Date.parse(scheduledFor)))
      : latest.nextRunAt;
    const updated: AutomationRecord = {
      ...latest,
      updatedAt: finishedAt,
      nextRunAt,
      lastRunAt: finishedAt,
      lastRunId: runId,
      lastStatus: status,
      ...(error !== undefined ? { lastError: error } : {}),
    };
    if (error === undefined) delete updated.lastError;
    this.replace(updated);
    return {
      automationId: record.id,
      runId,
      sessionId,
      scheduledFor,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt,
      status,
      attempts,
      ...(error !== undefined ? { error } : {}),
    };
  }

  /** Manual run. `dryRun` returns the expected run/session id without writing. */
  async run(idOrName: string, options: { dryRun?: boolean } = {}): Promise<AutomationRunResult> {
    const record = this.get(idOrName);
    if (!record) throw new AutomationError(`automation not found: ${idOrName}`);
    const scheduledFor = new Date(this.now()).toISOString();
    const runId = runIdFor(record.id, scheduledFor);
    const sessionId = sessionIdFor(record.id, scheduledFor);
    if (options.dryRun) {
      return {
        automationId: record.id,
        runId,
        sessionId,
        scheduledFor,
        startedAt: scheduledFor,
        finishedAt: scheduledFor,
        status: "ok",
        attempts: 0,
        dryRun: true,
      };
    }
    return this.runOnce(record, scheduledFor, this.now());
  }

  private async runOnce(
    record: AutomationRecord,
    scheduledFor: string,
    nowMs: number,
  ): Promise<AutomationRunResult> {
    const existing = this.inFlight.get(record.id);
    if (existing) {
      if (record.overlap === "skip") {
        const at = new Date(this.now()).toISOString();
        return {
          automationId: record.id,
          runId: runIdFor(record.id, scheduledFor),
          sessionId: sessionIdFor(record.id, scheduledFor),
          scheduledFor,
          startedAt: at,
          finishedAt: at,
          status: "skipped-overlap",
          attempts: 0,
          skipped: "overlap",
        };
      }
      await existing.catch(() => undefined);
    }
    const promise = this.execute(record, scheduledFor, nowMs);
    this.inFlight.set(record.id, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(record.id);
    }
  }

  /**
   * Run every enabled automation whose nextRunAt is due at `nowMs`.
   * Missed slots follow `missedRun`; an automation whose nextRunAt is in the
   * future is untouched.
   */
  async tick(nowMs: number = this.now()): Promise<AutomationRunResult[]> {
    const results: AutomationRunResult[] = [];
    for (const snapshot of this.list()) {
      if (!snapshot.enabled) continue;
      const dueMs = Date.parse(snapshot.nextRunAt);
      if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;
      const record = this.get(snapshot.id) ?? snapshot;
      const spec = parseCron(record.schedule);
      let nextAfterDue: number;
      try {
        nextAfterDue = nextCronTimeInZone(spec, dueMs, record.timezone);
      } catch {
        nextAfterDue = Number.POSITIVE_INFINITY;
      }
      const missed = nextAfterDue <= nowMs;
      if (missed && record.missedRun === "skip") {
        const at = new Date(nowMs).toISOString();
        const nextRunAt = new Date(
          nextCronTimeInZone(spec, nowMs, record.timezone),
        ).toISOString();
        this.replace({
          ...record,
          nextRunAt,
          updatedAt: at,
          lastStatus: "skipped-missed",
        });
        results.push({
          automationId: record.id,
          runId: runIdFor(record.id, record.nextRunAt),
          sessionId: sessionIdFor(record.id, record.nextRunAt),
          scheduledFor: record.nextRunAt,
          startedAt: at,
          finishedAt: at,
          status: "skipped-missed",
          attempts: 0,
          skipped: "missed",
        });
        continue;
      }
      results.push(await this.runOnce(record, record.nextRunAt, nowMs));
    }
    return results;
  }
}
