/**
 * One error vocabulary for the desktop SSO flow.
 *
 * Every failure the flow can produce maps to exactly one code, so the sign-in
 * panel renders a specific sentence instead of "something went wrong" and
 * tests assert the code rather than a message. `detail` is a short, safe
 * label — never a token, authorization code, verifier or raw response body.
 */

export type SsoErrorCode =
  | "invalid_state"
  | "state_mismatch"
  | "nonce_mismatch"
  | "expired_code"
  | "access_denied"
  | "idp_error"
  | "issuer_mismatch"
  | "audience_mismatch"
  | "token_expired"
  | "signature_invalid"
  | "malformed_response"
  | "insecure_endpoint"
  | "network"
  | "loopback_unavailable"
  | "platform_unavailable"
  | "loopback_timeout"
  | "cancelled"
  | "storage_unavailable"
  | "not_signed_in"
  | "session_expired"
  | "unsupported";

export class SsoError extends Error {
  readonly code: SsoErrorCode;
  /** Short label for diagnostics. Must never carry secrets. */
  readonly detail?: string;

  constructor(code: SsoErrorCode, detail?: string, cause?: unknown) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "SsoError";
    this.code = code;
    this.detail = detail;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export function isSsoError(value: unknown): value is SsoError {
  return value instanceof SsoError;
}

/**
 * Normalize anything thrown inside the flow. Unknown failures fail closed
 * under `fallback` (never under a success-shaped value), and the cause is
 * kept on the error only — it is never rendered or logged by this module.
 */
export function asSsoError(
  value: unknown,
  fallback: SsoErrorCode = "unsupported",
): SsoError {
  if (value instanceof SsoError) return value;
  if (value instanceof Error) return new SsoError(fallback, undefined, value);
  return new SsoError(fallback, undefined, value);
}

/** Keep provider-supplied labels printable and bounded before they reach the UI. */
export function safeLabel(value: unknown, limit = 40): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[^A-Za-z0-9_.:@-]+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}
