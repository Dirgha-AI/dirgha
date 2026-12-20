/**
 * Project memory file + opt-in auto-memory tests.
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendProjectMemory,
  locateProjectMemoryFile,
  readProjectMemory,
} from "../project-memory.js";
import {
  autoMemoryDirectory,
  autoMemoryFilePath,
  loadAutoMemoryContext,
  makeTurnMemoryNote,
  recordAutoMemory,
} from "../auto-memory.js";
import { composeSystemPrompt } from "../primer.js";
import { DEFAULT_CONFIG, loadConfig } from "../../cli/config.js";

const tempDirs: string[] = [];

async function tempDir(prefix = "dirgha-mem-skills-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("project memory file (AGENTS.md/CLAUDE.md-compatible)", () => {
  it("reads with deterministic precedence: DIRGHA.md > CLAUDE.md > AGENTS.md", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "AGENTS.md"), "agents body", "utf8");
    expect((await readProjectMemory(dir))?.content).toBe("agents body");

    await writeFile(join(dir, "CLAUDE.md"), "claude body", "utf8");
    const claude = await readProjectMemory(dir);
    expect(claude?.kind).toBe("CLAUDE.md");
    expect(claude?.content).toBe("claude body");

    await writeFile(join(dir, "DIRGHA.md"), "dirgha body", "utf8");
    const dirgha = await readProjectMemory(dir);
    expect(dirgha?.kind).toBe("DIRGHA.md");
    expect(dirgha?.content).toBe("dirgha body");
  });

  it("walks up from a nested directory and appends to the nearest file", async () => {
    const root = await tempDir();
    const child = join(root, "packages", "app");
    await mkdir(child, { recursive: true });
    await writeFile(join(root, "AGENTS.md"), "# Rules\n\n- existing", "utf8");

    const found = locateProjectMemoryFile(child);
    expect(found?.path).toBe(join(root, "AGENTS.md"));

    const result = await appendProjectMemory(child, "- added from nested cwd");
    expect(result.created).toBe(false);
    expect(result.path).toBe(join(root, "AGENTS.md"));
    const text = await readFile(join(root, "AGENTS.md"), "utf8");
    expect(text).toContain("- existing");
    expect(text).toContain("- added from nested cwd");
  });

  it("creates AGENTS.md when no project memory file exists", async () => {
    const dir = await tempDir();
    const result = await appendProjectMemory(dir, "Use the focused test command.");
    expect(result.created).toBe(true);
    expect(result.kind).toBe("AGENTS.md");
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
    const text = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(text).toContain("Use the focused test command.");
  });
});

describe("opt-in auto-memory across sessions", () => {
  let home: string;
  let cwd: string;

  beforeEach(async () => {
    home = await tempDir("dirgha-auto-home-");
    cwd = await tempDir("dirgha-auto-cwd-");
  });

  it("opt-out leaves zero files and directories written", async () => {
    const opts = { enabled: false, cwd, home };
    expect(await loadAutoMemoryContext(opts)).toBe("");
    const recorded = await recordAutoMemory(opts, "should not persist");
    expect(recorded.written).toBe(false);
    expect(recorded.reason).toBe("disabled");
    expect(existsSync(join(home, ".dirgha"))).toBe(false);
    expect(existsSync(autoMemoryDirectory(opts))).toBe(false);
    expect(await readdir(cwd)).toEqual([]);
  });

  it("recalls a recorded note in a fresh session context when enabled", async () => {
    const enabledOpts = { enabled: true, cwd, home };
    const recorded = await recordAutoMemory(
      enabledOpts,
      "Deployments must run the smoke gate before tagging.",
    );
    expect(recorded.written).toBe(true);
    expect(existsSync(autoMemoryFilePath(enabledOpts))).toBe(true);

    // Fresh session: new options object, no in-memory state shared.
    const freshOpts = { enabled: true, cwd, home };
    const context = await loadAutoMemoryContext(freshOpts);
    expect(context).toContain("Deployments must run the smoke gate before tagging.");

    const system = composeSystemPrompt({
      modePreamble: "Act mode",
      autoMemoryContext: context,
      primer: "project rules",
    });
    expect(system).toContain("<auto_memory");
    expect(system).toContain("Deployments must run the smoke gate before tagging.");
    expect(system.indexOf("<project_primer>")).toBeLessThan(system.indexOf("<auto_memory"));
  });

  it("collapses consecutive duplicate notes and records deterministic turn notes", async () => {
    const opts = { enabled: true, cwd, home, now: () => new Date("2026-12-19T12:00:00.000Z") };
    const note = makeTurnMemoryNote("Fix the release checklist", "end_turn");
    expect(note).toBe("Session request (end_turn): Fix the release checklist");
    expect((await recordAutoMemory(opts, note)).written).toBe(true);
    const dup = await recordAutoMemory(opts, note);
    expect(dup.written).toBe(false);
    expect(dup.reason).toBe("duplicate");

    const text = await readFile(autoMemoryFilePath(opts), "utf8");
    expect(text.match(/Fix the release checklist/g)).toHaveLength(1);
  });

  it("defaults the autoMemory config flag to off and honours explicit opt-in", async () => {
    expect(DEFAULT_CONFIG.autoMemory).toBe(false);
    const cwdConfig = await tempDir("dirgha-config-cwd-");
    const defaultCfg = await loadConfig(cwdConfig);
    expect(defaultCfg.autoMemory).toBe(false);

    const userDir = join(homedir(), ".dirgha");
    const configPath = join(userDir, "config.json");
    await mkdir(userDir, { recursive: true });
    const hadConfig = existsSync(configPath);
    const previous = hadConfig ? await readFile(configPath, "utf8") : undefined;
    try {
      await writeFile(configPath, JSON.stringify({ autoMemory: true }), "utf8");
      const enabledCfg = await loadConfig(cwdConfig);
      expect(enabledCfg.autoMemory).toBe(true);
    } finally {
      if (previous !== undefined) await writeFile(configPath, previous, "utf8");
      else await rm(configPath, { force: true });
    }
  });
});
