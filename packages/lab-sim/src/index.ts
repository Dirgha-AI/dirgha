/**
 * Deterministic offline simulator for compiled Dirgha Lab protocols.
 *
 * This package models instrument actions; it never contacts hardware or a
 * network. Validation and action refusal are deliberately fail-closed.
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import {
  validateCapability,
  validateCompiledProtocol,
  validateWorkcell,
  type CompiledProtocol,
  type LabCapability,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";

export const SIMULATION_FAULT_TYPES = [
  "timeout",
  "unavailable",
  "parameter_out_of_range",
] as const;
export type SimulationFaultType = (typeof SIMULATION_FAULT_TYPES)[number];

export interface SimulationFault {
  readonly type: SimulationFaultType;
  /** Exactly one target is required. An action target is more specific. */
  readonly action_id?: string;
  readonly instrument_id?: string;
  /** Timeout duration in simulated seconds. Defaults to the action limit, or 1s. */
  readonly duration_s?: number;
}

export interface SimulationOptions {
  /** Hard wall-clock limit measured in simulated seconds. */
  readonly max_duration_s?: number;
  readonly faults?: readonly SimulationFault[];
}

export type SimulationActionStatus = "pending" | "running" | "succeeded" | "failed";
export type SimulationStatus = "idle" | "running" | "succeeded" | "failed" | "stopped";

export interface SimulationInstrumentState {
  readonly health: LabCapability["health"];
  readonly status: "idle" | "active" | "unavailable";
  readonly active_action_id: string | null;
}

export interface SimulationState {
  readonly status: SimulationStatus;
  readonly active_action_id: string | null;
  readonly completed_action_ids: readonly string[];
  readonly failed_action_ids: readonly string[];
  readonly elapsed_s: number;
  readonly instruments: Readonly<Record<string, SimulationInstrumentState>>;
}

export interface SimulationEvent {
  readonly sequence: number;
  readonly type:
    | "action_started"
    | "action_succeeded"
    | "action_failed"
    | "simulation_stopped";
  readonly elapsed_s: number;
  readonly action_id: string | null;
  readonly instrument_id: string | null;
  readonly status: SimulationActionStatus | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly previous_hash: string | null;
  readonly hash: string;
}

export interface SimulationReport {
  readonly ok: boolean;
  readonly simulated: true;
  readonly protocol_id: string;
  readonly protocol_version: string;
  readonly protocol_sha256: string;
  readonly workcell_id: string;
  readonly events: readonly SimulationEvent[];
  readonly state: SimulationState;
  readonly errors: readonly string[];
  readonly estimated_duration_s: number;
  readonly observed_duration_s: number;
}

interface MutableInstrumentState {
  health: LabCapability["health"];
  status: "idle" | "active" | "unavailable";
  active_action_id: string | null;
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** JSON-compatible, acyclic data with finite numbers and no undefined values. */
function isCanonicalJson(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  ancestors.add(value);
  const record = value as Record<string, unknown>;
  const valid = Array.isArray(value)
    ? value.every((entry) => isCanonicalJson(entry, ancestors))
    : Object.keys(record).every(
        (key) => record[key] !== undefined && isCanonicalJson(record[key], ancestors),
      );
  ancestors.delete(value);
  return valid;
}

/** Recursively sort object keys; arrays retain their protocol order. */
export function canonicalJson(value: unknown): string {
  if (!isCanonicalJson(value)) throw new TypeError("value must be finite, acyclic JSON data");
  function normalize(entry: unknown): JsonValue {
    if (entry === null || typeof entry !== "object") return entry as JsonValue;
    if (Array.isArray(entry)) return entry.map(normalize);
    const record = entry as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, normalize(record[key])]),
    );
  }
  return JSON.stringify(normalize(value));
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function eventDigest(event: Omit<SimulationEvent, "hash">): string {
  return sha256(canonicalJson(event));
}

function clone<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  // Snapshot without throwing on malformed runtime inputs. Validation rejects
  // non-JSON values before they can reach the event trace or report.
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value) as T;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const entry of value) copy.push(clone(entry, seen));
    return copy as T;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value)) {
    Object.defineProperty(copy, key, {
      value: clone(entry, seen), enumerable: true, configurable: true, writable: true,
    });
  }
  return copy as T;
}

