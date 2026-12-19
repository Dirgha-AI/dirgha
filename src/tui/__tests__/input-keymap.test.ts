import { describe, it, expect } from "vitest";
import {
  DEFAULT_LEADER_KEY,
  KeymapMatcher,
  detectKeymapConflicts,
  exportKeymapConfig,
  inkKeyToEventName,
  normalizeKey,
  parseKeyChord,
  resolveKeymap,
  validateKeymap,
  type KeymapConfig,
} from "../ink/input/keymap.js";

describe("keymap normalization and chords", () => {
  it("normalizes modifier and key aliases", () => {
    expect(normalizeKey("Ctrl+E")).toBe("ctrl+e");
    expect(normalizeKey("Control+Return")).toBe("ctrl+enter");
    expect(normalizeKey("Meta+Up")).toBe("alt+up");
    expect(normalizeKey("ESC")).toBe("esc");
    expect(normalizeKey(" ")).toBe("space");
    expect(normalizeKey("shift+ctrl+x")).toBe("ctrl+shift+x");
  });

  it("parses leader chords in string, token and array forms", () => {
    expect(parseKeyChord("leader n", "ctrl+x")).toEqual(["ctrl+x", "n"]);
    expect(parseKeyChord("leader+u", "ctrl+a")).toEqual(["ctrl+a", "u"]);
    expect(parseKeyChord(["leader", "q"], "ctrl+x")).toEqual([
      "ctrl+x",
      "q",
    ]);
    expect(parseKeyChord("ctrl+g", "ctrl+x")).toEqual(["ctrl+g"]);
  });

  it("rejects empty bindings", () => {
    expect(() => parseKeyChord("")).toThrow();
    expect(() => normalizeKey("")).toThrow();
  });
});

describe("resolveKeymap", () => {
  it("exposes leader + default bindings", () => {
    const km = resolveKeymap();
    expect(km.leader).toBe(DEFAULT_LEADER_KEY);
    expect(km.bindings.length).toBeGreaterThan(5);
    const quit = km.bindings.find((b) => b.command === "app.quit");
    expect(quit?.chord).toBe("ctrl+x q");
    expect(quit?.mode).toBe("global");
    expect(quit?.preventDefault).toBe(true);
    expect(quit?.fallthrough).toBe(false);
  });

  it("user binding replaces defaults for the same command", () => {
    const km = resolveKeymap({
      leader: "ctrl+a",
      bindings: [
        { command: "prompt.editor", key: "ctrl+o", mode: "insert" },
      ],
    });
    expect(km.leader).toBe("ctrl+a");
    const editor = km.bindings.filter((b) => b.command === "prompt.editor");
    expect(editor).toHaveLength(1);
    expect(editor[0]?.chord).toBe("ctrl+o");
    const quit = km.bindings.find((b) => b.command === "app.quit");
    expect(quit?.chord).toBe("ctrl+a q");
  });

  it("disabled removes a command including its defaults", () => {
    const km = resolveKeymap({
      bindings: [{ command: "app.quit", key: "ctrl+q", disabled: true }],
    });
    expect(km.bindings.some((b) => b.command === "app.quit")).toBe(false);
  });

  it("falls back to default leader for an invalid leader value", () => {
    const km = resolveKeymap({ leader: "" });
    expect(km.leader).toBe(DEFAULT_LEADER_KEY);
  });
});

