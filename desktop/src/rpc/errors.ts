/**
 * Shared transport error vocabulary for the desktop runtime adapters.
 *
 * Both hosts (native IPC and web) surface a `BridgeError` with a stable
 * `code`, a human `message` and a `retryable` flag. This module is the
 * single source of truth for that vocabulary so the two transports cannot
 * drift: the native bridge in `src-tauri/src/sidecar.rs` and the browser
 * adapter in `browserRuntime.ts` use the same codes for the same
 * conditions, and a lost side-effecting request always reports
 * `RESULT_UNKNOWN` with `retryable` false instead of implying it may be
 * blindly retried.
 *
 * `BridgeError.data`, when the service provides one, is its wire
 * `error.data` object (stable `code`, `retryable`, `correlationId`,
 * optional `details`) on both transports.
 */

import type { BridgeError, RpcMethod } from "./contracts";
import type { MethodResults } from "../generated/app-server";

/** Stable error codes shared by the native IPC and web HTTP adapters. */
export const TRANSPORT_ERROR_CODES = {
  /** The request was not sent: the host has no live connection. */
  NOT_CONNECTED: "NOT_CONNECTED",
  /** The connection dropped; the request may or may not have been applied. */
  CONNECTION_LOST: "CONNECTION_LOST",
  /** The service did not answer in time; the task may still be running. */
  RESPONSE_TIMEOUT: "RESPONSE_TIMEOUT",
  /** A side-effecting request may have been applied; inspect state first. */
  RESULT_UNKNOWN: "RESULT_UNKNOWN",
  /** The request exceeds the service message limit. */
  REQUEST_TOO_LARGE: "REQUEST_TOO_LARGE",
  /** The app server returned an error without a stable code. */
  RPC_ERROR: "RPC_ERROR",
  /** The capability is genuinely unavailable on this host. */
  UNSUPPORTED_CAPABILITY: "UNSUPPORTED_CAPABILITY",
  AUTH_REQUIRED: "AUTH_REQUIRED",
  HTTP_ERROR: "HTTP_ERROR",
  DISCONNECTED: "DISCONNECTED",
  CLIENT_BUSY: "CLIENT_BUSY",
  WEB_BUILD_MISMATCH: "WEB_BUILD_MISMATCH",
  NO_THREAD: "NO_THREAD",
  UPLOAD_TOO_LARGE: "UPLOAD_TOO_LARGE",
} as const;

export type TransportErrorCode =
  (typeof TRANSPORT_ERROR_CODES)[keyof typeof TRANSPORT_ERROR_CODES];

/** Error type raised by both adapters; carries the shared vocabulary. */
export class TransportError extends Error implements BridgeError {
  readonly code: string;
  readonly retryable: boolean;
  readonly data?: unknown;

  constructor(
    code: string,
    message: string,
    retryable = false,
    data?: unknown,
  ) {
    super(message);
    this.name = "TransportError";
    this.code = code;
    this.retryable = retryable;
    this.data = data;
  }
}

/** Coerce an unknown rejection from any transport into a TransportError. */
export function normalizeTransportError(error: unknown): TransportError {
  if (error instanceof TransportError) return error;
  if (typeof error === "object" && error !== null) {
    const candidate = error as Partial<BridgeError>;
    if (typeof candidate.message === "string") {
      return new TransportError(
        typeof candidate.code === "string"
          ? candidate.code
          : TRANSPORT_ERROR_CODES.RPC_ERROR,
        candidate.message,
        candidate.retryable === true,
        candidate.data,
      );
    }
  }
  return new TransportError(
    TRANSPORT_ERROR_CODES.RPC_ERROR,
    error instanceof Error ? error.message : String(error),
    false,
  );
}

/** The request was not sent because the host is not connected. */
export function notConnectedError(
  message = "Not connected; the request was not sent",
): TransportError {
  return new TransportError(
    TRANSPORT_ERROR_CODES.NOT_CONNECTED,
    message,
    true,
  );
}

/**
 * A side-effecting request was sent but its result is unknown: it may have
 * been applied. Never auto-retry; the caller must inspect state first.
 */
export function resultUnknownError(method: string): TransportError {
  return new TransportError(
    TRANSPORT_ERROR_CODES.RESULT_UNKNOWN,
    `${method} may have been applied. Reconnect and inspect its state before trying again.`,
    false,
    { method },
  );
}

/** The request exceeds the service message limit. */
export function requestTooLargeError(): TransportError {
  return new TransportError(
    TRANSPORT_ERROR_CODES.REQUEST_TOO_LARGE,
    "Request exceeds the service message limit",
  );
}

/**
 * The capability does not exist on this host, so it is reported as a
 * typed error instead of being faked or silently routed elsewhere.
 */
export function unsupportedCapabilityError(
  capability: string,
  host: string,
): TransportError {
  return new TransportError(
    TRANSPORT_ERROR_CODES.UNSUPPORTED_CAPABILITY,
    `${capability} is not available on the ${host} host`,
  );
}

/**
 * Whether the service's retry policy says this request may be sent again
 * after a lost response: a read method, or a keyed submission carrying
 * its idempotency key. Both transports use this rule so neither
 * auto-retries a side-effecting request; the native bridge carries the
 * mirror of this rule in `src-tauri/src/sidecar.rs`.
 */
export function isSafeRetryRequest(
  serverInfo: MethodResults["initialize"] | null | undefined,
  method: RpcMethod,
  params: unknown,
): boolean {
  const policy = serverInfo?.capabilities?.requestRetry;
  if (!policy) return false;
  if (policy.readMethods.includes(method)) return true;
  const key = policy.keyedMethods[method];
  if (!key) return false;
  const value = (params as Record<string, unknown> | null | undefined)?.[key];
  return typeof value === "string" && value.trim().length > 0;
}
