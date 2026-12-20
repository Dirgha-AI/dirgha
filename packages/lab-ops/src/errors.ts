/** Errors raised by the offline lab operations stores. */

export type LabOpsErrorCode =
  | "INVALID_INPUT"
  | "CALIBRATION_NOT_FOUND"
  | "CALIBRATION_INVALID"
  | "CALIBRATION_EXPIRED"
  | "RESERVATION_NOT_FOUND"
  | "RESERVATION_CONFLICT"
  | "RESERVATION_INVALID"
  | "RESERVATION_NOT_ACTIVE"
  | "ITEM_NOT_FOUND"
  | "ITEM_ALREADY_EXISTS"
  | "DUPLICATE_SAMPLE"
  | "INSUFFICIENT_STOCK"
  | "INVENTORY_RESERVATION_NOT_FOUND"
  | "INVENTORY_RESERVATION_RELEASED"
  | "UNKNOWN_INSTRUMENT"
  | "DRIVER_ALREADY_REGISTERED"
  | "DRIVER_UNAVAILABLE"
  | "INSTRUMENT_UNHEALTHY"
  | "INSTRUMENT_UNCALIBRATED"
  | "TENANT_NOT_FOUND"
  | "TENANT_ALREADY_EXISTS"
  | "SITE_NOT_FOUND"
  | "SITE_ALREADY_EXISTS"
  | "TENANT_ACCESS_DENIED"
  | "INSTRUMENT_ALREADY_ASSIGNED"
  | "ENTITLEMENT_DENIED"
  | "AUDIT_EXPORT_INVALID"
  | "AUDIT_SIGNING_KEY_REQUIRED"
  | "JOB_NOT_FOUND"
  | "JOB_ALREADY_EXISTS"
  | "JOB_ALREADY_CLAIMED"
  | "JOB_NOT_QUEUED"
  | "JOB_NOT_OWNED";

export class LabOpsError extends Error {
  readonly code: LabOpsErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: LabOpsErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = "LabOpsError";
    this.code = code;
    this.details = { ...details };
  }
}
