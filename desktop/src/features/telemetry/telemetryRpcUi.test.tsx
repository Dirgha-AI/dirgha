/**
 * Telemetry surfaces over the RPC-backed consent client at the three contract
 * widths (320/768/1440): hydration gates the first-run prompt, the Settings
 * card reads and writes the backend, and an unavailable backend is disclosed
 * as a session-only answer.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { TelemetryConsentPrompt } from "./TelemetryConsentPrompt";
import { TelemetrySettingsCard } from "./TelemetrySettingsCard";
import { createTelemetryClient } from "./telemetryClient";
import {
  TELEMETRY_RECORD_VERSION,
  type TelemetryConsentRecord,
} from "./telemetryConsent";
import type { TelemetryConsentClient } from "./telemetryConsentRpc";
import { TELEMETRY_PAYLOAD_VERSION } from "./telemetryCatalog";

const WIDTHS = [320, 768, 1440] as const;

beforeAll(() => {
  initI18n();
});

function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: 900,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      const min = /min-width:\s*(\d+)px/.exec(query);
      const matches = max
        ? width <= Number(max[1])
        : min
          ? width >= Number(min[1])
          : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

function record(optedIn: boolean): TelemetryConsentRecord {
  return {
    recordVersion: TELEMETRY_RECORD_VERSION,
    payloadVersion: TELEMETRY_PAYLOAD_VERSION,
    optedIn,
    decidedAt: "2026-12-20T10:00:00.000Z",
  };
}

function fakeConsent(
  stored: TelemetryConsentRecord | null,
  unavailable = false,
) {
  return {
    read: vi.fn(async () => {
      if (unavailable) throw new Error("app server unavailable");
      return stored;
    }),
    write: vi.fn(async (optedIn: boolean, payloadVersion: string) => {
      if (unavailable) throw new Error("app server unavailable");
      return { ...record(optedIn), payloadVersion };
    }),
  } satisfies TelemetryConsentClient;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe.each(WIDTHS)("at %ipx", (width) => {
  it("hydrates the prompt from RPC and stays closed for an answered record", async () => {
    installViewport(width);
    const consent = fakeConsent(record(true));
    const client = createTelemetryClient({ consent });
    render(<TelemetryConsentPrompt client={client} />);

    await waitFor(() => expect(client.hydrated()).toBe(true));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(client.enabled()).toBe(true);
  });

  it("reads, toggles and persists telemetry in Settings through the RPC client", async () => {
    installViewport(width);
    const consent = fakeConsent(record(true));
    const client = createTelemetryClient({ consent });
    render(<TelemetrySettingsCard client={client} />);

    const toggle = screen.getByRole("checkbox", {
      name: /Send anonymous usage events/,
    }) as HTMLInputElement;
    expect(toggle.disabled).toBe(true);
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    expect(client.persistence().kind).toBe("rpc");

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(client.enabled()).toBe(false);
    await waitFor(() =>
      expect(consent.write).toHaveBeenCalledWith(false, TELEMETRY_PAYLOAD_VERSION),
    );
  });

  it("discloses the in-memory fallback when the consent backend is unavailable", async () => {
    installViewport(width);
    const consent = fakeConsent(null, true);
    const client = createTelemetryClient({ consent });
    render(<TelemetrySettingsCard client={client} />);

    expect(await screen.findByTestId("telemetry-persistence-fallback")).toBeTruthy();
    const toggle = screen.getByRole("checkbox", {
      name: /Send anonymous usage events/,
    }) as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(client.persistence().kind).toBe("memory");

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(client.enabled()).toBe(true);
  });

  it("shows the first-run prompt with the fallback disclosed when RPC is offline", async () => {
    installViewport(width);
    const consent = fakeConsent(null, true);
    const client = createTelemetryClient({ consent });
    render(<TelemetryConsentPrompt client={client} />);

    expect(await screen.findByTestId("telemetry-consent-fallback")).toBeTruthy();
    fireEvent.click(screen.getByTestId("telemetry-opt-in"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(client.enabled()).toBe(true);
    expect(client.persistence().kind).toBe("memory");
  });
});
