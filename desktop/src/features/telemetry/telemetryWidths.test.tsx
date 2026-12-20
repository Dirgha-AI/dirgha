/**
 * The width matrix for the telemetry surfaces, at the three widths the shell
 * is laid out for: 320 (the web floor), 768 (sidebar drawer, floating
 * review) and 1440 (full desktop).
 *
 * jsdom has no layout engine, so this file cannot prove pixels. What it
 * proves is the property that matters for consent copy: nothing a user needs
 * in order to answer or to opt out is width-gated away. Both buttons, the
 * full event list and the exclusion list stay in the DOM at every width, and
 * the launch event's width token follows the same layout numbers as the
 * shell (`shellLayoutAt`).
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { TelemetryConsentPrompt } from "./TelemetryConsentPrompt";
import { TelemetrySettingsCard } from "./TelemetrySettingsCard";
import { createTelemetryClient } from "./telemetryClient";
import { windowWidthToken } from "./telemetryLaunch";
import type { ConsentStorage } from "./telemetryConsent";

const MATRIX_WIDTHS = [320, 768, 1440] as const;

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

function memoryStorage(): ConsentStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

afterEach(() => {
  cleanup();
});

describe.each(MATRIX_WIDTHS)("at %ipx", (width) => {
  it("keeps both consent answers and the full event list reachable", () => {
    installViewport(width);
    const client = createTelemetryClient({
      storage: memoryStorage(),
      transport: async () => false,
    });
    render(<TelemetryConsentPrompt client={client} />);

    expect(screen.getByTestId("telemetry-keep-off")).toBeTruthy();
    expect(screen.getByTestId("telemetry-opt-in")).toBeTruthy();
    expect(screen.getByTestId("telemetry-event-list")).toBeTruthy();
    expect(screen.getByTestId("telemetry-exclusions")).toBeTruthy();
    // Nothing is hidden from the DOM by a width branch.
    const hidden = document.querySelectorAll<HTMLElement>(
      '[data-testid="telemetry-event-list"] [style*="display: none"]',
    );
    expect(hidden).toHaveLength(0);
  });

  it("keeps the settings toggle, the list and the preview reachable", () => {
    installViewport(width);
    const client = createTelemetryClient({ storage: memoryStorage() });
    render(<TelemetrySettingsCard client={client} />);

    const toggle = screen.getByRole("checkbox", {
      name: /Send anonymous usage events/,
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(client.enabled()).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Preview events" }));
    expect(screen.getByTestId("telemetry-preview")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide preview" }));

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(client.enabled()).toBe(false);
    expect(screen.getByText("Off")).toBeTruthy();
  });

  it("maps this width onto one catalogued width token", () => {
    installViewport(width);
    const expected = width <= 720 ? "narrow" : width <= 1180 ? "medium" : "wide";
    expect(windowWidthToken(window.innerWidth)).toBe(expected);
  });
});
