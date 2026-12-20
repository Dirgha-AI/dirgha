/**
 * /connect slash command: list providers, switch to configured provider,
 * save a key and switch, local provider switching, honest missing-key message.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectCommand } from "../connect.js";
import type { SlashContext } from "../../slash.js";

const ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "NVIDIA_API_KEY",
] as const;

let saved: Record<string, string | undefined>;
const keysPath = join(homedir(), ".dirgha", "keys.json");

function ctx(): { context: SlashContext; setModel: ReturnType<typeof vi.fn> } {
  const setModel = vi.fn();
  const context = {
    model: "deepseek-ai/deepseek-v4-flash",
    setModel,
  } as unknown as SlashContext;
  return { context, setModel };
}

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  rmSync(keysPath, { force: true });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(keysPath, { force: true });
});

describe("/connect", () => {
  it("lists providers and the current model", async () => {
    const { context } = ctx();
    const output = (await connectCommand.execute([], context)) ?? "";
    expect(output).toContain("current model: deepseek-ai/deepseek-v4-flash");
    expect(output).toContain("openai");
    expect(output).toContain("ollama");
    expect(output).toContain("lmstudio");
    expect(output).toContain("/connect <provider>");
  });

  it("switches to a provider configured through the environment", async () => {
    process.env.OPENAI_API_KEY = "sk-env-test";
    const { context, setModel } = ctx();
    const output = (await connectCommand.execute(["openai"], context)) ?? "";
    expect(setModel).toHaveBeenCalledWith("gpt-4o-mini");
    expect(output).toContain("Connected to OpenAI");
    expect(output).toContain("gpt-4o-mini");
  });

  it("reports a missing key honestly and does not switch", async () => {
    const { context, setModel } = ctx();
    const output = (await connectCommand.execute(["openai"], context)) ?? "";
    expect(setModel).not.toHaveBeenCalled();
    expect(output).toContain("not configured");
    expect(output).toContain("/connect openai <api-key>");
  });

  it("saves a provided API key and switches in one step", async () => {
    const key = "sk-connect-test-1234";
    const { context, setModel } = ctx();
    const output =
      (await connectCommand.execute(["openai", key], context)) ?? "";
    expect(setModel).toHaveBeenCalledWith("gpt-4o-mini");
    expect(process.env.OPENAI_API_KEY).toBe(key);
    expect(output).toContain("Saved OPENAI_API_KEY");
    const stored = JSON.parse(readFileSync(keysPath, "utf8")) as Record<
      string,
      string
    >;
    expect(stored.OPENAI_API_KEY).toBe(key);
  });

  it("rejects a too-short key", async () => {
    const { context, setModel } = ctx();
    const output = (await connectCommand.execute(["openai", "abc"], context)) ?? "";
    expect(setModel).not.toHaveBeenCalled();
    expect(output).toContain("Invalid API key");
  });

  it("switches local providers with optional model overrides", async () => {
    const first = ctx();
    const out1 =
      (await connectCommand.execute(["ollama"], first.context)) ?? "";
    expect(first.setModel).toHaveBeenCalledWith("ollama/llama3.2:3b");
    expect(out1).toContain("Connected to Ollama (local)");

    const second = ctx();
    await connectCommand.execute(["ollama", "qwen2.5-coder:7b"], second.context);
    expect(second.setModel).toHaveBeenCalledWith("ollama/qwen2.5-coder:7b");

    const third = ctx();
    await connectCommand.execute(["lmstudio", "local-qwen"], third.context);
    expect(third.setModel).toHaveBeenCalledWith("llamacpp/local-qwen");
  });

  it("rejects an unknown provider with guidance", async () => {
    const { context, setModel } = ctx();
    const output = (await connectCommand.execute(["nope"], context)) ?? "";
    expect(setModel).not.toHaveBeenCalled();
    expect(output).toContain('Unknown provider "nope"');
    expect(output).toContain("/connect list");
  });
});
