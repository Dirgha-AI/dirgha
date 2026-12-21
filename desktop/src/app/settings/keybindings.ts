/**
 * Command keybindings — the catalogue, its defaults, and one resolution path.
 *
 * The catalogue is the complete list of chords the shell can take: every entry
 * names a real command id from the command registry, so a row in the editor is
 * a chord the dispatcher will actually honour. A command with no entry has no
 * shortcut and the editor does not invent one.
 *
 * Overrides live in the desktop settings schema (`keybindings.map`), which
 * means they are validated, migrated and persisted exactly like every other
 * preference. On read every override is re-checked — parseable, not reserved
 * by the OS, no duplicate chord — and anything that fails falls back to the
 * command's default instead of leaving the shell with a key that fires twice
 * or never. `setKeybinding` refuses the same cases up front with a message,
 * so storage only ever holds chords the user was told about.
 */
import {
  captureBinding,
  chordSignature,
  displayChord,
  formatChord,
  hasPrimaryModifier,
  parseChord,
  reservedReason,
  signature,
  type CaptureResult,
} from "./chords";
import { readSetting, writeSetting, type SettingsStorage } from "./store";

export type KeybindingGroup = "navigation" | "sessions" | "view";

export interface KeybindingCommand {
  /** The command registry id this chord runs. */
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly group: KeybindingGroup;
  readonly keywords: readonly string[];
  readonly defaultChord: string;
}

export const KEYBINDING_COMMANDS: readonly KeybindingCommand[] = [
  {
    id: "nav.command-palette",
    title: "Open command palette",
    description: "Search every action, destination and setting.",
    group: "navigation",
    keywords: ["search", "palette", "commands"],
    defaultChord: "Mod+K",
  },
  {
    id: "nav.settings",
    title: "Open Settings",
    description: "Open the Settings dialog.",
    group: "navigation",
    keywords: ["preferences", "configure"],
    defaultChord: "Mod+,",
  },
  {
    id: "nav.keyboard-shortcuts",
    title: "Show keyboard shortcuts",
    description: "Open the quick reference for every global shortcut.",
    group: "navigation",
    keywords: ["shortcuts", "help", "keys", "cheat sheet", "reference"],
    defaultChord: "Mod+/",
  },
  {
    id: "action.new-thread",
    title: "New thread",
    description: "Start a new Session in the selected project.",
    group: "sessions",
    keywords: ["new session", "create", "start"],
    defaultChord: "Mod+N",
  },
  {
    id: "action.open-project",
    title: "Open project folder",
    description: "Choose the folder this window works in.",
    group: "sessions",
    keywords: ["workspace", "directory", "folder"],
    defaultChord: "Mod+Shift+O",
  },
  {
    id: "view.toggle-sidebar",
    title: "Toggle navigation pane",
    description: "Collapse or expand the navigation pane.",
    group: "view",
    keywords: ["sidebar", "collapse", "expand"],
    defaultChord: "Mod+B",
  },
  {
    id: "view.toggle-inspector",
    title: "Toggle review panel",
    description: "Show or hide the review panel beside the conversation.",
    group: "view",
    keywords: ["inspector", "review", "panel", "diff"],
    defaultChord: "Mod+Shift+B",
  },
  {
    id: "view.transcript-cycle",
    title: "Cycle transcript detail",
    description: "Step Normal → Verbose → Summary in the open Session.",
    group: "view",
    keywords: ["transcript", "verbosity", "detail"],
    defaultChord: "Ctrl+O",
  },
];

const BY_ID = new Map(KEYBINDING_COMMANDS.map((command) => [command.id, command]));

export const KEYBINDING_STORAGE_KEY = "keybindings.map";

export interface ResolvedKeybinding {
  readonly command: KeybindingCommand;
  /** Canonical chord text currently in force. */
  readonly chord: string;
  readonly isDefault: boolean;
}

function overrides(storage?: SettingsStorage | null): Record<string, string> {
  return readSetting<Record<string, string>>(KEYBINDING_STORAGE_KEY, storage);
}

/**
 * Apply overrides to the defaults in catalogue order, skipping anything that
 * is not a bindable chord or that collides with a chord already in force.
 */
export function resolvedKeybindings(
  storage?: SettingsStorage | null,
): ResolvedKeybinding[] {
  const requested = overrides(storage);
  const chords = new Map<string, string>(
    KEYBINDING_COMMANDS.map((command) => [command.id, command.defaultChord]),
  );
  const accepted = new Map<string, string>();
  for (const command of KEYBINDING_COMMANDS) {
    const raw = requested[command.id];
    if (typeof raw !== "string") continue;
    const chord = parseChord(raw);
    if (!chord) continue;
    const text = formatChord(chord);
    if (reservedReason(text)) continue;
    if (!hasPrimaryModifier(chord) && !/^F\d{1,2}$/.test(chord.key)) continue;
    const target = signature(chord);
    const collides = [...chords.keys()].some(
      (otherId) =>
        otherId !== command.id &&
        chordSignature(chords.get(otherId) ?? "") === target,
    );
    if (collides) continue;
    chords.set(command.id, text);
    accepted.set(command.id, text);
  }
  return KEYBINDING_COMMANDS.map((command) => ({
    command,
    chord: chords.get(command.id) ?? command.defaultChord,
    isDefault: !accepted.has(command.id),
  }));
}

