/**
 * Pay rail clients — the injectable external boundary.
 *
 * Nothing here talks to a network, holds a key or settles real funds. The
 * fake records calls so tests can prove the boundary was (or was not)
 * crossed; the unavailable client exists so a misconfigured deployment fails
 * closed instead of silently "succeeding".
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type {
  PayRailAuthorizationRequest,
  PayRailClient,
  PayRailResult,
} from "./types.js";

export interface FakePayRailClientOptions {
  /** Deterministic rail reference for successful authorizations. */
  railRef?: string;
  /** Refuse instead of authorizing (drives the refusal path). */
  refuse?: { code?: string; message?: string };
  /** Throw instead of answering (drives the transport-failure path). */
  throwOnAuthorize?: Error | string;
}

export interface FakePayRailClient extends PayRailClient {
  readonly calls: readonly PayRailAuthorizationRequest[];
}

/**
 * In-memory rail for tests. Reports `live: false` and never leaves the
 * process: no keys, no HTTP, no settlement.
 */
export function createFakePayRailClient(
  options: FakePayRailClientOptions = {},
): FakePayRailClient {
  const calls: PayRailAuthorizationRequest[] = [];
  return {
    id: "fake-pay-rail",
    live: false,
    calls,
    async authorize(request) {
      calls.push({ ...request });
      if (options.throwOnAuthorize !== undefined) {
        throw typeof options.throwOnAuthorize === "string"
          ? new Error(options.throwOnAuthorize)
          : options.throwOnAuthorize;
      }
      if (options.refuse !== undefined) {
        return {
          ok: false,
          railRef: null,
          code: options.refuse.code ?? "rail_declined",
          message: options.refuse.message ?? "The rail declined the authorization",
          simulated: true,
        };
      }
      return {
        ok: true,
        railRef: options.railRef ?? `fake:${request.intentDigest.slice(7, 23)}`,
        code: "authorized",
        message: "Simulated authorization (no funds moved)",
        simulated: true,
      };
    },
  };
}

/**
 * A rail that is never reachable. Any spend through it fails closed with
 * `rail_unavailable`; used when the external module is not configured.
 */
export function createUnavailablePayRailClient(
  reason = "no pay rail configured",
): PayRailClient {
  return {
    id: "unavailable-pay-rail",
    live: false,
    async authorize(): Promise<PayRailResult> {
      throw new Error(reason);
    },
  };
}
