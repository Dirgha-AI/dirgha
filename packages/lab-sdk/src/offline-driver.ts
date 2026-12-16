/** A fail-closed driver used only by the SDK's offline workflows. */

import { createHash } from "node:crypto";
import {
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
} from "../../lab-contracts/src/index.js";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function failure(code: string, message: string): DriverExecuteResult {
  return { status: "failed", observations: [], artifacts: [], error: { code, message } };
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export class OfflineDriver implements LabDriver {
  readonly name: string;
  readonly mode = "supervised" as const;
  readonly instrumentId: string;
  private readonly capabilityRecord: LabCapability;
  private readonly calibrationRecord: CalibrationRecord;
  private readonly now: () => Date;
  private readonly sampleTm: Readonly<Record<string, number>>;

  constructor(capability: LabCapability, options: { now?: () => Date; sample_tm?: Readonly<Record<string, number>> } = {}) {
    this.capabilityRecord = structuredClone(capability);
    this.instrumentId = capability.instrument_id;
    this.name = `dirgha-offline-${this.instrumentId}`;
    this.now = options.now ?? (() => new Date());
    const now = this.now();
    this.calibrationRecord = {
      instrument_id: this.instrumentId,
      status: "valid",
      calibrated_at: new Date(now.getTime() - 86_400_000).toISOString(),
      valid_until: new Date(now.getTime() + 365 * 86_400_000).toISOString(),
      notes: "SDK-generated simulated calibration; no physical instrument was calibrated.",
    };
    this.sampleTm = { ...(options.sample_tm ?? {}) };
  }

  async identify(): Promise<DriverIdentity> {
    return {
      instrument_id: this.instrumentId,
      kind: this.capabilityRecord.kind,
      ...(this.capabilityRecord.firmware === undefined ? {} : { firmware: this.capabilityRecord.firmware }),
      model: "Dirgha Lab deterministic offline driver",
      serial: this.instrumentId,
    };
  }

  async health(): Promise<DriverHealth> {
    return { state: "healthy", checked_at: this.now().toISOString(), message: "Offline simulated driver ready; no hardware is connected." };
  }

  capabilities(): LabCapability {
    return structuredClone(this.capabilityRecord);
  }

  async calibration(): Promise<CalibrationRecord> {
    return structuredClone(this.calibrationRecord);
  }

  async read(): Promise<DriverReadResult> {
    return { observations: [], artifacts: [], metadata: { operation: "offline_status" } };
  }

  async execute(action: CompiledAction): Promise<DriverExecuteResult> {
    if (action.instrument_id !== this.instrumentId) return failure("INSTRUMENT_MISMATCH", "Action instrument does not match this driver.");
    const capability = this.capabilityRecord.actions.find((entry) => entry.name === action.capability);
    if (capability === undefined) return failure("UNSUPPORTED_CAPABILITY", `Unsupported capability: ${action.capability}`);
    if (action.effect !== capability.effect || action.risk !== capability.risk || action.reversible !== capability.reversible) {
      return failure("CAPABILITY_METADATA_MISMATCH", "Action metadata does not match the declared capability.");
    }

    const sampleId = action.parameters.sample_id;
    if (!nonEmptyString(sampleId)) return failure("SAMPLE_ID_REQUIRED", "sample_id must be a non-empty string.");
    if (capability.effect === "physical") {
      const volume = action.parameters.volume_ul;
      const min = this.capabilityRecord.limits.min_volume_ul;
      const max = this.capabilityRecord.limits.max_volume_ul;
      if (!finiteNumber(volume)) return failure("VOLUME_UL_INVALID", "volume_ul must be a finite number.");
      if ((min !== undefined && volume < min) || (max !== undefined && volume > max)) {
        return failure("VOLUME_UL_OUT_OF_RANGE", `volume_ul must be within [${min ?? "-Infinity"}, ${max ?? "Infinity"}].`);
      }
    }

    const artifact = { sha256: digest({ action_id: action.id, capability: action.capability, instrument_id: action.instrument_id, parameters: action.parameters }), media_type: "application/json" };
    if (capability.effect !== "read" && capability.effect !== "simulate") {
      return { status: "succeeded", observations: [], artifacts: [artifact] };
    }

    const suppliedTm = action.parameters.tm_c;
    const configuredTm = Object.prototype.hasOwnProperty.call(this.sampleTm, sampleId) ? this.sampleTm[sampleId] : undefined;
    const value = configuredTm ?? suppliedTm;
    if (!finiteNumber(value)) return failure("TM_C_REQUIRED", "A finite tm_c or configured sample_tm is required for a measurement.");
    const replicate = action.parameters.replicate ?? 1;
    if (typeof replicate !== "number" || !Number.isInteger(replicate) || replicate < 1 || replicate > (this.capabilityRecord.limits.max_replicates ?? 1000)) {
      return failure("REPLICATE_INVALID", "replicate must be a positive integer within the instrument limit.");
    }
    const occurredAt = this.now().toISOString();
    const observations: LabObservation[] = [];
    for (let index = 0; index < replicate; index += 1) {
      const observation: LabObservation = {
        schema: "dirgha.lab.observation/1",
        observation_id: `${action.id}:${index + 1}`,
        experiment_id: nonEmptyString(action.parameters.experiment_id) ? action.parameters.experiment_id : "offline-experiment",
        sample_id: sampleId,
        instrument_id: action.instrument_id,
        occurred_at: occurredAt,
        unit: "C",
        value,
        raw_artifact: artifact,
        qc: "pass",
        provenance: "simulated",
        metadata: { replicate: index + 1, offline: true },
      };
      if (validateObservation(observation).length > 0) return failure("INVALID_OBSERVATION", "Generated observation failed contract validation.");
      observations.push(observation);
    }
    return { status: "succeeded", observations, artifacts: [artifact] };
  }

  async stop(): Promise<void> {
    // The offline driver has no active hardware operation.
  }
}
