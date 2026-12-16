/** Errors raised by the offline fleet operations package. */

export type FleetErrorCode =
  | "INVALID_INPUT"
  | "INVALID_MEMBER"
  | "INVALID_REGISTRY"
  | "DUPLICATE_MEMBER"
  | "DUPLICATE_WORKCELL"
  | "MEMBER_NOT_FOUND"
  | "INVALID_RELEASE"
  | "INVALID_SEMVER"
  | "ROLLBACK_REFUSED";

export class FleetError extends Error {
  readonly code: FleetErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: FleetErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = "FleetError";
    this.code = code;
    this.details = { ...details };
  }
}
