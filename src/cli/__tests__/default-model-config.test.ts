/**
 * loadConfig provider-aware default model resolution.
 *
 * A stored provider key (hydrated into the environment by the keystore)
 * must change the default model when no config layer chose one; an explicit
 * model in user/project config or DIRGHA_MODEL must always win.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, loadConfig } from "../config.js";
import { listEnvVars } from "../../auth/providers.js";

const PROVIDER_ENVS = [...listEnvVars(), "DIRGHA_MODEL"] as const;

let home: string;
let cwd: string;
let savedEnv: Record<string, string | undefined>;
const originalHome = process.env.HOME;

function writeUserConfig(config: unknown): void {
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(
    join(home, ".dirgha", "config.json"),
    JSON.stringify(config, null, 2),
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dirgha-default-model-home-"));
  cwd = mkdtempSync(join(tmpdir(), "dirgha-default-model-cwd-"));
  process.env.HOME = home;
  delete process.env.USERPROFILE;
  delete process.env.DIRGHA_CLEAN;
  savedEnv = {};
  for (const key of PROVIDER_ENVS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of PROVIDER_ENVS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe("loadConfig provider-aware default model", () => {
  it("resolves a live OpenRouter model when only OPENROUTER_API_KEY is set", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
    const cfg = await loadConfig(cwd);
    expect(cfg.model).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(cfg.cheapModel).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(cfg.summaryModel).toBe("nvidia/nemotron-3.5-lightning:free");
  });

  it("keeps the built-in default when DEEPSEEK_API_KEY is set", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-deepseek-test";
    const cfg = await loadConfig(cwd);
    expect(cfg.model).toBe(DEFAULT_CONFIG.model);
  });

  it("keeps the built-in default when no provider key is set", async () => {
    const cfg = await loadConfig(cwd);
    expect(cfg.model).toBe(DEFAULT_CONFIG.model);
  });

  it("keeps an explicit user config model over the provider default", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
    writeUserConfig({ model: "deepseek-ai/deepseek-v4-flash" });
    const cfg = await loadConfig(cwd);
    expect(cfg.model).toBe("deepseek-ai/deepseek-v4-flash");
  });

  it("keeps DIRGHA_MODEL over the provider default", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
    process.env.DIRGHA_MODEL = "moonshotai/kimi-k2.6";
    const cfg = await loadConfig(cwd);
    expect(cfg.model).toBe("moonshotai/kimi-k2.6");
  });

  it("keeps an explicit project config model over the provider default", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    writeFileSync(
      join(cwd, ".dirgha", "config.json"),
      JSON.stringify({ model: "claude-sonnet-4-6" }),
    );
    const cfg = await loadConfig(cwd);
    expect(cfg.model).toBe("claude-sonnet-4-6");
  });

  it("keeps the built-in default in clean mode even with a provider key", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
    process.env.DIRGHA_CLEAN = "1";
    const cfg = await loadConfig(cwd);
    expect(cfg.model).toBe(DEFAULT_CONFIG.model);
  });
});