/** Verify both the embedded hashes and the previous-hash links of a trace. */
export function verifyEventTrace(events: readonly SimulationEvent[]): string[] {
  const errors: string[] = [];
  let previous: string | null = null;
  events.forEach((event, index) => {
    const prefix = `events[${index}]`;
    if (event.sequence !== index) errors.push(`${prefix}.sequence must equal its array index`);
    if (event.previous_hash !== previous) errors.push(`${prefix}.previous_hash is inconsistent`);
    if (typeof event.hash !== "string" || !/^[a-f0-9]{64}$/.test(event.hash)) {
      errors.push(`${prefix}.hash must be lowercase sha256 hex`);
    } else {
      const { hash, ...unsigned } = event;
      if (eventDigest(unsigned) !== hash) errors.push(`${prefix}.hash does not match its content`);
    }
    previous = event.hash;
  });
  return errors;
}

function validateFault(fault: unknown, path: string): string[] {
  if (!isRecord(fault)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (!(SIMULATION_FAULT_TYPES as readonly unknown[]).includes(fault.type)) {
    errors.push(`${path}.type is unknown`);
  }
  if ((fault.action_id === undefined) === (fault.instrument_id === undefined)) {
    errors.push(`${path} must specify exactly one of action_id or instrument_id`);
  }
  for (const field of ["action_id", "instrument_id"] as const) {
    if (fault[field] !== undefined && !isNonEmptyString(fault[field])) {
      errors.push(`${path}.${field} must be a non-empty string`);
    }
  }
  if (fault.duration_s !== undefined && !isNonNegativeNumber(fault.duration_s)) {
    errors.push(`${path}.duration_s must be a non-negative number`);
  }
  if (fault.type !== "timeout" && fault.duration_s !== undefined) {
    errors.push(`${path}.duration_s is only valid for timeout faults`);
  }
  return errors;
}

function validateParameterBounds(
  protocol: CompiledProtocol,
  instruments: readonly LabCapability[],
): string[] {
  const errors: string[] = [];
  for (const action of protocol.actions) {
    const instrument = instruments.find((entry) => entry.instrument_id === action.instrument_id);
    const capability = instrument?.actions.find((entry) => entry.name === action.capability);
    if (!capability?.parameters) continue;
    for (const [name, descriptor] of Object.entries(capability.parameters)) {
      if (!isRecord(descriptor)) {
        errors.push(`capability ${action.capability} parameter ${name} must declare a bounds object`);
        continue;
      }
      const value = action.parameters[name];
      if (value === undefined) continue; // The capability may declare optional parameters.
      if (descriptor.minimum !== undefined && (typeof descriptor.minimum !== "number" || !Number.isFinite(descriptor.minimum))) {
        errors.push(`capability ${action.capability} parameter ${name}.minimum must be finite`);
      } else if (typeof descriptor.minimum === "number" && (typeof value !== "number" || value < descriptor.minimum)) {
        errors.push(`action ${action.id} parameter ${name} is below its minimum`);
      }
      if (descriptor.maximum !== undefined && (typeof descriptor.maximum !== "number" || !Number.isFinite(descriptor.maximum))) {
        errors.push(`capability ${action.capability} parameter ${name}.maximum must be finite`);
      } else if (typeof descriptor.maximum === "number" && (typeof value !== "number" || value > descriptor.maximum)) {
        errors.push(`action ${action.id} parameter ${name} is above its maximum`);
      }
      if (descriptor.enum !== undefined) {
        if (!Array.isArray(descriptor.enum) || !isCanonicalJson(descriptor.enum)) {
          errors.push(`capability ${action.capability} parameter ${name}.enum must be a JSON array`);
        } else if (!descriptor.enum.some((allowed) => canonicalJson(allowed) === canonicalJson(value))) {
          errors.push(`action ${action.id} parameter ${name} is not an allowed value`);
        }
      }
    }
  }
  return errors;
}

function validateInputs(
  protocol: CompiledProtocol,
  workcell: LabWorkcell,
  options: SimulationOptions,
): string[] {
  const errors = [
    ...validateCompiledProtocol(protocol).map((error) => `protocol: ${error}`),
    ...validateWorkcell(workcell).map((error) => `workcell: ${error}`),
  ];
  const protocolRecord: unknown = protocol;
  const workcellRecord: unknown = workcell;
  if (isRecord(protocolRecord)) {
    if (!isCanonicalJson(protocolRecord)) errors.push("protocol must contain only finite, acyclic JSON data");
    if (!Array.isArray(protocolRecord.actions)) {
      // The shared validator has already reported this structural error.
    } else {
      protocolRecord.actions.forEach((action: unknown, index: number) => {
        if (isRecord(action) && !isCanonicalJson(action.parameters)) {
          errors.push(`protocol.actions[${index}].parameters must be finite JSON data`);
        }
      });
    }
  }
  if (isRecord(workcellRecord) && !isCanonicalJson(workcellRecord)) {
    errors.push("workcell must contain only finite, acyclic JSON data");
  }
  if (isRecord(workcellRecord) && Array.isArray(workcellRecord.instruments)) {
    workcellRecord.instruments.forEach((instrument: unknown, index: number) => {
      errors.push(...validateCapability(instrument).map((error) => `workcell.instruments[${index}]: ${error}`));
    });
  }
  if (options.max_duration_s !== undefined && !isNonNegativeNumber(options.max_duration_s)) {
    errors.push("options.max_duration_s must be a non-negative number");
  }
  if (options.faults !== undefined && !Array.isArray(options.faults)) {
    errors.push("options.faults must be an array");
  } else {
    options.faults?.forEach((fault, index) => {
      const path = `options.faults[${index}]`;
      errors.push(...validateFault(fault, path));
      if (!isRecord(fault)) return;
      if (isNonEmptyString(fault.action_id) && isRecord(protocol) && Array.isArray(protocol.actions)
        && !protocol.actions.some((action) => isRecord(action) && action.id === fault.action_id)) {
        errors.push(`${path}: unknown action_id ${fault.action_id}`);
      }
      if (isNonEmptyString(fault.instrument_id) && isRecord(workcell) && Array.isArray(workcell.instruments)
        && !workcell.instruments.some((instrument) => isRecord(instrument) && instrument.instrument_id === fault.instrument_id)) {
        errors.push(`${path}: unknown instrument_id ${fault.instrument_id}`);
      }
    });
  }
  if (errors.length > 0) return errors;

  // Structural validation passed, so these shapes are now safe to inspect.
  const ids = new Set<string>();
  for (const instrument of workcell.instruments) {
    if (ids.has(instrument.instrument_id)) errors.push(`workcell: duplicate instrument_id ${instrument.instrument_id}`);
    ids.add(instrument.instrument_id);
    if (instrument.health !== "healthy") {
      errors.push(`workcell: instrument ${instrument.instrument_id} is ${instrument.health}`);
    }
  }
  for (const instrumentId of protocol.required_instruments) {
    if (!ids.has(instrumentId)) errors.push(`protocol: required instrument ${instrumentId} is missing from workcell`);
  }
  for (const action of protocol.actions) {
    const instrument = workcell.instruments.find((entry) => entry.instrument_id === action.instrument_id);
    if (!instrument) {
      errors.push(`protocol: action ${action.id} references missing instrument ${action.instrument_id}`);
      continue;
    }
    const capability = instrument.actions.find((entry) => entry.name === action.capability);
    if (!capability) {
      errors.push(`protocol: action ${action.id} references unknown capability ${action.capability}`);
    } else if (capability.effect !== action.effect || capability.risk !== action.risk || capability.reversible !== action.reversible) {
      errors.push(`protocol: action ${action.id} does not match capability ${action.capability} metadata`);
    }
  }
  errors.push(...validateParameterBounds(protocol, workcell.instruments));
  return errors;
}

/**
 * Incremental simulator. One step starts an action; the next completes it.
 * `step()` and `observe()` are synchronous and have no external side effects.
 */
export class WorkcellSimulator {
  private readonly protocol: CompiledProtocol;
  private readonly workcell: LabWorkcell;
  private readonly maxDuration: number | undefined;
  private readonly configuredFaults: readonly SimulationFault[];
  private readonly validationErrors: readonly string[];
  private faults: SimulationFault[] = [];
  private events: SimulationEvent[] = [];
  private actionStatuses: SimulationActionStatus[];
  private activeActionId: string | null = null;
  private completed: string[] = [];
  private failed: string[] = [];
  private elapsed = 0;
  private status: SimulationStatus = "idle";
  private runtimeErrors: string[] = [];
  private instruments: Record<string, MutableInstrumentState> = {};
  private stopped = false;

  constructor(protocol: CompiledProtocol, workcell: LabWorkcell, options: SimulationOptions = {}) {
    const safeOptions = (isRecord(options) ? options : {}) as SimulationOptions;
    const optionErrors = isRecord(options) ? [] : ["options must be an object"];
    this.protocol = clone(protocol);
    this.workcell = clone(workcell);
    this.maxDuration = safeOptions.max_duration_s;
    this.configuredFaults = clone(Array.isArray(safeOptions.faults) ? safeOptions.faults : []);
    this.faults = clone([...this.configuredFaults]);
    this.validationErrors = [...optionErrors, ...validateInputs(this.protocol, this.workcell, safeOptions)];
    this.actionStatuses = (Array.isArray(this.protocol?.actions) ? this.protocol.actions : []).map(() => "pending");
    this.instruments = Object.fromEntries(
      (Array.isArray(this.workcell?.instruments) ? this.workcell.instruments : []).map((instrument) => [
        instrument.instrument_id,
        { health: instrument.health, status: instrument.health === "healthy" ? "idle" : "unavailable", active_action_id: null },
      ]),
    );
  }

  reset(): void {
    this.faults = clone([...this.configuredFaults]);
    this.events = [];
    this.actionStatuses = this.protocol.actions.map(() => "pending");
    this.activeActionId = null;
    this.completed = [];
    this.failed = [];
    this.elapsed = 0;
    this.status = this.validationErrors.length > 0 ? "failed" : "idle";
    this.runtimeErrors = [];
    this.instruments = Object.fromEntries(
      this.workcell.instruments.map((instrument) => [
        instrument.instrument_id,
        { health: instrument.health, status: instrument.health === "healthy" ? "idle" : "unavailable", active_action_id: null },
      ]),
    );
    this.stopped = false;
  }

  /** Add a deterministic fault, rejecting ambiguous or invalid targets. */
  injectFault(fault: SimulationFault): void {
    const errors = validateFault(fault, "fault");
    if (errors.length > 0) throw new TypeError(errors.join("; "));
    if (fault.action_id !== undefined && !(Array.isArray(this.protocol?.actions) && this.protocol.actions.some((action) => action.id === fault.action_id))) {
      throw new TypeError(`fault: unknown action_id ${fault.action_id}`);
    }
    if (fault.instrument_id !== undefined && !(fault.instrument_id in this.instruments)) {
      throw new TypeError(`fault: unknown instrument_id ${fault.instrument_id}`);
    }
    this.faults.push(clone(fault));
  }

  step(): SimulationState {
    if (this.validationErrors.length > 0 || this.stopped) return this.observe();
    if (this.activeActionId === null) {
      const index = this.actionStatuses.findIndex((actionStatus) => actionStatus === "pending");
      if (index === -1) {
        this.status = this.runtimeErrors.length > 0 ? "failed" : "succeeded";
        return this.observe();
      }
      const action = this.protocol.actions[index]!;
      this.activeActionId = action.id;
      this.actionStatuses[index] = "running";
      const instrument = this.instruments[action.instrument_id]!;
      instrument.status = instrument.health === "healthy" ? "active" : "unavailable";
      instrument.active_action_id = action.id;
      this.status = "running";
      this.append("action_started", action, "running", {});
      return this.observe();
    }

    const action = this.protocol.actions.find((entry) => entry.id === this.activeActionId)!;
    const index = this.actionStatuses.findIndex((_, actionIndex) => this.protocol.actions[actionIndex]!.id === action.id);
    const instrument = this.instruments[action.instrument_id]!;
    const actionFault = this.faults.find((fault) => fault.action_id === action.id);
    const instrumentFault = this.faults.find((fault) => fault.instrument_id === action.instrument_id);
    const fault = actionFault ?? instrumentFault;
    const plannedDuration = fault?.type === "timeout"
      ? fault.duration_s ?? action.max_duration_s ?? 1
      : action.max_duration_s ?? 1;
    const remaining = this.maxDuration === undefined ? Number.POSITIVE_INFINITY : this.maxDuration - this.elapsed;
    const duration = Math.max(0, Math.min(plannedDuration, remaining));
    const timedOut = fault?.type === "timeout";
    const exceedsDuration = plannedDuration > remaining;
    this.elapsed += duration;

    let error: string | null = null;
    if (fault?.type === "unavailable") {
      error = `injected unavailable fault for ${fault.action_id ? `action ${fault.action_id}` : `instrument ${fault.instrument_id}`}`;
      instrument.health = "unavailable";
    } else if (fault?.type === "parameter_out_of_range") {
      error = `injected parameter_out_of_range fault for ${fault.action_id ? `action ${fault.action_id}` : `instrument ${fault.instrument_id}`}`;
    } else if (timedOut || exceedsDuration) {
      error = timedOut ? `injected timeout fault for action ${action.id}` : `max_duration_s exceeded by action ${action.id}`;
    } else if (instrument.health !== "healthy" || instrument.status === "unavailable") {
      error = `instrument ${action.instrument_id} is ${instrument.health}`;
    }

    if (error !== null) {
      this.actionStatuses[index] = "failed";
      this.failed.push(action.id);
      this.runtimeErrors.push(`${action.id}: ${error}`);
      this.append("action_failed", action, "failed", {
        error,
        fault: fault?.type ?? (exceedsDuration ? "duration_exceeded" : null),
        duration_s: duration,
      });
    } else {
      this.actionStatuses[index] = "succeeded";
      this.completed.push(action.id);
      this.append("action_succeeded", action, "succeeded", { duration_s: duration });
    }
    instrument.status = instrument.health === "healthy" ? "idle" : "unavailable";
    instrument.active_action_id = null;
    this.activeActionId = null;

    if (this.maxDuration !== undefined && this.elapsed >= this.maxDuration && this.actionStatuses.some((entry) => entry === "pending")) {
      this.status = "stopped";
      this.stopped = true;
      this.append("simulation_stopped", null, null, { reason: "max_duration_s reached" });
    } else if (!this.actionStatuses.some((entry) => entry === "pending")) {
      this.status = this.runtimeErrors.length > 0 ? "failed" : "succeeded";
    }
    return this.observe();
  }

  /** Run to a terminal state (or a validation refusal). */
  run(): SimulationReport {
    if (this.validationErrors.length > 0) return this.report();
    while (!this.stopped && (this.activeActionId !== null || this.actionStatuses.includes("pending"))) this.step();
    if (this.status === "running") this.status = this.runtimeErrors.length > 0 ? "failed" : "succeeded";
    return this.report();
  }

  observe(): SimulationState {
    return clone({
      status: this.status,
      active_action_id: this.activeActionId,
      completed_action_ids: this.completed,
      failed_action_ids: this.failed,
      elapsed_s: this.elapsed,
      instruments: this.instruments,
    });
  }

  report(): SimulationReport {
    return clone({
      ok: this.validationErrors.length === 0 && this.runtimeErrors.length === 0 && this.status === "succeeded",
      simulated: true as const,
      protocol_id: isRecord(this.protocol?.source) && isNonEmptyString(this.protocol.source.protocol_id) ? this.protocol.source.protocol_id : "",
      protocol_version: isRecord(this.protocol?.source) && isNonEmptyString(this.protocol.source.version) ? this.protocol.source.version : "",
      protocol_sha256: isRecord(this.protocol?.source) && isNonEmptyString(this.protocol.source.sha256) ? this.protocol.source.sha256 : "",
      workcell_id: isNonEmptyString(this.workcell?.workcell_id) ? this.workcell.workcell_id : "",
      events: this.events,
      state: this.observe(),
      errors: [...this.validationErrors, ...this.runtimeErrors],
      estimated_duration_s: isNonNegativeNumber(this.protocol?.estimated_duration_s) ? this.protocol.estimated_duration_s : 0,
      observed_duration_s: this.elapsed,
    });
  }

  private append(
    type: SimulationEvent["type"],
    action: CompiledProtocol["actions"][number] | null,
    status: SimulationActionStatus | null,
    details: Record<string, unknown>,
  ): void {
    const previous = this.events.at(-1)?.hash ?? null;
    const unsigned = {
      sequence: this.events.length,
      type,
      elapsed_s: this.elapsed,
      action_id: action?.id ?? null,
      instrument_id: action?.instrument_id ?? null,
      status,
      details,
      previous_hash: previous,
    };
    const event = { ...unsigned, hash: eventDigest(unsigned) };
    this.events.push(Object.freeze(event));
  }
}

/** Compile-independent convenience API: validate, simulate to completion, report. */
export function simulateCompiledProtocol(
  protocol: CompiledProtocol,
  workcell: LabWorkcell,
  options: SimulationOptions = {},
): SimulationReport {
  return new WorkcellSimulator(protocol, workcell, options).run();
}
