import { describe, expect, it } from "vitest";

import {
  DEFAULT_INLINE_CHAT_KEYBINDING,
  INLINE_CHAT_KEYBINDING_STORAGE_KEY,
  bindingFromKeyEvent,
  formatInlineChatKeybinding,
  matchesInlineChatKeybinding,
  parseInlineChatKeybinding,
  readInlineChatKeybinding,
  writeInlineChatKeybinding,
  type InlineChatKeybinding,
} from "./keybinding";

const event = (overrides: Partial<KeyboardEvent> = {}) =>
  ({
    key: "k",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  }) as Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

describe("matchesInlineChatKeybinding", () => {
  it("matches Ctrl or Cmd for Mod, case-insensitively", () => {
    expect(matchesInlineChatKeybinding(event(), DEFAULT_INLINE_CHAT_KEYBINDING)).toBe(true);
    expect(
      matchesInlineChatKeybinding(
        event({ ctrlKey: false, metaKey: true, key: "K" }),
        DEFAULT_INLINE_CHAT_KEYBINDING,
      ),
    ).toBe(true);
  });

  it("rejects the wrong key or extra modifiers", () => {
    expect(
      matchesInlineChatKeybinding(event({ key: "j" }), DEFAULT_INLINE_CHAT_KEYBINDING),
    ).toBe(false);
    expect(
      matchesInlineChatKeybinding(event({ altKey: true }), DEFAULT_INLINE_CHAT_KEYBINDING),
    ).toBe(false);
    expect(
      matchesInlineChatKeybinding(event({ shiftKey: true }), DEFAULT_INLINE_CHAT_KEYBINDING),
    ).toBe(false);
  });

  it("requires the exact modifier set of the binding", () => {
    const binding: InlineChatKeybinding = {
      key: "i",
      mod: true,
      shift: true,
      alt: false,
    };
    expect(
      matchesInlineChatKeybinding(event({ key: "i", shiftKey: true }), binding),
    ).toBe(true);
    expect(matchesInlineChatKeybinding(event({ key: "i" }), binding)).toBe(false);
  });
});

describe("bindingFromKeyEvent", () => {
  it("records the chord that was pressed", () => {
    expect(
      bindingFromKeyEvent(event({ key: "I", ctrlKey: true, shiftKey: true })),
    ).toEqual({ key: "i", mod: true, shift: true, alt: false });
    expect(
      bindingFromKeyEvent(event({ key: "k", ctrlKey: false, altKey: true })),
    ).toEqual({ key: "k", mod: false, shift: false, alt: true });
  });

  it("refuses bare letters and named keys", () => {
    expect(bindingFromKeyEvent(event({ key: "k", ctrlKey: false }))).toBeNull();
    expect(
      bindingFromKeyEvent(event({ key: "Enter", ctrlKey: true })),
    ).toBeNull();
  });
});

describe("formatInlineChatKeybinding", () => {
  it("uses the platform modifier label", () => {
    expect(formatInlineChatKeybinding(DEFAULT_INLINE_CHAT_KEYBINDING, "Ctrl+")).toBe(
      "Ctrl+K",
    );
    expect(formatInlineChatKeybinding(DEFAULT_INLINE_CHAT_KEYBINDING, "⌘")).toBe("⌘K");
  });

  it("includes alt and shift in order", () => {
    expect(
      formatInlineChatKeybinding(
        { key: "k", mod: true, alt: true, shift: true },
        "Ctrl+",
      ),
    ).toBe("Ctrl+Alt+Shift+K");
  });
});

describe("parseInlineChatKeybinding", () => {
  it("parses the common spellings", () => {
    expect(parseInlineChatKeybinding("Ctrl+K")).toEqual(DEFAULT_INLINE_CHAT_KEYBINDING);
    expect(parseInlineChatKeybinding("mod+k")).toEqual(DEFAULT_INLINE_CHAT_KEYBINDING);
    expect(parseInlineChatKeybinding("⌘K")).toEqual(DEFAULT_INLINE_CHAT_KEYBINDING);
    expect(parseInlineChatKeybinding("Alt+Enter")).toBeNull(); // named keys are not single chars
    expect(parseInlineChatKeybinding("Alt+I")).toEqual({
      key: "i",
      mod: false,
      shift: false,
      alt: true,
    });
    expect(parseInlineChatKeybinding("Ctrl+Shift+I")).toEqual({
      key: "i",
      mod: true,
      shift: true,
      alt: false,
    });
  });

  it("rejects unsafe or incomplete bindings", () => {
    expect(parseInlineChatKeybinding("K")).toBeNull(); // a bare letter would swallow typing
    expect(parseInlineChatKeybinding("Shift+K")).toBeNull();
    expect(parseInlineChatKeybinding("Ctrl+")).toBeNull();
    expect(parseInlineChatKeybinding("Ctrl+K+J")).toBeNull();
  });
});

describe("storage", () => {
  function memoryStore(initial: Record<string, string> = {}) {
    const values = new Map(Object.entries(initial));
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
      values,
    };
  }

  it("round-trips a binding", () => {
    const store = memoryStore();
    const binding: InlineChatKeybinding = { key: "i", mod: true, shift: true, alt: false };
    writeInlineChatKeybinding(binding, store);
    expect(readInlineChatKeybinding(store)).toEqual(binding);
    expect(store.values.has(INLINE_CHAT_KEYBINDING_STORAGE_KEY)).toBe(true);
  });

  it("falls back to the default for missing or corrupt values", () => {
    expect(readInlineChatKeybinding(memoryStore())).toEqual(
      DEFAULT_INLINE_CHAT_KEYBINDING,
    );
    expect(
      readInlineChatKeybinding(
        memoryStore({ [INLINE_CHAT_KEYBINDING_STORAGE_KEY]: "{not json" }),
      ),
    ).toEqual(DEFAULT_INLINE_CHAT_KEYBINDING);
    expect(
      readInlineChatKeybinding(
        memoryStore({
          [INLINE_CHAT_KEYBINDING_STORAGE_KEY]: JSON.stringify({ key: "k" }),
        }),
      ),
    ).toEqual(DEFAULT_INLINE_CHAT_KEYBINDING);
    expect(
      readInlineChatKeybinding(
        memoryStore({
          [INLINE_CHAT_KEYBINDING_STORAGE_KEY]: JSON.stringify({
            key: "k",
            mod: false,
            shift: false,
            alt: false,
          }),
        }),
      ),
    ).toEqual(DEFAULT_INLINE_CHAT_KEYBINDING);
  });
});
