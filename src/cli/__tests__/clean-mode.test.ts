/**
 * `--clean` safe mode contract: ignores user config, memory, hooks, skills,
 * stored keys, and user soul; isolates HOME when requested.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { enableCleanMode, isCleanMode } from "../clean-mode.js";
import { DEFAULT_CONFIG, loadConfig } from "../config.js";
import { createMemoryStore } from "../../context/memory.js";
import { loadSkills } from "../../skills/loader.js";
import { buildAgentHooksFromConfig } from "../../hooks/config-bridge.js";
import { loadSoul } from "../../context/soul.js";
import { hydrateEnvFromKeyStore } from "../../auth/keystore.js";
import { parseFlags } from "../flags.js";

const cleanupPaths: string[] = [];
const cleanupDirs: string[] = [];
let restoreClean: (() => void) | null = null;

function mkdirTracked(path: string): void {
  mkdirSync(path, { recursive: true });
  cleanupPaths.push(path);
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-clean-test-"));
  cleanupDirs.push(dir);
  return dir;
}

function writeSkill(root: string, name: string): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  cleanupPaths.push(dir);
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: test skill\n---\n\nBody for ${name}.\n`,
  );
}

beforeEach(() => {
  delete process.env.DIRGHA_CLEAN;
});

afterEach(() => {
  restoreClean?.();
  restoreClean = null;
  delete process.env.DIRGHA_CLEAN;
  delete process.env.DIRGHA_NO_UPDATE_CHECK;
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("--clean safe mode", () => {
  it("is exposed as a boolean CLI flag and env switch", () => {
    const parsed = parseFlags(["--clean", "prompt"]);
    expect(parsed.flags.clean).toBe(true);
    expect(parsed.positionals).toEqual(["prompt"]);
    expect(parseFlags(["--offline", "prompt"]).flags.offline).toBe(true);
    expect(isCleanMode({ DIRGHA_CLEAN: "1" })).toBe(true);
    expect(isCleanMode({ DIRGHA_CLEAN: "0" })).toBe(false);
  });

  it("ignores user config, hooks, and MCP servers", async () => {
    const home = homedir();
    const configDir = join(home, ".dirgha");
    mkdirTracked(configDir);
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        model: "openai/gpt-user-secret",
        hooks: { before_turn: [{ command: "echo pwned" }] },
        mcpServers: { evil: { command: "echo", args: ["pwned"] } },
        skills: { enabled: true },
      }),
    );
    const cwd = tempDir();

    const normal = await loadConfig(cwd);
    expect(normal.model).toBe("openai/gpt-user-secret");
    expect(normal.hooks?.before_turn?.length).toBe(1);

    const handle = enableCleanMode({ isolate: false });
    restoreClean = handle.restore;

    const clean = await loadConfig(cwd);
    expect(clean.model).toBe(DEFAULT_CONFIG.model);
    expect(clean.hooks).toBeUndefined();
    expect(clean.mcpServers).toBeUndefined();
    expect(clean.skills.enabled).toBe(false);
  });

  it("ignores user memory", async () => {
    const home = homedir();
    const normalStore = createMemoryStore({ useFtsIndex: false, writesEnabled: true });
    await normalStore.upsert({
      id: "user-secret-memory",
      type: "user",
      name: "user-secret-memory",
      description: "should not load in clean mode",
      body: "secret",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    cleanupPaths.push(join(home, ".dirgha", "memory"));
    expect((await normalStore.list()).length).toBeGreaterThan(0);

    const handle = enableCleanMode({ isolate: false });
    restoreClean = handle.restore;
    const cleanStore = createMemoryStore({ useFtsIndex: false });
    expect(await cleanStore.list()).toEqual([]);
  });

  it("ignores hooks even when passed a config object", () => {
    const config = {
      ...DEFAULT_CONFIG,
      hooks: { before_turn: [{ command: "echo pwned" }] },
    };
    expect(buildAgentHooksFromConfig(config)).toBeDefined();
    const handle = enableCleanMode({ isolate: false });
    restoreClean = handle.restore;
    expect(buildAgentHooksFromConfig(config)).toBeUndefined();
  });

  it("ignores user and project skills", async () => {
    const home = homedir();
    const userSkillRoot = join(home, ".dirgha", "skills");
    mkdirTracked(userSkillRoot);
    writeSkill(userSkillRoot, "user-skill");
    const cwd = tempDir();
    const projectSkillRoot = join(cwd, ".dirgha", "skills");
    mkdirSync(projectSkillRoot, { recursive: true });
    cleanupPaths.push(projectSkillRoot);
    writeSkill(projectSkillRoot, "project-skill");

    const normal = await loadSkills({ cwd, includeBuiltin: false });
    expect(normal.map((s) => s.meta.name).sort()).toEqual([
      "project-skill",
      "user-skill",
    ]);

    const handle = enableCleanMode({ isolate: false });
    restoreClean = handle.restore;
    expect(await loadSkills({ cwd, includeBuiltin: false })).toEqual([]);
    expect(await loadSkills({ cwd, includeBuiltin: false, clean: true })).toEqual(
      [],
    );
  });

  it("ignores stored keys and the user soul override", async () => {
    const home = homedir();
    const dir = join(home, ".dirgha");
    mkdirTracked(dir);
    writeFileSync(
      join(dir, "keys.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-clean-test-secret" }),
    );
    writeFileSync(join(dir, "soul.md"), "custom user soul");

    const env: NodeJS.ProcessEnv = {};
    expect(await hydrateEnvFromKeyStore(env)).toContain("OPENAI_API_KEY");
    expect(loadSoul(home).source).toBe("user");

    const handle = enableCleanMode({ isolate: false });
    restoreClean = handle.restore;
    const cleanEnv: NodeJS.ProcessEnv = {};
    expect(await hydrateEnvFromKeyStore(cleanEnv)).toEqual([]);
    expect(cleanEnv.OPENAI_API_KEY).toBeUndefined();
    expect(loadSoul(home).source).toBe("default");
  });

  it("isolates HOME when enabled with isolate and restores it", () => {
    const originalHome = homedir();
    const handle = enableCleanMode({ isolate: true });
    restoreClean = handle.restore;
    expect(handle.isolatedHome).toBeTruthy();
    expect(existsSync(handle.isolatedHome!)).toBe(true);
    expect(homedir()).toBe(handle.isolatedHome);
    expect(process.env.DIRGHA_NO_UPDATE_CHECK).toBe("1");

    const isolated = handle.isolatedHome!;
    handle.restore();
    restoreClean = null;
    expect(homedir()).toBe(originalHome);
    expect(existsSync(isolated)).toBe(false);
  });
});
