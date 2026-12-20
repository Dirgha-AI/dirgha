/**
 * The inline-chat keybinding: a machine-local preference, matched by the
 * editor host and edited from Settings → Sessions.
 *
 * It is scoped to the editor: while focus is inside the editor workbench the
 * inline-chat chord wins and stops propagating, so the global command
 * palette keeps its own Mod+K everywhere else. A binding must hold Mod or
 * Alt, so a plain letter can never swallow typing.
 */

import { useCallback, useSyncExternalStore } from "react";

export interface InlineChatKeybinding {
  /** Lowercase key name, e.g. "k". */
  key: string;
  /** Ctrl on Windows/Linux, Cmd on macOS. */
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

export const DEFAULT_INLINE_CHAT_KEYBINDING: InlineChatKeybinding = {
  key: "k",
  mod: true,
  shift: false,
  alt: false,
};

export const INLINE_CHAT_KEYBINDING_STORAGE_KEY =
  "dirgha.desktop.inlineChatKeybinding.v1";

type KeyEvent = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"
>;

export function matchesInlineChatKeybinding(
  event: KeyEvent,
  binding: InlineChatKeybinding,
): boolean {
  return (
    event.key.toLowerCase() === binding.key.toLowerCase() &&
    (event.ctrlKey || event.metaKey) === binding.mod &&
    event.altKey === binding.alt &&
    event.shiftKey === binding.shift
  );
}

/** "Ctrl+K" on Windows/Linux, "⌘K" on macOS (pass `modKey()`'s label). */
export function formatInlineChatKeybinding(
  binding: InlineChatKeybinding,
  modLabel = "Ctrl+",
): string {
  return [
    binding.mod ? modLabel : "",
    binding.alt ? "Alt+" : "",
    binding.shift ? "Shift+" : "",
    binding.key.toUpperCase(),
  ].join("");
}

/** The chord a key press represents, or null when it is not a safe binding. */
export function bindingFromKeyEvent(
  event: KeyEvent,
): InlineChatKeybinding | null {
  if (event.key.length !== 1) return null;
  const mod = event.ctrlKey || event.metaKey;
  if (!mod && !event.altKey) return null;
  return {
    key: event.key.toLowerCase(),
    mod,
    shift: event.shiftKey,
    alt: event.altKey,
  };
}

const MODIFIER_ALIASES: Record<string, "mod" | "alt" | "shift"> = {
  mod: "mod",
  ctrl: "mod",
  control: "mod",
  cmd: "mod",
  command: "mod",
  meta: "mod",
  alt: "alt",
  option: "alt",
  shift: "shift",
};

/**
 * Parse "Ctrl+K", "Mod+Shift+K", "⌘K" or "Alt+Enter". Returns null for
 * anything unsafe or incomplete: a binding needs Mod or Alt and exactly one
 * non-modifier key.
 */
export function parseInlineChatKeybinding(
  input: string,
): InlineChatKeybinding | null {
  // Accept the macOS glyph form ("⌘K", "⌥⇧K") as well as "Ctrl+K".
  const normalized = input
    .replace(/⌘/g, "Mod+")
    .replace(/⌃/g, "Ctrl+")
    .replace(/⌥/g, "Alt+")
    .replace(/⇧/g, "Shift+");
  const tokens = normalized
    .split("+")
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  const binding: InlineChatKeybinding = {
    key: "",
    mod: false,
    shift: false,
    alt: false,
  };
  for (const token of tokens) {
    const modifier = MODIFIER_ALIASES[token.toLowerCase()];
    if (modifier) {
      binding[modifier] = true;
    } else if (!binding.key && token.length === 1) {
      binding.key = token.toLowerCase();
    } else {
      return null;
    }
  }
  if (!binding.key || (!binding.mod && !binding.alt)) return null;
  return binding;
}

function isBinding(value: unknown): value is InlineChatKeybinding {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<InlineChatKeybinding>;
  return (
    typeof candidate.key === "string" &&
    candidate.key.length === 1 &&
    typeof candidate.mod === "boolean" &&
    typeof candidate.shift === "boolean" &&
    typeof candidate.alt === "boolean" &&
    (candidate.mod || candidate.alt)
  );
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readInlineChatKeybinding(
  store: Pick<Storage, "getItem"> | null = storage(),
): InlineChatKeybinding {
  try {
    const raw = store?.getItem(INLINE_CHAT_KEYBINDING_STORAGE_KEY);
    if (!raw) return DEFAULT_INLINE_CHAT_KEYBINDING;
    const parsed: unknown = JSON.parse(raw);
    return isBinding(parsed) ? parsed : DEFAULT_INLINE_CHAT_KEYBINDING;
  } catch {
    return DEFAULT_INLINE_CHAT_KEYBINDING;
  }
}

export function writeInlineChatKeybinding(
  binding: InlineChatKeybinding,
  store: Pick<Storage, "setItem" | "removeItem"> | null = storage(),
): void {
  try {
    store?.setItem(INLINE_CHAT_KEYBINDING_STORAGE_KEY, JSON.stringify(binding));
  } catch {
    // Storage full or denied: the preference applies for this session only.
  }
}

export function clearInlineChatKeybinding(
  store: Pick<Storage, "removeItem"> | null = storage(),
): void {
  try {
    store?.removeItem(INLINE_CHAT_KEYBINDING_STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}

export interface InlineChatKeybindingController {
  binding: InlineChatKeybinding;
  setBinding(binding: InlineChatKeybinding): void;
  resetBinding(): void;
}

// One module-level store, like appearance: every editor host and the Settings
// card read the same value, so a change applies without a remount.
let cached: InlineChatKeybinding | null = null;
const listeners = new Set<() => void>();

function current(): InlineChatKeybinding {
  cached ??= readInlineChatKeybinding();
  return cached;
}

function update(next: InlineChatKeybinding | null): void {
  if (next) writeInlineChatKeybinding(next);
  else clearInlineChatKeybinding();
  cached = next ?? DEFAULT_INLINE_CHAT_KEYBINDING;
  for (const listener of [...listeners]) listener();
}

/** Reset module state between tests. */
export function __resetInlineChatKeybindingForTests(): void {
  cached = null;
  listeners.clear();
}

export function useInlineChatKeybinding(): InlineChatKeybindingController {
  const binding = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    current,
    () => DEFAULT_INLINE_CHAT_KEYBINDING,
  );
  const setBinding = useCallback(
    (next: InlineChatKeybinding) => update(next),
    [],
  );
  const resetBinding = useCallback(() => update(null), []);
  return { binding, setBinding, resetBinding };
}
