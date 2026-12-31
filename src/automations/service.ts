/**
 * Durable cron schedules and named-event triggers for command or headless-agent
 * workflows. The schema-v2 store migrates legacy records on their next write.
 * Clock schedules are claimed atomically before execution; events carry stable
 * ids so a redelivery after completion is suppressed. An injectable clock and
 * runner keep every schedule, event, retry and overlap case deterministic.
 *
 * Guarantees:
 *  - each record has one trigger (`schedule` or `event`) and one workflow
 *    (`command` or `prompt`); schedules and IANA zones are validated at add;
 *  - a missed slot follows `missedRun`; due slots cannot run in two schedulers;
 *  - in-process overlap is skipped or queued according to `overlap`;
 *  - retries are bounded by `maxRetries`; output tails and errors are durable;
 *  - completed event ids are remembered with a bounded per-automation history;
 *  - locked read-modify-write preserves changes made by other processes, with
 *    atomic replacement for durability; corrupt stores fail closed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nextCronTime, parseCron, type CronSpec } from "../cli/loop.js";
import { FileBackgroundJobStore } from "../agents/durable.js";

export const AUTOMATIONS_LEGACY_SCHEMA = "dirgha.automations.v1" as const;
export const AUTOMATIONS_SCHEMA = "dirgha.automations.v2" as const;
export const AUTOMATION_DEFAULT_TIMEZONE = "UTC";
export const AUTOMATION_DEFAULT_MAX_RETRIES = 1;
export const AUTOMATION_EVENT_HISTORY_LIMIT = 128;
export const AUTOMATION_OUTPUT_TAIL_LIMIT = 4000;

export type AutomationTrigger = "schedule" | "event";
export type AutomationRunSource = AutomationTrigger | "manual";
export type AutomationOverlapPolicy = "skip" | "queue";
export type AutomationMissedPolicy = "skip" | "run-once";
export type AutomationRunStatus =
  | "ok"
  | "error"
  | "skipped-overlap"
  | "skipped-missed"
  | "skipped-duplicate";

export interface AutomationEvent {
  type: string;
  id: string;
  payload: Record<string, unknown>;
}

export interface AutomationRecord {
  id: string;
  name: string;
  /** Trigger and workflow fields are optional at the type level so v1 cron
   * records and v2 event records share one serialized interface. `add` and
   * store validation enforce the trigger/workflow invariants. */
  trigger: AutomationTrigger;
  schedule?: string;
  timezone?: string;
  event?: string;
  command?: string;
  prompt?: string;
  model?: string;
  cwd?: string;
  enabled: boolean;
  overlap: AutomationOverlapPolicy;
  missedRun: AutomationMissedPolicy;
  maxRetries: number;
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastRunId?: string;
  lastStatus?: AutomationRunStatus;
  lastError?: string;
  lastOutputTail?: string;
  lastEventId?: string;
  recentEventIds?: string[];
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
  source: AutomationRunSource;
  error?: string;
  outputTail?: string;
  event?: AutomationEvent;
  skipped?: "overlap" | "missed" | "duplicate";
  dryRun?: boolean;
}

export interface AutomationRunnerResult {
  /** Optional bounded process/agent output for the durable run summary. */
  output?: string;
}

