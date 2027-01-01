/**
 * CLI-09 evidence: slash-command registry and discovery.
 *
 * Enumerates every module in the slash folder, proves each exported
 * command is registered (no orphan handlers), proves /help lists every
 * built-in (with aliases), proves the REPL core help block matches the
 * registry in both directions, and exercises custom registration,
 * prefix resolution, ambiguity and unknown-command handling.
 */

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { builtinSlashCommands } from "../index.js";
import { builtinSlashCommandManifest } from "../manifest.js";
import { helpCommand } from "../help.js";
import { CORE_REPL_HELP, renderCoreReplHelp } from "../core-help.js";
import {
  SlashRegistry,
  createDefaultSlashRegistry,
  registerBuiltinSlashCommands,
  type SlashContext,
} from "../../slash.js";
import type { SlashCommand } from "../types.js";
import { writeEvidence } from "../../../tui/__tests__/evidence-helpers.js";

const SLASH_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function ctxStub(): SlashContext {
  return { showHelp: () => renderCoreReplHelp() } as unknown as SlashContext;
}

function looksLikeCommand(value: unknown): value is SlashCommand {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SlashCommand).name === "string" &&
    typeof (value as SlashCommand).execute === "function"
  );
}

describe("CLI-09 slash registry evidence", () => {
  it("registers every command exported from every slash module (no orphans)", async () => {
    const files = readdirSync(SLASH_DIR, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".ts"))
      .filter((e) => !["index.ts", "types.ts", "core-help.ts"].includes(e.name))
      .map((e) => e.name)
      .sort();
    expect(files.length).toBeGreaterThan(20);

    // Entries are lazy wrappers, so compare by command name rather than
    // object identity: every command exported by a module must be registered.
    const registered = new Set(builtinSlashCommands.map((c) => c.name));
    const orphans: string[] = [];
    const discovered: string[] = [];
    for (const file of files) {
      const mod = (await import(pathToFileURL(join(SLASH_DIR, file)).href)) as Record<
        string,
        unknown
      >;
      for (const [exportName, value] of Object.entries(mod)) {
        if (!looksLikeCommand(value)) continue;
        discovered.push(`${file}#${exportName}=/${value.name}`);
        if (!registered.has(value.name)) orphans.push(`${file}#${exportName}=/${value.name}`);
      }
    }
    expect(orphans).toEqual([]);
    expect(discovered.length).toBeGreaterThan(20);
  });

  it("lazy manifest metadata matches the command modules", async () => {
    for (const entry of builtinSlashCommandManifest) {
      const cmd = await entry.load();
      expect(cmd.name, `manifest entry ${entry.name}`).toBe(entry.name);
      expect(cmd.description, `manifest entry ${entry.name}`).toBe(entry.description);
      expect(cmd.aliases ?? [], `manifest entry ${entry.name}`).toEqual(entry.aliases ?? []);
    }
  });

  it("has unique names, unique aliases, no alias shadowing a name", () => {
    const names = builtinSlashCommands.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);

    const aliases = builtinSlashCommands.flatMap((c) => c.aliases ?? []);
    expect(new Set(aliases).size).toBe(aliases.length);
    for (const alias of aliases) expect(names).not.toContain(alias);

    for (const cmd of builtinSlashCommands) {
      expect(cmd.description.length).toBeGreaterThan(0);
      expect(typeof cmd.execute).toBe("function");
    }
  });

  it("/help lists every built-in command and alias", async () => {
    const output = (await helpCommand.execute([], ctxStub())) ?? "";
    const missing = builtinSlashCommands
      .filter((c) => !output.includes(`/${c.name}`))
      .map((c) => c.name);
    expect(missing).toEqual([]);
    for (const cmd of builtinSlashCommands) {
      for (const alias of cmd.aliases ?? []) {
        expect(output).toContain(`/${alias}`);
      }
    }
    expect(output).toContain("REPL built-ins from the core registry:");
    expect(output).toContain(renderCoreReplHelp());
  });

  it("core help block and core registry agree in both directions", async () => {
    const registry = createDefaultSlashRegistry();
    await registerBuiltinSlashCommands(registry);

    const documented = new Set(CORE_REPL_HELP.flatMap((e) => e.names));
    for (const name of documented) {
      expect(registry.has(name), `help documents unregistered /${name}`).toBe(true);
    }
    for (const name of createDefaultSlashRegistry().names()) {
      expect(documented.has(name), `core /${name} missing from help`).toBe(true);
    }
  });

  it("discovers and dispatches custom commands, including prefixes", async () => {
    const registry = new SlashRegistry();
    const seen: string[] = [];
    registry.register("deploy", async (args) => {
      seen.push(args.join(" "));
      return `deployed ${args.join(" ")}`;
    });
    registry.register("describe", () => "describe output");

    expect(registry.names()).toEqual(["deploy", "describe"]);

    await expect(registry.dispatch("/deploy staging now", ctxStub())).resolves.toEqual({
      handled: true,
      output: "deployed staging now",
    });
    expect(seen).toEqual(["staging now"]);

    // Unique prefix resolves.
    await expect(registry.dispatch("/desc", ctxStub())).resolves.toEqual({
      handled: true,
      output: "describe output",
    });

    // Ambiguous prefix names the candidates instead of guessing.
    const ambiguous = await registry.dispatch("/de", ctxStub());
    expect(ambiguous.handled).toBe(true);
    expect(ambiguous.output).toMatch(/Ambiguous command "\/de"/);
    expect(ambiguous.output).toContain("/deploy");
    expect(ambiguous.output).toContain("/describe");

    // Unknown command is an explicit answer, never a silent drop — and it
    // never leaks the internal dispatch dump to the transcript.
    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    try {
      const unknown = await registry.dispatch("/nope", ctxStub());
      expect(unknown.handled).toBe(true);
      expect(unknown.output).toMatch(/Unknown slash command: \/nope/);
      expect(stderrChunks.join("")).not.toContain("[slash dispatch]");
    } finally {
      stderrSpy.mockRestore();
    }

    // Non-slash input is not handled.
    await expect(registry.dispatch("plain prompt", ctxStub())).resolves.toEqual({
      handled: false,
    });

    // Control characters injected by the terminal are stripped.
    registry.register("mode", () => "mode ok");
    await expect(registry.dispatch("/mode\x1b\x00", ctxStub())).resolves.toEqual({
      handled: true,
      output: "mode ok",
    });
  });

  it("returns a one-line error without a stack trace unless DIRGHA_DEBUG=1", async () => {
    const registry = new SlashRegistry();
    registry.register("boom", () => {
      throw new Error("provider key missing");
    });
    const stderrChunks: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    const savedDebug = process.env.DIRGHA_DEBUG;
    try {
      delete process.env.DIRGHA_DEBUG;
      const quiet = await registry.dispatch("/boom", ctxStub());
      expect(quiet).toEqual({ handled: true, output: "[slash error] provider key missing" });
      expect(stderrChunks.join("")).not.toContain("handler threw");
      expect(stderrChunks.join("")).not.toContain("at ");

      process.env.DIRGHA_DEBUG = "1";
      await registry.dispatch("/boom", ctxStub());
      expect(stderrChunks.join("")).toContain("handler threw");
    } finally {
      spy.mockRestore();
      if (savedDebug === undefined) delete process.env.DIRGHA_DEBUG;
      else process.env.DIRGHA_DEBUG = savedDebug;
    }
  });

  it("writes the registry inventory", async () => {
    const names = builtinSlashCommands.map((c) => c.name).sort();
    const aliases = builtinSlashCommands
      .flatMap((c) => (c.aliases ?? []).map((a) => ({ alias: a, command: c.name })))
      .sort((a, b) => a.alias.localeCompare(b.alias));
    const help = (await helpCommand.execute([], ctxStub())) ?? "";
    writeEvidence("cli-09-slash-registry.json", {
      row: "CLI-09",
      builtinCount: builtinSlashCommands.length,
      names,
      aliases,
      helpLineCount: help.split("\n").length,
      coreHelpEntries: CORE_REPL_HELP,
      help,
    });
  });
});
