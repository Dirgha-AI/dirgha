/**
 * Minimal LabDriver template: a simulated temperature logger.
 *
 * Copy this package, rename the driver and capability, and replace the
 * simulated read with your instrument's transport. Nothing here opens a
 * network connection or touches hardware, and every result is validated
 * against the frozen contracts before it is returned.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import {
  validateCalibrationRecord,
  validateCapability,
  validateDriverHealth,
  validateDriverIdentity,
  validateObservation,
  type CalibrationRecord,
  type CompiledAction,
  type DriverExecuteResult,
  type DriverHealth,
  type DriverIdentity,
  type DriverMode,
  type DriverReadResult,
  type LabCapability,
  type LabDriver,
  type LabObservation,
  type LabRawArtifact,
} from "../../../packages/lab-contracts/src/index.js";

export const TEMPERATURE_LOGGER_INSTRUMENT_ID = "temperature-logger-01";
export const TEMPERATURE_LOGGER_KIND = "temperature-logger";
export const TEMPERATURE_LOGGER_MIN_C = -50;
export const TEMPERATURE_LOGGER_MAX_C = 150;

export const READ_TEMPERATURE_ACTION = "read_temperature" as const;

const DAY_MS = 86_400_000;

export interface TemperatureLoggerOptions {
  /** Stable instrument identity. Defaults to `temperature-logger-01`. */
  readonly instrument_id?: string;
  /** Injectable deterministic clock. Defaults to the system clock. */
  readonly clock?: () => Date;
  /** Calibration record. Defaults to a valid record relative to the clock. */
  readonly calibration?: CalibrationRecord;
  /** Value returned when a read supplies no `simulated_c`. */
  readonly default_temperature_c?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

function rawArtifact(value: unknown): LabRawArtifact {
  return { sha256: sha256(value), media_type: "application/json" };
}

function failure(code: string, message: string): DriverExecuteResult {
  return { status: "failed", observations: [], artifacts: [], error: { code, message } };
}

