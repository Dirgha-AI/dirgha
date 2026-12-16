/** Deterministic, offline simulated lab drivers. No hardware or network access. */

import { createHash } from "node:crypto";
import {
  validateCalibrationRecord,
  validateDriverHealth,
  validateDriverIdentity,
  validateObservation,
  type CalibrationRecord,
  type CompiledAction,
  type DriverExecuteResult,
  type DriverHealth,
  type DriverIdentity,
  type DriverReadResult,
  type LabCapability,
  type LabDriver,
  type LabObservation,
  type LabRawArtifact,
} from "../../lab-contracts/src/index.js";

export const SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID = "simulated-liquid-handler";
export const SIMULATED_PLATE_READER_INSTRUMENT_ID = "simulated-plate-reader";
export const LIQUID_HANDLER_MIN_VOLUME_UL = 0.1;
export const LIQUID_HANDLER_MAX_VOLUME_UL = 1000;
export const PLATE_READER_MAX_REPLICATES = 1000;

export type SimulatedClock = () => Date;

export interface SimulatedDriverOptions {
  readonly instrument_id?: string;
  readonly calibration?: CalibrationRecord;
  readonly clock?: SimulatedClock;
}

export interface SimulatedPlateReaderOptions extends SimulatedDriverOptions {
  readonly sample_tm?: Readonly<Record<string, number>>;
  readonly experiment_id?: string;
}

interface SimulatedDriverState {
  readonly instrumentId: string;
  readonly calibrationRecord: CalibrationRecord;
  readonly clock: SimulatedClock;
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

function validateInstrumentId(value: unknown): string {
  if (!isNonEmptyString(value)) throw new TypeError("instrument_id must be a non-empty string");
  return value;
}

function initializeDriver(options: SimulatedDriverOptions, defaultInstrumentId: string): SimulatedDriverState {
  const instrumentId = validateInstrumentId(options.instrument_id ?? defaultInstrumentId);
  const clock = options.clock ?? (() => new Date());
  const now = clock();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("clock must return a valid Date");

  const calibration = options.calibration ?? {
    instrument_id: instrumentId,
    status: "valid" as const,
    calibrated_at: new Date(now.getTime() - 86_400_000).toISOString(),
    valid_until: new Date(now.getTime() + 365 * 86_400_000).toISOString(),
    notes: "Deterministic simulated calibration; no physical instrument was calibrated.",
  };
  const errors = validateCalibrationRecord(calibration);
  if (errors.length > 0) throw new TypeError(`Invalid calibration record: ${errors.join("; ")}`);
  if (calibration.instrument_id !== instrumentId) throw new TypeError("Calibration instrument_id does not match driver");
  if (calibration.valid_until === undefined) throw new TypeError("Simulated calibration requires valid_until");
  if (calibration.status !== "valid") throw new TypeError("Simulated calibration status must be valid");

  return { instrumentId, calibrationRecord: structuredClone(calibration), clock };
}

function nowIso(state: SimulatedDriverState): string {
  const now = state.clock();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("clock must return a valid Date");
  return now.toISOString();
}

function identity(state: SimulatedDriverState, kind: string): DriverIdentity {
  const result: DriverIdentity = {
    instrument_id: state.instrumentId,
    kind,
    model: "Deterministic offline simulator",
    firmware: "simulated-1",
    serial: state.instrumentId,
  };
  const errors = validateDriverIdentity(result);
  if (errors.length > 0) throw new TypeError(errors.join("; "));
  return result;
}

function health(state: SimulatedDriverState): DriverHealth {
  const result: DriverHealth = {
    state: "healthy",
    checked_at: nowIso(state),
    message: "Simulated driver ready; no hardware is connected.",
  };
  const errors = validateDriverHealth(result);
  if (errors.length > 0) throw new TypeError(errors.join("; "));
  return result;
}

function validateActionMetadata(
  action: CompiledAction,
  state: SimulatedDriverState,
  capability: LabCapability,
): DriverExecuteResult | undefined {
  if (!isRecord(action) || !isNonEmptyString(action.id)) {
    return failure("INVALID_ACTION", "Action id must be a non-empty string.");
  }
  if (action.instrument_id !== state.instrumentId) {
    return failure("INSTRUMENT_MISMATCH", "Action instrument_id does not match configured driver.");
  }
  const declared = capability.actions.find((entry) => entry.name === action.capability);
  if (declared === undefined) {
    return failure("UNSUPPORTED_CAPABILITY", `Unsupported capability: ${String(action.capability)}.`);
  }
  if (action.effect !== declared.effect || action.risk !== declared.risk || action.reversible !== declared.reversible) {
    return failure("CAPABILITY_METADATA_MISMATCH", `${declared.name} must be ${declared.effect}, ${declared.risk} risk, and ${declared.reversible ? "reversible" : "irreversible"}.`);
  }
  if (!isRecord(action.parameters)) {
    return failure("INVALID_PARAMETERS", "Action parameters must be an object.");
  }
  return undefined;
}

function sampleId(parameters: Readonly<Record<string, unknown>>): string | undefined {
  return isNonEmptyString(parameters.sample_id) ? parameters.sample_id : undefined;
}

function liquidHandlerCapability(instrumentId: string): LabCapability {
  return {
    schema: "dirgha.lab-capability/1",
    instrument_id: instrumentId,
    kind: "simulated-liquid-handler",
    firmware: "simulated-1",
    actions: [
      { name: "dispense", effect: "physical", risk: "moderate", reversible: false },
      { name: "transfer", effect: "physical", risk: "moderate", reversible: false },
      { name: "wash", effect: "physical", risk: "moderate", reversible: false },
    ],
    limits: {
      min_volume_ul: LIQUID_HANDLER_MIN_VOLUME_UL,
      max_volume_ul: LIQUID_HANDLER_MAX_VOLUME_UL,
    },
    health: "healthy",
    provenance: "simulated",
  };
}

export class SimulatedLiquidHandler implements LabDriver {
  readonly name = "simulated-liquid-handler";
  readonly mode = "supervised" as const;
  readonly instrumentId: string;
  private readonly state: SimulatedDriverState;
  private readonly capabilityRecord: LabCapability;
  private readonly acceptedCommands: CompiledAction[] = [];
  private active?: CompiledAction;

