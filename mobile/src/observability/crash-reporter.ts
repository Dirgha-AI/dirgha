/**
 * Crash and error observability behind an injectable adapter.
 *
 * The reporter owns consent, redaction, breadcrumbs and an event budget; the
 * sink owns transport. Nothing is sent unless the person has granted consent
 * and the sink reports itself as available. The shipped default is an honest
 * unavailable sink: it accepts calls and drops them, and `status` says so
 * rather than pretending telemetry is flowing.
 *
 * Observability must never break the app: a throwing or rejecting sink is
 * swallowed here.
 */

import { BoundedBreadcrumbs } from "./breadcrumbs.ts";
import type { Breadcrumb, BreadcrumbRecord } from "./breadcrumbs.ts";
import { redactString, redactValue } from "./redact.ts";
import type { Redacted } from "./redact.ts";

export type CrashSeverity = "fatal" | "error" | "warning" | "info";
export type ConsentState = "granted" | "denied" | "unknown";

export interface CrashEvent {
  kind: "error" | "message";
  severity: CrashSeverity;
  timestamp: number;
  name?: string;
  message: string;
  stack: string[];
  context?: Redacted;
  breadcrumbs: BreadcrumbRecord[];
  release?: string;
  environment?: string;
}

export interface CrashSink {
  readonly name: string;
  /** False when this adapter cannot deliver (must be reported honestly). */
  readonly available: boolean;
  send(event: CrashEvent): void | Promise<void>;
  /** Optional drain; resolves true only when everything was delivered. */
  flush?(): Promise<boolean>;
}

/** Test/adapter sink that records events in memory. */
export class MemoryCrashSink implements CrashSink {
  readonly name = "memory";
  readonly available = true;
  readonly events: CrashEvent[] = [];

  send(event: CrashEvent): void {
    this.events.push(event);
  }

  async flush(): Promise<boolean> {
    return true;
  }
}

/**
 * Honest no-op adapter for builds without a crash backend (or without
 * consent). It never claims delivery: `available` is false and `flush`
 * resolves false.
 */
export class UnavailableCrashSink implements CrashSink {
  readonly name = "unavailable";
  readonly available = false;
  readonly reason: string;

  constructor(reason = "no crash backend is configured") {
    this.reason = reason;
  }

  send(): void {
    // Deliberately dropped: there is nowhere to deliver, and we do not queue
    // crash payloads on disk.
  }

  async flush(): Promise<boolean> {
    return false;
  }
}

export type ReporterState = "active" | "disabled" | "budget-exhausted";

export interface ReporterStatus {
  state: ReporterState;
  consent: ConsentState;
  sink: string;
  reason?: string;
}

export interface CrashReporterOptions {
  sink: CrashSink;
  consent?: ConsentState;
  release?: string;
  environment?: string;
  breadcrumbs?: BoundedBreadcrumbs;
  now?: () => number;
  /** Hard cap on events handed to the sink per reporter instance. */
  maxEvents?: number;
  /** Stack frames kept per error. */
  maxStackFrames?: number;
}

const DEFAULT_MAX_EVENTS = 100;
const DEFAULT_MAX_FRAMES = 12;

interface ErrorDescription {
  name: string;
  message: string;
  stack: string[];
}

function describeError(error: unknown): ErrorDescription {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: (error.stack ?? "").split("\n").slice(1),
    };
  }
  if (typeof error === "string") {
    return { name: "Error", message: error, stack: [] };
  }
  const rendered = redactValue(error);
  return {
    name: "NonError",
    message: typeof rendered === "string" ? rendered : JSON.stringify(rendered),
    stack: [],
  };
}

export class CrashReporter {
  readonly breadcrumbs: BoundedBreadcrumbs;
  private sink: CrashSink;
  private consent: ConsentState;
  private readonly release?: string;
  private readonly environment?: string;
  private readonly now: () => number;
  private readonly maxEvents: number;
  private readonly maxFrames: number;
  private events = 0;
  private exhaustNoticeAdded = false;

  constructor(options: CrashReporterOptions) {
    this.sink = options.sink;
    this.consent = options.consent ?? "unknown";
    this.release = options.release;
    this.environment = options.environment;
    this.breadcrumbs =
      options.breadcrumbs ?? new BoundedBreadcrumbs();
    this.now = options.now ?? Date.now;
    this.maxEvents = Math.max(0, options.maxEvents ?? DEFAULT_MAX_EVENTS);
    this.maxFrames = Math.max(0, options.maxStackFrames ?? DEFAULT_MAX_FRAMES);
  }

  get status(): ReporterStatus {
    const base = { consent: this.consent, sink: this.sink.name };
    if (this.consent !== "granted") {
      return {
        ...base,
        state: "disabled",
        reason: `consent-${this.consent}`,
      };
    }
    if (!this.sink.available) {
      return { ...base, state: "disabled", reason: "sink-unavailable" };
    }
    if (this.events >= this.maxEvents) {
      return {
        ...base,
        state: "budget-exhausted",
        reason: "event-budget-exhausted",
      };
    }
    return { ...base, state: "active" };
  }

  setConsent(consent: ConsentState): void {
    this.consent = consent;
  }

  setSink(sink: CrashSink): void {
    this.sink = sink;
  }

  addBreadcrumb(crumb: Breadcrumb): void {
    this.breadcrumbs.add(crumb);
  }

  captureError(error: unknown, context?: Record<string, unknown>): boolean {
    const described = describeError(error);
    return this.capture({
      kind: "error",
      severity: "error",
      name: described.name,
      message: described.message,
      stack: described.stack,
      context,
    });
  }

  captureMessage(
    message: string,
    severity: CrashSeverity = "info",
    context?: Record<string, unknown>,
  ): boolean {
    return this.capture({
      kind: "message",
      severity,
      message,
      stack: [],
      context,
    });
  }

  /** Drain the sink; false when unavailable or the drain failed. */
  async flush(): Promise<boolean> {
    if (!this.sink.flush) return false;
    try {
      return await this.sink.flush();
    } catch {
      return false;
    }
  }

  private capture(input: {
    kind: "error" | "message";
    severity: CrashSeverity;
    name?: string;
    message: string;
    stack: string[];
    context?: Record<string, unknown>;
  }): boolean {
    if (this.status.state !== "active") {
      if (
        this.status.state === "budget-exhausted" &&
        !this.exhaustNoticeAdded
      ) {
        this.exhaustNoticeAdded = true;
        this.breadcrumbs.add({
          category: "telemetry",
          level: "warning",
          message: "event budget exhausted; further events are dropped",
        });
      }
      return false;
    }

    const event: CrashEvent = {
      kind: input.kind,
      severity: input.severity,
      timestamp: this.now(),
      message: redactString(input.message),
      stack: input.stack
        .slice(0, this.maxFrames)
        .map((frame) => redactString(frame.trim())),
      breadcrumbs: this.breadcrumbs.snapshot(),
      ...(input.name ? { name: redactString(input.name) } : {}),
      ...(input.context !== undefined
        ? { context: redactValue(input.context) }
        : {}),
      ...(this.release ? { release: this.release } : {}),
      ...(this.environment ? { environment: this.environment } : {}),
    };

    this.events += 1;
    try {
      const delivered = this.sink.send(event);
      if (delivered && typeof delivered.catch === "function") {
        delivered.catch(() => {
          /* transport failure must not surface in the app */
        });
      }
    } catch {
      return false;
    }
    return true;
  }
}
