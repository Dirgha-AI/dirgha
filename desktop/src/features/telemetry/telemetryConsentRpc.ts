/**
 * Telemetry consent through the app-server RPCs (`telemetry/consent/get|set`),
 * with a fail-closed parser for the versioned record the server returns.
 *
 * The backend stores the same versioned machine-local record the desktop
 * previously kept in localStorage. Absent, malformed, wrong-version or
 * mistyped values parse as `null` (no answer, telemetry off); a valid record
 * for an older payload version is preserved so the UI can re-ask instead of
 * silently reusing yesterday's consent.
 */

import type { ClientRuntime } from "../../rpc/contracts";
import {
  TELEMETRY_RECORD_VERSION,
  type TelemetryConsentRecord,
} from "./telemetryConsent";

/** Injectable consent transport used by the telemetry client. */
export interface TelemetryConsentClient {
  read(): Promise<TelemetryConsentRecord | null>;
  write(
    optedIn: boolean,
    payloadVersion: string,
  ): Promise<TelemetryConsentRecord>;
}

function validTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    Number.isFinite(Date.parse(value))
  );
}

/**
 * Parse a `telemetry/consent/get|set` result. Anything that is not a complete,
 * self-consistent record of this record version reads as `null`.
 */
export function parseTelemetryConsentResult(
  raw: unknown,
): TelemetryConsentRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== TELEMETRY_RECORD_VERSION) return null;
  if (typeof record.enabled !== "boolean") return null;
  if (
    typeof record.payloadVersion !== "string" ||
    !record.payloadVersion.trim() ||
    record.payloadVersion.length > 128
  ) {
    return null;
  }
  // The server reports `timestamp: null` for an absent or corrupt record.
  if (record.timestamp === null || record.timestamp === undefined) return null;
  if (!validTimestamp(record.timestamp)) return null;
  return {
    recordVersion: TELEMETRY_RECORD_VERSION,
    payloadVersion: record.payloadVersion,
    optedIn: record.enabled,
    decidedAt: record.timestamp,
  };
}

export function createRuntimeTelemetryConsentClient(
  runtime: Pick<ClientRuntime, "request">,
): TelemetryConsentClient {
  return {
    async read() {
      const raw = await runtime.request("telemetry/consent/get", {});
      return parseTelemetryConsentResult(raw);
    },
    async write(optedIn, payloadVersion) {
      const raw = await runtime.request("telemetry/consent/set", {
        enabled: optedIn,
        payloadVersion,
      });
      const parsed = parseTelemetryConsentResult(raw);
      if (!parsed) {
        throw new Error(
          "The app server returned an unexpected telemetry consent record.",
        );
      }
      return parsed;
    },
  };
}
