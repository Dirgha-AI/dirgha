/**
 * Stable client-side error type for the Dirgha SDK.
 *
 * The control plane answers every failure with a JSON body shaped
 * `{ error: { code, message, details? } }` and an `x-request-id` header
 * (see `packages/control-plane/src/http/errors.ts` and `src/app.ts`).
 * This module maps that wire shape — and transport failures — onto one
 * `DirghaApiError` with a numeric `status`, a stable string `code`, the
 * server's `message`/`details`, the request id for quoting in support
 * tickets, and `retryAfter` copied from `Retry-After` on 429s.
 */

export interface DirghaApiErrorShape {
  code: string;
  message: string;
  details?: unknown;
}

export class DirghaApiError extends Error {
  override readonly name = "DirghaApiError";
  /** HTTP status, or 0 when no response was received at all (transport). */
  readonly status: number;
  /** Machine-readable code from the server body, e.g. `unauthenticated`. */
  readonly code: string;
  /** Server-supplied `details` payload, when present. */
  readonly details: unknown;
  /** Value of the `x-request-id` response header, when present. */
  readonly requestId: string | null;
  /** Value of the `Retry-After` response header, when present (429s). */
  readonly retryAfter: string | null;

  constructor(
    status: number,
    code: string,
    message: string,
    options: { details?: unknown; requestId?: string | null; retryAfter?: string | null } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = options.details;
    this.requestId = options.requestId ?? null;
    this.retryAfter = options.retryAfter ?? null;
  }

  /** Serialise back to the control-plane wire shape. */
  toJSON(): { error: DirghaApiErrorShape } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export function isDirghaApiError(error: unknown): error is DirghaApiError {
  return error instanceof DirghaApiError;
}

/** 401 / `unauthenticated` — the caller has no (valid) credential. */
export function isAuthenticationError(error: unknown): boolean {
  return isDirghaApiError(error) && (error.status === 401 || error.code === "unauthenticated");
}

/** Server rate limit — honour `retryAfter` before retrying. */
export function isRateLimited(error: unknown): boolean {
  return isDirghaApiError(error) && (error.status === 429 || error.code === "rate_limited");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Map a failed response onto a `DirghaApiError`. `body` is whatever the JSON
 * parser produced (or the raw text for non-JSON answers); unknown shapes
 * never throw here — they degrade to `unknown_error` with the status quoted.
 */
export function toApiError(status: number, body: unknown, headers?: Headers): DirghaApiError {
  const requestId = headers?.get("x-request-id") ?? null;
  const retryAfter = headers?.get("retry-after") ?? null;

  const inner = isRecord(body) && isRecord(body.error) ? body.error : null;
  if (inner && typeof inner.code === "string" && typeof inner.message === "string") {
    return new DirghaApiError(status, inner.code, inner.message, {
      details: inner.details,
      requestId,
      retryAfter,
    });
  }
  const message =
    typeof body === "string" && body.trim().length > 0
      ? body.slice(0, 1000)
      : `Request failed with status ${status}`;
  return new DirghaApiError(status, "unknown_error", message, { requestId, retryAfter });
}

/** Transport failure: no HTTP response was received. */
export function networkError(cause: unknown): DirghaApiError {
  return new DirghaApiError(0, "network_error", cause instanceof Error ? cause.message : String(cause));
}
