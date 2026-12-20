/**
 * The sender's contract, tested through an injected transport so the assertions
 * are about what a transport would actually receive:
 *
 *  - nothing before consent, nothing while off, nothing after opt-out;
 *  - only catalog fields, in catalog domains, once opted in;
 *  - a withdrawn consent between queueing and flushing wins;
 *  - a failing transport is a dropped batch, not a retry loop.
 */

import { describe, expect, it } from "vitest";

import {
  TELEMETRY_PAYLOAD_VERSION,
  type TelemetryBatch,
  type TelemetryEventName,
} from "./telemetryCatalog";
import { createTelemetryClient, noopTransport } from "./telemetryClient";
import { readTelemetryConsent, type ConsentStorage } from "./telemetryConsent";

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

function fakeTransport() {
  const sent: TelemetryBatch[] = [];
  return {
    sent,
    transport: async (batch: TelemetryBatch) => {
      sent.push(batch);
      return true;
    },
  };
}

const launchFields = {
  versionBand: "2.1.x",
  buildChannel: "desktop",
  osFamily: "linux",
  windowWidth: "wide",
};

const turnFields = { outcome: "ok", duration: "2-10s", toolCalls: "1-3" };

describe("telemetry client", () => {
  it("sends nothing at all by default, even with events offered", async () => {
    const storage = memoryStorage();
    const fake = fakeTransport();
    const client = createTelemetryClient({ storage, transport: fake.transport });

    expect(client.enabled()).toBe(false);
    expect(client.consent().status).toBe("needs-consent");
    // The caller is told the event was not queued.
    expect(client.record("desktop.app.launched", launchFields)).toBeNull();
    expect(client.queued()).toHaveLength(0);
    expect(await client.flush()).toBe(0);

    expect(fake.sent).toHaveLength(0);
    // No consent record was invented by trying to send.
    expect(readTelemetryConsent(storage)).toBeNull();
  });

  it("sends only after consent, and only what was queued", async () => {
    const storage = memoryStorage();
    const fake = fakeTransport();
    const client = createTelemetryClient({ storage, transport: fake.transport });

    expect(client.record("desktop.turn.completed", turnFields)).toBeNull();
    expect(await client.flush()).toBe(0);
    expect(fake.sent).toHaveLength(0);

    const record = client.setOptIn(true);
    expect(record.optedIn).toBe(true);
    expect(client.enabled()).toBe(true);

    expect(client.record("desktop.turn.completed", turnFields)).not.toBeNull();
    expect(client.queued()).toHaveLength(1);
    expect(await client.flush()).toBe(1);

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].payloadVersion).toBe(TELEMETRY_PAYLOAD_VERSION);
    expect(fake.sent[0].events).toEqual([
      {
        event: "desktop.turn.completed",
        fields: { outcome: "ok", duration: "2-10s", toolCalls: "1-3" },
      },
    ]);
    // A flush empties the queue: the same event cannot be sent twice.
    expect(client.queued()).toHaveLength(0);
    expect(await client.flush()).toBe(0);
    expect(fake.sent).toHaveLength(1);
  });

  it("stops sending the moment consent is withdrawn", async () => {
    const storage = memoryStorage();
    const fake = fakeTransport();
    const client = createTelemetryClient({ storage, transport: fake.transport });

    client.setOptIn(true);
    client.record("desktop.app.launched", launchFields);
    expect(client.queued()).toHaveLength(1);

    client.setOptIn(false);
    // Opt-out empties the queue, so even a later flush ships nothing.
    expect(client.queued()).toHaveLength(0);
    expect(client.enabled()).toBe(false);
    expect(await client.flush()).toBe(0);
    expect(fake.sent).toHaveLength(0);

    // And the next event is refused outright.
    expect(client.record("desktop.app.launched", launchFields)).toBeNull();
    expect(readTelemetryConsent(storage)?.optedIn).toBe(false);
  });

  it("honours an opt-out made by another surface's client", async () => {
    const storage = memoryStorage();
    const fake = fakeTransport();
    const launcher = createTelemetryClient({
      storage,
      transport: fake.transport,
    });
    const settingsCard = createTelemetryClient({ storage });

    launcher.setOptIn(true);
    launcher.record("desktop.app.launched", launchFields);
    // The Settings card writes the same record; the launcher must notice
    // before it flushes, or opt-out would only work in one window.
    settingsCard.setOptIn(false);

    expect(launcher.enabled()).toBe(false);
    expect(await launcher.flush()).toBe(0);
    expect(fake.sent).toHaveLength(0);
  });

  it("re-asks after a version bump by refusing to send", async () => {
    const storage = memoryStorage({
      "dirgha.desktop.telemetry.consent.v1": JSON.stringify({
        recordVersion: 1,
        payloadVersion: "2020-01-1",
        optedIn: true,
        decidedAt: "2020-02-01T00:00:00.000Z",
      }),
    });
    const fake = fakeTransport();
    const client = createTelemetryClient({ storage, transport: fake.transport });

    expect(client.consent().status).toBe("needs-consent");
    expect(client.enabled()).toBe(false);
    expect(client.record("desktop.app.launched", launchFields)).toBeNull();
    expect(await client.flush()).toBe(0);
    expect(fake.sent).toHaveLength(0);

    // Answering again for the current version reopens the gate.
    client.setOptIn(true);
    client.record("desktop.app.launched", launchFields);
    expect(await client.flush()).toBe(1);
    expect(fake.sent[0].payloadVersion).toBe(TELEMETRY_PAYLOAD_VERSION);
  });

  it("refuses events that do not match the catalog", async () => {
    const fake = fakeTransport();
    const client = createTelemetryClient({
      storage: memoryStorage(),
      transport: fake.transport,
    });
    client.setOptIn(true);

    expect(
      client.record("desktop.app.launched", {
        ...launchFields,
        prompt: "summarise this file",
      }),
    ).toBeNull();
    expect(
      client.record("desktop.app.launched", {
        ...launchFields,
        windowWidth: "/home/me/secret-project/main.ts",
      }),
    ).toBeNull();
    // Cast on purpose: a stale bundle can call this with an event the
    // catalog no longer has, and the client must refuse it at runtime.
    const retired = "desktop.session.prompted" as TelemetryEventName;
    expect(client.record(retired, launchFields)).toBeNull();
    expect(client.queued()).toHaveLength(0);
    expect(await client.flush()).toBe(0);
    expect(fake.sent).toHaveLength(0);
  });

  it("drops a batch a failing transport refuses, without retrying", async () => {
    let calls = 0;
    const client = createTelemetryClient({
      storage: memoryStorage(),
      transport: async () => {
        calls += 1;
        throw new Error("network down");
      },
    });
    client.setOptIn(true);
    client.record("desktop.turn.completed", turnFields);
    expect(await client.flush()).toBe(0);
    expect(calls).toBe(1);
    expect(client.queued()).toHaveLength(0);
  });

  it("ships a transport that accepts nothing", async () => {
    const client = createTelemetryClient({ storage: memoryStorage() });
    client.setOptIn(true);
    client.record("desktop.app.launched", launchFields);
    expect(await client.flush()).toBe(0);
    await expect(
      noopTransport()({ payloadVersion: TELEMETRY_PAYLOAD_VERSION, events: [] }),
    ).resolves.toBe(false);
  });

  it("reports each consent change to the surface that asked", () => {
    const seen: string[] = [];
    const client = createTelemetryClient({
      storage: memoryStorage(),
      onChange: (state) => seen.push(state.status),
    });
    client.setOptIn(true);
    client.setOptIn(false);
    expect(seen).toEqual(["opted-in", "opted-out"]);
  });

  it("works without storage, failing closed after a restart", async () => {
    const fake = fakeTransport();
    const client = createTelemetryClient({ storage: null, transport: fake.transport });
    // No storage: the answer holds for this session only.
    client.setOptIn(true);
    expect(client.enabled()).toBe(true);
    client.record("desktop.app.launched", launchFields);
    expect(await client.flush()).toBe(1);

    // A fresh client has no record to read, so it is off again.
    const restarted = createTelemetryClient({ storage: null });
    expect(restarted.enabled()).toBe(false);
    expect(restarted.record("desktop.app.launched", launchFields)).toBeNull();
  });
});
