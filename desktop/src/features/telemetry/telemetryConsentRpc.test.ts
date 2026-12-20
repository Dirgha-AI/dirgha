/**
 * `telemetry/consent/get|set` transport and fail-closed parser: absent,
 * corrupt, wrong-version and mistyped responses all read as off; a valid
 * record for an older payload version is preserved so the UI can re-ask.
 */

import { describe, expect, it, vi } from "vitest";

import type { ClientRuntime } from "../../rpc/contracts";
import { TELEMETRY_RECORD_VERSION } from "./telemetryConsent";
import {
  createRuntimeTelemetryConsentClient,
  parseTelemetryConsentResult,
} from "./telemetryConsentRpc";

function runtime(handler: (method: string, params: unknown) => Promise<unknown>) {
  return { request: vi.fn(handler) } as unknown as Pick<
    ClientRuntime,
    "request"
  >;
}

const valid = {
  version: 1,
  enabled: true,
  payloadVersion: "2026-12-1",
  timestamp: "2026-12-20T10:00:00Z",
  consent: {
    version: 1,
    enabled: true,
    payloadVersion: "2026-12-1",
    timestamp: "2026-12-20T10:00:00Z",
  },
};

describe("parseTelemetryConsentResult", () => {
  it("maps a complete record into the desktop record shape", () => {
    expect(parseTelemetryConsentResult(valid)).toEqual({
      recordVersion: TELEMETRY_RECORD_VERSION,
      payloadVersion: "2026-12-1",
      optedIn: true,
      decidedAt: "2026-12-20T10:00:00Z",
    });
  });

  it("treats absent and corrupt records as no answer", () => {
    const bad: unknown[] = [
      null,
      undefined,
      "nope",
      [],
      { ...valid, version: 2 },
      { ...valid, version: true },
      { ...valid, enabled: "yes" },
      { ...valid, payloadVersion: "" },
      { ...valid, payloadVersion: "x".repeat(129) },
      { ...valid, timestamp: null },
      { ...valid, timestamp: "not-a-date" },
      { ...valid, timestamp: 123 },
      { version: 1, enabled: true, payloadVersion: "2026-12-1" },
    ];
    for (const raw of bad) {
      expect(parseTelemetryConsentResult(raw)).toBeNull();
    }
  });

  it("preserves a valid stale record so the prompt can re-ask", () => {
    expect(
      parseTelemetryConsentResult({
        ...valid,
        enabled: false,
        payloadVersion: "2020-01-1",
      }),
    ).toEqual({
      recordVersion: TELEMETRY_RECORD_VERSION,
      payloadVersion: "2020-01-1",
      optedIn: false,
      decidedAt: "2026-12-20T10:00:00Z",
    });
  });
});

describe("createRuntimeTelemetryConsentClient", () => {
  it("reads through telemetry/consent/get", async () => {
    const request = runtime(async () => valid);
    const client = createRuntimeTelemetryConsentClient(request);
    await expect(client.read()).resolves.toMatchObject({
      optedIn: true,
      payloadVersion: "2026-12-1",
    });
    expect(request.request).toHaveBeenCalledWith("telemetry/consent/get", {});
  });

  it("fails closed when get returns an unexpected shape", async () => {
    const request = runtime(async () => ({ consent: "broken" }));
    const client = createRuntimeTelemetryConsentClient(request);
    await expect(client.read()).resolves.toBeNull();
  });

  it("writes enabled and payloadVersion through telemetry/consent/set", async () => {
    const request = runtime(async (method, params) => {
      expect(method).toBe("telemetry/consent/set");
      expect(params).toEqual({
        enabled: false,
        payloadVersion: "2026-12-1",
      });
      return { ...valid, enabled: false };
    });
    const client = createRuntimeTelemetryConsentClient(request);
    await expect(client.write(false, "2026-12-1")).resolves.toMatchObject({
      optedIn: false,
      payloadVersion: "2026-12-1",
    });
  });

  it("rejects a malformed write response instead of claiming it saved", async () => {
    const request = runtime(async () => ({ version: 1, enabled: true }));
    const client = createRuntimeTelemetryConsentClient(request);
    await expect(client.write(true, "2026-12-1")).rejects.toThrow(
      "unexpected telemetry consent record",
    );
  });

  it("surfaces a transport failure to the caller", async () => {
    const request = runtime(async () => {
      throw { code: "DISCONNECTED", message: "The app server is offline." };
    });
    const client = createRuntimeTelemetryConsentClient(request);
    await expect(client.read()).rejects.toMatchObject({
      code: "DISCONNECTED",
    });
  });
});
