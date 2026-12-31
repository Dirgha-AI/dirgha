/**
 * The first-run dialog: it appears exactly when there is no current answer,
 * it never preselects "on", and both answers persist a versioned record.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { TelemetryConsentPrompt } from "./TelemetryConsentPrompt";
import { createTelemetryClient } from "./telemetryClient";
import { TELEMETRY_CONSENT_KEY, type ConsentStorage } from "./telemetryConsent";
import { TELEMETRY_PAYLOAD_VERSION } from "./telemetryCatalog";

beforeAll(() => {
  initI18n();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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

describe("TelemetryConsentPrompt", () => {
  it("asks on a fresh profile and lists every event and field", () => {
    const storage = memoryStorage();
    render(
      <TelemetryConsentPrompt
        client={createTelemetryClient({ storage, transport: async () => false })}
      />,
    );

    expect(
      screen.getByRole("alertdialog", { name: "Share anonymous usage data?" }),
    ).toBeTruthy();
    const list = screen.getByTestId("telemetry-event-list");
    expect(within(list).getAllByRole("listitem").length).toBeGreaterThanOrEqual(8);
    expect(list.textContent).toContain("desktop.app.launched");
    expect(list.textContent).toContain("desktop.turn.completed");
    expect(list.textContent).toContain("windowWidth");
    // What is never sent is stated in the same surface.
    expect(screen.getByTestId("telemetry-exclusions").textContent).toContain(
      "Prompts",
    );
  });

  it("defaults to off: opening it records nothing and sends nothing", async () => {
    const storage = memoryStorage();
    const transport = vi.fn(async () => true);
    render(
      <TelemetryConsentPrompt
        client={createTelemetryClient({ storage, transport })}
      />,
    );

    // No click, no record — the question alone is not an answer.
    expect(storage.data.has(TELEMETRY_CONSENT_KEY)).toBe(false);
    expect(transport).not.toHaveBeenCalled();
    // "Keep off" holds focus, so Enter cannot opt in by accident.
    expect(document.activeElement).toBe(screen.getByTestId("telemetry-keep-off"));
  });

  it("records an explicit opt-out and closes", async () => {
    const storage = memoryStorage();
    const client = createTelemetryClient({ storage });
    render(<TelemetryConsentPrompt client={client} />);

    fireEvent.click(screen.getByTestId("telemetry-keep-off"));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(client.enabled()).toBe(false);
    expect(client.consent().status).toBe("opted-out");
    expect(JSON.parse(storage.data.get(TELEMETRY_CONSENT_KEY) ?? "{}")).toMatchObject({
      payloadVersion: TELEMETRY_PAYLOAD_VERSION,
      optedIn: false,
    });
  });

  it("records consent only when the user asks to share", async () => {
    const storage = memoryStorage();
    const client = createTelemetryClient({ storage });
    const decided = vi.fn();
    render(<TelemetryConsentPrompt client={client} onDecided={decided} />);

    fireEvent.click(screen.getByTestId("telemetry-opt-in"));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(client.enabled()).toBe(true);
    expect(decided).toHaveBeenCalledWith(
      expect.objectContaining({ status: "opted-in" }),
    );
  });

  it("treats Escape as 'keep off' rather than as consent", () => {
    const storage = memoryStorage();
    const client = createTelemetryClient({ storage });
    render(<TelemetryConsentPrompt client={client} />);

    fireEvent.keyDown(window, { key: "Escape" });

    expect(client.enabled()).toBe(false);
    expect(JSON.parse(storage.data.get(TELEMETRY_CONSENT_KEY) ?? "{}").optedIn).toBe(
      false,
    );
  });

  it("stays closed once answered, and re-asks after a version bump", () => {
    const answered = memoryStorage({
      [TELEMETRY_CONSENT_KEY]: decidedRecord(true),
    });
    const settled = render(
      <TelemetryConsentPrompt client={createTelemetryClient({ storage: answered })} />,
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    settled.unmount();

    const stale = memoryStorage({
      [TELEMETRY_CONSENT_KEY]: decidedRecord(true, "2020-01-1"),
    });
    const client = createTelemetryClient({ storage: stale });
    render(<TelemetryConsentPrompt client={client} />);
    expect(
      screen.getByRole("alertdialog", { name: "Share anonymous usage data?" }),
    ).toBeTruthy();
    // Still shut while the question is open.
    expect(client.enabled()).toBe(false);
  });

  it("does not ask twice for the same version in one profile", () => {
    const storage = memoryStorage({
      [TELEMETRY_CONSENT_KEY]: decidedRecord(false),
    });
    render(<TelemetryConsentPrompt client={createTelemetryClient({ storage })} />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("keeps both answers pinned outside the scrolling body and the list behind a disclosure", () => {
    const storage = memoryStorage();
    render(<TelemetryConsentPrompt client={createTelemetryClient({ storage })} />);

    const dialog = screen.getByRole("alertdialog", {
      name: "Share anonymous usage data?",
    });
    const body = screen.getByTestId("telemetry-consent-body");
    const footer = screen.getByTestId("telemetry-consent-footer");
    const keepOff = screen.getByTestId("telemetry-keep-off");
    const optIn = screen.getByTestId("telemetry-opt-in");
    const list = screen.getByTestId("telemetry-event-list");
    const exclusions = screen.getByTestId("telemetry-exclusions");

    // The footer is a sibling of the scrolling body, not inside it, so the
    // two answers cannot scroll out of view when the event list is opened.
    expect(dialog.contains(body)).toBe(true);
    expect(dialog.contains(footer)).toBe(true);
    expect(body.contains(footer)).toBe(false);
    expect(footer.contains(keepOff)).toBe(true);
    expect(footer.contains(optIn)).toBe(true);
    expect(dialog.getAttribute("aria-describedby")).toBe(body.id);

    // The full list is one disclosure away and closed by default.
    const details = list.closest("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.contains(exclusions)).toBe(true);
    expect(body.contains(details)).toBe(true);
    const summary = details?.querySelector("summary");
    expect(summary?.textContent).toBe("See the 4 events and what is never sent");
    expect(summary?.tabIndex).toBeGreaterThanOrEqual(0);
  });

  it("asks in user terms without build internals, keeping the default off", () => {
    render(
      <TelemetryConsentPrompt
        client={createTelemetryClient({ storage: memoryStorage() })}
      />,
    );

    const body = screen.getByTestId("telemetry-consent-body");
    // The dialog's own copy, not the event catalog listed behind the disclosure.
    const copy = Array.from(body.querySelectorAll("p"))
      .map((paragraph) => paragraph.textContent)
      .join(" ");
    expect(copy).not.toMatch(/endpoint/i);
    expect(copy).toContain("Nothing is sent unless you choose to share");
    expect(document.activeElement).toBe(screen.getByTestId("telemetry-keep-off"));
  });

  it("renders the disclosure summary in zh-CN with the event count", async () => {
    await __setLocaleForTests("zh-CN");
    try {
      render(
        <TelemetryConsentPrompt
          client={createTelemetryClient({ storage: memoryStorage() })}
        />,
      );
      expect(screen.getByText("查看这 4 个事件以及绝不发送的内容")).toBeTruthy();
    } finally {
      await __setLocaleForTests("en");
    }
  });

  it("opens the event list from its summary without moving focus off the answers", () => {
    const storage = memoryStorage();
    render(<TelemetryConsentPrompt client={createTelemetryClient({ storage })} />);

    const summary = screen
      .getByText("See the 4 events and what is never sent")
      .closest("summary") as HTMLElement;
    const details = summary.closest("details") as HTMLDetailsElement;
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    // The default answer still holds focus, so Enter cannot opt in by accident.
    expect(document.activeElement).toBe(screen.getByTestId("telemetry-keep-off"));
    expect(screen.getByTestId("telemetry-opt-in").tabIndex).toBeGreaterThanOrEqual(0);
  });
});
