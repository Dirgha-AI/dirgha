/**
 * Telemetry consent: one versioned machine-local record, and the rules that
 * read it.
 *
 * Consent is opt-in and off by default: an absent record, an unreadable one
 * and a record written against a different payload version all mean "not
 * enabled". Nothing in this module can turn sending on — only the user's
 * explicit choice does — and every read is fail-closed, so a corrupt value
 * costs a re-ask rather than an accidental send.
 *
 * The record carries the payload version it was given for. `telemetryCatalog`
 * owns that version; bump it when the set of events or fields changes and
 * this module reports `needs-consent` again, because consent to yesterday's
 * fields is not consent to today's.
 */

import { TELEMETRY_PAYLOAD_VERSION } from "./telemetryCatalog";

export const TELEMETRY_CONSENT_KEY = "dirgha.desktop.telemetry.consent.v1";

/** Shape of the stored record, independent of the payload version inside it. */
export const TELEMETRY_RECORD_VERSION = 1;

export interface TelemetryConsentRecord {
  recordVersion: typeof TELEMETRY_RECORD_VERSION;
  /** The payload version the user's answer was given for. */
  payloadVersion: string;
  optedIn: boolean;
  /** ISO-8601 instant of the answer, shown so the user can date it. */
  decidedAt: string;
}

export type TelemetryConsentState =
  /** No answer yet, or an answer given for a payload that has since changed. */
  | { status: "needs-consent"; record: TelemetryConsentRecord | null }
  | { status: "opted-out"; record: TelemetryConsentRecord }
  | { status: "opted-in"; record: TelemetryConsentRecord };

export type ConsentStorage = Pick<Storage, "getItem" | "setItem">;

export function telemetryConsentKey(): string {
  return TELEMETRY_CONSENT_KEY;
}

/** Strict parse: anything that is not a complete record of this shape is null. */
export function parseTelemetryConsent(
  raw: string | null,
): TelemetryConsentRecord | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.recordVersion !== TELEMETRY_RECORD_VERSION) return null;
  if (typeof record.payloadVersion !== "string" || !record.payloadVersion) {
    return null;
  }
  if (typeof record.optedIn !== "boolean") return null;
  if (typeof record.decidedAt !== "string" || !record.decidedAt) return null;
  return {
    recordVersion: TELEMETRY_RECORD_VERSION,
    payloadVersion: record.payloadVersion,
    optedIn: record.optedIn,
    decidedAt: record.decidedAt,
  };
}

/** Read the stored record. Unreadable storage reads as "no answer". */
export function readTelemetryConsent(
  storage: ConsentStorage | null | undefined,
): TelemetryConsentRecord | null {
  try {
    return parseTelemetryConsent(storage?.getItem(TELEMETRY_CONSENT_KEY) ?? null);
  } catch {
    return null;
  }
}

/**
 * Resolve a record into the question this version asks. A record for an
 * older payload version is stale, so the status is `needs-consent` even
 * though the user answered once — and `telemetryEnabled` stays false
 * until they answer again.
 */
export function telemetryConsentState(
  record: TelemetryConsentRecord | null,
): TelemetryConsentState {
  if (!record) return { status: "needs-consent", record: null };
  if (record.payloadVersion !== TELEMETRY_PAYLOAD_VERSION) {
    return { status: "needs-consent", record };
  }
  return record.optedIn
    ? { status: "opted-in", record }
    : { status: "opted-out", record };
}

/** The single gate every send path reads. Off unless explicitly, currently on. */
export function telemetryEnabled(
  record: TelemetryConsentRecord | null,
): boolean {
  return telemetryConsentState(record).status === "opted-in";
}

/**
 * Record the user's answer for the payload version shipping now.
 *
 * `decidedAt` is injectable so tests and fixtures can be deterministic; the
 * default is the wall clock, which is what the card displays.
 */
export function writeTelemetryConsent(
  storage: ConsentStorage | null | undefined,
  optedIn: boolean,
  now: Date = new Date(),
): TelemetryConsentRecord {
  const record: TelemetryConsentRecord = {
    recordVersion: TELEMETRY_RECORD_VERSION,
    payloadVersion: TELEMETRY_PAYLOAD_VERSION,
    optedIn,
    decidedAt: now.toISOString(),
  };
  try {
    storage?.setItem(TELEMETRY_CONSENT_KEY, JSON.stringify(record));
  } catch {
    // Storage can be unavailable (private mode, quota). The answer still
    // applies for this session; the next launch asks again, which is the
    // safe direction to be wrong in.
  }
  return record;
}

/** Browser storage, or null where there is none (SSR, locked-down webview). */
export function telemetryBrowserStorage(): ConsentStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