/** Canonical chord text in force for one command, or undefined if unknown. */
export function effectiveChord(
  commandId: string,
  storage?: SettingsStorage | null,
): string | undefined {
  return resolvedKeybindings(storage).find((row) => row.command.id === commandId)
    ?.chord;
}

/** Display label (`⌘K` / `Ctrl+K`) for a command, or undefined. */
export function effectiveKeybinding(
  commandId: string,
  storage?: SettingsStorage | null,
): string | undefined {
  const chord = effectiveChord(commandId, storage);
  return chord ? displayChord(chord) : undefined;
}

/**
 * True when this keydown is the command's current chord. Modifiers must match
 * exactly: adding Shift to a bound chord is a different chord, not the same
 * one "with emphasis".
 */
export function matchesKeybinding(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
  commandId: string,
  storage?: SettingsStorage | null,
): boolean {
  const bound = effectiveChord(commandId, storage);
  if (!bound) return false;
  const expected = chordSignature(bound);
  const pressed = captureBinding(event);
  if (expected === null || !pressed.ok) return false;
  return expected === chordSignature(pressed.chord);
}

export type SetKeybindingResult =
  | { ok: true; chord: string }
  | {
      ok: false;
      reason: "unknown-command" | "invalid" | "reserved" | "no-modifier" | "conflict";
      message: string;
      /** Ids already holding the requested chord (conflict only). */
      conflicts?: string[];
    };

/** Validate a captured chord for one command without storing it. */
export function validateKeybinding(
  commandId: string,
  chordText: string,
  storage?: SettingsStorage | null,
): SetKeybindingResult {
  const command = BY_ID.get(commandId);
  if (!command) {
    return { ok: false, reason: "unknown-command", message: "That command has no shortcut." };
  }
  const chord = parseChord(chordText);
  if (!chord) {
    return { ok: false, reason: "invalid", message: "That is not a key combination." };
  }
  const text = formatChord(chord);
  const reserved = reservedReason(text);
  if (reserved) {
    return {
      ok: false,
      reason: "reserved",
      message: `${displayChord(text)} is reserved by the operating system to ${reserved}. Choose another combination.`,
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
  const target = signature(chord);
  const conflicts = resolvedKeybindings(storage)
    .filter(
      (row) =>
        row.command.id !== commandId && chordSignature(row.chord) === target,
    )
    .map((row) => row.command.id);
  if (conflicts.length > 0) {
    const taken = conflicts
      .map((id) => BY_ID.get(id)?.title ?? id)
      .join(", ");
    return {
      ok: false,
      reason: "conflict",
      conflicts,
      message: `${displayChord(text)} is already assigned to ${taken}. Pick a combination that is not in use.`,
    };
  }
  return { ok: true, chord: text };
}

/** Capture a keydown for one command, then validate it as a binding. */
export function captureKeybinding(
  commandId: string,
  event: Parameters<typeof captureBinding>[0],
  storage?: SettingsStorage | null,
): SetKeybindingResult {
  const captured: CaptureResult = captureBinding(event);
  if (!captured.ok) {
    return {
      ok: false,
      reason: captured.reason === "reserved" ? "reserved" : "invalid",
      message: captured.message,
    };
  }
  return validateKeybinding(commandId, captured.chord, storage);
}

/** Store a confirmed binding. Refuses duplicates; never overwrites silently. */
export function setKeybinding(
  commandId: string,
  chordText: string,
  storage?: SettingsStorage | null,
): SetKeybindingResult {
  const result = validateKeybinding(commandId, chordText, storage);
  if (!result.ok) return result;
  const next = { ...overrides(storage) };
  const command = BY_ID.get(commandId);
  if (command && result.chord === command.defaultChord) delete next[commandId];
  else next[commandId] = result.chord;
  writeSetting(KEYBINDING_STORAGE_KEY, next, storage);
  return result;
}

/** Restore one command's default. */
export function resetKeybinding(
  commandId: string,
  storage?: SettingsStorage | null,
): void {
  const next = { ...overrides(storage) };
  delete next[commandId];
  writeSetting(KEYBINDING_STORAGE_KEY, next, storage);
}

/** Restore every default. */
export function resetAllKeybindings(storage?: SettingsStorage | null): void {
  writeSetting(KEYBINDING_STORAGE_KEY, {}, storage);
}

/** How many commands currently differ from their default. */
export function overriddenCount(storage?: SettingsStorage | null): number {
  return resolvedKeybindings(storage).filter((row) => !row.isDefault).length;
}

export function keybindingCommand(commandId: string): KeybindingCommand | undefined {
  return BY_ID.get(commandId);
}
