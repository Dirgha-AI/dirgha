/**
 * Retry policy: how an HTTP status is classified and how long to wait.
 */

export type SendOutcome = "acked" | "conflict" | "retry" | "failed";

/**
 * - 2xx          accepted
 * - 409          conflict: the server has a different version, user decides
 * - 408/425/429  transient (timeout, too early, rate limit)
 * - 5xx          transient (server/network-ish)
 * - other 4xx    permanent: retrying the same request cannot succeed
 * - anything else (1xx/3xx) is treated as permanent so a broken transport or
 *   redirect surfaces instead of looping
 */
export function classifyStatus(status: number): SendOutcome {
  if (status >= 200 && status < 300) return "acked";
  if (status === 409) return "conflict";
  if (status === 408 || status === 425 || status === 429) return "retry";
  if (status >= 500 && status < 600) return "retry";
  return "failed";
}

export interface BackoffOptions {
  baseMs: number;
  factor: number;
  maxMs: number;
  /** Maps the raw delay to the final one; default identity (deterministic). */
  jitter: (delayMs: number, attempts: number) => number;
}

export const DEFAULT_BACKOFF: BackoffOptions = {
  baseMs: 1_000,
  factor: 2,
  maxMs: 60_000,
  jitter: (delayMs) => delayMs,
};

/** `base * factor^(attempts-1)`, capped, never negative. */
export function backoffDelay(attempts: number, options: BackoffOptions = DEFAULT_BACKOFF): number {
  const exponent = Math.max(0, attempts - 1);
  const raw = Math.min(options.maxMs, options.baseMs * Math.pow(options.factor, exponent));
  const jittered = options.jitter(raw, attempts);
  return Math.max(0, Math.min(options.maxMs, Math.round(jittered)));
}
