/** JSON API errors. Every route failure the client can act on is an ApiError. */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  /**
   * Response headers the client can act on without parsing the body — today
   * only `Retry-After` on a quota refusal. Never used for CORS or security
   * headers, which `app.ts` sets on every response.
   */
  readonly headers?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }

  toJSON(): { error: { code: string; message: string; details?: unknown } } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export function badRequest(message: string, details?: unknown): ApiError {
  return new ApiError(400, "invalid_request", message, details);
}

export function unauthorized(message = "Authentication required"): ApiError {
  return new ApiError(401, "unauthenticated", message);
}

export function forbidden(message = "Insufficient role for this action"): ApiError {
  return new ApiError(403, "forbidden", message);
}

export function notFound(message = "Not found"): ApiError {
  return new ApiError(404, "not_found", message);
}

export function conflict(message: string): ApiError {
  return new ApiError(409, "conflict", message);
}

export function gone(message: string, details?: unknown): ApiError {
  return new ApiError(410, "gone", message, details);
}

export function tooManyRequests(message = "Too many attempts", details?: unknown): ApiError {
  return new ApiError(429, "rate_limited", message, details);
}

export function notImplemented(message: string): ApiError {
  return new ApiError(501, "not_implemented", message);
}
