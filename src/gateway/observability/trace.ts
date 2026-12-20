/**
 * Request/trace id helpers for the local gateway.
 *
 * Request ids are 32 lowercase hex characters from a CSPRNG. They carry no
 * timestamp, tenant, or secret material, so they are safe to log, to echo in
 * the `X-Request-Id` response header, and to store in the usage ledger. They
 * let a single request be correlated across the gateway logs, the usage
 * ledger, and provider errors without exposing the prompt or credentials.
 */

import { randomBytes } from "node:crypto";

/** Namespaced request-id headers, first match wins. */
const REQUEST_ID_HEADERS = ["x-request-id", "x-trace-id"] as const;

/** Generates a fresh request id from a CSPRNG. */
export function newRequestId(): string {
  return randomBytes(16).toString("hex");
}

function firstHeader(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

/**
 * Extracts a caller-supplied request id if it is well-formed (1..128 hex
 * characters); otherwise returns undefined so the caller generates a fresh id.
 * Hostile or over-long ids are never echoed verbatim.
 */
export function readRequestId(headers: {
  [name: string]: string | string[] | undefined;
}): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const raw = firstHeader(headers[name]).trim();
    if (/^[a-f0-9]{1,128}$/i.test(raw)) return raw.toLowerCase();
  }
  return undefined;
}

/**
 * Returns a request id for a request: honour a well-formed caller id, else
 * mint a new one. Used once per request by the server listener.
 */
export function resolveRequestId(headers: {
  [name: string]: string | string[] | undefined;
}): string {
  return readRequestId(headers) ?? newRequestId();
}