/**
 * First-run fixes for `dirgha models`:
 *  - `models default --help` prints usage and never overwrites the default
 *  - `models default` prints the resolved model, provider and key status
 *  - `models list` marks only keyed providers as configured
 *  - `models info` knows the live free model and flags retired entries
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelsSubcommand } from "../models.js";
import { listEnvVars } from "../../../auth/providers.js";

const PROVIDER_ENVS = [...listEnvVars(), "DIRGHA_MODEL"] as const;

let home: string;
let cwd: string;
let savedEnv: Record<string, string | undefined>;
const originalHome = process.env.HOME;

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  });
  try {
    const code = await run();
    return { code, out: stripAnsi(outChunks.join("")), err: stripAnsi(errChunks.join("")) };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

function configPath(): string {
  return join(home, ".dirgha", "config.json");
}

function writeUserConfig(config: unknown): void {
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config, null, 2));
}

function headerFor(output: string, provider: string): string | undefined {
  return output
    .split("\n")
    .find((line) => new RegExp(`^${provider}\\s+\\(`).test(line.trim()));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dirgha-models-first-run-home-"));
  cwd = mkdtempSync(join(tmpdir(), "dirgha-models-first-run-cwd-"));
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
  vi.restoreAllMocks();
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

describe("models default --help", () => {
  it("prints usage and does not create or overwrite the default", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["default", "--help"], { cwd }),
    );
    expect(code).toBe(0);
    expect(out).toContain("usage: dirgha models default [modelId]");
    expect(existsSync(configPath())).toBe(false);
  });

  it("keeps an existing default model intact", async () => {
    writeUserConfig({ model: "claude-sonnet-4-6" });
    for (const flag of ["--help", "-h"]) {
      const { code } = await capture(() =>
        modelsSubcommand.run(["default", flag], { cwd }),
      );
      expect(code).toBe(0);
    }
    const cfg = JSON.parse(readFileSync(configPath(), "utf8")) as { model?: string };
    expect(cfg.model).toBe("claude-sonnet-4-6");
  });

  it("prints usage for list --help and info --help", async () => {
    for (const argv of [["list", "--help"], ["info", "--help"]]) {
      const { code, out } = await capture(() =>
        modelsSubcommand.run(argv, { cwd }),
      );
      expect(code).toBe(0);
      expect(out).toContain("usage:");
    }
  });
});

describe("models default (resolved output)", () => {
  it("prints the provider-aware default resolved from a stored OpenRouter key", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
    const { code, out, err } = await capture(() =>
      modelsSubcommand.run(["default"], { cwd }),
    );
    expect(code).toBe(0);
    expect(out.trim()).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(err).toContain("provider openrouter");
    expect(err).toContain("OPENROUTER_API_KEY set");
    expect(err).toContain("resolved from stored OPENROUTER_API_KEY");
    expect(out).not.toContain("(using DEFAULT_CONFIG)");
  });

  it("names the missing key when no provider is configured", async () => {
    const { code, out, err } = await capture(() =>
      modelsSubcommand.run(["default"], { cwd }),
    );
    expect(code).toBe(0);
    expect(out.trim()).toBe("deepseek-ai/deepseek-v4-flash");
    expect(err).toContain("provider deepseek");
    expect(err).toContain("DEEPSEEK_API_KEY missing");
    expect(out).not.toContain("(using DEFAULT_CONFIG)");
  });

  it("reports the configured model and its source", async () => {
    writeUserConfig({ model: "claude-sonnet-4-6" });
    const { code, out, err } = await capture(() =>
      modelsSubcommand.run(["default"], { cwd }),
    );
    expect(code).toBe(0);
    expect(out.trim()).toBe("claude-sonnet-4-6");
    expect(err).toContain("provider anthropic");
    expect(err).toContain("ANTHROPIC_API_KEY missing");
    expect(err).toContain("source:");
  });
});

describe("models list configured check", () => {
  it("marks only keyed providers as configured", async () => {
    process.env.OPENROUTER_API_KEY = "sk-or-v1-test";
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["list"], { cwd }),
    );
    expect(code).toBe(0);
    expect(headerFor(out, "openrouter")).toContain("(configured");
    expect(headerFor(out, "deepseek")).toContain("set DEEPSEEK_API_KEY to enable");
    expect(headerFor(out, "xai")).toContain("set XAI_API_KEY to enable");
    expect(headerFor(out, "mistral")).toContain("set MISTRAL_API_KEY to enable");
    expect(headerFor(out, "zai")).toContain("set ZAI_API_KEY to enable");
    expect(headerFor(out, "groq")).toContain("set GROQ_API_KEY to enable");
    const configuredHeaders = out
      .split("\n")
      .filter((line) => /^\S+\s+\(configured/.test(line.trim()));
    expect(configuredHeaders).toHaveLength(1);
  });

  it("marks retired free models as unavailable", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["list"], { cwd }),
    );
    expect(code).toBe(0);
    const qwenLine = out.split("\n").find((line) => line.includes("qwen/qwen3-coder:free"));
    expect(qwenLine).toContain("(unavailable)");
    const liveLine = out.split("\n").find((line) => line.includes("nvidia/nemotron-3.5-lightning:free"));
    expect(liveLine).toBeDefined();
    expect(liveLine).not.toContain("(unavailable)");
  });
});

describe("models info catalogue consistency", () => {
  it("knows the live free default model", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", "nvidia/nemotron-3.5-lightning:free"], { cwd }),
    );
    expect(code).toBe(0);
    expect(out).toContain("provider       openrouter");
    expect(out).toContain("input / M      free");
    expect(out).toContain("configured?    set OPENROUTER_API_KEY to enable");
  });

  it("flags a retired free model as unavailable", async () => {
    const { code, out } = await capture(() =>
      modelsSubcommand.run(["info", "qwen/qwen3-coder:free"], { cwd }),
    );
    expect(code).toBe(0);
    expect(out).toContain("unavailable");
  });

  it("warns when persisting a retired model as the default", async () => {
    const { code, err } = await capture(() =>
      modelsSubcommand.run(["default", "qwen/qwen3-coder:free"], { cwd }),
    );
    expect(code).toBe(0);
    expect(err).toContain("no longer offered");
  });
});
