/**
 * Desktop keybindings registry and chord helpers.
 *
 * This is the small adapter the Settings → Keyboard editor and the shell
 * shortcut handler share. Action ids follow the command registry naming
 * (`action.*`, `view.*`) so the command palette registry (D3) can adopt the
 * same resolved map without renaming ids; `palette.open` is the shell-level
 * toggle for the palette itself.
 *
 * Canonical chords are persisted in user config as modifier tokens plus a
 * key (`Mod+Shift+P`). `Mod` means ⌘ on macOS and Ctrl elsewhere; display
 * formatting goes through `platform/modKey` so labels follow the OS.
 */

import { altKey, isMacPlatform, modKey, shiftKey } from "../../platform/modKey";

export type KeybindingActionId =
  | "palette.open"
  | "action.new-thread"
  | "view.toggle-sidebar";

export interface KeybindingAction {
  id: KeybindingActionId;
  titleKey: string;
  title: string;
  descriptionKey: string;
  description: string;
  defaultChord: string;
}

export const KEYBINDING_ACTIONS: readonly KeybindingAction[] = [
  {
    id: "palette.open",
    titleKey: "settings.keybindings.action.paletteOpen",
    title: "Open command palette",
    descriptionKey: "settings.keybindings.action.paletteOpenDescription",
    description: "Open or close the command palette.",
    defaultChord: "Mod+K",
  },
  {
    id: "action.new-thread",
    titleKey: "settings.keybindings.action.newThread",
    title: "New Session",
    descriptionKey: "settings.keybindings.action.newThreadDescription",
    description: "Start a new Session in the selected project.",
    defaultChord: "Mod+N",
  },
  {
    id: "view.toggle-sidebar",
    titleKey: "settings.keybindings.action.toggleSidebar",
    title: "Toggle sidebar",
    descriptionKey: "settings.keybindings.action.toggleSidebarDescription",
    description: "Collapse or show the navigation sidebar.",
    defaultChord: "Mod+B",
  },
];

export type KeybindingOverrides = Record<string, string>;
export type ResolvedKeybindings = Record<KeybindingActionId, string>;

export interface ParsedChord {
  mod: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export type KeyEventLike = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"
>;

const MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Fn",
  "Meta",
  "OS",
  "Shift",
]);

const NAMED_KEYS = new Set([
  "Backspace",
  "Space",
  "Delete",
  "End",
  "Enter",
  "Home",
  "Insert",
  "PageDown",
  "PageUp",
  "Tab",
]);

function actionById(id: string): KeybindingAction | undefined {
  return KEYBINDING_ACTIONS.find((action) => action.id === id);
}

export function normalizeEventKey(key: string): string | null {
  if (!key || key === "Escape") return null;
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  if (key.startsWith("Arrow") || NAMED_KEYS.has(key)) return key;
  return null;
}

/** Build a canonical chord from a keydown event; modifier-only presses return null. */
export function chordFromEvent(event: KeyEventLike): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  if (!(event.ctrlKey || event.metaKey || event.altKey)) return null;
  const key = normalizeEventKey(event.key);
  if (!key) return null;
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Mod");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

export function parseChord(chord: string): ParsedChord | null {
  const tokens = chord
    .trim()
    .split("+")
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length < 2) return null;
  const key = tokens[tokens.length - 1];
  let mod = false;
  let alt = false;
  let shift = false;
  for (const raw of tokens.slice(0, -1)) {
    const token = raw.toLowerCase();
    if (["mod", "ctrl", "control", "cmd", "command", "meta"].includes(token)) {
      mod = true;
    } else if (["alt", "option", "opt"].includes(token)) {
      alt = true;
    } else if (token === "shift") {
      shift = true;
    } else {
      return null;
    }
  }
  if (!mod && !alt && !shift) return null;
  const normalizedKey = normalizeEventKey(key);
  if (!normalizedKey) return null;
  return { mod, alt, shift, key: normalizedKey };
}

