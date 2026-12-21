/**
 * Keyboard shortcuts cheat sheet.
 *
 * The point of this surface is that it cannot drift from the dispatcher: every
 * row is rendered from `KEYBINDING_COMMANDS` / `resolvedKeybindings()`, so a
 * chord is never written in this file or in the component. These tests pin the
 * four things a user relies on — the list is complete and current (including a
 * remap), it is a real modal (labelled, modal, Tab stays inside, Escape closes
 * and focus returns), and the registered chord opens it without swallowing
 * keys typed into a prompt.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../app/escapeLayer";
import { initI18n } from "../../app/i18n";
import { displayChord } from "../../app/settings/chords";
import {
  KEYBINDING_COMMANDS,
  setKeybinding,
} from "../../app/settings/keybindings";
import { __resetSettingsStoreForTests } from "../../app/settings/store";
import { useCommandKeybindings } from "../../app/useCommandKeybindings";
import { __resetDialogsForTests } from "../../components/dialogStack";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";

initI18n();

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
  __resetSettingsStoreForTests();
  window.localStorage.clear();
});

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Show shortcuts
      </button>
      <button type="button">Behind</button>
      {open ? (
        <KeyboardShortcutsDialog onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function openShortcuts() {
  const opener = screen.getByRole("button", { name: "Show shortcuts" });
  opener.focus();
  fireEvent.click(opener);
  return opener;
}

function rowsByCommandId(): Map<string, HTMLElement> {
  const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  const rows = new Map<string, HTMLElement>();
  dialog.querySelectorAll<HTMLElement>("[data-command-id]").forEach((row) => {
    rows.set(row.getAttribute("data-command-id") ?? "", row);
  });
  return rows;
}

describe("KeyboardShortcutsDialog", () => {
  it("lists every global chord in the live registry and nothing else", () => {
    render(<Harness />);
    openShortcuts();

    const rows = rowsByCommandId();
    expect(rows.size).toBe(KEYBINDING_COMMANDS.length);
    // Grouped for reading, but each group keeps registry order and nothing
    // outside the registry is invented.
    expect([...rows.keys()].sort()).toEqual(
      KEYBINDING_COMMANDS.map((command) => command.id).sort(),
    );
    for (const command of KEYBINDING_COMMANDS) {
      const row = rows.get(command.id)!;
      expect(row.textContent).toContain(command.title);
      expect(row.querySelector("kbd")?.textContent).toBe(
        displayChord(command.defaultChord),
      );
    }
  });

  it("reflects a stored remap on open", () => {
    const result = setKeybinding("view.toggle-sidebar", "Mod+Shift+9");
    expect(result.ok).toBe(true);
    render(<Harness />);
    openShortcuts();

    const row = rowsByCommandId().get("view.toggle-sidebar")!;
    expect(row.querySelector("kbd")?.textContent).toBe(
      displayChord("Mod+Shift+9"),
    );
  });

  it("reflects a remap made while the sheet is open", () => {
    render(<Harness />);
    openShortcuts();

    act(() => {
      setKeybinding("nav.command-palette", "Mod+Shift+P");
    });

    const row = rowsByCommandId().get("nav.command-palette")!;
    expect(row.querySelector("kbd")?.textContent).toBe(
      displayChord("Mod+Shift+P"),
    );
  });

  it("is a labelled modal dialog with an explanation", () => {
    render(<Harness />);
    openShortcuts();

    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const describedBy = dialog.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      "Every global shortcut in this window.",
    );
    expect(
      screen.getByRole("button", { name: "Close keyboard shortcuts" }),
    ).toBeTruthy();
  });

  it("takes focus on open, keeps Tab inside and closes on Escape back to the opener", () => {
    render(<Harness />);
    const opener = openShortcuts();
    const close = screen.getByRole("button", {
      name: "Close keyboard shortcuts",
    });
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    // Focus that lands behind the dialog is pulled back in.
    screen.getByRole("button", { name: "Behind" }).focus();
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closes from the close button", () => {
    const onClose = vi.fn();
    render(<KeyboardShortcutsDialog onClose={onClose} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Close keyboard shortcuts" }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens from the registered chord and ignores it while typing", () => {
    function ChordHarness() {
      const [opened, setOpened] = useState(0);
      useCommandKeybindings({
        "nav.keyboard-shortcuts": () => setOpened((count) => count + 1),
      });
      return (
        <>
          <output data-testid="opened">{opened}</output>
          <textarea aria-label="Prompt" />
        </>
      );
    }
    render(<ChordHarness />);

    fireEvent.keyDown(document, { key: "/", ctrlKey: true });
    expect(screen.getByTestId("opened").textContent).toBe("1");

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Prompt" }), {
      key: "/",
      ctrlKey: true,
    });
    expect(screen.getByTestId("opened").textContent).toBe("1");
  });
});
