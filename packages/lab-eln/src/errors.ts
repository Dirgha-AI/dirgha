/** Typed, fail-closed errors for ELN/LIMS records. */

export type ElnErrorCode =
  | "INVALID_INPUT"
  | "INVALID_JSON"
  | "INVALID_TIMESTAMP"
  | "INVALID_COMPONENTS"
  | "ROLE_DENIED"
  | "SEPARATION_OF_DUTIES"
  | "RECORD_NOT_FOUND"
  | "RECORD_EXISTS"
  | "INVALID_STATE"
  | "STALE_VERSION"
  | "DUPLICATE_SIGNATURE"
  | "SIGNATURE_REPLAY"
  | "SAMPLE_NOT_FOUND"
  | "SAMPLE_EXISTS"
  | "SAMPLE_CLOSED"
  | "INVALID_EXPORT";

export class ElnError extends Error {
  readonly code: ElnErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ElnErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = "ElnError";
    this.code = code;
    this.details = { ...details };
  }
}
