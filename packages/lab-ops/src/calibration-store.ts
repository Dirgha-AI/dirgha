/** In-memory, fail-closed calibration records. */

import {
  validateCalibrationRecord,
  type CalibrationRecord,
} from "../../lab-contracts/src/index.js";
import { LabOpsError } from "./errors.js";
import { nowMs, requireNonEmptyString, snapshot, timestampMs } from "./internal.js";

export type CalibrationInput = CalibrationRecord;

export class CalibrationStore {
  private readonly records = new Map<string, CalibrationRecord>();

  /** Register a new instrument calibration. Re-registration is refused. */
  register(input: CalibrationInput): CalibrationRecord {
    return this.write(input, false);
  }

  /** Replace an existing calibration after validating the complete record. */
  update(input: CalibrationInput): CalibrationRecord {
    return this.write(input, true);
  }

  get(instrument_id: string): CalibrationRecord | undefined {
    requireNonEmptyString(instrument_id, "instrument_id");
    const record = this.records.get(instrument_id);
    return record === undefined ? undefined : snapshot(record);
  }

  /**
   * Return a usable calibration or throw. A record is usable only when it is
   * structurally valid, belongs to the requested instrument, has status valid,
   * and expires strictly after `now`.
   */
  requireValid(instrument_id: string, now: string | number | Date = Date.now()): CalibrationRecord {
    requireNonEmptyString(instrument_id, "instrument_id");
    const current = nowMs(now);
    const record = this.records.get(instrument_id);
    if (record === undefined) {
      throw new LabOpsError("CALIBRATION_NOT_FOUND", `No calibration for ${instrument_id}`, { instrument_id });
    }
    const errors = validateCalibrationRecord(record);
    if (record.instrument_id !== instrument_id) errors.push("record instrument_id does not match");
    if (record.status !== "valid") errors.push(`calibration status is ${record.status}`);
    if (record.valid_until === undefined) errors.push("valid calibration requires valid_until");
    if (record.calibrated_at !== undefined && record.valid_until !== undefined && timestampMs(record.calibrated_at, "calibrated_at") > timestampMs(record.valid_until, "valid_until")) {
      errors.push("calibrated_at must not be after valid_until");
    }
    if (errors.length > 0) {
      throw new LabOpsError("CALIBRATION_INVALID", `Invalid calibration for ${instrument_id}: ${errors.join("; ")}`, { instrument_id, errors });
    }
    if (timestampMs(record.valid_until!, "valid_until") <= current) {
      throw new LabOpsError("CALIBRATION_EXPIRED", `Calibration for ${instrument_id} has expired`, {
        instrument_id,
        valid_until: record.valid_until,
      });
    }
    return snapshot(record);
  }

  /** Records explicitly marked expired, or valid records whose expiry passed. */
  listExpired(now: string | number | Date = Date.now()): CalibrationRecord[] {
    const current = nowMs(now);
    return this.sorted()
      .filter((record) => record.status === "expired" || (record.status === "valid" && record.valid_until !== undefined && timestampMs(record.valid_until, "valid_until") <= current))
      .map((record) => snapshot(record));
  }

  /** Records explicitly marked invalid, excluding records with other statuses. */
  listInvalid(): CalibrationRecord[] {
    return this.sorted().filter((record) => record.status === "invalid").map((record) => snapshot(record));
  }

  private write(input: CalibrationInput, mustExist: boolean): CalibrationRecord {
    if (typeof input !== "object" || input === null) {
      throw new LabOpsError("CALIBRATION_INVALID", "Calibration must be an object");
    }
    const errors = validateCalibrationRecord(input);
    if (input.calibrated_at !== undefined && input.valid_until !== undefined
      && !Number.isNaN(Date.parse(input.calibrated_at)) && !Number.isNaN(Date.parse(input.valid_until))
      && Date.parse(input.calibrated_at) > Date.parse(input.valid_until)) {
      errors.push("calibrated_at must not be after valid_until");
    }
    if (errors.length > 0) throw new LabOpsError("CALIBRATION_INVALID", errors.join("; "), { errors });
    if (this.records.has(input.instrument_id) !== mustExist) {
      throw new LabOpsError(
        mustExist ? "CALIBRATION_NOT_FOUND" : "ITEM_ALREADY_EXISTS",
        mustExist ? `No calibration for ${input.instrument_id}` : `Calibration already exists for ${input.instrument_id}`,
        { instrument_id: input.instrument_id },
      );
    }
    const record = snapshot(input);
    this.records.set(record.instrument_id, record);
    return snapshot(record);
  }

  private sorted(): CalibrationRecord[] {
    return [...this.records.values()].sort((left, right) => left.instrument_id < right.instrument_id ? -1 : left.instrument_id > right.instrument_id ? 1 : 0);
  }
}
