/**
 * Keyboard chords — parsing, canonical text, capture and reserved-key rules.
 *
 * A shortcut is stored as text (`Mod+Shift+K`), not as a live object, because
 * the point of the settings row is that it survives a restart and can be read
 * by a human in a bug report. `Mod` is the platform's primary modifier (Cmd on
 * macOS, Ctrl elsewhere), so one stored chord stays right when the same
 * preference is carried between platforms; Ctrl/Meta are kept explicit when
 * the user captures them explicitly.
 *
 * Everything here is total over its input: an unparseable string, a bare
 * modifier keydown or a chord the operating system already owns resolves to
 * `null`/a reason, never to a thrown error and never to a binding that will
 * silently not fire.
 *
 * The reserved list is intentionally conservative — window management,
 * application switchers, screenshot and text-console chords that an app
 * cannot intercept. Refusing to bind them here is how the editor keeps its
 * promise: every chord it accepts is one the shell actually receives.
 */
import { isMacPlatform } from "../../platform/modKey";

export interface KeyChord {
  /** Canonical key name: `K`, `1`, `F5`, `Escape`, `,`. */
  key: string;
  /** Platform primary modifier (Cmd on macOS, Ctrl elsewhere). */
  mod: boolean;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
}

const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Dead",
  "Unidentified",
  "OS",
  "Super",
]);

const NAMED_KEYS: Record<string, string> = {
  " ": "Space",
  spacebar: "Space",
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  printscreen: "PrintScreen",
};

const MODIFIER_ALIASES: Record<string, keyof Pick<KeyChord, "mod" | "ctrl" | "meta" | "alt" | "shift">> = {
  mod: "mod",
  cmd: "mod",
  command: "mod",
  ctrl: "ctrl",
  control: "ctrl",
  meta: "meta",
  super: "meta",
  win: "meta",
  alt: "alt",
  option: "alt",
  opt: "alt",
  shift: "shift",
};

function normalizeKeyName(token: string): string | null {
  const lower = token.toLowerCase();
  if (NAMED_KEYS[lower]) return NAMED_KEYS[lower];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower.toUpperCase();
  if (token.length === 1) {
    return /[a-z]/i.test(token) ? token.toUpperCase() : token;
  }
  return null;
}

/** Parse canonical or human text. Returns null when any token is unknown. */
export function parseChord(text: unknown): KeyChord | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  const tokens = text
    .split("+")
    .map((token) => token.trim())
    .filter((token) => token !== "");
  if (tokens.length === 0) return null;
  const chord: KeyChord = {
    key: "",
    mod: false,
    ctrl: false,
    meta: false,
    alt: false,
    shift: false,
  };
  for (const token of tokens) {
    const modifier = MODIFIER_ALIASES[token.toLowerCase()];
    if (modifier) {
      chord[modifier] = true;
      continue;
    }
    if (chord.key !== "") return null; // two non-modifier keys
    const key = normalizeKeyName(token);
    if (!key) return null;
    chord.key = key;
  }
  return chord.key === "" ? null : chord;
}

/** Canonical text: modifiers in a fixed order, then the key. */
export function formatChord(chord: KeyChord): string {
  const parts: string[] = [];
  if (chord.mod) parts.push("Mod");
  if (chord.ctrl) parts.push("Ctrl");
  if (chord.meta) parts.push("Meta");
  if (chord.alt) parts.push("Alt");
  if (chord.shift) parts.push("Shift");
  parts.push(chord.key);
  return parts.join("+");
}

export function sameChord(left: KeyChord, right: KeyChord, isMac = isMacPlatform()): boolean {
  return signature(left, isMac) === signature(right, isMac);
}

/**
 * Compare chords by what they do on this platform, not how they were written:
 * `Mod+K` and `Ctrl+K` are the same physical chord off macOS, and must be
 * treated as a conflict.
 */
export function signature(chord: KeyChord, isMac = isMacPlatform()): string {
  const ctrl = chord.ctrl || (chord.mod && !isMac);
  const meta = chord.meta || (chord.mod && isMac);
  return [
    ctrl ? "c" : "-",
    meta ? "m" : "-",
    chord.alt ? "a" : "-",
    chord.shift ? "s" : "-",
    chord.key.toLowerCase(),
  ].join("");
}

export function hasPrimaryModifier(chord: KeyChord): boolean {
  return chord.mod || chord.ctrl || chord.meta || chord.alt;
}

/** Signature of a chord in text form, or null when the text is not a chord. */
export function chordSignature(
  text: string,
  isMac = isMacPlatform(),
): string | null {
  const chord = parseChord(text);
  return chord ? signature(chord, isMac) : null;
}

/** Platform-aware label: `Mod+K` reads `⌘K` on macOS and `Ctrl+K` elsewhere. */
export function displayChord(text: string, isMac = isMacPlatform()): string {
  const chord = parseChord(text);
  if (!chord) return text;
  if (!isMac) {
    const parts: string[] = [];
    if (chord.mod || chord.ctrl) parts.push("Ctrl");
    if (chord.meta) parts.push("Win");
    if (chord.alt) parts.push("Alt");
    if (chord.shift) parts.push("Shift");
    parts.push(chord.key.length === 1 ? chord.key : chord.key);
    return parts.join("+");
  }
  const glyphs = [
    chord.ctrl ? "Ctrl+" : "",
    chord.mod || chord.meta ? "⌘" : "",
    chord.alt ? "⌥" : "",
    chord.shift ? "⇧" : "",
  ].join("");
  return `${glyphs}${chord.key}`;
}

