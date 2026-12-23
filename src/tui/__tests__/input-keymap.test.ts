/**
 * Configurable keymap: spec parsing, config validation, resolution and
 * event matching. Everything here is pure — no Ink mount required.
 *
 * The user-facing contract for these bindings is docs/CLI-INPUT.md.
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEYMAP,
  KeymapEngine,
  KEYMAP_COMMANDS,
  exportKeymap,
  formatSpec,
  parseKeySpec,
  resolveKeymap,
} from "../ink/input/keymap.js";

function bindingsFor(command: string, keymap = DEFAULT_KEYMAP): string[] {
  return keymap.bindings
    .filter((b) => b.command === command)
    .map((b) => `${b.mode}:${formatSpec(b.steps)}`);
}

function sortedBindings(keymap: ReturnType<typeof resolveKeymap>): string[] {
  return keymap.bindings
    .map((b) => `${b.mode}:${formatSpec(b.steps)}->${b.command}`)
    .sort();
}

function commandFor(
  keymap: ReturnType<typeof resolveKeymap>,
  event: Parameters<KeymapEngine["press"]>[0],
  mode: Parameters<KeymapEngine["press"]>[1],
): string | null {
  return new KeymapEngine(keymap).press(event, mode).command;
}

const CTRL_J = { input: "j", key: { ctrl: true, meta: false, shift: false } };
const CTRL_Y = { input: "y", key: { ctrl: true, meta: false, shift: false } };
const CTRL_U = { input: "u", key: { ctrl: true, meta: false, shift: false } };
const CTRL_X = { input: "x", key: { ctrl: true, meta: false, shift: false } };
const UP = { input: "", key: { upArrow: true } };
const ALT_UP = { input: "", key: { upArrow: true, meta: true } };

describe("keymap spec parsing", () => {
  it("parses modifier keys, named keys and single characters", () => {
    const ctrlE = parseKeySpec("ctrl+e");
    expect(ctrlE.ok && formatSpec(ctrlE.spec.steps)).toBe("ctrl+e");

    const altUp = parseKeySpec("alt+up");
    expect(altUp.ok && formatSpec(altUp.spec.steps)).toBe("alt+up");

    const question = parseKeySpec("?");
    expect(question.ok && formatSpec(question.spec.steps)).toBe("?");

    const aliased = parseKeySpec("control+return");
    expect(aliased.ok && formatSpec(aliased.spec.steps)).toBe("ctrl+enter");
  });

  it("parses both leader chord spellings into two steps", () => {
    const spaced = parseKeySpec("leader n");
    expect(spaced.ok).toBe(true);
    if (spaced.ok) {
      expect(spaced.spec.steps).toHaveLength(2);
      expect(spaced.spec.steps[0]?.key).toBe("leader");
      expect(spaced.spec.steps[1]?.key).toBe("n");
    }

    const plus = parseKeySpec("leader+ctrl+u");
    expect(plus.ok && formatSpec(plus.spec.steps)).toBe("leader ctrl+u");
  });

  it("rejects malformed specs with a reason", () => {
    for (const bad of ["", "   ", "ctrl+", "hyper+x", "leader", "leader a b", "ctrl+nosuchkey"]) {
      const parsed = parseKeySpec(bad);
      expect(parsed.ok, bad).toBe(false);
      if (!parsed.ok) expect(parsed.error.length).toBeGreaterThan(0);
    }
    expect(parseKeySpec(42).ok).toBe(false);
  });
});

describe("keymap resolution", () => {
  it("binds every documented command to its default key", () => {
    for (const info of KEYMAP_COMMANDS) {
      expect(bindingsFor(info.command).length, info.command).toBeGreaterThan(0);
    }
    expect(bindingsFor("prompt.yolo")).toEqual(["global:ctrl+y"]);
    expect(bindingsFor("queue.reorderUp")).toEqual(["busy:alt+up"]);
    expect(bindingsFor("history.prev")).toEqual(["insert:up"]);
  });

  it("keeps one key free for each mode so Up means history when idle and the queue when busy", () => {
    expect(commandFor(DEFAULT_KEYMAP, UP, ["insert", "global"])).toBe("history.prev");
    expect(commandFor(DEFAULT_KEYMAP, UP, ["busy", "insert", "global"])).toBe(
      "queue.editLast",
    );
    expect(commandFor(DEFAULT_KEYMAP, ALT_UP, ["busy", "global"])).toBe(
      "queue.reorderUp",
    );
  });

  it("replaces a command's built-in key and leaves the old key unbound", () => {
    const keymap = resolveKeymap({
      bindings: [{ command: "prompt.yolo", key: "ctrl+j" }],
    });
    expect(keymap.errors).toEqual([]);
    expect(bindingsFor("prompt.yolo", keymap)).toEqual(["global:ctrl+j"]);
    expect(commandFor(keymap, CTRL_J, ["insert", "global"])).toBe("prompt.yolo");
    expect(commandFor(keymap, CTRL_Y, ["insert", "global"])).toBeNull();
  });

  it("scopes a replacement to one mode when the entry names a mode", () => {
    const keymap = resolveKeymap({
      bindings: [{ command: "history.prev", key: "ctrl+p", mode: "insert" }],
    });
    expect(bindingsFor("history.prev", keymap)).toEqual(["insert:ctrl+p"]);
  });

  it("disables a command's bindings on request", () => {
    const keymap = resolveKeymap({
      bindings: [{ command: "prompt.steer", disabled: true }],
    });
    expect(keymap.errors).toEqual([]);
    expect(bindingsFor("prompt.steer", keymap)).toEqual([]);
  });

  it("resolves leader chords against keymap.leader", () => {
    const keymap = resolveKeymap({
      leader: "ctrl+x",
      bindings: [{ command: "overlay.help", key: "leader h" }],
    });
    expect(keymap.errors).toEqual([]);
    expect(bindingsFor("overlay.help", keymap)).toContain("global:ctrl+x h");
  });

  it("rejects an invalid key binding instead of binding it", () => {
    const keymap = resolveKeymap({
      bindings: [{ command: "prompt.yolo", key: "hyper+q" }],
    });
    expect(keymap.errors).toHaveLength(1);
    expect(keymap.errors[0]).toContain("unknown modifier");
    expect(bindingsFor("prompt.yolo", keymap)).toEqual(["global:ctrl+y"]);
  });

  it("rejects unknown commands, modes and chord bindings without a leader", () => {
    const keymap = resolveKeymap({
      bindings: [
        { command: "prompt.nope", key: "ctrl+j" },
        { command: "prompt.yolo", key: "ctrl+j", mode: "sideways" },
        { command: "prompt.upgrade", key: "leader u" },
      ],
    });
    expect(keymap.errors).toHaveLength(3);
    expect(keymap.errors.join("\n")).toContain('unknown command "prompt.nope"');
    expect(keymap.errors.join("\n")).toContain("unknown mode");
    expect(keymap.errors.join("\n")).toContain("needs keymap.leader");
    expect(bindingsFor("prompt.yolo", keymap)).toEqual(["global:ctrl+y"]);
    expect(bindingsFor("prompt.upgrade", keymap)).toEqual(["insert:ctrl+u"]);
  });

  it("warns when a config key steals a key from another command", () => {
    const keymap = resolveKeymap({
      bindings: [{ command: "prompt.yolo", key: "ctrl+e" }],
    });
    expect(keymap.errors).toEqual([]);
    expect(keymap.warnings.join("\n")).toContain("ctrl+e was bound to paste.toggle");
    expect(bindingsFor("paste.toggle", keymap)).toEqual([]);
  });
});

describe("keymap config round-trip", () => {
  it("exports only config bindings and re-resolves to the same table", () => {
    const keymap = resolveKeymap({
      leader: "ctrl+x",
      bindings: [
        { command: "prompt.yolo", key: "ctrl+j" },
        { command: "prompt.steer", disabled: true },
        { command: "overlay.models", key: "ctrl+shift+m", mode: "insert" },
      ],
    });
    expect(keymap.errors).toEqual([]);

    const exported = exportKeymap(keymap);
    expect(exported.leader).toBe("ctrl+x");
    expect(exported.bindings.map((b) => b.command)).toEqual([
      "prompt.steer",
      "prompt.yolo",
      "overlay.models",
    ]);
    expect(exported.bindings[0]).toEqual({ command: "prompt.steer", disabled: true });

    const again = resolveKeymap(exported);
    expect(again.errors).toEqual([]);
    expect(sortedBindings(again)).toEqual(sortedBindings(keymap));
    expect(exportKeymap(again)).toEqual(exported);
  });

  it("exports an empty override list for the default keymap", () => {
    const exported = exportKeymap(DEFAULT_KEYMAP);
    expect(exported.leader).toBeUndefined();
    expect(exported.bindings).toEqual([]);
    expect(sortedBindings(resolveKeymap(exported))).toEqual(
      sortedBindings(DEFAULT_KEYMAP),
    );
  });
});

describe("keymap engine", () => {
  it("consumes bound keys and ignores keys nobody claimed", () => {
    const engine = new KeymapEngine(DEFAULT_KEYMAP);
    expect(engine.press(CTRL_Y, ["insert", "global"])).toEqual({
      command: "prompt.yolo",
      consumed: true,
      pending: false,
    });
    expect(engine.press({ input: "a", key: { meta: false } }, ["insert"])).toEqual({
      command: null,
      consumed: false,
      pending: false,
    });
  });

  it("holds a leader chord open until the second key arrives", () => {
    const engine = new KeymapEngine(
      resolveKeymap({
        leader: "ctrl+x",
        bindings: [{ command: "overlay.help", key: "leader h" }],
      }),
    );
    expect(engine.press(CTRL_X, ["insert", "global"])).toEqual({
      command: null,
      consumed: true,
      pending: true,
    });
    expect(engine.press({ input: "h", key: {} }, ["insert", "global"])).toEqual({
      command: "overlay.help",
      consumed: true,
      pending: false,
    });
    // A stale half-chord must not leak into the next keystroke.
    engine.press(CTRL_X, ["insert", "global"]);
    expect(engine.press({ input: "z", key: {} }, ["insert", "global"]).consumed).toBe(
      false,
    );
  });

  it("drops a half-typed chord on a paste burst", () => {
    const engine = new KeymapEngine(
      resolveKeymap({
        leader: "ctrl+x",
        bindings: [{ command: "overlay.help", key: "leader h" }],
      }),
    );
    engine.press(CTRL_X, ["insert"]);
    expect(engine.press({ input: "line one\nline two", key: {} }, ["insert"])).toEqual({
      command: null,
      consumed: false,
      pending: false,
    });
    expect(engine.pending).toBeNull();
  });

  it("prefers the more specific mode when the same key is bound twice", () => {
    const engine = new KeymapEngine(DEFAULT_KEYMAP);
    expect(engine.press(UP, ["busy", "insert", "global"]).command).toBe("queue.editLast");
    engine.reset();
    expect(engine.press(UP, ["insert", "global"]).command).toBe("history.prev");
    engine.reset();
    expect(engine.press(UP, ["global"]).command).toBeNull();
  });

  it("picks up a new keymap without keeping leader state", () => {
    const engine = new KeymapEngine(DEFAULT_KEYMAP);
    engine.setKeymap(resolveKeymap({ bindings: [{ command: "prompt.upgrade", key: "ctrl+g" }] }));
    expect(engine.pending).toBeNull();
    expect(engine.press(CTRL_U, ["insert", "global"]).command).toBeNull();
  });
});