export type AutomationRunner = (input: {
  automation: AutomationRecord;
  runId: string;
  sessionId: string;
  scheduledFor: string;
  source: AutomationRunSource;
  event?: AutomationEvent;
}) => void | AutomationRunnerResult | Promise<void | AutomationRunnerResult>;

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
    typeof value.enabled !== "boolean" ||
    (value.overlap !== "skip" && value.overlap !== "queue") ||
    (value.missedRun !== "skip" && value.missedRun !== "run-once") ||
    typeof value.maxRetries !== "number" ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string"
  ) {
    throw new AutomationError("automations store contains a malformed record");
  }
  const trigger = value.trigger ?? "schedule";
  const hasCommand = typeof value.command === "string" && value.command.trim().length > 0;
  const hasPrompt = typeof value.prompt === "string" && value.prompt.trim().length > 0;
  if (hasCommand === hasPrompt) {
    throw new AutomationError("automations store record needs exactly one command or prompt");
  }
  if (
    (value.model !== undefined && typeof value.model !== "string") ||
    (value.cwd !== undefined && typeof value.cwd !== "string") ||
    (value.recentEventIds !== undefined &&
      (!Array.isArray(value.recentEventIds) ||
        value.recentEventIds.some((id) => typeof id !== "string")))
  ) {
    throw new AutomationError("automations store contains invalid workflow metadata");
  }
  if (trigger === "schedule") {
    if (
      typeof value.schedule !== "string" ||
      typeof value.timezone !== "string" ||
      typeof value.nextRunAt !== "string"
    ) {
      throw new AutomationError("scheduled automation has incomplete cron metadata");
    }
  } else if (trigger === "event") {
    try {
      normalizeEventType(value.event);
    } catch {
      throw new AutomationError("event automation has an invalid event name");
    }
  } else {
    throw new AutomationError("automations store record has an unsupported trigger");
  }
  return {
    ...value,
    trigger,
    ...(value.recentEventIds !== undefined
      ? { recentEventIds: [...(value.recentEventIds as string[])].slice(-AUTOMATION_EVENT_HISTORY_LIMIT) }
      : {}),
  } as unknown as AutomationRecord;
}

function validateState(value: unknown): AutomationsState {
  if (
    !isRecord(value) ||
    (value.schema !== AUTOMATIONS_SCHEMA && value.schema !== AUTOMATIONS_LEGACY_SCHEMA)
  ) {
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

function executionIdentity(
  automationId: string,
  scheduledFor: string,
  event?: AutomationEvent,
): { runId: string; sessionId: string } {
  if (event) {
    const digest = createHash("sha256").update(`${event.type}\0${event.id}`).digest("hex").slice(0, 20);
    return {
      runId: `run_${automationId}_evt_${digest}`,
      sessionId: `ses_${automationId}_evt_${digest}`,
    };
  }
  const compact = scheduledFor.replace(/[^0-9]/g, "").slice(0, 14);
  return {
    runId: `run_${automationId}_${compact}`,
    sessionId: `ses_${automationId}_${compact}`,
  };
}

function normalizeEventType(value: unknown): string {
  if (typeof value !== "string") throw new AutomationError("event name is required");
  const event = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event)) {
    throw new AutomationError(
      "event name must start with a letter or number and contain only letters, numbers, '.', '_', ':' or '-' (max 128 chars)",
    );
  }
  return event;
}

function normalizeEventId(value: unknown): string {
  if (typeof value !== "string") throw new AutomationError("event id is required");
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
    throw new AutomationError(
      "event id must start with a letter or number and contain only letters, numbers, '.', '_', ':' or '-' (max 128 chars)",
    );
  }
  return id;
}

function cloneAutomation(record: AutomationRecord): AutomationRecord {
  return {
    ...record,
    ...(record.recentEventIds ? { recentEventIds: [...record.recentEventIds] } : {}),
  };
}

interface ExecutionContext {
  source: AutomationRunSource;
  event?: AutomationEvent;
}

export interface AddAutomationInput {
  name: string;
  schedule?: string;
  event?: string;
  command?: string;
  prompt?: string;
  model?: string;
  cwd?: string;
  timezone?: string;
  overlap?: AutomationOverlapPolicy;
  missedRun?: AutomationMissedPolicy;
  maxRetries?: number;
  enabled?: boolean;
  idempotencyKey?: string;
}

export interface EmitAutomationInput {
  /** Stable producer event id used for at-most-once dispatch and run ids. */
  id?: string;
  payload?: Record<string, unknown>;
}

export class AutomationService {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly runner?: AutomationRunner;
  private readonly idFactory: (seq: number) => string;
  private readonly storeLock: FileBackgroundJobStore;
  private state: AutomationsState;
  private readonly inFlight = new Map<string, Promise<AutomationRunResult>>();

