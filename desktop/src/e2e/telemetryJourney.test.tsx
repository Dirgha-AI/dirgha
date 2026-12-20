/**
 * Journey 6 — telemetry opt-in/preview plus local handoff round-trip at 768px.
 *
 * Open Settings from the shell, opt in on the Usage data card, inspect the
 * exact event preview, then opt out and see the record and preview reset.
 * Back in the Session, open Handoff from the header, copy the exported bundle,
 * import it through the receive tab, check the carried conversation, and start
 * the continuation Session seeded with the last user message.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../App";
import { __setLocaleForTests, initI18n } from "../app/i18n";
import { TELEMETRY_CONSENT_KEY } from "../features/telemetry/telemetryConsent";
import { TELEMETRY_PAYLOAD_VERSION } from "../features/telemetry/telemetryCatalog";
import type { Event, Item, JsonValue, Turn } from "../generated/app-server";
import {
  STAMP,
  installDomStubs,
  installViewport,
  shellProject,
  shellThread,
} from "./shellHarness";
import { FakeShellRuntime } from "./shellRuntime";

vi.setConfig({ testTimeout: 120000, hookTimeout: 180000 });

const THREAD_ID = "thread-handoff";
const PROMPT = "Summarize the release risks";
const ANSWER = "The main risk is the migration step.";

function sessionEvents(): Event[] {
  const turn: Turn = {
    id: "turn-handoff-1",
    threadId: THREAD_ID,
    ordinal: 1,
    prompt: PROMPT,
    status: "completed",
    stopReason: "completed",
    errorCode: null,
    errorMessage: null,
    startedAt: STAMP,
    completedAt: STAMP,
  };
  const answer: Item = {
    id: "item-handoff-answer",
    threadId: THREAD_ID,
    turnId: turn.id,
    ordinal: 2,
    kind: "assistant_message",
    status: "completed",
    summary: ANSWER,
    payload: { text: ANSWER },
    createdAt: STAMP,
    updatedAt: STAMP,
  };
  return [
    {
      eventId: "event-handoff-1",
      sequence: 1,
      type: "turn.completed",
      threadId: THREAD_ID,
      turnId: turn.id,
      itemId: null,
      timestamp: STAMP,
      payload: { turn: turn as unknown as JsonValue },
    },
    {
      eventId: "event-handoff-2",
      sequence: 2,
      type: "item.created",
      threadId: THREAD_ID,
      turnId: turn.id,
      itemId: answer.id,
      timestamp: STAMP,
      payload: { item: answer as unknown as JsonValue },
    },
  ];
}

beforeAll(async () => {
  installDomStubs();
  initI18n();
  // Warm the shell's real lazy Settings and Handoff routes so the assertions
  // measure the surfaces, not cold module transforms.
  await Promise.all([
    import("../features/settings/SettingsDialog"),
    import("../features/handoff/HandoffDialog"),
  ]);
});

beforeEach(() => {
  __setLocaleForTests("en");
  installViewport(768);
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  installViewport(1440);
});

describe("desktop feature journeys — telemetry and handoff", () => {
  it("opts in, previews telemetry, opts out, then round-trips a handoff", async () => {
    const runtime = new FakeShellRuntime({
      projects: [shellProject()],
      threads: [
        shellThread({
          id: THREAD_ID,
          title: "Release notes",
          model: "gpt-5",
        }),
      ],
      events: sessionEvents(),
    });
    render(<App runtime={runtime} />);
    await screen.findByRole("heading", { name: "Release notes" }, { timeout: 20_000 });

    // Settings → General → Usage data: opt in and preview.
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const settings = await screen.findByRole(
      "dialog",
      { name: "Settings" },
      { timeout: 20_000 },
    );
    const heading = await within(settings).findByRole(
      "heading",
      { name: "Usage data" },
      { timeout: 20_000 },
    );
    const card = heading.closest("section");
    expect(card).not.toBeNull();
    const usage = within(card as HTMLElement);
    const toggle = within(settings).getByRole("checkbox", {
      name: /Send anonymous usage events/,
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(usage.getByText("Off")).toBeTruthy();
    expect(usage.getByText(/No answer recorded yet/)).toBeTruthy();
    expect(usage.getByTestId("telemetry-event-list").textContent).toContain(
      "desktop.app.launched",
    );
    expect(usage.getByText(/Prompts, messages, model output/)).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(usage.getByText("On")).toBeTruthy();
    expect(
      JSON.parse(window.localStorage.getItem(TELEMETRY_CONSENT_KEY) ?? "{}"),
    ).toMatchObject({ optedIn: true, payloadVersion: TELEMETRY_PAYLOAD_VERSION });

    fireEvent.click(usage.getByRole("button", { name: "Preview events" }));
    const preview = await usage.findByTestId("telemetry-preview");
    const rendered = JSON.parse(
      (preview.querySelector("pre")?.textContent ?? "{}").trim(),
    ) as { payloadVersion: string; events: Array<{ event: string }> };
    expect(rendered.payloadVersion).toBe(TELEMETRY_PAYLOAD_VERSION);
    expect(rendered.events.map((entry) => entry.event)).toEqual([
      "desktop.app.launched",
      "desktop.session.started",
      "desktop.turn.completed",
      "desktop.settings.changed",
    ]);
    expect(preview.textContent).toContain("Local preview");
    expect(preview.textContent).not.toContain("ada@example.com");

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(usage.getByText("Off")).toBeTruthy();
    expect(usage.queryByTestId("telemetry-preview")).toBeNull();
    expect(
      JSON.parse(window.localStorage.getItem(TELEMETRY_CONSENT_KEY) ?? "{}"),
    ).toMatchObject({ optedIn: false, payloadVersion: TELEMETRY_PAYLOAD_VERSION });
    expect(usage.getByText(/Your answer was recorded/)).toBeTruthy();
    fireEvent.click(within(settings).getByRole("button", { name: "Close settings" }));

    // Handoff export: copy the bundle built from the open Session.
    let exported = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          exported = text;
        }),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Handoff" }));
    const handoff = await screen.findByRole(
      "dialog",
      { name: "Continue on another device" },
      { timeout: 20_000 },
    );
    expect(within(handoff).getByText("Release notes")).toBeTruthy();
    expect(within(handoff).getByText("gpt-5")).toBeTruthy();
    fireEvent.click(within(handoff).getByRole("button", { name: "Copy bundle" }));
    await waitFor(() => expect(exported).not.toBe(""));
    expect(within(handoff).getByRole("status").textContent).toContain("Bundle copied");
    const bundle = JSON.parse(exported) as {
      format: string;
      schemaVersion: number;
      session: { title: string };
      messages: Array<{ role: string; text: string }>;
    };
    expect(bundle.format).toBe("dirgha.session-handoff");
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.session.title).toBe("Release notes");
    expect(bundle.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(bundle.messages.map((message) => message.text)).toEqual([
      PROMPT,
      ANSWER,
    ]);

    // Handoff import: paste the exported bundle, validate, and read it back.
    fireEvent.click(
      within(handoff).getByRole("button", { name: "Continue from another device" }),
    );
    fireEvent.change(within(handoff).getByLabelText("Handoff JSON"), {
      target: { value: exported },
    });
    fireEvent.click(within(handoff).getByRole("button", { name: "Check handoff" }));
    const messages = await within(handoff).findByRole("list", {
      name: "Carried messages",
    });
    expect(within(messages).getByText(PROMPT)).toBeTruthy();
    expect(within(messages).getByText(ANSWER)).toBeTruthy();
    expect(within(messages).getByText("You")).toBeTruthy();
    expect(within(messages).getByText("Agent")).toBeTruthy();

    // Continue: a new local Session is created from the last carried request.
    fireEvent.click(
      within(handoff).getByRole("button", {
        name: "Start a Session from this handoff",
      }),
    );
    await screen.findByRole(
      "heading",
      { name: "Release notes (continued)" },
      { timeout: 20_000 },
    );
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Task instruction") as HTMLTextAreaElement).value,
      ).toBe(PROMPT),
    );
    expect(
      runtime.requests.some((request) => request.method === "thread/start"),
    ).toBe(true);
  });
});
