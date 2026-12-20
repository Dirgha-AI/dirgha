/**
 * Consent records: default off, strict parsing, and a version bump that makes
 * an old answer stale instead of silently reusable.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { TELEMETRY_PAYLOAD_VERSION } from "./telemetryCatalog";
import {
  TELEMETRY_CONSENT_KEY,
  TELEMETRY_RECORD_VERSION,
  parseTelemetryConsent,
  readTelemetryConsent,
  telemetryBrowserStorage,
  telemetryConsentState,
  telemetryEnabled,
  writeTelemetryConsent,
  type ConsentStorage,
} from "./telemetryConsent";

function memoryStorage(initial: Record<string, string> = {}): ConsentStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

function record(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    recordVersion: TELEMETRY_RECORD_VERSION,
    payloadVersion: TELEMETRY_PAYLOAD_VERSION,
    optedIn: true,
    decidedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("telemetry consent", () => {
  it("is off by default, with no record and no storage", () => {
    expect(telemetryConsentState(readTelemetryConsent(memoryStorage())).status).toBe(
      "needs-consent",
    );
    expect(telemetryEnabled(readTelemetryConsent(memoryStorage()))).toBe(false);
    expect(telemetryEnabled(null)).toBe(false);
    // Nothing written merely by asking the question.
    const storage = memoryStorage();
    readTelemetryConsent(storage);
    expect(storage.data.size).toBe(0);
  });

  it("round-trips a decision and dates it", () => {
    const storage = memoryStorage();
    const written = writeTelemetryConsent(
      storage,
      true,
      new Date("2026-12-20T10:00:00.000Z"),
    );
    expect(written.optedIn).toBe(true);
    expect(written.payloadVersion).toBe(TELEMETRY_PAYLOAD_VERSION);
    expect(written.decidedAt).toBe("2026-12-20T10:00:00.000Z");
    expect(JSON.parse(storage.data.get(TELEMETRY_CONSENT_KEY) ?? "{}")).toEqual(
      written,
    );
    expect(telemetryConsentState(readTelemetryConsent(storage)).status).toBe(
      "opted-in",
    );
  });

  it("treats an unreadable or malformed record as no answer", () => {
    const bad = [
      "not json",
      "[]",
      "null",
      JSON.stringify({ optedIn: true }),
      JSON.stringify({
        recordVersion: 2,
        payloadVersion: TELEMETRY_PAYLOAD_VERSION,
        optedIn: true,
        decidedAt: "2026-12-20T00:00:00.000Z",
      }),
      JSON.stringify({
        recordVersion: TELEMETRY_RECORD_VERSION,
        payloadVersion: TELEMETRY_PAYLOAD_VERSION,
        optedIn: "yes",
        decidedAt: "2026-12-20T00:00:00.000Z",
      }),
      JSON.stringify({
        recordVersion: TELEMETRY_RECORD_VERSION,
        payloadVersion: TELEMETRY_PAYLOAD_VERSION,
        optedIn: true,
      }),
    ];
    for (const raw of bad) {
      expect(parseTelemetryConsent(raw)).toBeNull();
      expect(
        telemetryEnabled(parseTelemetryConsent(raw)),
        `stored ${raw} must not enable sending`,
      ).toBe(false);
    }
  });

  it("re-asks when the payload version changes, and stays off until answered", () => {
    const stale = JSON.stringify({
      recordVersion: TELEMETRY_RECORD_VERSION,
      payloadVersion: "2020-01-1",
      optedIn: true,
      decidedAt: "2020-02-01T00:00:00.000Z",
    });
    const storage = memoryStorage({ [TELEMETRY_CONSENT_KEY]: stale });
    const parsed = readTelemetryConsent(storage);
    expect(parsed?.optedIn).toBe(true);

    const state = telemetryConsentState(parsed);
    expect(state.status).toBe("needs-consent");
    // The stale record is visible so the surface can say it changed, but the
    // gate is shut: an old yes is not a yes for a new payload.
    expect(state.status === "needs-consent" && state.record?.payloadVersion).toBe(
      "2020-01-1",
    );
    expect(telemetryEnabled(parsed)).toBe(false);

    // Answering again writes the current version, which closes the question.
    writeTelemetryConsent(storage, true, new Date("2026-12-20T00:00:00.000Z"));
    expect(telemetryConsentState(readTelemetryConsent(storage)).status).toBe(
      "opted-in",
    );
    expect(
      JSON.parse(storage.data.get(TELEMETRY_CONSENT_KEY) ?? "{}").payloadVersion,
    ).toBe(TELEMETRY_PAYLOAD_VERSION);
  });

  it("keeps an explicit opt-out as an answer for this version", () => {
    const storage = memoryStorage({ [TELEMETRY_CONSENT_KEY]: record({ optedIn: false }) });
    const state = telemetryConsentState(readTelemetryConsent(storage));
    expect(state.status).toBe("opted-out");
    expect(telemetryEnabled(readTelemetryConsent(storage))).toBe(false);
  });

  it("survives storage that throws instead of asking again in a loop", () => {
    const hostile: ConsentStorage = {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    };
    expect(readTelemetryConsent(hostile)).toBeNull();
    const written = writeTelemetryConsent(hostile, true);
    expect(written.optedIn).toBe(true);
    // Unreadable storage means the next launch asks again — the safe way to
    // be wrong — but the write itself must not throw at the caller.
    expect(telemetryEnabled(readTelemetryConsent(hostile))).toBe(false);
  });

  it("has no browser storage outside a window", () => {
    vi.stubGlobal("window", undefined);
    expect(telemetryBrowserStorage()).toBeNull();
  });
});
