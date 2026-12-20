/**
 * The launch event: raw facts reduced to catalog tokens, and nothing recorded
 * before consent.
 */

import { describe, expect, it } from "vitest";

import {
  osFamilyFrom,
  recordAppLaunch,
  versionBand,
  windowWidthToken,
  type LaunchContext,
} from "./telemetryLaunch";
import { createTelemetryClient } from "./telemetryClient";
import { telemetryFieldValues } from "./telemetryCatalog";
import type { ConsentStorage } from "./telemetryConsent";

function memoryStorage(): ConsentStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

const context: LaunchContext = {
  appVersion: "2.1.3",
  userAgent:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)",
  width: 1440,
  channel: "desktop",
};

describe("telemetry launch", () => {
  it("reduces a version to its minor band and nothing else", () => {
    expect(versionBand("2.1.3")).toBe("2.1.x");
    expect(versionBand("2.0.11-beta.2")).toBe("2.0.x");
    expect(versionBand("2.7.0")).toBe("unknown");
    expect(versionBand("nightly")).toBe("unknown");
    expect(versionBand("")).toBe("unknown");
  });

  it("reduces a user agent to an OS family", () => {
    expect(osFamilyFrom(context.userAgent)).toBe("linux");
    expect(osFamilyFrom("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(
      "windows",
    );
    expect(osFamilyFrom("Mozilla/5.0 (Macintosh; Intel Mac OS X 13_0)")).toBe(
      "macos",
    );
    expect(osFamilyFrom("something else")).toBe("unknown");
  });

  it("maps the three layout widths onto catalogued tokens", () => {
    expect(windowWidthToken(320)).toBe("narrow");
    expect(windowWidthToken(768)).toBe("medium");
    expect(windowWidthToken(1440)).toBe("wide");
    const allowed = telemetryFieldValues("desktop.app.launched", "windowWidth");
    for (const width of [320, 768, 1440]) {
      expect(allowed).toContain(windowWidthToken(width));
    }
  });

  it("records nothing before consent", () => {
    const client = createTelemetryClient({ storage: memoryStorage() });
    expect(recordAppLaunch(client, context)).toBeNull();
    expect(client.queued()).toHaveLength(0);
  });

  it("records one catalogued event after consent", () => {
    const client = createTelemetryClient({ storage: memoryStorage() });
    client.setOptIn(true);
    const event = recordAppLaunch(client, context);
    expect(event).not.toBeNull();
    expect(event?.event).toBe("desktop.app.launched");
    expect(event?.fields).toEqual({
      versionBand: "2.1.x",
      buildChannel: "desktop",
      osFamily: "linux",
      windowWidth: "wide",
    });
    // Readable as keys only: no path, prompt or version string survives.
    expect(JSON.stringify(event)).not.toContain("2.1.3");
    expect(JSON.stringify(event)).not.toContain("Mozilla");
  });
});
