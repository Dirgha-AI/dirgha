/**
 * Registry consistency — the single source of truth for desktop commands and
 * their chords.
 *
 * Three lists have to agree:
 *   1. `COMMANDS` in features/navigation/commands.ts (the palette's actions),
 *   2. `KEYBINDING_COMMANDS` in app/settings/keybindings.ts (the chords the
 *      keybinding editor and the dispatcher honour),
 *   3. the command ids the shell actually triggers from components/listeners.
 *
 * The settings tests already prove the catalogue -> registry direction and the
 * write path. This file pins the cross-registry contract: no orphan catalogue
 * row, no collision on either platform's effective chord, no palette row that
 * disagrees with the catalogue, and no shell trigger whose id is unknown to
 * either registry.
 */
import { describe, expect, it } from "vitest";

import { COMMANDS } from "../features/navigation/commands";
import {
  parseChord,
  reservedReason,
  signature,
} from "./settings/chords";
import {
  KEYBINDING_COMMANDS,
  effectiveChord,
  effectiveKeybinding,
  keybindingCommand,
  resolvedKeybindings,
} from "./settings/keybindings";

const PALETTE_IDS = COMMANDS.map((command) => command.id);
const CATALOGUE_IDS = KEYBINDING_COMMANDS.map((command) => command.id);
const PALETTE_BY_ID = new Map(COMMANDS.map((command) => [command.id, command]));

/**
 * Command ids the shell wires up by hand, mirroring the real trigger sites:
 * App.tsx (useCommandKeybindings), DesktopSidebar, TabStrip, PaneControls,
 * CommandPalette, Inspector, ThreadHeader, TranscriptModePicker /
 * transcriptMode.ts and OnboardingLaunchpad. A row here that stops existing in
 * the catalogue means a button's shortcut hint or a listener goes silently
 * dead; a new trigger should be added here with its command id.
 */
const TRIGGERED_COMMAND_IDS = [
  "nav.command-palette",
  "nav.settings",
  "nav.keyboard-shortcuts",
  "action.new-thread",
  "action.open-project",
  "view.toggle-sidebar",
  "view.toggle-inspector",
  "view.transcript-cycle",
] as const;

describe("keybinding / palette registry consistency", () => {
  it("has no duplicate ids in the palette registry", () => {
    expect(new Set(PALETTE_IDS).size).toBe(PALETTE_IDS.length);
  });

  it("binds only commands the palette registry really exposes", () => {
    for (const command of KEYBINDING_COMMANDS) {
      expect(
        PALETTE_BY_ID.has(command.id),
        `${command.id} is in KEYBINDING_COMMANDS but not in COMMANDS`,
      ).toBe(true);
    }
  });

  it("has a catalogue row and a palette row for every shell-triggered command", () => {
    for (const id of TRIGGERED_COMMAND_IDS) {
      expect(keybindingCommand(id), `${id} has no keybinding catalogue row`).toBeDefined();
      expect(PALETTE_BY_ID.has(id), `${id} is missing from the palette registry`).toBe(true);
      expect(effectiveChord(id), `${id} resolves to no chord`).toBeTruthy();
    }
  });

  it("never collides on the same effective chord on either platform", () => {
    for (const isMac of [false, true]) {
      const signatures = KEYBINDING_COMMANDS.map((command) => {
        const chord = parseChord(command.defaultChord);
        expect(
          chord,
          `${command.id} default "${command.defaultChord}" is not parseable`,
        ).not.toBeNull();
        return signature(chord!, isMac);
      });
      expect(
        new Set(signatures).size,
        `duplicate default chord on ${isMac ? "macOS" : "other platforms"}`,
      ).toBe(KEYBINDING_COMMANDS.length);
    }
  });

  it("never ships a default the editor itself would refuse", () => {
    for (const command of KEYBINDING_COMMANDS) {
      for (const isMac of [false, true]) {
        expect(
          reservedReason(command.defaultChord, isMac),
          `${command.id} default "${command.defaultChord}" is OS-reserved`,
        ).toBeNull();
      }
    }
  });

  it("keeps catalogue titles and palette titles in agreement", () => {
    for (const command of KEYBINDING_COMMANDS) {
      const paletteRow = PALETTE_BY_ID.get(command.id);
      expect(paletteRow, `${command.id} missing from palette`).toBeDefined();
      expect(
        paletteRow?.title,
        `${command.id} title drifted between catalogue and palette`,
      ).toBe(command.title);
    }
  });

  it("shows a chord in the palette for every catalogue row and invents none for the rest", () => {
    const catalogue = new Set(CATALOGUE_IDS);
    for (const id of CATALOGUE_IDS) {
      expect(effectiveChord(id), `${id} has no resolved chord`).toBeTruthy();
      expect(
        effectiveKeybinding(id),
        `${id} has no displayable chord for the palette`,
      ).toBeTruthy();
    }
    for (const id of PALETTE_IDS) {
      if (catalogue.has(id)) continue;
      expect(
        effectiveKeybinding(id),
        `${id} has no catalogue row but the palette would show a chord`,
      ).toBeUndefined();
    }
  });

  it("resolves defaults to a conflict-free set on both platforms", () => {
    for (const isMac of [false, true]) {
      const rows = resolvedKeybindings();
      expect(rows).toHaveLength(KEYBINDING_COMMANDS.length);
      const signatures = rows.map((row) => {
        const chord = parseChord(row.chord);
        expect(chord).not.toBeNull();
        return signature(chord!, isMac);
      });
      expect(new Set(signatures).size).toBe(rows.length);
    }
  });
});
