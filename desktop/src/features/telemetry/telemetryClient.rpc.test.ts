/**
 * Telemetry client over the injectable `telemetry/consent/get|set` client:
 * hydration, stale-version re-ask, honest in-memory fallback when the app
 * server is unavailable, and no localStorage use by default.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { TELEMETRY_PAYLOAD_VERSION } from "./telemetryCatalog";
import { createTelemetryClient } from "./telemetryClient";
import {
  TELEMETRY_RECORD_VERSION,
  type TelemetryConsentRecord,
} from "./telemetryConsent";
import type { TelemetryConsentClient } from "./telemetryConsentRpc";

function record(optedIn: boolean, payloadVersion = TELEMETRY_PAYLOAD_VERSION) {
  return {
    recordVersion: TELEMETRY_RECORD_VERSION,
    payloadVersion,
    optedIn,
    decidedAt: "2026-12-20T10:00:00.000Z",
  } satisfies TelemetryConsentRecord;
}

class FakeConsentClient implements TelemetryConsentClient {
  stored: TelemetryConsentRecord | null;
  reads = 0;
  writes: { optedIn: boolean; payloadVersion: string }[] = [];
  failRead: unknown = null;
  failWrite: unknown = null;

  constructor(stored: TelemetryConsentRecord | null = null) {
    this.stored = stored;
  }

  read = vi.fn(async () => {
    this.reads += 1;
    if (this.failRead) throw this.failRead;
    return this.stored;
  });

  write = vi.fn(async (optedIn: boolean, payloadVersion: string) => {
    this.writes.push({ optedIn, payloadVersion });
    if (this.failWrite) throw this.failWrite;
    const saved = {
      recordVersion: TELEMETRY_RECORD_VERSION,
      payloadVersion,
      optedIn,
      decidedAt: "2026-12-20T10:05:00.000Z",
    } satisfies TelemetryConsentRecord;
    this.stored = saved;
    return saved;
  });
}

const launchFields = {
  versionBand: "2.2.x",
  buildChannel: "desktop",
  osFamily: "linux",
  windowWidth: "wide",
};

async function hydrated(client: ReturnType<typeof createTelemetryClient>) {
  await vi.waitFor(() => expect(client.hydrated()).toBe(true));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("telemetry client with telemetry/consent RPCs", () => {
  it("hydrates an opted-in record from the app server", async () => {
    const consent = new FakeConsentClient(record(true));
    const client = createTelemetryClient({ consent });

    expect(client.hydrated()).toBe(false);
    await hydrated(client);
    expect(consent.reads).toBe(1);
    expect(client.enabled()).toBe(true);
    expect(client.consent().status).toBe("opted-in");
    expect(client.persistence()).toEqual({ kind: "rpc", durable: true });
    expect(client.record("desktop.app.launched", launchFields)).not.toBeNull();
  });

  it("treats an absent record as off and asks for consent", async () => {
    const consent = new FakeConsentClient(null);
    const client = createTelemetryClient({ consent });
    await hydrated(client);

    expect(client.consent()).toEqual({ status: "needs-consent", record: null });
    expect(client.enabled()).toBe(false);
    expect(client.record("desktop.app.launched", launchFields)).toBeNull();
    expect(client.queued()).toHaveLength(0);
  });

  it("re-asks when the server record is for an older payload version", async () => {
    const consent = new FakeConsentClient(record(true, "2020-01-1"));
    const client = createTelemetryClient({ consent });
    await hydrated(client);

    const state = client.consent();
    expect(state.status).toBe("needs-consent");
    expect(state.status === "needs-consent" && state.record?.payloadVersion).toBe(
      "2020-01-1",
    );
    expect(client.enabled()).toBe(false);
  });

  it("writes the answer through telemetry/consent/set for the current payload", async () => {
    const consent = new FakeConsentClient(null);
    const client = createTelemetryClient({
      consent,
      now: () => new Date("2026-12-20T10:00:00.000Z"),
    });
    await hydrated(client);

    const written = client.setOptIn(true);
    expect(written).toMatchObject({
      payloadVersion: TELEMETRY_PAYLOAD_VERSION,
      optedIn: true,
      decidedAt: "2026-12-20T10:00:00.000Z",
    });
    expect(client.enabled()).toBe(true);
    await vi.waitFor(() => expect(consent.writes).toHaveLength(1));
    expect(consent.writes[0]).toEqual({
      optedIn: true,
      payloadVersion: TELEMETRY_PAYLOAD_VERSION,
    });
    await vi.waitFor(() =>
      expect(client.consent()).toMatchObject({
        status: "opted-in",
        record: { decidedAt: "2026-12-20T10:05:00.000Z" },
      }),
    );

    client.setOptIn(false);
    expect(client.enabled()).toBe(false);
    await vi.waitFor(() => expect(consent.writes).toHaveLength(2));
    expect(consent.writes[1].optedIn).toBe(false);
  });

  it("falls back to an honest in-memory answer when the backend is unavailable", async () => {
    const consent = new FakeConsentClient(null);
    consent.failRead = { code: "DISCONNECTED", message: "offline" };
    consent.failWrite = { code: "DISCONNECTED", message: "offline" };
    const client = createTelemetryClient({ consent });
    await hydrated(client);

    expect(client.consent().status).toBe("needs-consent");
    expect(client.enabled()).toBe(false);
    expect(client.persistence().kind).toBe("memory");
    expect(client.persistence().durable).toBe(false);
    expect(client.persistence().message).toContain("lasts for this session only");

    client.setOptIn(true);
    expect(client.enabled()).toBe(true);
    await vi.waitFor(() =>
      expect(client.persistence().message).toContain("offline"),
    );
    expect(client.record("desktop.app.launched", launchFields)).not.toBeNull();

    // A fresh client against the same unavailable backend is off again.
    const restarted = createTelemetryClient({ consent });
    await hydrated(restarted);
    expect(restarted.enabled()).toBe(false);
    expect(restarted.consent().status).toBe("needs-consent");
  });

  it("notifies subscribers on hydration and answer changes", async () => {
    const consent = new FakeConsentClient(null);
    const client = createTelemetryClient({ consent });
    const seen: string[] = [];
    const unsubscribe = client.subscribe((state) => seen.push(state.status));
    await hydrated(client);
    expect(seen).toContain("needs-consent");

    client.setOptIn(true);
    expect(seen[seen.length - 1]).toBe("opted-in");
    unsubscribe();
    const count = seen.length;
    client.setOptIn(false);
    expect(seen).toHaveLength(count);
  });

  it("does not read or write localStorage by default", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const client = createTelemetryClient();
    expect(client.hydrated()).toBe(true);
    expect(client.persistence().kind).toBe("memory");
    client.setOptIn(true);
    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(client.enabled()).toBe(true);
  });
});
