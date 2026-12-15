/** Registry and fail-closed readiness checks for LabDriver instances. */

import {
  validateCalibrationRecord,
  validateDriverHealth,
  validateDriverIdentity,
  type CalibrationRecord,
  type DriverHealth,
  type DriverIdentity,
  type LabDriver,
} from "../../lab-contracts/src/index.js";
import { LabOpsError } from "./errors.js";
import { nowMs, requireNonEmptyString, snapshot } from "./internal.js";

export interface WorkcellReady {
  readonly identity: DriverIdentity;
  readonly health: DriverHealth;
  readonly calibration: CalibrationRecord;
}

export class WorkcellRegistry {
  private readonly drivers = new Map<string, LabDriver>();
  private readonly identities = new Map<string, DriverIdentity>();

  /** Identify and register a driver. Duplicate instruments are refused. */
  async register(driver: LabDriver): Promise<DriverIdentity> {
    if (typeof driver !== "object" || driver === null) throw new LabOpsError("INVALID_INPUT", "Driver must be an object");
    const identity = await this.readDriver(driver, "identify");
    this.validateIdentity(identity);
    if (this.drivers.has(identity.instrument_id)) {
      throw new LabOpsError("DRIVER_ALREADY_REGISTERED", `Instrument ${identity.instrument_id} is already registered`, { instrument_id: identity.instrument_id });
    }
    this.drivers.set(identity.instrument_id, driver);
    this.identities.set(identity.instrument_id, snapshot(identity));
    return snapshot(identity);
  }

  getDriver(instrument_id: string): LabDriver {
    return this.requireDriver(instrument_id);
  }

  list(): DriverIdentity[] {
    // Registration validated identity; list returns the validated snapshot
    // rather than invoking hardware again.
    return [...this.drivers.keys()].sort().map((instrument_id) => snapshot(this.identities.get(instrument_id)!));
  }

  async identify(instrument_id: string): Promise<DriverIdentity> {
    const driver = this.requireDriver(instrument_id);
    const identity = await this.readDriver(driver, "identify");
    this.validateIdentity(identity, instrument_id);
    this.identities.set(instrument_id, snapshot(identity));
    return snapshot(identity);
  }

  async healthSnapshot(instrument_id: string): Promise<DriverHealth> {
    const driver = this.requireDriver(instrument_id);
    const health = await this.readDriver(driver, "health");
    const errors = validateDriverHealth(health);
    if (errors.length > 0) throw new LabOpsError("DRIVER_UNAVAILABLE", `Invalid health for ${instrument_id}: ${errors.join("; ")}`, { instrument_id, errors });
    return snapshot(health);
  }

  async calibrationSnapshot(instrument_id: string): Promise<CalibrationRecord> {
    const driver = this.requireDriver(instrument_id);
    const calibration = await this.readDriver(driver, "calibration");
    this.validateCalibration(calibration, instrument_id);
    return snapshot(calibration);
  }

  /** Allow only a healthy driver with a currently valid calibration. */
  async requireReady(instrument_id: string, now: string | number | Date = Date.now()): Promise<WorkcellReady> {
    requireNonEmptyString(instrument_id, "instrument_id");
    const current = nowMs(now);
    const driver = this.requireDriver(instrument_id);
    const identity = await this.readDriver(driver, "identify");
    this.validateIdentity(identity, instrument_id);
    const health = await this.readDriver(driver, "health");
    const healthErrors = validateDriverHealth(health);
    if (healthErrors.length > 0) throw new LabOpsError("DRIVER_UNAVAILABLE", `Invalid health for ${instrument_id}: ${healthErrors.join("; ")}`, { instrument_id, errors: healthErrors });
    if (health.state !== "healthy") {
      throw new LabOpsError("INSTRUMENT_UNHEALTHY", `Instrument ${instrument_id} is ${health.state}`, { instrument_id, state: health.state });
    }
    const calibration = await this.readDriver(driver, "calibration");
    const calibrationErrors = this.calibrationErrors(calibration, instrument_id, current);
    if (calibrationErrors.length > 0) {
      throw new LabOpsError("INSTRUMENT_UNCALIBRATED", `Instrument ${instrument_id} is not calibrated: ${calibrationErrors.join("; ")}`, { instrument_id, errors: calibrationErrors });
    }
    this.identities.set(instrument_id, snapshot(identity));
    return snapshot({ identity, health, calibration });
  }

  private requireDriver(instrument_id: string): LabDriver {
    requireNonEmptyString(instrument_id, "instrument_id");
    const driver = this.drivers.get(instrument_id);
    if (driver === undefined) throw new LabOpsError("UNKNOWN_INSTRUMENT", `Unknown instrument ${instrument_id}`, { instrument_id });
    return driver;
  }

  private validateIdentity(identity: DriverIdentity, expected?: string): void {
    const errors = validateDriverIdentity(identity);
    if (expected !== undefined && identity?.instrument_id !== expected) errors.push(`driver identity does not match ${expected}`);
    if (errors.length > 0) throw new LabOpsError("DRIVER_UNAVAILABLE", `Invalid driver identity: ${errors.join("; ")}`, { errors });
  }

  private validateCalibration(calibration: CalibrationRecord, instrument_id: string): void {
    const errors = this.calibrationErrors(calibration, instrument_id, undefined);
    if (errors.length > 0) throw new LabOpsError("INSTRUMENT_UNCALIBRATED", `Invalid calibration for ${instrument_id}: ${errors.join("; ")}`, { instrument_id, errors });
  }

  private calibrationErrors(calibration: CalibrationRecord, instrument_id: string, now: number | undefined): string[] {
    const errors = validateCalibrationRecord(calibration);
    if (calibration?.instrument_id !== instrument_id) errors.push("calibration instrument_id does not match");
    if (calibration?.status !== "valid") errors.push(`calibration status is ${calibration?.status}`);
    if (calibration?.valid_until === undefined) errors.push("valid calibration requires valid_until");
    if (calibration?.calibrated_at !== undefined && calibration?.valid_until !== undefined) {
      const calibratedAt = Date.parse(calibration.calibrated_at);
      const validUntil = Date.parse(calibration.valid_until);
      if (!Number.isNaN(calibratedAt) && !Number.isNaN(validUntil) && calibratedAt > validUntil) {
        errors.push("calibrated_at must not be after valid_until");
      }
    }
    if (now !== undefined && calibration?.valid_until !== undefined) {
      const validUntil = Date.parse(calibration.valid_until);
      if (!Number.isNaN(validUntil) && validUntil <= now) errors.push("calibration has expired");
    }
    return errors;
  }

  private async readDriver<K extends "identify" | "health" | "calibration">(
    driver: LabDriver,
    method: K,
  ): Promise<Awaited<ReturnType<LabDriver[K]>>> {
    try {
      return await driver[method]() as Awaited<ReturnType<LabDriver[K]>>;
    } catch (error) {
      throw new LabOpsError("DRIVER_UNAVAILABLE", `Driver ${method} failed: ${error instanceof Error ? error.message : String(error)}`, { method });
    }
  }
}
