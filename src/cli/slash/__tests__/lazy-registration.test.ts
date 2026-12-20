/**
 * Regression guard: the slash-command barrel must stay lazy.
 *
 * Importing `slash/index.js` used to pull in every command implementation
 * (and everything they import) at startup. On a loaded machine that alone
 * could exceed a 20s test timeout, and it delayed the CLI's first prompt.
 * The command graph is now behind `manifest.ts` loaders; these tests pin
 * that no handler module is imported until its command is dispatched.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => ({ spawn: false, init: false }));

// Stub two command modules: the factories only run if something imports
// them. `spawn` is one of the heaviest subtrees; `init` stands in for a
// light one that must stay unloaded when a different command runs.
vi.mock("../spawn.js", () => {
  loaded.spawn = true;
  return {
    spawnCommand: {
      name: "spawn",
      description: "stub",
      execute: async () => "spawned",
    },
  };
});

vi.mock("../init.js", () => {
  loaded.init = true;
  return {
    initCommand: {
      name: "init",
      description: "stub",
      execute: async () => "initialised",
    },
  };
});

const SLASH_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("lazy slash command registration", () => {
  it("barrel import does not load any command implementation", async () => {
    const { builtinSlashCommands } = await import("../index.js");
    expect(builtinSlashCommands.length).toBeGreaterThan(20);
    for (const cmd of builtinSlashCommands) {
      expect(typeof cmd.execute).toBe("function");
      expect(cmd.description.length).toBeGreaterThan(0);
    }
    expect(loaded).toEqual({ spawn: false, init: false });
  });

  it("/help lists commands without loading their handlers", async () => {
    const { helpCommand } = await import("../help.js");
    const output =
      (await helpCommand.execute([], {
        showHelp: () => "core",
      } as never)) ?? "";
    expect(output).toContain("/spawn");
    expect(output).toContain("/init");
    expect(loaded).toEqual({ spawn: false, init: false });
  });

  it("dispatching a command loads only that command", async () => {
    const { SlashRegistry, registerBuiltinSlashCommands } = await import(
      "../../slash.js"
    );
    const registry = new SlashRegistry();
    await registerBuiltinSlashCommands(registry);
    expect(loaded).toEqual({ spawn: false, init: false });

    const result = await registry.dispatch("/spawn", {} as never);
    expect(result.output).toBe("spawned");
    expect(loaded).toEqual({ spawn: true, init: false });
  });

  it("the barrel only imports metadata, help and types", () => {
    const source = readFileSync(join(SLASH_DIR, "index.ts"), "utf8");
    const staticSpecs = [
      ...source.matchAll(/^import\s+(?:type\s+)?[^;]*?from\s+["']([^"']+)["']/gm),
    ].map((m) => m[1]);
    expect(staticSpecs.sort()).toEqual(["./help.js", "./manifest.js", "./types.js"]);
  });
});
