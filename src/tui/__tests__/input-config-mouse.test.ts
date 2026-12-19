import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  loadConfig,
  saveUserConfig,
  userConfigPath,
} from "../../cli/config.js";
import {
  exportKeymapConfig,
  resolveKeymap,
  type KeymapConfig,
} from "../ink/input/keymap.js";
import {
  DEFAULT_MOUSE_CONFIG,
  MOUSE_DISABLE_SEQUENCE,
  MOUSE_ENABLE_SEQUENCE,
  mouseDisableSequence,
  mouseEnableSequence,
  resolveMouseConfig,
  scrollLinesForWheel,
} from "../ink/input/mouse.js";
import { resolveInputConfig } from "../ink/input/input-config.js";

describe("mouse config", () => {
  it("mouse reporting is off by default", () => {
    expect(DEFAULT_MOUSE_CONFIG.enabled).toBe(false);
    expect(DEFAULT_CONFIG.input?.mouse.enabled).toBe(false);
    expect(mouseEnableSequence(undefined)).toBe("");
    expect(mouseEnableSequence(DEFAULT_MOUSE_CONFIG)).toBe("");
    expect(mouseDisableSequence(DEFAULT_MOUSE_CONFIG)).toBe("");
    expect(resolveInputConfig().mouse.enabled).toBe(false);
  });

  it("emits terminal sequences only when opted in", () => {
    const cfg = { enabled: true };
    expect(mouseEnableSequence(cfg)).toBe(MOUSE_ENABLE_SEQUENCE);
    expect(mouseDisableSequence(cfg)).toBe(MOUSE_DISABLE_SEQUENCE);
  });

  it("clamps scroll tuning values to safe ranges", () => {
    expect(resolveMouseConfig({ enabled: true, scrollSpeed: 0, scrollAcceleration: 0 })).toEqual({
      enabled: true,
      scrollSpeed: 1,
      scrollAcceleration: 1,
    });
    expect(resolveMouseConfig({ scrollSpeed: 999, scrollAcceleration: 100 })).toEqual({
      enabled: false,
      scrollSpeed: 50,
      scrollAcceleration: 10,
    });
    expect(resolveMouseConfig({ scrollSpeed: 2.6 }).scrollSpeed).toBe(3);
    expect(resolveMouseConfig({ scrollSpeed: Number.NaN }).scrollSpeed).toBe(3);
  });

  it("computes scroll lines with acceleration", () => {
    const cfg = { enabled: true, scrollSpeed: 3, scrollAcceleration: 2 };
    expect(scrollLinesForWheel(cfg, 1)).toBe(3);
    expect(scrollLinesForWheel(cfg, 2)).toBe(6);
    expect(scrollLinesForWheel(cfg, 3)).toBe(12);
    // Exponent caps at 5 so a stuck wheel cannot run away.
    expect(scrollLinesForWheel(cfg, 100)).toBe(3 * 32);
    expect(scrollLinesForWheel({ enabled: true, scrollSpeed: 4 }, 5)).toBe(4);
  });
});

describe("config keymap + input round-trip", () => {
  it("persists keymap and input config to user config and reloads them", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "dirgha-cfg-cwd-"));
    try {
      const savedKeymap: KeymapConfig = {
        leader: "ctrl+a",
        bindings: [
          { command: "prompt.editor", key: "ctrl+o", mode: "insert" },
          {
            command: "custom.palette",
            key: "leader z",
            mode: "global",
            preventDefault: false,
            fallthrough: true,
            event: "release",
          },
        ],
      };
      await saveUserConfig({
        keymap: savedKeymap,
        input: {
          mouse: { enabled: true, scrollSpeed: 5, scrollAcceleration: 1.5 },
          pasteThresholdBytes: 4096,
          bracketedPaste: false,
        } as any,
      });

      const loaded = await loadConfig(cwd);
      expect(loaded.keymap).toEqual(savedKeymap);
      expect(loaded.input?.mouse).toEqual({
        enabled: true,
        scrollSpeed: 5,
        scrollAcceleration: 1.5,
      });
      expect(loaded.input?.pasteThresholdBytes).toBe(4096);
      expect(loaded.input?.bracketedPaste).toBe(false);

      const resolved = resolveKeymap(loaded.keymap);
      expect(resolved.leader).toBe("ctrl+a");
      expect(
        resolved.bindings.find((b) => b.command === "prompt.editor")?.chord,
      ).toBe("ctrl+o");
      expect(
        resolved.bindings.find((b) => b.command === "custom.palette")?.sequence,
      ).toEqual(["ctrl+a", "z"]);

      const exported = exportKeymapConfig(resolved);
      await saveUserConfig({ keymap: exported });
      const reloaded = await loadConfig(cwd);
      const resolvedAgain = resolveKeymap(reloaded.keymap);
      expect(exportKeymapConfig(resolvedAgain)).toEqual(exported);
      expect(userConfigPath()).toContain(".dirgha");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("default config keeps mouse off and input defaults resolved", () => {
    expect(DEFAULT_CONFIG.input).toBeDefined();
    expect(DEFAULT_CONFIG.input?.mouse.enabled).toBe(false);
    expect(DEFAULT_CONFIG.input?.mouse.scrollSpeed).toBe(3);
    expect(DEFAULT_CONFIG.input?.bracketedPaste).toBe(true);
    expect(DEFAULT_CONFIG.input?.pasteThresholdBytes).toBe(8 * 1024);
  });
});