describe("keymap conflict detection", () => {
  it("reports duplicate bindings in the same mode", () => {
    const conflicts = detectKeymapConflicts([
      { command: "a", key: "ctrl+e", mode: "insert" },
      { command: "b", key: "ctrl+e", mode: "insert" },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.reason).toBe("duplicate");
    expect(conflicts[0]?.commands.sort()).toEqual(["a", "b"]);
  });

  it("reports global/mode overlaps across different commands", () => {
    const conflicts = detectKeymapConflicts([
      { command: "a", key: "ctrl+e", mode: "global" },
      { command: "b", key: "ctrl+e", mode: "insert" },
    ]);
    expect(conflicts.some((c) => c.reason === "mode-overlap")).toBe(true);
  });

  it("does not report the same command across modes as a conflict", () => {
    const conflicts = detectKeymapConflicts([
      { command: "a", key: "ctrl+e", mode: "global" },
      { command: "a", key: "ctrl+e", mode: "insert" },
    ]);
    expect(conflicts).toHaveLength(0);
  });

  it("default keymap is conflict-free", () => {
    expect(validateKeymap().ok).toBe(true);
  });

  it("validateKeymap surfaces user conflicts", () => {
    const config: KeymapConfig = {
      bindings: [
        { command: "prompt.editor", key: "ctrl+m", mode: "insert" },
      ],
    };
    const validation = validateKeymap(config);
    expect(validation.ok).toBe(false);
    expect(
      validation.conflicts.some((c) => c.chord === "ctrl+m"),
    ).toBe(true);
  });
});

describe("KeymapMatcher", () => {
  it("matches single keys and reports preventDefault/handled", () => {
    const matcher = new KeymapMatcher(resolveKeymap());
    const m = matcher.feed({ key: "ctrl+e", mode: "insert" });
    expect(m.command).toBe("prompt.paste.toggle");
    expect(m.preventDefault).toBe(true);
    expect(m.handled).toBe(true);
    expect(m.pending).toBe(false);
  });

  it("matches leader chords and consumes the leader prefix", () => {
    const matcher = new KeymapMatcher(resolveKeymap());
    const leader = matcher.feed({ key: "ctrl+x", mode: "global" });
    expect(leader.pending).toBe(true);
    expect(leader.handled).toBe(true);
    expect(leader.pendingKeys).toEqual(["ctrl+x"]);
    const chord = matcher.feed({ key: "q", mode: "global" });
    expect(chord.command).toBe("app.quit");
    expect(chord.handled).toBe(true);
    expect(chord.pending).toBe(false);
  });

  it("expires a pending chord after the timeout", () => {
    let now = 1000;
    const matcher = new KeymapMatcher(resolveKeymap(), {
      chordTimeoutMs: 500,
      now: () => now,
    });
    expect(matcher.feed({ key: "ctrl+x", mode: "busy" }).pending).toBe(true);
    now += 600;
    const after = matcher.feed({ key: "u", mode: "busy" });
    expect(after.binding).toBeNull();
    expect(after.pending).toBe(false);
  });

  it("respects preventDefault=false and fallthrough=true", () => {
    const km = resolveKeymap({
      bindings: [
        {
          command: "soft.key",
          key: "ctrl+t",
          mode: "insert",
          preventDefault: false,
        },
        {
          command: "pass.through",
          key: "ctrl+y",
          mode: "insert",
          fallthrough: true,
        },
      ],
    });
    const matcher = new KeymapMatcher(km);
    const soft = matcher.feed({ key: "ctrl+t", mode: "insert" });
    expect(soft.command).toBe("soft.key");
    expect(soft.preventDefault).toBe(false);
    expect(soft.handled).toBe(false);
    const through = matcher.feed({ key: "ctrl+y", mode: "insert" });
    expect(through.command).toBe("pass.through");
    expect(through.handled).toBe(false);
  });

  it("distinguishes press and release bindings", () => {
    const km = resolveKeymap({
      bindings: [
        { command: "on.release", key: "ctrl+r", mode: "insert", event: "release" },
      ],
    });
    const matcher = new KeymapMatcher(km);
    expect(matcher.feed({ key: "ctrl+r", mode: "insert", event: "press" }).command).toBeNull();
    expect(
      matcher.feed({ key: "ctrl+r", mode: "insert", event: "release" }).command,
    ).toBe("on.release");
  });

  it("prefers mode-specific bindings over global ones", () => {
    const km = resolveKeymap({
      bindings: [
        { command: "insert.m", key: "ctrl+m", mode: "insert" },
      ],
    });
    const matcher = new KeymapMatcher(km);
    expect(matcher.feed({ key: "ctrl+m", mode: "insert" }).command).toBe(
      "insert.m",
    );
    expect(matcher.feed({ key: "ctrl+m", mode: "normal" }).command).toBe(
      "overlay.models",
    );
  });

  it("scopes busy-mode queue keys separately from insert submit", () => {
    const matcher = new KeymapMatcher(resolveKeymap());
    expect(matcher.feed({ key: "enter", mode: "busy" }).command).toBe(
      "prompt.queue.followup",
    );
    expect(matcher.feed({ key: "enter", mode: "insert" }).command).toBe(
      "prompt.submit",
    );
    expect(matcher.feed({ key: "alt+enter", mode: "busy" }).command).toBe(
      "prompt.queue.steer",
    );
  });

  it("converts Ink key events to canonical tokens", () => {
    expect(inkKeyToEventName("x", { ctrl: true })).toBe("ctrl+x");
    expect(inkKeyToEventName("", { return: true, meta: true })).toBe(
      "alt+enter",
    );
    expect(inkKeyToEventName("", { upArrow: true })).toBe("up");
    expect(inkKeyToEventName("", { escape: true })).toBe("esc");
    expect(inkKeyToEventName(" ", {})).toBe("space");
  });
});

describe("keymap export/import round-trip", () => {
  it("resolved keymap survives export -> resolve -> export", () => {
    const km = resolveKeymap({
      leader: "ctrl+a",
      bindings: [
        {
          command: "prompt.editor",
          key: "leader e",
          mode: "insert",
          preventDefault: true,
          fallthrough: false,
          event: "press",
        },
        { command: "app.quit", key: "ctrl+q", mode: "global" },
      ],
    });
    const exported = exportKeymapConfig(km);
    const reparsed = resolveKeymap(JSON.parse(JSON.stringify(exported)));
    expect(exportKeymapConfig(reparsed)).toEqual(exported);
    const editor = reparsed.bindings.find(
      (b) => b.command === "prompt.editor",
    );
    expect(editor?.sequence).toEqual(["ctrl+a", "e"]);
  });
});