  constructor(options: AutomationServiceOptions = {}) {
    this.filePath = options.filePath ?? automationsPath();
    this.now = options.now ?? (() => Date.now());
    this.runner = options.runner;
    this.idFactory = options.idFactory ?? ((seq) => `auto_${String(seq).padStart(3, "0")}`);
    // Reuse the durable agent's token-owned, stale-safe lock. Only metadata
    // operations hold it; a potentially slow workflow never blocks the store.
    this.storeLock = new FileBackgroundJobStore({ dir: dirname(this.filePath), now: () => Date.now() });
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

  private mutate<T>(fn: () => T): T {
    return this.storeLock.withJobLock("automations-store", () => {
      this.state = this.load();
      const previous = this.state;
      const result = fn();
      if (this.state !== previous) this.persist();
      return result;
    });
  }

  /** Refresh definitions written by another CLI or scheduler process. */
  reload(): void {
    this.storeLock.withJobLock("automations-store", () => {
      this.state = this.load();
    });
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  private replace(record: AutomationRecord): void {
    this.mutate(() => {
      if (!this.state.automations.some((automation) => automation.id === record.id)) {
        throw new AutomationError(`automation not found: ${record.id}`);
      }
      this.state = {
        ...this.state,
        automations: this.state.automations.map((a) => (a.id === record.id ? record : a)),
      };
    });
  }

  private nextRun(schedule: string, timezone: string, fromMs: number): string {
    const spec = parseCron(schedule);
    return new Date(nextCronTimeInZone(spec, fromMs, timezone)).toISOString();
  }

  list(): AutomationRecord[] {
    return this.state.automations.map(cloneAutomation);
  }

  get(id: string): AutomationRecord | undefined {
    const record = this.state.automations.find((a) => a.id === id || a.name === id);
    return record ? cloneAutomation(record) : undefined;
  }

  add(input: AddAutomationInput): AutomationRecord {
    const name = input.name?.trim();
    const command = input.command?.trim();
    const prompt = input.prompt?.trim();
    const model = input.model?.trim();
    const cwd = input.cwd?.trim();
    if (!name) throw new AutomationError("automation name is required");
    const hasSchedule = input.schedule !== undefined;
    const hasEvent = input.event !== undefined;
    if (hasSchedule === hasEvent) {
      throw new AutomationError("exactly one trigger is required: schedule or event");
    }
    if ((input.command !== undefined) === (input.prompt !== undefined)) {
      throw new AutomationError("exactly one workflow is required: command or prompt");
    }
    if (!command && !prompt) throw new AutomationError("automation command or prompt cannot be empty");
    if (input.model !== undefined && !model) throw new AutomationError("automation model cannot be empty");
    if (input.cwd !== undefined && !cwd) throw new AutomationError("automation cwd cannot be empty");
    const key = input.idempotencyKey;
    const nowMs = this.now();
    let scheduleFields: { schedule: string; timezone: string; nextRunAt: string } | undefined;
    let event: string | undefined;
    if (hasSchedule) {
      let spec: CronSpec;
      try {
        spec = parseCron(input.schedule!);
      } catch (error) {
        throw new AutomationError(
          `invalid schedule: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const timezone = input.timezone ?? AUTOMATION_DEFAULT_TIMEZONE;
      if (!isValidTimezone(timezone)) {
        throw new AutomationError(`invalid timezone: ${timezone}`);
      }
      try {
        scheduleFields = {
          schedule: spec.expression,
          timezone,
          nextRunAt: new Date(nextCronTimeInZone(spec, nowMs, timezone)).toISOString(),
        };
      } catch (error) {
        throw new AutomationError(error instanceof Error ? error.message : String(error));
      }
    } else {
      if (input.timezone !== undefined) {
        throw new AutomationError("timezone is only valid for a scheduled automation");
      }
      event = normalizeEventType(input.event);
    }
    const maxRetries = input.maxRetries ?? AUTOMATION_DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      throw new AutomationError("maxRetries must be an integer between 0 and 10");
    }
    return this.mutate(() => {
      if (key !== undefined) {
        const existing = this.state.automations.find((a) => a.idempotencyKey === key);
        if (existing) return cloneAutomation(existing);
      }
      const seq = this.state.seq + 1;
      const at = new Date(nowMs).toISOString();
      const record: AutomationRecord = {
        id: this.idFactory(seq),
        name,
        trigger: hasSchedule ? "schedule" : "event",
        ...(scheduleFields ?? { event: event! }),
        ...(command !== undefined ? { command } : { prompt: prompt! }),
        ...(model !== undefined ? { model } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        enabled: input.enabled !== false,
        overlap: input.overlap === "queue" ? "queue" : "skip",
        missedRun: input.missedRun === "run-once" ? "run-once" : "skip",
        maxRetries,
        createdAt: at,
        updatedAt: at,
        ...(key !== undefined ? { idempotencyKey: key } : {}),
      };
      this.state = { schema: AUTOMATIONS_SCHEMA, seq, automations: [...this.state.automations, record] };
      return cloneAutomation(record);
    });
  }

  remove(idOrName: string): AutomationRecord {
    return this.mutate(() => {
      const record = this.get(idOrName);
      if (!record) throw new AutomationError(`automation not found: ${idOrName}`);
      this.state = {
        ...this.state,
        automations: this.state.automations.filter((a) => a.id !== record.id),
      };
      return record;
    });
  }

  pause(idOrName: string): AutomationRecord {
    return this.mutate(() => {
      const record = this.get(idOrName);
      if (!record) throw new AutomationError(`automation not found: ${idOrName}`);
      const at = new Date(this.now()).toISOString();
      const next: AutomationRecord = { ...record, enabled: false, pausedAt: at, updatedAt: at };
      this.state = {
        ...this.state,
        automations: this.state.automations.map((automation) => automation.id === record.id ? next : automation),
      };
      return cloneAutomation(next);
    });
  }

  resume(idOrName: string): AutomationRecord {
    return this.mutate(() => {
      const record = this.get(idOrName);
      if (!record) throw new AutomationError(`automation not found: ${idOrName}`);
      const at = new Date(this.now()).toISOString();
      const nextRunAt =
        record.trigger === "schedule"
          ? this.nextRun(record.schedule!, record.timezone!, this.now())
          : undefined;
      const next: AutomationRecord = {
        ...record,
        enabled: true,
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        updatedAt: at,
      };
      delete next.pausedAt;
      this.state = {
        ...this.state,
        automations: this.state.automations.map((automation) =>
          automation.id === record.id ? next : automation,
        ),
      };
      return cloneAutomation(next);
    });
  }

  private async execute(
    record: AutomationRecord,
    scheduledFor: string,
    nowMs: number,
    context: ExecutionContext,
  ): Promise<AutomationRunResult> {
    if (!this.runner) throw new AutomationError("automation runner is not configured");
    const startedMs = this.now();
    const { runId, sessionId } = executionIdentity(record.id, scheduledFor, context.event);
    const attemptsAllowed = record.maxRetries + 1;
    let attempts = 0;
    let error: string | undefined;
    let outputTail: string | undefined;
    let status: AutomationRunStatus = "ok";
    while (attempts < attemptsAllowed) {
      attempts += 1;
      try {
        const output = await this.runner({
          automation: cloneAutomation(record),
          runId,
          sessionId,
          scheduledFor,
          source: context.source,
          ...(context.event ? { event: context.event } : {}),
        });
        if (output?.output !== undefined) {
          outputTail = output.output.slice(-AUTOMATION_OUTPUT_TAIL_LIMIT);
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
    // Read the latest state inside the completion lock. Another CLI may have
    // completed a different event, or changed this record, while we ran.
    this.mutate(() => {
      const latest = this.state.automations.find((automation) => automation.id === record.id);
      if (!latest) throw new AutomationError(`automation not found: ${record.id}`);
      const recentEventIds = context.event
        ? [...(latest.recentEventIds ?? []).filter((id) => id !== context.event!.id), context.event.id].slice(
            -AUTOMATION_EVENT_HISTORY_LIMIT,
          )
        : latest.recentEventIds;
      const updated: AutomationRecord = {
        ...latest,
        updatedAt: finishedAt,
        lastRunAt: finishedAt,
        lastRunId: runId,
        lastStatus: status,
        ...(error !== undefined ? { lastError: error } : {}),
        ...(outputTail !== undefined ? { lastOutputTail: outputTail } : {}),
        ...(context.event ? { lastEventId: context.event.id, recentEventIds } : {}),
      };
      if (error === undefined) delete updated.lastError;
      if (outputTail === undefined) delete updated.lastOutputTail;
      this.state = {
        ...this.state,
        automations: this.state.automations.map((automation) => automation.id === record.id ? updated : automation),
      };
    });
    return {
      automationId: record.id,
      runId,
      sessionId,
      scheduledFor,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt,
      status,
      attempts,
      source: context.source,
      ...(error !== undefined ? { error } : {}),
      ...(outputTail !== undefined ? { outputTail } : {}),
      ...(context.event ? { event: context.event } : {}),
    };
  }

  /** Manual run. `dryRun` returns the expected run/session id without writing. */
  async run(idOrName: string, options: { dryRun?: boolean } = {}): Promise<AutomationRunResult> {
    this.reload();
    const record = this.get(idOrName);
    if (!record) throw new AutomationError(`automation not found: ${idOrName}`);
    const scheduledFor = new Date(this.now()).toISOString();
    const { runId, sessionId } = executionIdentity(record.id, scheduledFor);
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
        source: "manual",
        dryRun: true,
      };
    }
    return this.runOnce(record, scheduledFor, this.now(), { source: "manual" });
  }

  private duplicateResult(
    record: AutomationRecord,
    scheduledFor: string,
    event: AutomationEvent,
  ): AutomationRunResult {
    const at = new Date(this.now()).toISOString();
    return {
      automationId: record.id,
      ...executionIdentity(record.id, scheduledFor, event),
      scheduledFor,
      startedAt: at,
      finishedAt: at,
      status: "skipped-duplicate",
      attempts: 0,
      source: "event",
      skipped: "duplicate",
      event,
    };
  }

  private async runOnce(
    record: AutomationRecord,
    scheduledFor: string,
    nowMs: number,
    context: ExecutionContext,
  ): Promise<AutomationRunResult> {
    let current = record;
    for (;;) {
      if (context.event && (current.recentEventIds ?? []).includes(context.event.id)) {
        return this.duplicateResult(current, scheduledFor, context.event);
      }
      const existing = this.inFlight.get(current.id);
      if (!existing) break;
      if (current.overlap === "skip") {
        const at = new Date(this.now()).toISOString();
        return {
          automationId: current.id,
          ...executionIdentity(current.id, scheduledFor, context.event),
          scheduledFor,
          startedAt: at,
          finishedAt: at,
          status: "skipped-overlap",
          attempts: 0,
          source: context.source,
          skipped: "overlap",
          ...(context.event ? { event: context.event } : {}),
        };
      }
      await existing.catch(() => undefined);
      // A queued duplicate must use the state persisted by the run we awaited,
      // regardless of which service instance performed it.
      this.reload();
      current = this.get(current.id) ?? current;
    }
    const promise = this.execute(current, scheduledFor, nowMs, context);
    this.inFlight.set(current.id, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(current.id) === promise) this.inFlight.delete(current.id);
    }
  }

  /** Dispatch an event to every enabled automation with the same event name. */
  async emit(
    eventType: string,
    input: EmitAutomationInput = {},
  ): Promise<AutomationRunResult[]> {
    const type = normalizeEventType(eventType);
    const id = normalizeEventId(input.id ?? `evt_${randomUUID()}`);
    let serialized: string;
    try {
      serialized = JSON.stringify(input.payload ?? {});
    } catch (error) {
      throw new AutomationError(
        `event payload is not JSON serializable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (Buffer.byteLength(serialized, "utf8") > 65_536) {
      throw new AutomationError("event payload exceeds the 64 KiB limit");
    }
    const payload = JSON.parse(serialized) as unknown;
    if (!isRecord(payload)) throw new AutomationError("event payload must be a JSON object");
    const event: AutomationEvent = { type, id, payload };
    this.reload();
    const nowMs = this.now();
    const scheduledFor = new Date(nowMs).toISOString();
    const results: AutomationRunResult[] = [];
    for (const snapshot of this.list()) {
      if (!snapshot.enabled || snapshot.trigger !== "event" || snapshot.event !== type) continue;
      const record = this.get(snapshot.id) ?? snapshot;
      results.push(await this.runOnce(record, scheduledFor, nowMs, { source: "event", event }));
    }
    return results;
  }

  /**
   * Atomically advance a due cron slot before starting work. A second
   * scheduler process then sees a different nextRunAt and cannot execute the
   * same slot. Completion only updates status, never rewinds this claim.
   */
  private claimScheduled(
    id: string,
    nowMs: number,
  ): { record: AutomationRecord; scheduledFor: string; missed: boolean } | undefined {
    return this.mutate(() => {
      const record = this.state.automations.find((automation) => automation.id === id);
      if (!record || !record.enabled || record.trigger !== "schedule" || !record.nextRunAt) return undefined;
      const scheduledFor = record.nextRunAt;
      const dueMs = Date.parse(scheduledFor);
      if (!Number.isFinite(dueMs) || dueMs > nowMs) return undefined;
      const spec = parseCron(record.schedule!);
      let nextAfterDue: number;
      try {
        nextAfterDue = nextCronTimeInZone(spec, dueMs, record.timezone!);
      } catch {
        nextAfterDue = Number.POSITIVE_INFINITY;
      }
      const missed = nextAfterDue <= nowMs;
      const at = new Date(nowMs).toISOString();
      const next: AutomationRecord = {
        ...record,
        nextRunAt: new Date(nextCronTimeInZone(spec, nowMs, record.timezone!)).toISOString(),
        updatedAt: at,
        ...(missed && record.missedRun === "skip" ? { lastStatus: "skipped-missed" as const } : {}),
      };
      this.state = {
        ...this.state,
        automations: this.state.automations.map((automation) =>
          automation.id === id ? next : automation,
        ),
      };
      return { record: cloneAutomation(next), scheduledFor, missed };
    });
  }

  /**
   * Run every enabled scheduled automation whose nextRunAt is due at `nowMs`.
   * Event automations are dispatched by `emit`, never by the clock.
   */
  async tick(nowMs: number = this.now()): Promise<AutomationRunResult[]> {
    this.reload();
    const results: AutomationRunResult[] = [];
    for (const snapshot of this.list()) {
      if (!snapshot.enabled || snapshot.trigger !== "schedule" || !snapshot.nextRunAt) continue;
      const claimed = this.claimScheduled(snapshot.id, nowMs);
      if (!claimed) continue;
      const { record, scheduledFor, missed } = claimed;
      if (missed && record.missedRun === "skip") {
        const { runId, sessionId } = executionIdentity(record.id, scheduledFor);
        results.push({
          automationId: record.id,
          runId,
          sessionId,
          scheduledFor,
          startedAt: record.updatedAt,
          finishedAt: record.updatedAt,
          status: "skipped-missed",
          attempts: 0,
          source: "schedule",
          skipped: "missed",
        });
        continue;
      }
      results.push(await this.runOnce(record, scheduledFor, nowMs, { source: "schedule" }));
    }
    return results;
  }
}
