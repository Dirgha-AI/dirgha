/**
 * Keybindings: the catalogue must match the real command registry, the
 * defaults must be conflict-free on both platforms, and every write path
 * (capture → validate → store → resolve) must agree with the read path.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { COMMANDS } from "../../features/navigation/commands";
import {
  captureBinding,
  chordSignature,
  displayChord,
  formatChord,
  parseChord,
  reservedReason,
} from "./chords";
import {
  KEYBINDING_COMMANDS,
  captureKeybinding,
  effectiveChord,
  effectiveKeybinding,
  matchesKeybinding,
  overriddenCount,
  resetAllKeybindings,
  resetKeybinding,
  resolvedKeybindings,
  setKeybinding,
  validateKeybinding,
} from "./keybindings";
import { readSetting, writeSetting } from "./store";

function event(
  key: string,
  modifiers: Partial<{
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  }> = {},
): {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
} {
  return {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...modifiers,
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe("catalogue", () => {
  it("names commands the registry really exposes", () => {
    const ids = new Set(COMMANDS.map((command) => command.id));
    for (const command of KEYBINDING_COMMANDS) {
      expect(ids.has(command.id), `${command.id} is not a registry command`).toBe(
        true,
      );
    }
  });

  it("has no duplicate defaults on either platform", () => {
    for (const isMac of [false, true]) {
      const signatures = KEYBINDING_COMMANDS.map((command) =>
        chordSignature(command.defaultChord, isMac),
      );
      expect(new Set(signatures).size).toBe(KEYBINDING_COMMANDS.length);
    }
  });

  it("resolves every default when nothing is stored", () => {
    const rows = resolvedKeybindings();
    expect(rows).toHaveLength(KEYBINDING_COMMANDS.length);
    expect(rows.every((row) => row.isDefault)).toBe(true);
  });
});

describe("chords", () => {
  it("parses and formats canonically", () => {
    expect(parseChord("mod+shift+k")).toEqual({
      key: "K",
      mod: true,
      ctrl: false,
      meta: false,
      alt: false,
      shift: true,
    });
    expect(formatChord(parseChord("shift+mod+k") as never)).toBe("Mod+Shift+K");
    expect(parseChord("Ctrl+Alt+Delete")).toEqual({
      key: "Delete",
      mod: false,
      ctrl: true,
      meta: false,
      alt: true,
      shift: false,
    });
    expect(parseChord("Mod+,")).toHaveProperty("key", ",");
    expect(parseChord("F5")).toHaveProperty("key", "F5");
  });

  it("rejects two keys or an unknown key", () => {
    expect(parseChord("Ctrl+K+J")).toBeNull();
    expect(parseChord("Ctrl+Banana")).toBeNull();
    expect(parseChord("")).toBeNull();
    expect(parseChord(42)).toBeNull();
  });

  it("treats Mod and Ctrl as the same physical chord off macOS", () => {
    expect(chordSignature("Mod+K", false)).toBe(chordSignature("Ctrl+K", false));
    expect(chordSignature("Mod+K", true)).not.toBe(
      chordSignature("Ctrl+K", true),
    );
  });

  it("labels chords for the platform", () => {
    expect(displayChord("Mod+K", false)).toBe("Ctrl+K");
    expect(displayChord("Mod+Shift+K", false)).toBe("Ctrl+Shift+K");
    expect(displayChord("Mod+K", true)).toBe("⌘K");
    expect(displayChord("Mod+Shift+K", true)).toBe("⌘⇧K");
    expect(displayChord("Ctrl+O", true)).toBe("Ctrl+O");
  });

  it("rejects reserved operating-system chords with a reason", () => {
    expect(reservedReason("Alt+F4", false)).toMatch(/close the window/);
    expect(reservedReason("Ctrl+Alt+Delete", false)).toMatch(
      /security screen/,
    );
    expect(reservedReason("Mod+Q", true)).toMatch(/quit the application/);
    expect(reservedReason("Mod+Q", false)).toBeNull();
    expect(reservedReason("Mod+J", false)).toBeNull();
  });

  it("refuses a bare modifier or a modifier-less letter on capture", () => {
    expect(captureBinding(event("Control", { ctrlKey: true }), false)).toMatchObject({
      ok: false,
      reason: "modifier-only",
    });
    expect(captureBinding(event("j"), false)).toMatchObject({
      ok: false,
      reason: "no-modifier",
    });
    expect(captureBinding(event("F5"), false)).toMatchObject({ ok: true });
  });

  it("captures the platform modifier as Mod", () => {
    expect(captureBinding(event("k", { ctrlKey: true }), false)).toEqual({
      ok: true,
      chord: "Mod+K",
    });
    expect(captureBinding(event("k", { metaKey: true }), true)).toEqual({
      ok: true,
      chord: "Mod+K",
    });
    expect(captureBinding(event("k", { ctrlKey: true }), true)).toEqual({
      ok: true,
      chord: "Ctrl+K",
    });
  });
});

describe("writes", () => {
  it("stores a confirmed remap and resolves it everywhere", () => {
    const result = setKeybinding("nav.command-palette", "Mod+Shift+P");
    expect(result).toEqual({ ok: true, chord: "Mod+Shift+P" });
    expect(readSetting("keybindings.map")).toEqual({
      "nav.command-palette": "Mod+Shift+P",
    });
    expect(effectiveChord("nav.command-palette")).toBe("Mod+Shift+P");
    expect(effectiveKeybinding("nav.command-palette")).toBe("Ctrl+Shift+P");
    expect(
      matchesKeybinding(event("p", { ctrlKey: true, shiftKey: true }), "nav.command-palette"),
    ).toBe(true);
    expect(
      matchesKeybinding(event("k", { ctrlKey: true }), "nav.command-palette"),
    ).toBe(false);
    expect(overriddenCount()).toBe(1);
  });

  it("blocks a chord another command already owns, and changes nothing", () => {
    const result = setKeybinding("nav.command-palette", "Ctrl+B");
    expect(result).toMatchObject({
      ok: false,
      reason: "conflict",
      conflicts: ["view.toggle-sidebar"],
    });
    expect(result.ok ? "" : result.message).toContain("already assigned to");
    expect(readSetting("keybindings.map")).toEqual({});
    expect(effectiveChord("nav.command-palette")).toBe("Mod+K");
  });

  it("blocks a duplicate created by the command itself staying put", () => {
    // Moving the sidebar chord onto the palette's default collides too.
    const result = setKeybinding("view.toggle-sidebar", "Mod+K");
    expect(result).toMatchObject({
      ok: false,
      reason: "conflict",
      conflicts: ["nav.command-palette"],
    });
  });

  it("refuses a reserved chord with an explanatory message", () => {
    const result = setKeybinding("nav.command-palette", "Alt+F4");
    expect(result).toMatchObject({ ok: false, reason: "reserved" });
    expect(result.ok ? "" : result.message).toMatch(
      /reserved by the operating system/,
    );
    expect(readSetting("keybindings.map")).toEqual({});
  });

  it("captures a keydown and validates it in one step", () => {
    expect(
      captureKeybinding("nav.command-palette", event("j", { ctrlKey: true, shiftKey: true })),
    ).toEqual({ ok: true, chord: "Mod+Shift+J" });
    expect(
      captureKeybinding("nav.command-palette", event("Delete", { ctrlKey: true, altKey: true })),
    ).toMatchObject({ ok: false, reason: "reserved" });
  });

  it("does not store the default as an override", () => {
    expect(setKeybinding("nav.command-palette", "Mod+K")).toEqual({
      ok: true,
      chord: "Mod+K",
    });
    expect(readSetting("keybindings.map")).toEqual({});
  });

  it("resets one command and then all", () => {
    setKeybinding("nav.command-palette", "Mod+Shift+P");
    setKeybinding("nav.settings", "Mod+Shift+,");
    expect(overriddenCount()).toBe(2);
    resetKeybinding("nav.command-palette");
    expect(effectiveChord("nav.command-palette")).toBe("Mod+K");
    expect(overriddenCount()).toBe(1);
    resetAllKeybindings();
    expect(readSetting("keybindings.map")).toEqual({});
    expect(overriddenCount()).toBe(0);
  });

  it("rejects an unknown command or an unparseable chord", () => {
    expect(validateKeybinding("nav.nope", "Mod+K")).toMatchObject({
      ok: false,
      reason: "unknown-command",
    });
    expect(validateKeybinding("nav.settings", "Banana")).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });
});

describe("failure to read must not leave a broken binding", () => {
  it("ignores stored entries that are reserved, invalid, duplicate or unknown", () => {
    writeSetting("keybindings.map", {
      "nav.command-palette": "Mod+K",
      "nav.settings": "Ctrl+B", // collides with toggle-sidebar's default
      "action.new-thread": "Alt+F4", // reserved by the OS
      "view.toggle-sidebar": "Banana", // not a chord
      "future.command": "Mod+M", // not in the catalogue
    });
    const rows = resolvedKeybindings();
    const byId = new Map(rows.map((row) => [row.command.id, row]));
    expect(byId.get("nav.command-palette")?.chord).toBe("Mod+K");
    expect(byId.get("nav.settings")?.chord).toBe("Mod+,");
    expect(byId.get("action.new-thread")?.chord).toBe("Mod+N");
    expect(byId.get("view.toggle-sidebar")?.chord).toBe("Mod+B");
    expect(rows.some((row) => row.command.id === "future.command")).toBe(false);
  });
});