function requireTemperature(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${field} must be a finite number`);
  if (value < TEMPERATURE_LOGGER_MIN_C || value > TEMPERATURE_LOGGER_MAX_C) {
    throw new RangeError(`${field} must be between ${TEMPERATURE_LOGGER_MIN_C} and ${TEMPERATURE_LOGGER_MAX_C} C`);
  }
  return value;
}

/**
 * Simulated temperature-logger driver.
 *
 * The clock is injected so identity, health, calibration and observation
 * timestamps are deterministic in tests and conformance runs.
 */
export class TemperatureLoggerDriver implements LabDriver {
  readonly name = "temperature-logger";
  readonly mode: DriverMode = "simulation";
  readonly instrumentId: string;

  private readonly clock: () => Date;
  private readonly calibrationRecord: CalibrationRecord;
  private readonly defaultTemperatureC: number;
  private readonly capabilityRecord: LabCapability;
  private stopped = false;

  constructor(options: TemperatureLoggerOptions = {}) {
    const instrumentId = options.instrument_id ?? TEMPERATURE_LOGGER_INSTRUMENT_ID;
    if (!isNonEmptyString(instrumentId)) throw new TypeError("instrument_id must be a non-empty string");
    this.instrumentId = instrumentId;
    this.clock = options.clock ?? (() => new Date());
    this.defaultTemperatureC = requireTemperature(options.default_temperature_c ?? 21.5, "default_temperature_c");

    const now = this.now();
    const calibration = options.calibration ?? {
      instrument_id: instrumentId,
      status: "valid" as const,
      calibrated_at: new Date(now.getTime() - DAY_MS).toISOString(),
      valid_until: new Date(now.getTime() + 365 * DAY_MS).toISOString(),
      notes: "Deterministic simulated calibration; no physical instrument was calibrated.",
    };
    const calibrationErrors = validateCalibrationRecord(calibration);
    if (calibrationErrors.length > 0) throw new TypeError(`Invalid calibration record: ${calibrationErrors.join("; ")}`);
    if (calibration.instrument_id !== instrumentId) throw new TypeError("Calibration instrument_id does not match driver");
    this.calibrationRecord = structuredClone(calibration);

    this.capabilityRecord = {
      schema: "dirgha.lab-capability/1",
      instrument_id: instrumentId,
      kind: TEMPERATURE_LOGGER_KIND,
      firmware: "template-1",
      actions: [
        {
          name: READ_TEMPERATURE_ACTION,
          effect: "read",
          risk: "low",
          reversible: true,
          parameters: { sample_id: { type: "string" }, simulated_c: { min: TEMPERATURE_LOGGER_MIN_C, max: TEMPERATURE_LOGGER_MAX_C } },
        },
      ],
      // Capability limits are non-negative by contract; the lower bound lives
      // in the action parameter declaration above.
      limits: { max_temperature_c: TEMPERATURE_LOGGER_MAX_C, resolution_c: 0.01 },
      health: "healthy",
      provenance: "simulated",
    };
    const capabilityErrors = validateCapability(this.capabilityRecord);
    if (capabilityErrors.length > 0) throw new TypeError(`Invalid capability manifest: ${capabilityErrors.join("; ")}`);
  }

  private now(): Date {
    const now = this.clock();
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("clock must return a valid Date");
    return now;
  }

  async identify(): Promise<DriverIdentity> {
    const identity: DriverIdentity = {
      instrument_id: this.instrumentId,
      kind: TEMPERATURE_LOGGER_KIND,
      firmware: "template-1",
      model: "Deterministic offline temperature logger",
      serial: this.instrumentId,
    };
    const errors = validateDriverIdentity(identity);
    if (errors.length > 0) throw new TypeError(errors.join("; "));
    return identity;
  }

  async health(): Promise<DriverHealth> {
    const health: DriverHealth = {
      state: this.stopped ? "unavailable" : "healthy",
      checked_at: this.now().toISOString(),
      message: this.stopped ? "Driver is stopped." : "Simulated temperature logger ready; no hardware is connected.",
    };
    const errors = validateDriverHealth(health);
    if (errors.length > 0) throw new TypeError(errors.join("; "));
    return health;
  }

  capabilities(): LabCapability {
    return structuredClone(this.capabilityRecord);
  }

  async calibration(): Promise<CalibrationRecord> {
    return structuredClone(this.calibrationRecord);
  }

  async read(parameters: Readonly<Record<string, unknown>> = {}): Promise<DriverReadResult> {
    if (this.stopped) throw new Error("driver is stopped");
    const sampleId = isNonEmptyString(parameters.sample_id) ? parameters.sample_id : "template-sample";
    const observation = this.observation("read", sampleId, this.temperatureFor(parameters));
    return {
      observations: [observation],
      artifacts: [observation.raw_artifact],
      metadata: { operation: READ_TEMPERATURE_ACTION, instrument_id: this.instrumentId },
    };
  }

  async execute(action: CompiledAction): Promise<DriverExecuteResult> {
    if (this.stopped) return failure("DRIVER_STOPPED", "Driver is stopped.");
    if (!isRecord(action) || !isNonEmptyString(action.id)) {
      return failure("INVALID_ACTION", "Action id must be a non-empty string.");
    }
    if (action.instrument_id !== this.instrumentId) {
      return failure("INSTRUMENT_MISMATCH", "Action instrument_id does not match this driver.");
    }
    const declared = this.capabilityRecord.actions.find((entry) => entry.name === action.capability);
    if (declared === undefined) {
      return failure("UNSUPPORTED_CAPABILITY", `Unsupported capability: ${String(action.capability)}.`);
    }
    if (action.effect !== declared.effect || action.risk !== declared.risk || action.reversible !== declared.reversible) {
      return failure(
        "CAPABILITY_METADATA_MISMATCH",
        `${declared.name} must be ${declared.effect}, ${declared.risk} risk, and ${declared.reversible ? "reversible" : "irreversible"}.`,
      );
    }
    if (!isRecord(action.parameters)) {
      return failure("INVALID_PARAMETERS", "Action parameters must be an object.");
    }
    const sampleId = action.parameters.sample_id;
    if (!isNonEmptyString(sampleId)) {
      return failure("SAMPLE_ID_REQUIRED", "sample_id must be a non-empty string.");
    }

    let value: number;
    try {
      value = this.temperatureFor(action.parameters);
    } catch (error) {
      return failure("INVALID_PARAMETERS", error instanceof Error ? error.message : String(error));
    }
    const observation = this.observation(action.id, sampleId, value);
    return { status: "succeeded", observations: [observation], artifacts: [observation.raw_artifact] };
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  private temperatureFor(parameters: Readonly<Record<string, unknown>>): number {
    if (parameters.simulated_c === undefined) return this.defaultTemperatureC;
    return requireTemperature(parameters.simulated_c, "simulated_c");
  }

  private observation(sourceId: string, sampleId: string, value: number): LabObservation {
    const observation: LabObservation = {
      schema: "dirgha.lab.observation/1",
      observation_id: `${sourceId}:${sampleId}:1`,
      experiment_id: "template-experiment",
      sample_id: sampleId,
      instrument_id: this.instrumentId,
      occurred_at: this.now().toISOString(),
      unit: "C",
      value,
      raw_artifact: rawArtifact({ instrument_id: this.instrumentId, sample_id: sampleId, source_id: sourceId, unit: "C", value }),
      qc: "pass",
      provenance: "simulated",
      metadata: { source: "lab-driver-template" },
    };
    const errors = validateObservation(observation);
    if (errors.length > 0) throw new TypeError(`Invalid temperature observation: ${errors.join("; ")}`);
    return observation;
  }
}
