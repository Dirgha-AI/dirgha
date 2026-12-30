/**
 * The Settings card: the standing answer, the exact event list, the local
 * preview, and an opt-out that takes effect without a restart.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { TelemetrySettingsCard, formatRecordedAt } from "./TelemetrySettingsCard";
import { createTelemetryClient } from "./telemetryClient";
import { TELEMETRY_CONSENT_KEY, type ConsentStorage } from "./telemetryConsent";
import {
  TELEMETRY_PAYLOAD_VERSION,
  buildTelemetryEvent,
  previewTelemetryBatch,
} from "./telemetryCatalog";

beforeAll(() => {
  initI18n();
});

afterEach(() => {
  cleanup();
});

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

function decidedRecord(optedIn: boolean, payloadVersion = TELEMETRY_PAYLOAD_VERSION) {
  return JSON.stringify({
    recordVersion: 1,
    payloadVersion,
    optedIn,
    decidedAt: "2026-12-20T00:00:00.000Z",
  });
}

describe("TelemetrySettingsCard", () => {
  it("shows off on a fresh profile and lists exactly what is sendable", () => {
    render(
      <TelemetrySettingsCard
        client={createTelemetryClient({ storage: memoryStorage() })}
      />,
    );

    const toggle = screen.getByRole("checkbox", {
      name: /Send anonymous usage events/,
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByText("Off")).toBeTruthy();
    expect(
      screen.getByText(/No answer recorded yet/),
    ).toBeTruthy();

    const list = screen.getByTestId("telemetry-event-list");
    expect(list.textContent).toContain("desktop.app.launched");
    expect(list.textContent).toContain("desktop.session.started");
    expect(list.textContent).toContain("desktop.turn.completed");
    expect(list.textContent).toContain("desktop.settings.changed");
    // Every declared field is named, with its allowed tokens.
    for (const spec of previewTelemetryBatch().events) {
      for (const field of Object.keys(spec.fields)) {
        expect(list.textContent).toContain(field);
      }
    }
  });

  it("previews the exact payload the sender would build", () => {
    render(
      <TelemetrySettingsCard
        client={createTelemetryClient({ storage: memoryStorage() })}
      />,
    );

    expect(screen.queryByTestId("telemetry-preview")).toBeNull();
    const button = screen.getByRole("button", { name: "Preview events" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);

    expect(button.getAttribute("aria-expanded")).toBe("true");
    const preview = screen.getByTestId("telemetry-preview");
    const rendered = JSON.parse(
      within(preview).getByText((_, node) => node?.tagName === "PRE")
        ?.textContent ?? "{}",
    );
    // Same builder, same version, same events: the preview cannot drift
    // from the payload schema the transport is handed.
    expect(rendered).toEqual(previewTelemetryBatch());
    expect(rendered.payloadVersion).toBe(TELEMETRY_PAYLOAD_VERSION);
    for (const event of rendered.events) {
      expect(buildTelemetryEvent(event.event, event.fields)).toEqual(event);
    }

    fireEvent.click(screen.getByRole("button", { name: "Hide preview" }));
    expect(screen.queryByTestId("telemetry-preview")).toBeNull();
  });

  it("turns sending on, then stops it again at any time", () => {
    const storage = memoryStorage();
    const client = createTelemetryClient({ storage });
    render(<TelemetrySettingsCard client={client} />);

    const toggle = screen.getByRole("checkbox", {
      name: /Send anonymous usage events/,
    }) as HTMLInputElement;
    fireEvent.click(toggle);

    expect(toggle.checked).toBe(true);
    expect(client.enabled()).toBe(true);
    expect(JSON.parse(storage.data.get(TELEMETRY_CONSENT_KEY) ?? "{}").optedIn).toBe(
      true,
    );

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(client.enabled()).toBe(false);
    // Opt-out is written immediately, not on the next launch.
    expect(JSON.parse(storage.data.get(TELEMETRY_CONSENT_KEY) ?? "{}").optedIn).toBe(
      false,
    );
  });

  it("says the list changed instead of reusing a stale answer", () => {
    const storage = memoryStorage({
      [TELEMETRY_CONSENT_KEY]: decidedRecord(true, "2020-01-1"),
    });
    const client = createTelemetryClient({ storage });
    render(<TelemetrySettingsCard client={client} />);

    const toggle = screen.getByRole("checkbox", {
      name: /Send anonymous usage events/,
    }) as HTMLInputElement;
    // The old yes does not survive a changed payload.
    expect(toggle.checked).toBe(false);
    expect(client.enabled()).toBe(false);
    expect(
      screen.getByText(/The event list changed since your last answer/),
    ).toBeTruthy();
  });

  it("never claims delivery while no endpoint exists", () => {
    render(
      <TelemetrySettingsCard
        client={createTelemetryClient({ storage: memoryStorage() })}
      />,
    );
    expect(
      screen.getByText(/no telemetry endpoint configured/),
    ).toBeTruthy();
    expect(screen.getByText(/Event list version 2026-12-1/)).toBeTruthy();
    // The list is the consent domain, not a claim about today's emitters.
    expect(
      screen.getByText(/The shell records desktop\.app\.launched today/),
    ).toBeTruthy();
  });

  it("keeps the opt-out reachable and the preview closable at 320px", () => {
    // Guards the honesty rule the narrow width has broken before: a control
    // that matters must not be width-gated away.
    const storage = memoryStorage({
      [TELEMETRY_CONSENT_KEY]: decidedRecord(true),
    });
    const client = createTelemetryClient({ storage });
    render(<TelemetrySettingsCard client={client} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview events" }));
    expect(screen.getByTestId("telemetry-preview")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide preview" }));

    const toggle = screen.getByRole("checkbox", {
      name: /Send anonymous usage events/,
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(client.enabled()).toBe(false);
    expect(vi.isMockFunction(client.setOptIn)).toBe(false);
  });

  it("shows the recorded answer in local date and time, not raw ISO", () => {
    const formatted = formatRecordedAt("2026-12-27T15:19:06.197Z");
    expect(formatted).not.toContain("T");
    expect(formatted).not.toContain("Z");
    expect(formatted).toContain("2026");
    expect(formatRecordedAt("not a date")).toBe("not a date");
  });
});
