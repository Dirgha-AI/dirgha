/**
 * The dispatcher is the seam between a stored chord and a real action: these
 * tests press keys on the window and on a text field, and check that a remap
 * applies, a repeat does nothing, and typing is never hijacked.
 */

import { cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useCommandKeybindings } from "./useCommandKeybindings";
import { writeSetting } from "./settings/store";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("useCommandKeybindings", () => {
  it("runs the handler bound to the default chord", () => {
    const palette = vi.fn();
    renderHook(() =>
      useCommandKeybindings({ "nav.command-palette": palette }),
    );
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(palette).toHaveBeenCalledTimes(1);
  });

  it("owns Ctrl+K: one press calls the palette once and prevents the default", () => {
    const palette = vi.fn();
    renderHook(() =>
      useCommandKeybindings({ "nav.command-palette": palette }),
    );
    const event = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(event);
    expect(palette).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("does not toggle the palette for Ctrl+K typed into the Sessions search field", () => {
    const palette = vi.fn();
    renderHook(() =>
      useCommandKeybindings({ "nav.command-palette": palette }),
    );
    const { getByRole } = render(<input aria-label="Search Sessions" />);
    fireEvent.keyDown(getByRole("textbox", { name: "Search Sessions" }), {
      key: "k",
      ctrlKey: true,
    });
    expect(palette).not.toHaveBeenCalled();
  });

  it("follows a chord remapped in settings, and forgets the old one", () => {
    const palette = vi.fn();
    writeSetting("keybindings.map", { "nav.command-palette": "Mod+Shift+P" });
    renderHook(() =>
      useCommandKeybindings({ "nav.command-palette": palette }),
    );
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(palette).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
    expect(palette).toHaveBeenCalledTimes(1);
  });

  it("ignores a held key and text fields", () => {
    const palette = vi.fn();
    renderHook(() =>
      useCommandKeybindings({ "nav.command-palette": palette }),
    );
    fireEvent.keyDown(window, { key: "k", ctrlKey: true, repeat: true });
    expect(palette).not.toHaveBeenCalled();

    const { getByRole } = render(<textarea aria-label="Task instruction" />);
    fireEvent.keyDown(getByRole("textbox", { name: "Task instruction" }), {
      key: "k",
      ctrlKey: true,
    });
    expect(palette).not.toHaveBeenCalled();
  });

  it("leaves a chord that an inner surface already handled alone", () => {
    const palette = vi.fn();
    renderHook(() =>
      useCommandKeybindings({ "nav.command-palette": palette }),
    );
    const event = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
    });
    event.preventDefault();
    window.dispatchEvent(event);
    expect(palette).not.toHaveBeenCalled();
  });
});
