/**
 * Deterministic offline workcell twin.
 *
 * The twin is a synthetic bookkeeping model for volumes, plate maps, simulated
 * time, temperature evolution, injected faults and replayable traces. It is
 * deliberately simple and deterministic; it is NOT a physics-validated model
 * of any instrument, liquid or thermal system. Every output is marked
 * `simulated: true`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  validateCapability,
  validateCompiledProtocol,
  validateWorkcell,
  type CompiledAction,
  type CompiledProtocol,
  type LabCapability,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import {
  canonicalJson,
  clone,
  isCanonicalJson,
  isNonEmptyString,
  isNonNegativeNumber,
  isRecord,
  sha256Hex,
} from "./canonical.js";

export const WORKCELL_TWIN_TRACE_SCHEMA = "dirgha.lab.twin-trace/1" as const;
export const WORKCELL_TWIN_MODEL = "synthetic-bookkeeping-v1" as const;

export const TWIN_FAULT_TYPES = [
  "pipette_failure",
  "temperature_drift",
  "missed_step",
  "volume_short",
] as const;
export type TwinFaultType = (typeof TWIN_FAULT_TYPES)[number];

export interface TwinFault {
  readonly type: TwinFaultType;
  /** Exactly one target is required. Action targets are more specific. */
  readonly action_id?: string;
  readonly instrument_id?: string;
  /** Signed temperature offset in Celsius for temperature_drift. Defaults to 5. */
  readonly delta_c?: number;
  /** Fraction of requested volume not delivered (0..1] for volume_short. Defaults to 0.5. */
  readonly shortfall_fraction?: number;
  /** Optional plate/well restriction for temperature_drift. */
  readonly plate_id?: string;
  readonly well_id?: string;
}

export interface TwinClock {
  now_s(): number;
  advance_s(seconds: number): void;
}

export interface TwinRng {
  /** Returns a number in [0, 1). */
  next(): number;
}

/** Default injected clock: deterministic simulated seconds starting at start_s. */
export class DeterministicClock implements TwinClock {
  private current: number;

  constructor(start_s = 0) {
    if (!isNonNegativeNumber(start_s)) throw new TypeError("start_s must be a non-negative number");
    this.current = start_s;
  }

  now_s(): number {
    return this.current;
  }

  advance_s(seconds: number): void {
    if (!isNonNegativeNumber(seconds)) throw new TypeError("seconds must be a non-negative number");
    this.current = round6(this.current + seconds);
  }
}

/** Default injected RNG: deterministic 32-bit seeded generator (mulberry32). */
export class SeededRng implements TwinRng {
  private state: number;

