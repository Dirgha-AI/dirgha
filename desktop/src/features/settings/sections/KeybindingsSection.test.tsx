/**
 * The remap editor itself: search, capture, conflict blocking, reserved
 * refusal, per-command and global reset, persistence across a remount, and
 * the responsive decision at each of the three shell widths.
 *
 * The capture is driven with real `keydown` events on the window because that
 * is the only path the component listens to; nothing here pokes React state
 * directly.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../../app/i18n";
import { readSetting } from "../../../app/settings/store";
import { KeybindingsSection } from "./KeybindingsSection";

const WIDTHS = [320, 768, 1440] as const;

function installWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      return {
        matches: max ? width <= Number(max[1]) : false,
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

function rowFor(title: string): HTMLElement {
  const titleNode = screen.getByText(title);
  const row = titleNode.closest("li");
  expect(row).toBeTruthy();
  return row as HTMLElement;
}

function chordFor(title: string): string {
  const kbd = rowFor(title).querySelector("kbd");
  return kbd?.textContent ?? "";
}

function startCapture(title: string): void {
  fireEvent.click(
    within(rowFor(title)).getByRole("button", {
      name: `Change shortcut for ${title}`,
    }),
  );
}

beforeAll(() => {
  initI18n();
});

beforeEach(() => {
  window.localStorage.clear();
  installWidth(1440);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe.each(WIDTHS)("layout at %ipx", (width) => {
  it("keeps the search, every command and the reset control reachable", () => {
    installWidth(width);
    render(<KeybindingsSection />);
    const card = screen.getByRole("heading", { name: "Keyboard shortcuts" })
      .closest("section") as HTMLElement;
    expect(within(card).getByRole("searchbox", { name: "Search commands" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Reset all" })).toBeTruthy();
    // Nothing is width-gated away: all seven commands stay in the DOM.
    for (const title of [
      "Open command palette",
      "Open Settings",
      "New thread",
      "Open project folder",
      "Toggle navigation pane",
      "Toggle review panel",
      "Cycle transcript detail",
    ]) {
      expect(screen.getByText(title)).toBeTruthy();
    }
    // The row grid stacks below the shell's narrow breakpoint.
    expect(card.getAttribute("data-compact") !== null).toBe(width <= 720);
  });
});

describe("search", () => {
  it("filters by command title and by chord", () => {
    render(<KeybindingsSection />);
    const search = screen.getByRole("searchbox", { name: "Search commands" });
    fireEvent.change(search, { target: { value: "navigation" } });
    expect(screen.getByText("Toggle navigation pane")).toBeTruthy();
    expect(screen.queryByText("Cycle transcript detail")).toBeNull();

    fireEvent.change(search, { target: { value: "ctrl+o" } });
    expect(screen.getByText("Cycle transcript detail")).toBeTruthy();
    expect(screen.queryByText("Toggle navigation pane")).toBeNull();
  });

  it("says so when nothing matches", () => {
    render(<KeybindingsSection />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search commands" }), {
      target: { value: "zzzz" },
    });
    expect(screen.getByText(/No command matches/)).toBeTruthy();
  });
});

describe("capture", () => {
  it("captures a new chord, persists it and shows it after a remount", () => {
    const { unmount } = render(<KeybindingsSection />);
    expect(chordFor("Open command palette")).toBe("Ctrl+K");

    startCapture("Open command palette");
    expect(screen.getByText(/Press a combination/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "j", ctrlKey: true, shiftKey: true });

    expect(chordFor("Open command palette")).toBe("Ctrl+Shift+J");
    expect(readSetting("keybindings.map")).toEqual({
      "nav.command-palette": "Mod+Shift+J",
    });
    expect(screen.getByRole("status").textContent).toContain("Ctrl+Shift+J");

    unmount();
    render(<KeybindingsSection />);
    expect(chordFor("Open command palette")).toBe("Ctrl+Shift+J");
  });

  it("blocks a chord another command owns and keeps the old binding", () => {
    render(<KeybindingsSection />);
    startCapture("Open command palette");
    fireEvent.keyDown(window, { key: "o", ctrlKey: true });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("already assigned to");
    expect(alert.textContent).toContain("Cycle transcript detail");
    // Blocked: nothing stored, capture still open for another attempt.
    expect(readSetting("keybindings.map")).toEqual({});
    expect(screen.getByText(/Press a combination/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(chordFor("Open command palette")).toBe("Ctrl+K");
  });

  it("refuses an operating-system chord with a clear message", () => {
    render(<KeybindingsSection />);
    startCapture("Open command palette");
    fireEvent.keyDown(window, { key: "Delete", ctrlKey: true, altKey: true });
    expect(screen.getByRole("alert").textContent).toContain(
      "reserved by the operating system",
    );
    expect(readSetting("keybindings.map")).toEqual({});
  });

  it("cancels on Escape without writing", () => {
    render(<KeybindingsSection />);
    startCapture("Open command palette");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText(/Press a combination/)).toBeNull();
    expect(chordFor("Open command palette")).toBe("Ctrl+K");
    expect(readSetting("keybindings.map")).toEqual({});
  });

  it("ignores a bare modifier while capturing", () => {
    render(<KeybindingsSection />);
    startCapture("Open command palette");
    fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
    expect(screen.getByText(/Press a combination/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("reset", () => {
  it("resets one command to its default and enables the global reset", () => {
    render(<KeybindingsSection />);
    const resetAll = screen.getByRole("button", { name: "Reset all" });
    expect(resetAll).toHaveProperty("disabled", true);

    startCapture("New thread");
    fireEvent.keyDown(window, { key: "t", ctrlKey: true, shiftKey: true });
    expect(chordFor("New thread")).toBe("Ctrl+Shift+T");
    expect(screen.getByText("Default Ctrl+N")).toBeTruthy();
    expect(resetAll).toHaveProperty("disabled", false);

    fireEvent.click(
      within(rowFor("New thread")).getByRole("button", {
        name: "Reset New thread to its default shortcut",
      }),
    );
    expect(chordFor("New thread")).toBe("Ctrl+N");
    expect(readSetting("keybindings.map")).toEqual({});
    expect(screen.getByRole("button", { name: "Reset all" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("resets every command at once", () => {
    render(<KeybindingsSection />);
    startCapture("Open Settings");
    fireEvent.keyDown(window, { key: "s", ctrlKey: true, shiftKey: true });
    startCapture("Toggle review panel");
    fireEvent.keyDown(window, { key: "r", ctrlKey: true, shiftKey: true });
    expect(chordFor("Open Settings")).toBe("Ctrl+Shift+S");
    expect(chordFor("Toggle review panel")).toBe("Ctrl+Shift+R");

    fireEvent.click(screen.getByRole("button", { name: "Reset all" }));
    expect(chordFor("Open Settings")).toBe("Ctrl+,");
    expect(chordFor("Toggle review panel")).toBe("Ctrl+Shift+B");
    expect(readSetting("keybindings.map")).toEqual({});
  });
});
