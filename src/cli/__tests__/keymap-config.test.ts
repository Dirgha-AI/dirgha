/**
 * `keymap` and `input.pasteCollapse` survive a config round-trip, and an
 * invalid binding is rejected with a warning instead of reaching the TUI.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { DEFAULT_PASTE_THRESHOLDS } from "../../tui/paste-collapse.js";
import { formatSpec, resolveKeymap } from "../../tui/ink/input/keymap.js";

let home: string;
let cwd: string;
const originalHome = process.env.HOME;

function writeUserConfig(config: unknown): void {
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(
    join(home, ".dirgha", "config.json"),
    JSON.stringify(config, null, 2),
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dirgha-keymap-home-"));
  cwd = mkdtempSync(join(tmpdir(), "dirgha-keymap-cwd-"));
  process.env.HOME = home;
  delete process.env.DIRGHA_CLEAN;
  delete process.env.USERPROFILE;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("keymap config round-trip", () => {
  it("keeps the keymap and paste thresholds the user wrote", async () => {
    writeUserConfig({
      keymap: {
        leader: "ctrl+x",
        bindings: [
          { command: "prompt.yolo", key: "ctrl+j" },
          { command: "prompt.steer", disabled: true },
        ],
      },
      input: { pasteCollapse: { charThreshold: 12, lineThreshold: 3 } },
    });

    const cfg = await loadConfig(cwd);

    expect(cfg.keymap).toEqual({
      leader: "ctrl+x",
      bindings: [
        { command: "prompt.yolo", key: "ctrl+j" },
        { command: "prompt.steer", disabled: true },
      ],
    });
    expect(cfg.input?.pasteCollapse).toEqual({ charThreshold: 12, lineThreshold: 3 });

    // What the config loader accepted must resolve to the same bindings the
    // TUI would mount.
    const keymap = resolveKeymap(cfg.keymap);
    expect(keymap.errors).toEqual([]);
    expect(keymap.leader !== null && formatSpec([keymap.leader])).toBe("ctrl+x");
    expect(
      keymap.bindings
        .filter((b) => b.command === "prompt.yolo")
        .map((b) => formatSpec(b.steps)),
    ).toEqual(["ctrl+j"]);
    expect(keymap.bindings.some((b) => b.command === "prompt.steer")).toBe(false);
  });

  it("fills in paste thresholds the user left out", async () => {
    writeUserConfig({ input: { pasteCollapse: { lineThreshold: 4 } } });
    const cfg = await loadConfig(cwd);
    expect(cfg.input?.pasteCollapse).toEqual({
      charThreshold: DEFAULT_PASTE_THRESHOLDS.charThreshold,
      lineThreshold: 4,
    });
  });

  it("defaults the paste threshold when config has no input block", async () => {
    writeUserConfig({ model: "deepseek-ai/deepseek-v4-flash" });
    const cfg = await loadConfig(cwd);
    expect(cfg.input?.pasteCollapse).toEqual(DEFAULT_PASTE_THRESHOLDS);
  });
});

describe("invalid key bindings", () => {
  it("warns and keeps the built-in binding", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });

    writeUserConfig({
      keymap: { bindings: [{ command: "prompt.yolo", key: "hyper+q" }] },
    });
    const cfg = await loadConfig(cwd);

    expect(writes.join("")).toContain("keymap: bindings[0] (prompt.yolo)");
    const keymap = resolveKeymap(cfg.keymap);
    expect(keymap.errors).toHaveLength(1);
    expect(
      keymap.bindings
        .filter((b) => b.command === "prompt.yolo")
        .map((b) => formatSpec(b.steps)),
    ).toEqual(["ctrl+y"]);
  });

  it("reports an unknown command name without binding it", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    writeUserConfig({
      keymap: { bindings: [{ command: "prompt.teleport", key: "ctrl+j" }] },
    });
    const cfg = await loadConfig(cwd);
    const keymap = resolveKeymap(cfg.keymap);
    expect(keymap.errors.join("\n")).toContain('unknown command "prompt.teleport"');
    expect(keymap.bindings.every((b) => b.command !== "prompt.teleport")).toBe(true);
  });
});
