import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_ACTIONS,
  chordEquals,
  chordFromEvent,
  findConflict,
  formatChord,
  matchesChord,
  parseChord,
  readKeybindingOverrides,
  replaceConflict,
  resolveKeybindings,
  withKeybinding,
} from "./keybindings";

function setPlatform(platform: string): void {
  Object.defineProperty(navigator, "platform", {
    value: platform,
    configurable: true,
  });
  Object.defineProperty(navigator, "userAgentData", {
    value: { platform },
    configurable: true,
  });
}

afterEach(() => {
  setPlatform("");
});

describe("keybinding chords", () => {
  it("lists the desktop actions with Ctrl/Cmd defaults", () => {
    expect(KEYBINDING_ACTIONS.map((action) => action.id)).toEqual([
      "palette.open",
      "action.new-thread",
      "view.toggle-sidebar",
    ]);
    expect(DEFAULT_KEYBINDINGS).toEqual({
      "palette.open": "Mod+K",
      "action.new-thread": "Mod+N",
      "view.toggle-sidebar": "Mod+B",
    });
  });

  it("captures canonical chords and ignores modifier-only or unmodified keys", () => {
    expect(
      chordFromEvent({
        key: "P",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe("Mod+Shift+P");
    expect(
      chordFromEvent({
        key: "k",
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe("Mod+K");
    expect(
      chordFromEvent({
        key: "Control",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
    expect(
      chordFromEvent({
        key: "Shift",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBeNull();
    expect(
      chordFromEvent({
        key: "p",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
    expect(
      chordFromEvent({
        key: "Escape",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
  });

  it("matches Ctrl and Cmd as Mod and respects every modifier", () => {
    const ctrlShiftP = {
      key: "P",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
    };
    expect(matchesChord(ctrlShiftP, "Mod+Shift+P")).toBe(true);
    expect(
      matchesChord(
        { ...ctrlShiftP, ctrlKey: false, metaKey: true },
        "Mod+Shift+P",
      ),
    ).toBe(true);
    expect(matchesChord(ctrlShiftP, "Mod+K")).toBe(false);
    expect(matchesChord({ ...ctrlShiftP, altKey: true }, "Mod+Shift+P")).toBe(
      false,
    );
    expect(
      matchesChord({ ...ctrlShiftP, shiftKey: false }, "Mod+Shift+P"),
    ).toBe(false);
    expect(chordEquals("Mod+Shift+P", "Ctrl+Shift+P")).toBe(true);
    expect(parseChord("")).toBeNull();
    expect(parseChord("P")).toBeNull();
  });

  it("formats labels with platform/modKey on Windows/Linux and macOS", () => {
    setPlatform("Win32");
    expect(formatChord("Mod+K")).toBe("Ctrl+K");
    expect(formatChord("Mod+Shift+P")).toBe("Ctrl+Shift+P");
    expect(formatChord("Mod+Alt+ArrowUp")).toBe("Ctrl+Alt+ArrowUp");

    setPlatform("MacIntel");
    expect(formatChord("Mod+K")).toBe("⌘K");
    expect(formatChord("Mod+Shift+P")).toBe("⌘⇧P");
    expect(formatChord("Mod+Alt+Space")).toBe("⌘⌥Space");
  });
});

describe("keybinding overrides", () => {
  it("resolves overrides, ignores corrupt values, and honors unbinding", () => {
    expect(
      resolveKeybindings({
        "palette.open": "Mod+Shift+P",
        "action.new-thread": "",
        "view.toggle-sidebar": "not a chord",
      }),
    ).toEqual({
      "palette.open": "Mod+Shift+P",
      "action.new-thread": "",
      "view.toggle-sidebar": "Mod+B",
    });
    expect(readKeybindingOverrides({ a: "Mod+K", b: 7 })).toEqual({
      a: "Mod+K",
    });
    expect(readKeybindingOverrides(null)).toEqual({});
  });

  it("detects collisions with other actions only", () => {
    const bindings = resolveKeybindings({ "palette.open": "Mod+Shift+P" });
    expect(findConflict("action.new-thread", "Mod+Shift+P", bindings)?.id).toBe(
      "palette.open",
    );
    expect(findConflict("palette.open", "Mod+Shift+P", bindings)).toBeNull();
    expect(findConflict("action.new-thread", "Mod+J", bindings)).toBeNull();
  });

  it("drops default overrides on reset and unbinds the replaced action", () => {
    const overrides = { "palette.open": "Mod+Shift+P" };
    expect(withKeybinding(overrides, "palette.open", "Mod+K")).toEqual({});
    expect(
      replaceConflict(overrides, "action.new-thread", "Mod+Shift+P", "palette.open"),
    ).toEqual({
      "palette.open": "",
      "action.new-thread": "Mod+Shift+P",
    });
  });
});