  constructor(seed = 0) {
    if (typeof seed !== "number" || !Number.isFinite(seed) || !Number.isInteger(seed)) {
      throw new TypeError("seed must be a finite integer");
    }
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

export interface TwinWellInitial {
  readonly well_id: string;
  readonly volume_ul?: number;
  readonly temperature_c?: number;
  readonly contents?: readonly string[];
}

export interface TwinPlateDefinition {
  readonly plate_id: string;
  readonly rows: number;
  readonly columns: number;
  readonly initial_temperature_c?: number;
  readonly max_volume_ul?: number;
  readonly wells?: readonly TwinWellInitial[];
}

export interface TwinConfig {
  readonly twin_id?: string;
  readonly plates: readonly TwinPlateDefinition[];
  readonly ambient_temperature_c?: number;
  /** Synthetic linear temperature approach rate; not a physical calibration. */
  readonly thermal_rate_c_per_s?: number;
  /** Synthetic measurement noise span in Celsius; 0 disables noise but still draws RNG. */
  readonly measurement_noise_c?: number;
  readonly sample_wells?: Readonly<Record<string, { readonly plate_id: string; readonly well_id: string }>>;
}

export interface TwinOptions {
  readonly clock?: TwinClock;
  readonly rng?: TwinRng;
  readonly seed?: number;
  readonly start_time_s?: number;
  readonly faults?: readonly TwinFault[];
  readonly max_duration_s?: number;
}

export interface TwinWellState {
  readonly well_id: string;
  readonly volume_ul: number;
  readonly temperature_c: number;
  readonly contents: readonly string[];
}

export interface TwinPlateState {
  readonly plate_id: string;
  readonly rows: number;
  readonly columns: number;
  readonly wells: Readonly<Record<string, TwinWellState>>;
}

export interface TwinState {
  readonly elapsed_s: number;
  readonly clock_s: number;
  readonly plates: Readonly<Record<string, TwinPlateState>>;
}

export type TwinActionStatus = "running" | "succeeded" | "failed" | "skipped";
export type TwinReportStatus = "succeeded" | "failed" | "stopped";

export interface TwinEvent {
  readonly sequence: number;
  readonly type:
    | "action_started"
    | "action_succeeded"
    | "action_failed"
    | "action_skipped"
    | "simulation_stopped";
  readonly clock_s: number;
  readonly elapsed_s: number;
  readonly action_id: string | null;
  readonly instrument_id: string | null;
  readonly status: TwinActionStatus | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly previous_hash: string | null;
  readonly hash: string;
}

export interface TwinFaultOutcome {
  readonly type: TwinFaultType;
  readonly action_id: string | null;
  readonly instrument_id: string | null;
  readonly triggered: boolean;
  readonly outcome: "action_failed" | "action_skipped" | "not_triggered";
  readonly details: Readonly<Record<string, unknown>>;
}

export interface TwinReport {
  readonly schema: typeof WORKCELL_TWIN_TRACE_SCHEMA;
  readonly model: typeof WORKCELL_TWIN_MODEL;
  readonly simulated: true;
  readonly twin_id: string;
  readonly protocol_id: string;
  readonly protocol_version: string;
  readonly protocol_sha256: string;
  readonly workcell_id: string;
  readonly config_sha256: string;
  readonly clock_source: "injected" | "deterministic";
  readonly rng_source: "injected" | "deterministic";
  readonly seed: number;
  readonly start_time_s: number;
  readonly max_duration_s: number | null;
  readonly faults: readonly TwinFault[];
  readonly status: TwinReportStatus;
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly events: readonly TwinEvent[];
  readonly fault_outcomes: readonly TwinFaultOutcome[];
  readonly initial_state: TwinState;
  readonly final_state: TwinState;
  readonly elapsed_s: number;
  readonly estimated_duration_s: number;
  readonly trace_sha256: string;
}

export interface TwinReplayResult {
  readonly ok: boolean;
  readonly verified: boolean;
  readonly byte_identical: boolean;
  readonly errors: readonly string[];
  readonly recorded_sha256: string | null;
  readonly replayed_sha256: string | null;
}

type ActionKind = "dispense" | "transfer" | "aspirate" | "thermal" | "measure" | "generic";

interface MutableWell {
  well_id: string;
  volume_ul: number;
  temperature_c: number;
  contents: string[];
}

interface MutablePlate {
  plate_id: string;
  rows: number;
  columns: number;
  max_volume_ul: number;
  wells: Map<string, MutableWell>;
}

interface RuntimeState {
  plates: Map<string, MutablePlate>;
  sampleWells: Map<string, { plate_id: string; well_id: string }>;
  elapsed: number;
  initial: TwinState;
  rng: TwinRng;
  clock: TwinClock;
  thermalRate: number;
  measurementNoise: number;
  events: TwinEvent[];
  runtimeErrors: string[];
  faultOutcomes: Map<number, TwinFaultOutcome>;
  stopped: boolean;
}

function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function wellIdFor(row: number, column: number): string {
  return `${String.fromCharCode(65 + row)}${column + 1}`;
}

function parseWellId(wellId: string): { row: number; column: number } | null {
  const match = /^([A-Z])([1-9][0-9]*)$/.exec(wellId);
  if (!match) return null;
  return { row: match[1]!.charCodeAt(0) - 65, column: Number(match[2]!) - 1 };
}

function classifyAction(action: CompiledAction): ActionKind {
  const name = `${action.capability} ${action.id}`.toLowerCase();
  if (name.includes("dispense")) return "dispense";
  if (name.includes("transfer")) return "transfer";
  if (name.includes("aspirate")) return "aspirate";
  if (["incubate", "hold", "heat", "cool", "amplify", "thermocycl"].some((token) => name.includes(token))) {
    return "thermal";
  }
  if (["measure", "read", "image", "scan"].some((token) => name.includes(token))) return "measure";
  return "generic";
}

function validateConfig(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["config must be an object"];
  if (!isCanonicalJson(raw)) errors.push("config must contain only finite, acyclic JSON data");
  if (raw.twin_id !== undefined && !isNonEmptyString(raw.twin_id)) errors.push("config.twin_id must be a non-empty string");
  for (const field of ["ambient_temperature_c", "thermal_rate_c_per_s", "measurement_noise_c"] as const) {
    if (raw[field] !== undefined && (typeof raw[field] !== "number" || !Number.isFinite(raw[field] as number))) {
      errors.push(`config.${field} must be a finite number`);
    }
  }
  if (typeof raw.thermal_rate_c_per_s === "number" && raw.thermal_rate_c_per_s < 0) {
    errors.push("config.thermal_rate_c_per_s must be non-negative");
  }
  if (typeof raw.measurement_noise_c === "number" && raw.measurement_noise_c < 0) {
    errors.push("config.measurement_noise_c must be non-negative");
  }
  const plateIds = new Set<string>();
  const allWells = new Set<string>();
  if (!Array.isArray(raw.plates) || raw.plates.length === 0) {
    errors.push("config.plates must be a non-empty array");
  } else {
    raw.plates.forEach((plate: unknown, index: number) => {
      const path = `config.plates[${index}]`;
      if (!isRecord(plate)) {
        errors.push(`${path} must be an object`);
        return;
      }
      if (!isNonEmptyString(plate.plate_id)) errors.push(`${path}.plate_id must be a non-empty string`);
      else if (plateIds.has(plate.plate_id)) errors.push(`${path}.plate_id must be unique`);
      else plateIds.add(plate.plate_id);
      for (const field of ["rows", "columns"] as const) {
        if (typeof plate[field] !== "number" || !Number.isInteger(plate[field]) || (plate[field] as number) < 1 || (plate[field] as number) > 64) {
          errors.push(`${path}.${field} must be an integer between 1 and 64`);
        }
      }
      if (typeof plate.rows === "number" && plate.rows > 26) errors.push(`${path}.rows must be at most 26`);
      if (plate.initial_temperature_c !== undefined && (typeof plate.initial_temperature_c !== "number" || !Number.isFinite(plate.initial_temperature_c))) {
        errors.push(`${path}.initial_temperature_c must be a finite number`);
      }
      if (plate.max_volume_ul !== undefined && (typeof plate.max_volume_ul !== "number" || !Number.isFinite(plate.max_volume_ul) || plate.max_volume_ul <= 0)) {
        errors.push(`${path}.max_volume_ul must be a positive finite number`);
      }
      if (plate.wells !== undefined && !Array.isArray(plate.wells)) errors.push(`${path}.wells must be an array`);
      if (Array.isArray(plate.wells) && typeof plate.plate_id === "string") {
        const seen = new Set<string>();
        plate.wells.forEach((well: unknown, wellIndex: number) => {
          const wellPath = `${path}.wells[${wellIndex}]`;
          if (!isRecord(well)) {
            errors.push(`${wellPath} must be an object`);
            return;
          }
          if (!isNonEmptyString(well.well_id)) {
            errors.push(`${wellPath}.well_id must be a non-empty string`);
            return;
          }
          const parsed = parseWellId(well.well_id);
          if (!parsed || typeof plate.rows !== "number" || typeof plate.columns !== "number"
            || parsed.row < 0 || parsed.row >= plate.rows || parsed.column < 0 || parsed.column >= plate.columns) {
            errors.push(`${wellPath}.well_id ${well.well_id} is outside plate ${plate.plate_id}`);
          }
          const key = `${plate.plate_id}:${well.well_id}`;
          if (seen.has(well.well_id)) errors.push(`${wellPath}.well_id must be unique within plate ${plate.plate_id}`);
          seen.add(well.well_id);
          allWells.add(key);
          if (well.volume_ul !== undefined && !isNonNegativeNumber(well.volume_ul)) {
            errors.push(`${wellPath}.volume_ul must be a non-negative number`);
          }
          if (well.temperature_c !== undefined && (typeof well.temperature_c !== "number" || !Number.isFinite(well.temperature_c))) {
            errors.push(`${wellPath}.temperature_c must be a finite number`);
          }
          if (well.contents !== undefined && (!Array.isArray(well.contents) || !well.contents.every(isNonEmptyString))) {
            errors.push(`${wellPath}.contents must be a string array`);
          }
        });
      }
    });
  }
  if (raw.sample_wells !== undefined) {
    if (!isRecord(raw.sample_wells)) errors.push("config.sample_wells must be an object");
    else {
      for (const [sampleId, target] of Object.entries(raw.sample_wells)) {
        const path = `config.sample_wells.${sampleId}`;
        if (!isNonEmptyString(sampleId)) errors.push("config.sample_wells keys must be non-empty strings");
        if (!isRecord(target) || !isNonEmptyString(target.plate_id) || !isNonEmptyString(target.well_id)) {
          errors.push(`${path} must specify plate_id and well_id`);
          continue;
        }
        if (!plateIds.has(target.plate_id)) errors.push(`${path}.plate_id is unknown`);
        else {
          const parsed = parseWellId(target.well_id);
          const plate = Array.isArray(raw.plates)
            ? raw.plates.find((entry: unknown) => isRecord(entry) && entry.plate_id === target.plate_id)
            : undefined;
          if (!parsed || !isRecord(plate) || typeof plate.rows !== "number" || typeof plate.columns !== "number"
            || parsed.row < 0 || parsed.row >= plate.rows || parsed.column < 0 || parsed.column >= plate.columns) {
            errors.push(`${path}.well_id is outside plate ${target.plate_id}`);
          }
        }
      }
    }
  }
  return errors;
}

function validateTwinProtocol(
  protocol: CompiledProtocol,
  workcell: LabWorkcell,
): string[] {
  const errors = [
    ...validateCompiledProtocol(protocol).map((error) => `protocol: ${error}`),
    ...validateWorkcell(workcell).map((error) => `workcell: ${error}`),
  ];
  const protocolRecord: unknown = protocol;
  const workcellRecord: unknown = workcell;
  if (isRecord(protocolRecord) && !isCanonicalJson(protocolRecord)) {
    errors.push("protocol must contain only finite, acyclic JSON data");
  }
  if (isRecord(workcellRecord) && !isCanonicalJson(workcellRecord)) {
    errors.push("workcell must contain only finite, acyclic JSON data");
  }
  if (isRecord(workcellRecord) && Array.isArray(workcellRecord.instruments)) {
    workcellRecord.instruments.forEach((instrument: unknown, index: number) => {
      errors.push(...validateCapability(instrument).map((error) => `workcell.instruments[${index}]: ${error}`));
    });
  }
  if (errors.length > 0) return errors;
  const ids = new Set<string>();
  for (const instrument of workcell.instruments) {
    if (ids.has(instrument.instrument_id)) errors.push(`workcell: duplicate instrument_id ${instrument.instrument_id}`);
    ids.add(instrument.instrument_id);
    if (instrument.health !== "healthy") errors.push(`workcell: instrument ${instrument.instrument_id} is ${instrument.health}`);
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
    const kind = classifyAction(action);
    if (kind === "dispense" || kind === "transfer" || kind === "aspirate") {
      const volume = action.parameters.volume_ul;
      if (typeof volume !== "number" || !Number.isFinite(volume) || volume <= 0) {
        errors.push(`protocol: action ${action.id} volume_ul must be a positive number`);
      }
    }
    if (kind === "thermal") {
      const temperature = action.parameters.temperature_c;
      if (typeof temperature !== "number" || !Number.isFinite(temperature)) {
        errors.push(`protocol: action ${action.id} temperature_c must be a finite number`);
      }
      const duration = action.parameters.duration_s;
      if (duration !== undefined && (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0)) {
        errors.push(`protocol: action ${action.id} duration_s must be a positive number`);
      }
    }
  }
  return errors;
}

function validateFault(
  fault: unknown,
  path: string,
  protocol: CompiledProtocol,
  workcell: LabWorkcell,
  config: TwinConfig | null,
): string[] {
  if (!isRecord(fault)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (!isCanonicalJson(fault)) errors.push(`${path} must contain only finite, acyclic JSON data`);
  if (!(TWIN_FAULT_TYPES as readonly unknown[]).includes(fault.type)) {
    errors.push(`${path}.type is unknown`);
  }
  if ((fault.action_id === undefined) === (fault.instrument_id === undefined)) {
    errors.push(`${path} must specify exactly one of action_id or instrument_id`);
  }
  for (const field of ["action_id", "instrument_id", "plate_id", "well_id"] as const) {
    if (fault[field] !== undefined && !isNonEmptyString(fault[field])) {
      errors.push(`${path}.${field} must be a non-empty string`);
    }
  }
  if (isNonEmptyString(fault.action_id) && isRecord(protocol) && Array.isArray(protocol.actions)
    && !protocol.actions.some((action) => isRecord(action) && action.id === fault.action_id)) {
    errors.push(`${path}: unknown action_id ${fault.action_id}`);
  }
  if (isNonEmptyString(fault.instrument_id) && isRecord(workcell) && Array.isArray(workcell.instruments)
    && !workcell.instruments.some((instrument) => isRecord(instrument) && instrument.instrument_id === fault.instrument_id)) {
    errors.push(`${path}: unknown instrument_id ${fault.instrument_id}`);
  }
  if (fault.delta_c !== undefined) {
    if (fault.type !== "temperature_drift") errors.push(`${path}.delta_c is only valid for temperature_drift faults`);
    else if (typeof fault.delta_c !== "number" || !Number.isFinite(fault.delta_c)) errors.push(`${path}.delta_c must be a finite number`);
  }
  if (fault.shortfall_fraction !== undefined) {
    if (fault.type !== "volume_short") errors.push(`${path}.shortfall_fraction is only valid for volume_short faults`);
    else if (typeof fault.shortfall_fraction !== "number" || !Number.isFinite(fault.shortfall_fraction)
      || fault.shortfall_fraction <= 0 || fault.shortfall_fraction > 1) {
      errors.push(`${path}.shortfall_fraction must be greater than 0 and at most 1`);
    }
  }
  if ((fault.plate_id !== undefined || fault.well_id !== undefined) && fault.type !== "temperature_drift") {
    errors.push(`${path}.plate_id/well_id are only valid for temperature_drift faults`);
  }
  if (config !== null && isNonEmptyString(fault.plate_id)
    && !config.plates.some((plate) => plate.plate_id === fault.plate_id)) {
    errors.push(`${path}: unknown plate_id ${fault.plate_id}`);
  }
  if (config !== null && isNonEmptyString(fault.well_id)) {
    const plateId = isNonEmptyString(fault.plate_id) ? fault.plate_id : undefined;
    const plates = plateId ? config.plates.filter((plate) => plate.plate_id === plateId) : config.plates;
    if (!plates.some((plate) => parseWellId(fault.well_id as string) !== null
      && (parseWellId(fault.well_id as string)!.row < plate.rows)
      && (parseWellId(fault.well_id as string)!.column < plate.columns))) {
      errors.push(`${path}: unknown well_id ${fault.well_id}`);
    }
  }
  return errors;
}

function validateOptions(
  options: unknown,
  protocol: CompiledProtocol,
  workcell: LabWorkcell,
  config: TwinConfig | null,
): string[] {
  if (!isRecord(options)) return ["options must be an object"];
  const errors: string[] = [];
  if (options.clock !== undefined) {
    const clock = options.clock as Partial<TwinClock> | null;
    if (!isRecord(clock) && typeof clock !== "object" || clock === null
      || typeof clock.now_s !== "function" || typeof clock.advance_s !== "function") {
      errors.push("options.clock must implement now_s() and advance_s(seconds)");
    }
  }
  if (options.rng !== undefined) {
    const rng = options.rng as Partial<TwinRng> | null;
    if (!isRecord(rng) && typeof rng !== "object" || rng === null || typeof rng.next !== "function") {
      errors.push("options.rng must implement next()");
    }
  }
  if (options.seed !== undefined && (typeof options.seed !== "number" || !Number.isFinite(options.seed) || !Number.isInteger(options.seed))) {
    errors.push("options.seed must be a finite integer");
  }
  if (options.start_time_s !== undefined && !isNonNegativeNumber(options.start_time_s)) {
    errors.push("options.start_time_s must be a non-negative number");
  }
  if (options.max_duration_s !== undefined && !isNonNegativeNumber(options.max_duration_s)) {
    errors.push("options.max_duration_s must be a non-negative number");
  }
  if (options.faults !== undefined && !Array.isArray(options.faults)) {
    errors.push("options.faults must be an array");
  } else if (Array.isArray(options.faults)) {
    options.faults.forEach((fault: unknown, index: number) => {
      errors.push(...validateFault(fault, `options.faults[${index}]`, protocol, workcell, config));
    });
  }
  return errors;
}

function buildInitialState(config: TwinConfig): { plates: Map<string, MutablePlate>; snapshot: TwinState } {
  const ambient = config.ambient_temperature_c ?? 25;
  const plates = new Map<string, MutablePlate>();
  for (const definition of config.plates) {
    const plateTemperature = definition.initial_temperature_c ?? ambient;
    const wells = new Map<string, MutableWell>();
    for (let row = 0; row < definition.rows; row += 1) {
      for (let column = 0; column < definition.columns; column += 1) {
        const wellId = wellIdFor(row, column);
        wells.set(wellId, {
          well_id: wellId,
          volume_ul: 0,
          temperature_c: plateTemperature,
          contents: [],
        });
      }
    }
    for (const initial of definition.wells ?? []) {
      const well = wells.get(initial.well_id);
      if (!well) continue;
      if (initial.volume_ul !== undefined) well.volume_ul = round6(initial.volume_ul);
      if (initial.temperature_c !== undefined) well.temperature_c = round6(initial.temperature_c);
      if (initial.contents !== undefined) well.contents = [...initial.contents];
    }
    plates.set(definition.plate_id, {
      plate_id: definition.plate_id,
      rows: definition.rows,
      columns: definition.columns,
      max_volume_ul: definition.max_volume_ul ?? 300,
      wells,
    });
  }
  const snapshot: TwinState = {
    elapsed_s: 0,
    clock_s: 0,
    plates: Object.fromEntries(
      [...plates.values()].map((plate) => [
        plate.plate_id,
        {
          plate_id: plate.plate_id,
          rows: plate.rows,
          columns: plate.columns,
          wells: Object.fromEntries(
            [...plate.wells.values()].map((well) => [
              well.well_id,
              {
                well_id: well.well_id,
                volume_ul: well.volume_ul,
                temperature_c: well.temperature_c,
                contents: [...well.contents],
              },
            ]),
          ),
        },
      ]),
    ),
  };
  return { plates, snapshot };
}

function snapshotState(runtime: RuntimeState, clock_s: number): TwinState {
  return {
    elapsed_s: round6(runtime.elapsed),
    clock_s: round6(clock_s),
    plates: Object.fromEntries(
      [...runtime.plates.values()].map((plate) => [
        plate.plate_id,
        {
          plate_id: plate.plate_id,
          rows: plate.rows,
          columns: plate.columns,
          wells: Object.fromEntries(
            [...plate.wells.values()].map((well) => [
              well.well_id,
              {
                well_id: well.well_id,
                volume_ul: round6(well.volume_ul),
                temperature_c: round6(well.temperature_c),
                contents: [...well.contents],
              },
            ]),
          ),
        },
      ]),
    ),
  };
}

function allWells(runtime: RuntimeState): Array<{ plate: MutablePlate; well: MutableWell }> {
  const result: Array<{ plate: MutablePlate; well: MutableWell }> = [];
  for (const plate of runtime.plates.values()) {
    for (const well of plate.wells.values()) result.push({ plate, well });
  }
  return result;
}

function findWell(
  runtime: RuntimeState,
  plateId: string,
  wellId: string,
): { plate: MutablePlate; well: MutableWell } | null {
  const plate = runtime.plates.get(plateId);
  if (!plate) return null;
  const well = plate.wells.get(wellId);
  return well ? { plate, well } : null;
}

function resolveExplicitWell(
  runtime: RuntimeState,
  parameters: Record<string, unknown>,
  wellKey: string,
  plateKey: string,
): { plate: MutablePlate; well: MutableWell } | null | "missing" {
  const wellId = parameters[wellKey];
  if (wellId === undefined) return null;
  if (!isNonEmptyString(wellId)) return "missing";
  const plateId = parameters[plateKey];
  if (plateId !== undefined) {
    if (!isNonEmptyString(plateId)) return "missing";
    return findWell(runtime, plateId, wellId) ?? "missing";
  }
  for (const plate of runtime.plates.values()) {
    const well = plate.wells.get(wellId);
    if (well) return { plate, well };
  }
  return "missing";
}

function firstAvailableWell(runtime: RuntimeState, preferredPlateId?: string): { plate: MutablePlate; well: MutableWell } | null {
  const plates = preferredPlateId !== undefined
    ? [...runtime.plates.values()].filter((plate) => plate.plate_id === preferredPlateId)
    : [...runtime.plates.values()];
  for (const plate of plates) {
    for (const well of plate.wells.values()) {
      if (well.volume_ul === 0) return { plate, well };
    }
  }
  for (const plate of plates) {
    for (const well of plate.wells.values()) {
      if (well.volume_ul < plate.max_volume_ul) return { plate, well };
    }
  }
  return null;
}

function resolveSampleWell(
  runtime: RuntimeState,
  sampleId: string,
  preferredPlateId?: string,
): { plate: MutablePlate; well: MutableWell } | null {
  const mapped = runtime.sampleWells.get(sampleId);
  if (mapped) {
    const found = findWell(runtime, mapped.plate_id, mapped.well_id);
    if (found) return found;
  }
  const assigned = firstAvailableWell(runtime, preferredPlateId);
  if (!assigned) return null;
  runtime.sampleWells.set(sampleId, { plate_id: assigned.plate.plate_id, well_id: assigned.well.well_id });
  return assigned;
}

function resolveDestination(
  runtime: RuntimeState,
  parameters: Record<string, unknown>,
  fallbackLabel: string,
): { plate: MutablePlate; well: MutableWell } | "missing" {
  const explicit = resolveExplicitWell(runtime, parameters, "destination_well", "destination_plate_id")
    ?? resolveExplicitWell(runtime, parameters, "well_id", "plate_id");
  if (explicit === "missing") return "missing";
  if (explicit) return explicit;
  const preferredPlate = isNonEmptyString(parameters.plate_id) ? parameters.plate_id
    : isNonEmptyString(parameters.destination_plate_id) ? parameters.destination_plate_id : undefined;
  const sampleId = isNonEmptyString(parameters.sample_id) ? parameters.sample_id
    : isNonEmptyString(parameters.destination) ? parameters.destination : fallbackLabel;
  const sampleWell = resolveSampleWell(runtime, sampleId, preferredPlate);
  return sampleWell ?? "missing";
}

function resolveSource(
  runtime: RuntimeState,
  parameters: Record<string, unknown>,
  requestedVolume: number,
): { plate: MutablePlate; well: MutableWell } | "missing" {
  const explicit = resolveExplicitWell(runtime, parameters, "source_well", "source_plate_id")
    ?? resolveExplicitWell(runtime, parameters, "well_id", "plate_id");
  if (explicit === "missing") return "missing";
  if (explicit) return explicit;
  if (isNonEmptyString(parameters.sample_id)) {
    const mapped = resolveSampleWell(runtime, parameters.sample_id, isNonEmptyString(parameters.plate_id) ? parameters.plate_id : undefined);
    if (mapped) return mapped;
  }
  if (isNonEmptyString(parameters.source)) {
    const mapped = resolveSampleWell(runtime, parameters.source, isNonEmptyString(parameters.source_plate_id) ? parameters.source_plate_id : undefined);
    if (mapped) return mapped;
  }
  for (const plate of runtime.plates.values()) {
    for (const well of plate.wells.values()) {
      if (well.volume_ul >= requestedVolume) return { plate, well };
    }
  }
  for (const plate of runtime.plates.values()) {
    for (const well of plate.wells.values()) {
      if (well.volume_ul > 0) return { plate, well };
    }
  }
  return "missing";
}

function actionDuration(action: CompiledAction, kind: ActionKind): number {
  if (kind === "thermal") {
    const requested = action.parameters.duration_s;
    if (typeof requested === "number" && Number.isFinite(requested) && requested > 0) return requested;
  }
  return action.max_duration_s ?? 1;
}

function appendEvent(
  runtime: RuntimeState,
  type: TwinEvent["type"],
  action: CompiledAction | null,
  status: TwinActionStatus | null,
  details: Record<string, unknown>,
  clock_s: number,
): void {
  const previous = runtime.events.at(-1)?.hash ?? null;
  const unsigned = {
    sequence: runtime.events.length,
    type,
    clock_s: round6(clock_s),
    elapsed_s: round6(runtime.elapsed),
    action_id: action?.id ?? null,
    instrument_id: action?.instrument_id ?? null,
    status,
    details,
    previous_hash: previous,
  };
  const hash = sha256Hex(canonicalJson(unsigned));
  runtime.events.push(Object.freeze({ ...unsigned, hash }));
}

function targetWellsForAction(
  runtime: RuntimeState,
  action: CompiledAction,
): Array<{ plate: MutablePlate; well: MutableWell }> | "missing" {
  const parameters = action.parameters;
  const explicit = resolveExplicitWell(runtime, parameters, "well_id", "plate_id")
    ?? resolveExplicitWell(runtime, parameters, "destination_well", "destination_plate_id")
    ?? resolveExplicitWell(runtime, parameters, "source_well", "source_plate_id");
  if (explicit === "missing") return "missing";
  if (explicit) return [explicit];
  if (isNonEmptyString(parameters.sample_id)) {
    const mapped = runtime.sampleWells.get(parameters.sample_id);
    if (mapped) {
      const found = findWell(runtime, mapped.plate_id, mapped.well_id);
      if (found) return [found];
    }
  }
  if (isNonEmptyString(parameters.plate_id)) {
    const plate = runtime.plates.get(parameters.plate_id);
    if (!plate) return "missing";
    return [...plate.wells.values()].map((well) => ({ plate, well }));
  }
  return allWells(runtime);
}

function driftTargets(
  runtime: RuntimeState,
  fault: TwinFault,
  action: CompiledAction,
): Array<{ plate: MutablePlate; well: MutableWell }> | "missing" {
  if (isNonEmptyString(fault.well_id)) {
    const plateId = isNonEmptyString(fault.plate_id) ? fault.plate_id : undefined;
    if (plateId !== undefined) {
      const found = findWell(runtime, plateId, fault.well_id);
      return found ? [found] : "missing";
    }
    for (const plate of runtime.plates.values()) {
      const well = plate.wells.get(fault.well_id);
      if (well) return [{ plate, well }];
    }
    return "missing";
  }
  if (isNonEmptyString(fault.plate_id)) {
    const plate = runtime.plates.get(fault.plate_id);
    if (!plate) return "missing";
    return [...plate.wells.values()].map((well) => ({ plate, well }));
  }
  const actionTargets = targetWellsForAction(runtime, action);
  if (actionTargets !== "missing" && actionTargets.length > 0) return actionTargets;
  return allWells(runtime);
}

function executeLiquidMove(
  runtime: RuntimeState,
  action: CompiledAction,
  kind: ActionKind,
  requestedVolume: number,
  fault: TwinFault | null,
): { ok: true; details: Record<string, unknown> } | { ok: false; error: string; details: Record<string, unknown> } {
  if (kind === "dispense") {
    const destination = resolveDestination(runtime, action.parameters as Record<string, unknown>, action.id);
    if (destination === "missing") return { ok: false, error: "no destination well available", details: {} };
    if (fault?.type === "volume_short") {
      const fraction = fault.shortfall_fraction ?? 0.5;
      const delivered = round6(requestedVolume * (1 - fraction));
      if (destination.well.volume_ul + delivered > destination.plate.max_volume_ul + 1e-9) {
        return { ok: false, error: `destination well ${destination.plate.plate_id}:${destination.well.well_id} capacity exceeded`, details: {} };
      }
      destination.well.volume_ul = round6(destination.well.volume_ul + delivered);
      if (isNonEmptyString(action.parameters.sample_id) && !destination.well.contents.includes(action.parameters.sample_id)) {
        destination.well.contents.push(action.parameters.sample_id);
      }
      return {
        ok: false,
        error: `injected volume_short fault for action ${action.id}`,
        details: {
          requested_volume_ul: round6(requestedVolume),
          delivered_volume_ul: delivered,
          shortfall_fraction: fraction,
          plate_id: destination.plate.plate_id,
          well_id: destination.well.well_id,
          resulting_volume_ul: destination.well.volume_ul,
        },
      };
    }
    if (destination.well.volume_ul + requestedVolume > destination.plate.max_volume_ul + 1e-9) {
      return { ok: false, error: `destination well ${destination.plate.plate_id}:${destination.well.well_id} capacity exceeded`, details: {} };
    }
    destination.well.volume_ul = round6(destination.well.volume_ul + requestedVolume);
    if (isNonEmptyString(action.parameters.sample_id) && !destination.well.contents.includes(action.parameters.sample_id)) {
      destination.well.contents.push(action.parameters.sample_id);
    }
    return {
      ok: true,
      details: {
        plate_id: destination.plate.plate_id,
        well_id: destination.well.well_id,
        volume_ul: round6(requestedVolume),
        resulting_volume_ul: destination.well.volume_ul,
      },
    };
  }
  if (kind === "transfer") {
    const source = resolveSource(runtime, action.parameters as Record<string, unknown>, requestedVolume);
    if (source === "missing") return { ok: false, error: "no source well available", details: {} };
    const destination = resolveDestination(runtime, action.parameters as Record<string, unknown>, action.id);
    if (destination === "missing") return { ok: false, error: "no destination well available", details: {} };
    const moveVolume = fault?.type === "volume_short"
      ? round6(requestedVolume * (1 - (fault.shortfall_fraction ?? 0.5)))
      : requestedVolume;
    if (source.well.volume_ul + 1e-9 < moveVolume) {
      return {
        ok: false,
        error: `insufficient source volume in ${source.plate.plate_id}:${source.well.well_id}`,
        details: { available_volume_ul: source.well.volume_ul, requested_volume_ul: round6(requestedVolume) },
      };
    }
    if (destination.well.volume_ul + moveVolume > destination.plate.max_volume_ul + 1e-9) {
      return { ok: false, error: `destination well ${destination.plate.plate_id}:${destination.well.well_id} capacity exceeded`, details: {} };
    }
    source.well.volume_ul = round6(source.well.volume_ul - moveVolume);
    destination.well.volume_ul = round6(destination.well.volume_ul + moveVolume);
    for (const content of source.well.contents) {
      if (!destination.well.contents.includes(content)) destination.well.contents.push(content);
    }
    const details = {
      source_plate_id: source.plate.plate_id,
      source_well_id: source.well.well_id,
      destination_plate_id: destination.plate.plate_id,
      destination_well_id: destination.well.well_id,
      requested_volume_ul: round6(requestedVolume),
      moved_volume_ul: moveVolume,
      source_volume_ul: source.well.volume_ul,
      destination_volume_ul: destination.well.volume_ul,
    };
    if (fault?.type === "volume_short") {
      return {
        ok: false,
        error: `injected volume_short fault for action ${action.id}`,
        details: { ...details, shortfall_fraction: fault.shortfall_fraction ?? 0.5 },
      };
    }
    return { ok: true, details };
  }
  // aspirate
  const source = resolveSource(runtime, action.parameters as Record<string, unknown>, requestedVolume);
  if (source === "missing") return { ok: false, error: "no source well available", details: {} };
  const aspirateVolume = fault?.type === "volume_short"
    ? round6(requestedVolume * (1 - (fault.shortfall_fraction ?? 0.5)))
    : requestedVolume;
  if (source.well.volume_ul + 1e-9 < aspirateVolume) {
    return {
      ok: false,
      error: `insufficient source volume in ${source.plate.plate_id}:${source.well.well_id}`,
      details: { available_volume_ul: source.well.volume_ul, requested_volume_ul: round6(requestedVolume) },
    };
  }
  source.well.volume_ul = round6(source.well.volume_ul - aspirateVolume);
  const details = {
    plate_id: source.plate.plate_id,
    well_id: source.well.well_id,
    requested_volume_ul: round6(requestedVolume),
    aspirated_volume_ul: aspirateVolume,
    resulting_volume_ul: source.well.volume_ul,
  };
  if (fault?.type === "volume_short") {
    return {
      ok: false,
      error: `injected volume_short fault for action ${action.id}`,
      details: { ...details, shortfall_fraction: fault.shortfall_fraction ?? 0.5 },
    };
  }
  return { ok: true, details };
}

function executeActionBody(
  runtime: RuntimeState,
  action: CompiledAction,
  kind: ActionKind,
  duration: number,
  fault: TwinFault | null,
): { ok: true; details: Record<string, unknown> } | { ok: false; error: string; details: Record<string, unknown> } {
  if (fault?.type === "pipette_failure") {
    return {
      ok: false,
      error: `injected pipette_failure fault for ${fault.action_id ? `action ${fault.action_id}` : `instrument ${fault.instrument_id}`}`,
      details: {},
    };
  }
  if (fault?.type === "temperature_drift") {
    const targets = driftTargets(runtime, fault, action);
    if (targets === "missing") {
      return { ok: false, error: "temperature_drift target well is unknown", details: {} };
    }
    const delta = fault.delta_c ?? 5;
    const affected: string[] = [];
    for (const target of targets) {
      target.well.temperature_c = round6(Math.max(-273.15, target.well.temperature_c + delta));
      affected.push(`${target.plate.plate_id}:${target.well.well_id}`);
    }
    return {
      ok: false,
      error: `injected temperature_drift fault for ${fault.action_id ? `action ${fault.action_id}` : `instrument ${fault.instrument_id}`}`,
      details: { drift_c: round6(delta), affected_wells: affected },
    };
  }
  if (kind === "dispense" || kind === "transfer" || kind === "aspirate") {
    const volume = action.parameters.volume_ul as number;
    return executeLiquidMove(runtime, action, kind, volume, fault);
  }
  if (kind === "thermal") {
    const targetTemperature = action.parameters.temperature_c as number;
    const targets = targetWellsForAction(runtime, action);
    if (targets === "missing") return { ok: false, error: "thermal target well is unknown", details: {} };
    const maxChange = runtime.thermalRate * duration;
    for (const target of targets) {
      const delta = targetTemperature - target.well.temperature_c;
      const change = Math.abs(delta) <= maxChange ? delta : Math.sign(delta) * maxChange;
      target.well.temperature_c = round6(target.well.temperature_c + change);
    }
    return {
      ok: true,
      details: {
        target_temperature_c: round6(targetTemperature),
        duration_s: round6(duration),
        thermal_rate_c_per_s: runtime.thermalRate,
        wells_updated: targets.length,
      },
    };
  }
  if (kind === "measure") {
    const targets = targetWellsForAction(runtime, action);
    if (targets === "missing") return { ok: false, error: "measurement target well is unknown", details: {} };
    const readings = targets.map((target) => {
      const draw = runtime.rng.next();
      if (typeof draw !== "number" || !Number.isFinite(draw) || draw < 0 || draw >= 1) {
        throw new TypeError("injected rng.next() must return a number in [0, 1)");
      }
      const noise = runtime.measurementNoise === 0 ? 0 : (draw - 0.5) * runtime.measurementNoise;
      return {
        plate_id: target.plate.plate_id,
        well_id: target.well.well_id,
        volume_ul: round6(target.well.volume_ul),
        temperature_c: round6(target.well.temperature_c + noise),
        rng_draw: round6(draw),
      };
    });
    return { ok: true, details: { readings } };
  }
  return { ok: true, details: { note: "no twin state effect for this action" } };
}

/**
 * Deterministic workcell twin. `run()` is repeatable when given deterministic
 * clock and RNG inputs; injected clock/RNG objects are advanced as simulated
 * time and measurements occur.
 */
export class WorkcellTwin {
  private readonly protocol: CompiledProtocol;
  private readonly workcell: LabWorkcell;
  private readonly config: TwinConfig;
  private readonly clockOption: TwinClock | undefined;
  private readonly rngOption: TwinRng | undefined;
  private readonly seed: number;
  private readonly startTime: number;
  private readonly maxDuration: number | undefined;
  private readonly faults: TwinFault[];
  private readonly validationErrors: readonly string[];
  private readonly configSha256: string;
  private readonly validConfig: boolean;

  constructor(
    protocol: CompiledProtocol,
    workcell: LabWorkcell,
    config: TwinConfig,
    options: TwinOptions = {},
  ) {
    this.protocol = clone(protocol);
    this.workcell = clone(workcell);
    const safeConfig = (isRecord(config) ? config : {}) as TwinConfig;
    this.config = clone(safeConfig);
    const safeOptions = (isRecord(options) ? options : {}) as TwinOptions;
    const optionErrors = isRecord(options) ? [] : ["options must be an object"];
    this.clockOption = safeOptions.clock;
    this.rngOption = safeOptions.rng;
    this.seed = typeof safeOptions.seed === "number" && Number.isFinite(safeOptions.seed) ? safeOptions.seed : 0;
    this.startTime = typeof safeOptions.start_time_s === "number" && Number.isFinite(safeOptions.start_time_s) ? safeOptions.start_time_s : 0;
    this.maxDuration = typeof safeOptions.max_duration_s === "number" && Number.isFinite(safeOptions.max_duration_s)
      ? safeOptions.max_duration_s
      : undefined;
    this.faults = clone(Array.isArray(safeOptions.faults) ? safeOptions.faults : []);
    const configErrors = validateConfig(config);
    this.validConfig = configErrors.length === 0;
    this.configSha256 = this.validConfig ? sha256Hex(canonicalJson(this.config)) : "";
    const protocolErrors = validateTwinProtocol(this.protocol, this.workcell);
    const faultAndOptionErrors = validateOptions(options, this.protocol, this.workcell, this.validConfig ? this.config : null);
    this.validationErrors = [...configErrors, ...protocolErrors, ...optionErrors, ...faultAndOptionErrors];
  }

  run(): TwinReport {
    const clock = this.clockOption ?? new DeterministicClock(this.startTime);
    const rng = this.rngOption ?? new SeededRng(this.seed);
    const clockSource: TwinReport["clock_source"] = this.clockOption ? "injected" : "deterministic";
    const rngSource: TwinReport["rng_source"] = this.rngOption ? "injected" : "deterministic";
    let startClock = this.startTime;
    try {
      const now = clock.now_s();
      if (typeof now === "number" && Number.isFinite(now)) startClock = round6(now);
    } catch {
      // Handled below as a validation-style refusal.
    }
    if (this.validationErrors.length > 0) {
      return this.buildReport({
        clockSource,
        rngSource,
        startClock,
        maxDuration: this.maxDuration ?? null,
        status: "failed",
        ok: false,
        errors: [...this.validationErrors],
        events: [],
        faultOutcomes: [],
        initialState: this.validConfig ? buildInitialState(this.config).snapshot : { elapsed_s: 0, clock_s: startClock, plates: {} },
        finalState: this.validConfig ? buildInitialState(this.config).snapshot : { elapsed_s: 0, clock_s: startClock, plates: {} },
        elapsed: 0,
      });
    }
    if (!Number.isFinite(clock.now_s()) || clock.now_s() < 0) {
      return this.buildReport({
        clockSource,
        rngSource,
        startClock,
        maxDuration: this.maxDuration ?? null,
        status: "failed",
        ok: false,
        errors: ["injected clock.now_s() must return a non-negative finite number"],
        events: [],
        faultOutcomes: [],
        initialState: buildInitialState(this.config).snapshot,
        finalState: buildInitialState(this.config).snapshot,
        elapsed: 0,
      });
    }
    const built = buildInitialState(this.config);
    const initialState: TwinState = { ...built.snapshot, clock_s: startClock };
    const runtime: RuntimeState = {
      plates: built.plates,
      sampleWells: new Map(Object.entries(this.config.sample_wells ?? {}).map(([key, value]) => [key, { ...value }])),
      elapsed: 0,
      initial: initialState,
      rng,
      clock,
      thermalRate: this.config.thermal_rate_c_per_s ?? 1,
      measurementNoise: this.config.measurement_noise_c ?? 0,
      events: [],
      runtimeErrors: [],
      faultOutcomes: new Map(),
      stopped: false,
    };
    const triggered = new Set<number>();

    for (let index = 0; index < this.protocol.actions.length; index += 1) {
      if (runtime.stopped) break;
      if (this.maxDuration !== undefined && runtime.elapsed >= this.maxDuration) {
        runtime.stopped = true;
        appendEvent(runtime, "simulation_stopped", null, null, { reason: "max_duration_s reached" }, clock.now_s());
        break;
      }
      const action = this.protocol.actions[index]!;
      const kind = classifyAction(action);
      const plannedDuration = actionDuration(action, kind);
      appendEvent(runtime, "action_started", action, "running", {
        kind,
        planned_duration_s: round6(plannedDuration),
      }, clock.now_s());

      const actionFaultIndex = this.faults.findIndex((fault, faultIndex) =>
        !triggered.has(faultIndex) && fault.action_id === action.id);
      const instrumentFaultIndex = this.faults.findIndex((fault, faultIndex) =>
        !triggered.has(faultIndex) && fault.instrument_id === action.instrument_id);
      const faultIndex = actionFaultIndex >= 0 ? actionFaultIndex : instrumentFaultIndex;
      const fault = faultIndex >= 0 ? this.faults[faultIndex]! : null;
      if (faultIndex >= 0) triggered.add(faultIndex);

      if (fault?.type === "missed_step") {
        const error = `injected missed_step fault for ${fault.action_id ? `action ${fault.action_id}` : `instrument ${fault.instrument_id}`}`;
        runtime.runtimeErrors.push(`${action.id}: ${error}`);
        runtime.faultOutcomes.set(faultIndex, {
          type: fault.type,
          action_id: action.id,
          instrument_id: action.instrument_id,
          triggered: true,
          outcome: "action_skipped",
          details: { error, planned_duration_s: round6(plannedDuration) },
        });
        appendEvent(runtime, "action_skipped", action, "skipped", {
          fault: fault.type,
          error,
          planned_duration_s: round6(plannedDuration),
        }, clock.now_s());
        continue;
      }

      let duration = plannedDuration;
      let exceedsDuration = false;
      if (this.maxDuration !== undefined) {
        const remaining = this.maxDuration - runtime.elapsed;
        if (plannedDuration > remaining) {
          duration = Math.max(0, remaining);
          exceedsDuration = true;
        }
      }
      clock.advance_s(duration);
      runtime.elapsed = round6(runtime.elapsed + duration);
      const completedClock = clock.now_s();

      let outcome: { ok: true; details: Record<string, unknown> } | { ok: false; error: string; details: Record<string, unknown> };
      if (exceedsDuration) {
        outcome = {
          ok: false,
          error: `max_duration_s exceeded by action ${action.id}`,
          details: {},
        };
      } else {
        try {
          outcome = executeActionBody(runtime, action, kind, duration, fault);
        } catch (error) {
          outcome = {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            details: {},
          };
        }
      }

      const faultType = fault?.type ?? (exceedsDuration ? "duration_exceeded" : null);
      if (outcome.ok && fault === null) {
        appendEvent(runtime, "action_succeeded", action, "succeeded", {
          kind,
          duration_s: round6(duration),
          ...outcome.details,
        }, completedClock);
      } else {
        const error = outcome.ok
          ? `injected ${fault?.type} fault for action ${action.id}`
          : outcome.error;
        runtime.runtimeErrors.push(`${action.id}: ${error}`);
        if (faultIndex >= 0 && fault !== null) {
          runtime.faultOutcomes.set(faultIndex, {
            type: fault.type,
            action_id: action.id,
            instrument_id: action.instrument_id,
            triggered: true,
            outcome: "action_failed",
            details: { error, ...outcome.details },
          });
        }
        appendEvent(runtime, "action_failed", action, "failed", {
          kind,
          duration_s: round6(duration),
          fault: faultType,
          error,
          ...outcome.details,
        }, completedClock);
      }

      if (this.maxDuration !== undefined && runtime.elapsed >= this.maxDuration
        && this.protocol.actions.slice(index + 1).length > 0) {
        runtime.stopped = true;
        appendEvent(runtime, "simulation_stopped", null, null, { reason: "max_duration_s reached" }, completedClock);
      }
    }

    const faultOutcomes: TwinFaultOutcome[] = this.faults.map((fault, faultIndex) => {
      const existing = runtime.faultOutcomes.get(faultIndex);
      if (existing) return existing;
      return {
        type: fault.type,
        action_id: fault.action_id ?? null,
        instrument_id: fault.instrument_id ?? null,
        triggered: false,
        outcome: "not_triggered" as const,
        details: {},
      };
    });
    const finalState = snapshotState(runtime, clock.now_s());
    const status: TwinReportStatus = runtime.stopped
      ? "stopped"
      : runtime.runtimeErrors.length > 0 || runtime.events.some((event) => event.type === "action_failed" || event.type === "action_skipped")
        ? "failed"
        : "succeeded";
    const ok = status === "succeeded" && runtime.runtimeErrors.length === 0;
    return this.buildReport({
      clockSource,
      rngSource,
      startClock,
      maxDuration: this.maxDuration ?? null,
      status,
      ok,
      errors: [...this.validationErrors, ...runtime.runtimeErrors],
      events: runtime.events,
      faultOutcomes,
      initialState,
      finalState,
      elapsed: runtime.elapsed,
    });
  }

  private buildReport(input: {
    clockSource: TwinReport["clock_source"];
    rngSource: TwinReport["rng_source"];
    startClock: number;
    maxDuration: number | null;
    status: TwinReportStatus;
    ok: boolean;
    errors: readonly string[];
    events: readonly TwinEvent[];
    faultOutcomes: readonly TwinFaultOutcome[];
    initialState: TwinState;
    finalState: TwinState;
    elapsed: number;
  }): TwinReport {
    const unsigned = {
      schema: WORKCELL_TWIN_TRACE_SCHEMA,
      model: WORKCELL_TWIN_MODEL,
      simulated: true as const,
      twin_id: isNonEmptyString(this.config?.twin_id) ? this.config.twin_id : "workcell-twin",
      protocol_id: isRecord(this.protocol?.source) && isNonEmptyString(this.protocol.source.protocol_id) ? this.protocol.source.protocol_id : "",
      protocol_version: isRecord(this.protocol?.source) && isNonEmptyString(this.protocol.source.version) ? this.protocol.source.version : "",
      protocol_sha256: isRecord(this.protocol?.source) && isNonEmptyString(this.protocol.source.sha256) ? this.protocol.source.sha256 : "",
      workcell_id: isNonEmptyString(this.workcell?.workcell_id) ? this.workcell.workcell_id : "",
      config_sha256: this.configSha256,
      clock_source: input.clockSource,
      rng_source: input.rngSource,
      seed: this.seed,
      start_time_s: round6(input.startClock),
      max_duration_s: input.maxDuration,
      faults: this.validationErrors.length === 0 ? clone(this.faults) : [],
      status: input.status,
      ok: input.ok,
      errors: [...input.errors],
      events: input.events,
      fault_outcomes: input.faultOutcomes,
      initial_state: input.initialState,
      final_state: input.finalState,
      elapsed_s: round6(input.elapsed),
      estimated_duration_s: isNonNegativeNumber(this.protocol?.estimated_duration_s) ? this.protocol.estimated_duration_s : 0,
    };
    const trace_sha256 = sha256Hex(canonicalJson(unsigned));
    return clone({ ...unsigned, trace_sha256 });
  }
}

/** Validate, run to completion and return a replayable twin report. */
export function runWorkcellTwin(
  protocol: CompiledProtocol,
  workcell: LabWorkcell,
  config: TwinConfig,
  options: TwinOptions = {},
): TwinReport {
  return new WorkcellTwin(protocol, workcell, config, options).run();
}

/** Deterministic canonical serialization of a twin report (with trailing newline). */
export function serializeTwinTrace(report: TwinReport): string {
  return `${canonicalJson(report)}\n`;
}

/** Offline integrity check of a recorded twin trace. Does not rerun it. */
export function verifyWorkcellTwinTrace(report: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(report)) return ["trace must be an object"];
  if (report.schema !== WORKCELL_TWIN_TRACE_SCHEMA) errors.push(`trace.schema must be ${WORKCELL_TWIN_TRACE_SCHEMA}`);
  if (report.model !== WORKCELL_TWIN_MODEL) errors.push(`trace.model must be ${WORKCELL_TWIN_MODEL}`);
  if (report.simulated !== true) errors.push("trace.simulated must be true");
  if (typeof report.trace_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(report.trace_sha256)) {
    errors.push("trace.trace_sha256 must be lowercase sha256 hex");
  }
  try {
    const { trace_sha256, ...unsigned } = report;
    if (typeof trace_sha256 === "string" && sha256Hex(canonicalJson(unsigned)) !== trace_sha256) {
      errors.push("trace.trace_sha256 does not match its content");
    }
  } catch (error) {
    errors.push(`trace must contain canonical JSON data: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(report.events)) {
    errors.push("trace.events must be an array");
  } else {
    let previous: string | null = null;
    report.events.forEach((event: unknown, index: number) => {
      const prefix = `events[${index}]`;
      if (!isRecord(event)) {
        errors.push(`${prefix} must be an object`);
        previous = null;
        return;
      }
      if (event.sequence !== index) errors.push(`${prefix}.sequence must equal its array index`);
      if (event.previous_hash !== previous) errors.push(`${prefix}.previous_hash is inconsistent`);
      if (typeof event.hash !== "string" || !/^[a-f0-9]{64}$/.test(event.hash)) {
        errors.push(`${prefix}.hash must be lowercase sha256 hex`);
      } else {
        try {
          const { hash, ...unsigned } = event;
          if (sha256Hex(canonicalJson(unsigned)) !== hash) errors.push(`${prefix}.hash does not match its content`);
        } catch {
          errors.push(`${prefix} must contain canonical JSON data`);
        }
      }
      previous = typeof event.hash === "string" ? event.hash : null;
    });
  }
  if (!Array.isArray(report.fault_outcomes)) errors.push("trace.fault_outcomes must be an array");
  if (!Array.isArray(report.faults)) errors.push("trace.faults must be an array");
  return errors;
}

/**
 * Replay a recorded twin trace from the same protocol, workcell and config.
 * The trace must pass integrity checks and the rerun must serialize
 * byte-identically. Injected clock/RNG traces need fresh equivalent instances
 * passed in `options`; otherwise deterministic defaults are used.
 */
export function replayWorkcellTwin(
  protocol: CompiledProtocol,
  workcell: LabWorkcell,
  config: TwinConfig,
  recorded: TwinReport,
  options: TwinOptions = {},
): TwinReplayResult {
  const verifyErrors = verifyWorkcellTwinTrace(recorded);
  if (verifyErrors.length > 0) {
    return {
      ok: false,
      verified: false,
      byte_identical: false,
      errors: verifyErrors,
      recorded_sha256: isRecord(recorded) && typeof recorded.trace_sha256 === "string" ? recorded.trace_sha256 : null,
      replayed_sha256: null,
    };
  }
  const replayOptions: TwinOptions = {
    ...options,
    seed: recorded.seed,
    start_time_s: recorded.start_time_s,
    faults: recorded.faults,
    ...(recorded.max_duration_s === null ? {} : { max_duration_s: recorded.max_duration_s }),
  };
  const replayed = runWorkcellTwin(protocol, workcell, config, replayOptions);
  const byteIdentical = serializeTwinTrace(replayed) === serializeTwinTrace(recorded);
  const errors: string[] = [];
  if (replayed.config_sha256 !== recorded.config_sha256) errors.push("config_sha256 does not match recorded trace");
  if (!byteIdentical) errors.push("replayed trace is not byte-identical to recorded trace");
  if (replayed.trace_sha256 !== recorded.trace_sha256) errors.push("replayed trace hash differs from recorded trace hash");
  return {
    ok: byteIdentical && replayed.trace_sha256 === recorded.trace_sha256,
    verified: true,
    byte_identical: byteIdentical,
    errors,
    recorded_sha256: recorded.trace_sha256,
    replayed_sha256: replayed.trace_sha256,
  };
}