  constructor(options: SimulatedDriverOptions = {}) {
    this.state = initializeDriver(options, SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID);
    this.instrumentId = this.state.instrumentId;
    this.capabilityRecord = liquidHandlerCapability(this.instrumentId);
  }

  get commands(): readonly CompiledAction[] {
    return structuredClone(this.acceptedCommands);
  }

  get activeCommand(): CompiledAction | undefined {
    return this.active === undefined ? undefined : structuredClone(this.active);
  }

  async identify(): Promise<DriverIdentity> {
    return identity(this.state, "simulated-liquid-handler");
  }

  async health(): Promise<DriverHealth> {
    return health(this.state);
  }

  capabilities(): LabCapability {
    return structuredClone(this.capabilityRecord);
  }

  async calibration(): Promise<CalibrationRecord> {
    return structuredClone(this.state.calibrationRecord);
  }

  async read(): Promise<DriverReadResult> {
    return { observations: [], artifacts: [], metadata: { operation: "simulated_liquid_handler_status" } };
  }

  async execute(action: CompiledAction): Promise<DriverExecuteResult> {
    const metadataError = validateActionMetadata(action, this.state, this.capabilityRecord);
    if (metadataError !== undefined) return metadataError;

    const id = sampleId(action.parameters);
    if (id === undefined) return failure("SAMPLE_ID_REQUIRED", "sample_id must be a non-empty string.");
    const volume = action.parameters.volume_ul;
    if (typeof volume !== "number" || !Number.isFinite(volume)) {
      return failure("VOLUME_UL_INVALID", "volume_ul must be a finite number.");
    }
    if (volume < LIQUID_HANDLER_MIN_VOLUME_UL || volume > LIQUID_HANDLER_MAX_VOLUME_UL) {
      return failure("VOLUME_UL_OUT_OF_RANGE", `volume_ul must be between ${LIQUID_HANDLER_MIN_VOLUME_UL} and ${LIQUID_HANDLER_MAX_VOLUME_UL}.`);
    }

    const artifact = rawArtifact({
      action_id: action.id,
      capability: action.capability,
      instrument_id: action.instrument_id,
      sample_id: id,
      volume_ul: volume,
    });
    const command = structuredClone(action);
    this.acceptedCommands.push(command);
    this.active = command;
    return { status: "succeeded", observations: [], artifacts: [artifact] };
  }

  async stop(): Promise<void> {
    this.active = undefined;
  }
}

function plateReaderCapability(instrumentId: string): LabCapability {
  return {
    schema: "dirgha.lab-capability/1",
    instrument_id: instrumentId,
    kind: "simulated-plate-reader",
    firmware: "simulated-1",
    actions: [{ name: "measure", effect: "read", risk: "low", reversible: true }],
    limits: { max_replicates: PLATE_READER_MAX_REPLICATES },
    health: "healthy",
    provenance: "simulated",
  };
}

export class SimulatedPlateReader implements LabDriver {
  readonly name = "simulated-plate-reader";
  readonly mode = "supervised" as const;
  readonly instrumentId: string;
  readonly experimentId: string;
  private readonly state: SimulatedDriverState;
  private readonly capabilityRecord: LabCapability;
  private readonly sampleTm: Readonly<Record<string, number>>;