/** Turn a keydown into the canonical chord, or null for a bare modifier. */
export function chordFromEvent(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
  isMac = isMacPlatform(),
): KeyChord | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  const key = normalizeKeyName(event.key);
  if (!key) return null;
  const chord: KeyChord = {
    key,
    mod: false,
    ctrl: event.ctrlKey,
    meta: event.metaKey,
    alt: event.altKey,
    shift: event.shiftKey,
  };
  // The platform's primary modifier and only it: store one portable chord.
  if (isMac ? chord.meta && !chord.ctrl : chord.ctrl && !chord.meta) {
    chord.mod = true;
    chord.ctrl = false;
    chord.meta = false;
  }
  return chord;
}

interface ReservedChord {
  chord: string;
  /** Which desktop the chord is reserved on; `all` applies everywhere. */
  platform: "all" | "mac" | "other";
  reason: string;
}

const RESERVED: readonly ReservedChord[] = [
  { chord: "Mod+Q", platform: "mac", reason: "quit the application" },
  { chord: "Mod+W", platform: "mac", reason: "close the window" },
  { chord: "Mod+M", platform: "mac", reason: "minimise the window" },
  { chord: "Mod+H", platform: "mac", reason: "hide the application" },
  { chord: "Mod+Tab", platform: "mac", reason: "switch applications" },
  { chord: "Mod+Space", platform: "mac", reason: "open system search" },
  { chord: "Mod+Shift+3", platform: "mac", reason: "take a screenshot" },
  { chord: "Mod+Shift+4", platform: "mac", reason: "take a screenshot" },
  { chord: "Mod+Shift+5", platform: "mac", reason: "screen recording" },
  { chord: "Ctrl+Mod+Q", platform: "mac", reason: "lock the screen" },
  { chord: "Alt+Mod+Escape", platform: "mac", reason: "force quit" },
  { chord: "Ctrl+ArrowUp", platform: "mac", reason: "Mission Control" },
  { chord: "Ctrl+ArrowDown", platform: "mac", reason: "application windows" },
  { chord: "Alt+F4", platform: "other", reason: "close the window" },
  { chord: "Alt+Tab", platform: "other", reason: "switch applications" },
  { chord: "Alt+Space", platform: "other", reason: "open the window menu" },
  { chord: "Ctrl+Alt+Delete", platform: "other", reason: "security screen" },
  { chord: "Ctrl+Shift+Escape", platform: "other", reason: "task manager" },
  { chord: "Meta+L", platform: "other", reason: "lock the screen" },
  { chord: "Meta+D", platform: "other", reason: "show the desktop" },
  { chord: "Meta+E", platform: "other", reason: "open the file browser" },
  { chord: "Meta+Tab", platform: "other", reason: "switch applications" },
  { chord: "PrintScreen", platform: "all", reason: "copy a screenshot" },
];

for (let index = 1; index <= 12; index += 1) {
  // Ctrl+Alt+F1..F12 switches to a text console on Linux.
  (RESERVED as ReservedChord[]).push({
    chord: `Ctrl+Alt+F${index}`,
    platform: "other",
    reason: "switch to a text console",
  });
}

export const RESERVED_CHORDS: readonly ReservedChord[] = RESERVED;

/** Why the OS owns this chord, or null when the app may take it. */
export function reservedReason(
  chordText: string,
  isMac = isMacPlatform(),
): string | null {
  const chord = parseChord(chordText);
  if (!chord) return null;
  const target = signature(chord, isMac);
  for (const reserved of RESERVED) {
    if (reserved.platform !== "all" && (reserved.platform === "mac") !== isMac) {
      continue;
    }
    const candidate = parseChord(reserved.chord);
    if (candidate && signature(candidate, isMac) === target) {
      return reserved.reason;
    }
  }
  return null;
}

export type CaptureResult =
  | { ok: true; chord: string }
  | { ok: false; reason: "modifier-only" | "unsupported-key" | "no-modifier" | "reserved"; message: string };

/** Turn one captured keydown into a bindable chord, or explain the refusal. */
export function captureBinding(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
  isMac = isMacPlatform(),
): CaptureResult {
  if (MODIFIER_KEYS.has(event.key)) {
    return {
      ok: false,
      reason: "modifier-only",
      message: "Press a modifier together with a key.",
    };
  }
  const chord = chordFromEvent(event, isMac);
  if (!chord) {
    return {
      ok: false,
      reason: "unsupported-key",
      message: "That key cannot be used as a shortcut.",
    };
  }
  const text = formatChord(chord);
  const reserved = reservedReason(text, isMac);
  if (reserved) {
    return {
      ok: false,
      reason: "reserved",
      message: `${displayChord(text, isMac)} is reserved by the operating system to ${reserved}. Choose another combination.`,
    };
  }
  if (!hasPrimaryModifier(chord) && !/^F\d{1,2}$/.test(chord.key)) {
    return {
      ok: false,
      reason: "no-modifier",
      message:
        "A shortcut needs Mod, Ctrl, Alt or Meta together with a key (function keys can stand alone).",
    };
  }
  return { ok: true, chord: text };
}