export function chordEquals(left: string, right: string): boolean {
  const parsedLeft = parseChord(left);
  const parsedRight = parseChord(right);
  if (!parsedLeft || !parsedRight) {
    return left.trim().toLowerCase() === right.trim().toLowerCase();
  }
  return (
    parsedLeft.mod === parsedRight.mod &&
    parsedLeft.alt === parsedRight.alt &&
    parsedLeft.shift === parsedRight.shift &&
    parsedLeft.key.toLowerCase() === parsedRight.key.toLowerCase()
  );
}

function displayKey(key: string): string {
  return key === "Space" ? "Space" : key;
}

/** Human-readable chord label using the platform modifier glyphs/names. */
export function formatChord(chord: string): string {
  if (!chord.trim()) return "";
  const parsed = parseChord(chord);
  if (!parsed) return chord;
  const key = displayKey(parsed.key);
  if (isMacPlatform()) {
    return `${parsed.mod ? modKey() : ""}${parsed.alt ? altKey() : ""}${
      parsed.shift ? shiftKey() : ""
    }${key}`;
  }
  const parts: string[] = [];
  if (parsed.mod) parts.push(modKey().replace(/\+$/, ""));
  if (parsed.alt) parts.push(altKey().replace(/\+$/, ""));
  if (parsed.shift) parts.push(shiftKey().replace(/\+$/, ""));
  parts.push(key);
  return parts.join("+");
}

export function matchesChord(event: KeyEventLike, chord: string): boolean {
  const parsed = parseChord(chord);
  if (!parsed) return false;
  const mod = Boolean(event.ctrlKey || event.metaKey);
  if (parsed.mod !== mod) return false;
  if (parsed.alt !== Boolean(event.altKey)) return false;
  if (parsed.shift !== Boolean(event.shiftKey)) return false;
  const key = normalizeEventKey(event.key);
  return key !== null && key.toLowerCase() === parsed.key.toLowerCase();
}

/** Sanitize the persisted config map; corrupt values are ignored. */
export function readKeybindingOverrides(raw: unknown): KeybindingOverrides {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const overrides: KeybindingOverrides = {};
  for (const [actionId, value] of Object.entries(raw)) {
    if (typeof value === "string") overrides[actionId] = value;
  }
  return overrides;
}

export function resolveKeybindings(
  overrides: KeybindingOverrides | null | undefined,
): ResolvedKeybindings {
  const resolved = {} as ResolvedKeybindings;
  for (const action of KEYBINDING_ACTIONS) {
    const value = overrides?.[action.id];
    resolved[action.id] =
      typeof value === "string" &&
      (value === "" || parseChord(value) !== null)
        ? value
        : action.defaultChord;
  }
  return resolved;
}

/** The action currently bound to `chord`, excluding `actionId` itself. */
export function findConflict(
  actionId: string,
  chord: string,
  bindings: ResolvedKeybindings | KeybindingOverrides,
): KeybindingAction | null {
  if (!chord) return null;
  for (const action of KEYBINDING_ACTIONS) {
    if (action.id === actionId) continue;
    const other = bindings[action.id];
    if (typeof other === "string" && other && chordEquals(other, chord)) {
      return action;
    }
  }
  return null;
}

export function withKeybinding(
  overrides: KeybindingOverrides,
  actionId: string,
  chord: string,
): KeybindingOverrides {
  const next: KeybindingOverrides = { ...overrides };
  const action = actionById(actionId);
  if (action && chord === action.defaultChord) {
    delete next[actionId];
  } else {
    next[actionId] = chord;
  }
  return next;
}

/** Resolve a captured chord to the overrides map, unbinding any conflict. */
export function replaceConflict(
  overrides: KeybindingOverrides,
  actionId: string,
  chord: string,
  conflictId: string,
): KeybindingOverrides {
  const next = withKeybinding(overrides, actionId, chord);
  next[conflictId] = "";
  return next;
}

export const DEFAULT_KEYBINDINGS: ResolvedKeybindings = resolveKeybindings({});