  constructor(options: SimulatedPlateReaderOptions = {}) {
    this.state = initializeDriver(options, SIMULATED_PLATE_READER_INSTRUMENT_ID);
    this.instrumentId = this.state.instrumentId;
    this.experimentId = options.experiment_id ?? "simulated-experiment";
    if (!isNonEmptyString(this.experimentId)) throw new TypeError("experiment_id must be a non-empty string");
    this.capabilityRecord = plateReaderCapability(this.instrumentId);
    const sampleTm = options.sample_tm ?? {};
    if (!isRecord(sampleTm)) throw new TypeError("sample_tm must be an object of finite temperatures");
    for (const [id, value] of Object.entries(sampleTm)) {
      if (!isNonEmptyString(id) || typeof value !== "number" || !Number.isFinite(value)) {
        throw new TypeError("sample_tm must map non-empty sample IDs to finite temperatures");
      }
    }
    this.sampleTm = { ...sampleTm };
  }

  async identify(): Promise<DriverIdentity> {
    return identity(this.state, "simulated-plate-reader");
  }

  async health(): Promise<DriverHealth> {
    return health(this.state);
  }

  capabilities(): LabCapability {
    return structuredClone(this.capabilityRecord);
  }

  async calibration(): Promise<CalibrationRecord> {
    return structuredClone(this.state.calibrationRecord);
  }

  async read(parameters: Readonly<Record<string, unknown>> = {}): Promise<DriverReadResult> {
    const result = await this.execute({
      id: "simulated-read",
      capability: "measure",
      instrument_id: this.instrumentId,
      parameters,
      effect: "read",
      risk: "low",
      reversible: true,
      preconditions: [],
    });
    if (result.status !== "succeeded") throw new Error(`${result.error?.code ?? "READ_FAILED"}: ${result.error?.message ?? "Simulated read failed."}`);
    return { observations: result.observations, artifacts: result.artifacts };
  }

  async execute(action: CompiledAction): Promise<DriverExecuteResult> {
    const metadataError = validateActionMetadata(action, this.state, this.capabilityRecord);
    if (metadataError !== undefined) return metadataError;

    const id = sampleId(action.parameters);
    if (id === undefined) return failure("SAMPLE_ID_REQUIRED", "sample_id must be a non-empty string.");
    const experimentId = action.parameters.experiment_id ?? this.experimentId;
    if (!isNonEmptyString(experimentId)) return failure("EXPERIMENT_ID_INVALID", "experiment_id must be a non-empty string.");

    const replicate = action.parameters.replicate ?? 1;
    if (typeof replicate !== "number" || !Number.isInteger(replicate) || replicate < 1 || replicate > PLATE_READER_MAX_REPLICATES) {
      return failure("REPLICATE_INVALID", `replicate must be an integer between 1 and ${PLATE_READER_MAX_REPLICATES}.`);
    }

    const configuredValue = Object.prototype.hasOwnProperty.call(this.sampleTm, id) ? this.sampleTm[id] : undefined;
    const suppliedValue = action.parameters.tm_c;
    if (suppliedValue !== undefined && (typeof suppliedValue !== "number" || !Number.isFinite(suppliedValue))) {
      return failure("TM_C_INVALID", "tm_c must be a finite number.");
    }
    if (configuredValue === undefined && suppliedValue === undefined) {
      return failure("UNKNOWN_SAMPLE", `No configured temperature for sample ${id}; provide tm_c.`);
    }
    const value = configuredValue ?? suppliedValue;
    if (typeof value !== "number" || !Number.isFinite(value)) return failure("TM_C_INVALID", "tm_c must be a finite number.");

    const artifact = rawArtifact({ sample_id: id, value });
    const occurredAt = nowIso(this.state);
    const valueSource = configuredValue === undefined ? "tm_c" : "sample_tm";
    const observations: LabObservation[] = [];
    for (let index = 0; index < replicate; index += 1) {
      const observation: LabObservation = {
        schema: "dirgha.lab.observation/1",
        observation_id: `${action.id}:${index + 1}`,
        experiment_id: experimentId,
        sample_id: id,
        instrument_id: this.instrumentId,
        occurred_at: occurredAt,
        unit: "C",
        value,
        raw_artifact: artifact,
        qc: "pass",
        provenance: "simulated",
        metadata: { replicate: index + 1, value_source: valueSource },
      };
      const errors = validateObservation(observation);
      if (errors.length > 0) throw new TypeError(`Invalid simulated observation: ${errors.join("; ")}`);
      observations.push(observation);
    }
    return { status: "succeeded", observations, artifacts: [artifact] };
  }

  async stop(): Promise<void> {
    // Reads are synchronous and leave no active command to clear.
  }
}
