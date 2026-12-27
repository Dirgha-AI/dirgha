/**
 * Deterministic, credential-free harness for the first-run welcome wizard.
 *
 * Every interactive dependency is injected. The keystore is mocked at its
 * existing seam, fetch is guarded, and all fixtures are synthetic.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdout } from "node:process";
import {
  PROVIDER_DEFAULTS,
  showWelcomeWizard,
  type FirstRunWizardOptions,
} from "../first-run.js";
import {
  hydrateEnvFromKeyStore,
  saveKey,
} from "../../auth/keystore.js";

vi.mock("../../auth/keystore.js", () => ({
  saveKey: vi.fn(async () => undefined),
  hydrateEnvFromKeyStore: vi.fn(async () => []),
}));

const KEYSTORE_PATH = join(homedir(), ".dirgha", "keys.json");
const CONFIG_PATH = join(homedir(), ".dirgha", "config.json");
const OFFLINE_PROBE = { running: false, models: [] };

const saveKeyMock = vi.mocked(saveKey);
const hydrateEnvMock = vi.mocked(hydrateEnvFromKeyStore);

let output: string;
let fetchGuard: ReturnType<typeof vi.fn>;

type ScriptedLine = string | null;
type HarnessOptions = Pick<FirstRunWizardOptions, "probeOllama" | "runDemo">;

function scriptedInput(lines: readonly ScriptedLine[]) {
  let index = 0;
  return vi.fn(async (_prompt: string): Promise<ScriptedLine> => {
    if (index >= lines.length) {
      throw new Error("Wizard prompted after the scripted input was exhausted");
    }
    return lines[index++]!;
  });
}

async function runHarness(
  lines: readonly ScriptedLine[],
  options: HarnessOptions = {},
) {
  const readLine = scriptedInput(lines);
  const probeOllama =
    options.probeOllama ?? vi.fn(async () => ({ ...OFFLINE_PROBE }));
  const runDemo = options.runDemo ?? vi.fn(async () => 0);
  const outcome = await showWelcomeWizard({
    isTTY: true,
    readLine,
    probeOllama,
    runDemo,
  });
  return { outcome, readLine, probeOllama, runDemo };
}

function readConfiguredModel(): string | undefined {
  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as {
    model?: string;
  };
  return config.model;
}

beforeEach(() => {
  output = "";
  vi.spyOn(stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  saveKeyMock.mockReset();
  saveKeyMock.mockResolvedValue(undefined);
  hydrateEnvMock.mockReset();
  hydrateEnvMock.mockResolvedValue([]);
  fetchGuard = vi.fn(async () => {
    throw new Error("Network access is forbidden in the first-run harness");
  });
  vi.stubGlobal("fetch", fetchGuard);
  rmSync(KEYSTORE_PATH, { force: true });
  rmSync(CONFIG_PATH, { force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(KEYSTORE_PATH, { force: true });
  rmSync(CONFIG_PATH, { force: true });
});

describe("first-run wizard harness", () => {
  it.each([
    {
      key: "sk-or-v1-w35-fixture",
      envVar: "OPENROUTER_API_KEY",
      model: "nvidia/nemotron-3.5-lightning:free",
    },
    {
      key: "nvapi-w35-fixture",
      envVar: "NVIDIA_API_KEY",
      model: "moonshotai/kimi-k2.6",
    },
    {
      key: "sk-ant-w35-fixture",
      envVar: "ANTHROPIC_API_KEY",
      model: "claude-sonnet-4-6",
    },
    {
      key: "gsk_w35fixture",
      envVar: "GROQ_API_KEY",
      model: "groq/llama-3.3-70b-versatile",
    },
  ])(
    "stores a pasted $envVar key through the keystore and selects its default model",
    async ({ key, envVar, model }) => {
      const { outcome, readLine } = await runHarness([`  ${key}  `]);

      expect(outcome).toBe("launch");
      expect(readLine).toHaveBeenCalledOnce();
      expect(saveKeyMock).toHaveBeenCalledExactlyOnceWith(envVar, key);
      expect(hydrateEnvMock).toHaveBeenCalledOnce();
      expect(readConfiguredModel()).toBe(model);
      expect(readConfiguredModel()).toBe(PROVIDER_DEFAULTS[envVar]);
      expect(output).toContain(envVar);
      expect(output).toContain(model);
      expect(output).not.toContain(key);
      expect(fetchGuard).not.toHaveBeenCalled();
    },
  );

  it("asks for a key only after the explicit key option", async () => {
    const key = "gsk_w35-explicit-fixture";
    const { outcome, readLine } = await runHarness(["2", key]);

    expect(outcome).toBe("launch");
    expect(readLine.mock.calls.map(([prompt]) => prompt)).toEqual([
      "  > ",
      "  Paste API key: ",
    ]);
    expect(saveKeyMock).toHaveBeenCalledExactlyOnceWith("GROQ_API_KEY", key);
    expect(readConfiguredModel()).toBe(PROVIDER_DEFAULTS.GROQ_API_KEY);
  });

  it("selects local Ollama without requesting or storing a key", async () => {
    const probeOllama = vi.fn(async () => ({
      running: true,
      models: ["llama3.2:3b"],
    }));
    const { outcome, readLine, runDemo } = await runHarness(["1"], {
      probeOllama,
    });

    expect(outcome).toBe("launch");
    expect(probeOllama).toHaveBeenCalledOnce();
    expect(readLine).toHaveBeenCalledOnce();
    expect(readLine).toHaveBeenCalledWith("  > ");
    expect(saveKeyMock).not.toHaveBeenCalled();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(runDemo).not.toHaveBeenCalled();
    expect(readConfiguredModel()).toBe("ollama/llama3.2:3b");
    expect(existsSync(KEYSTORE_PATH)).toBe(false);
  });

  it("runs the zero-key demo without requesting or storing a key", async () => {
    const runDemo = vi.fn(async () => 0);
    const { outcome, readLine } = await runHarness(["d"], { runDemo });

    expect(outcome).toBe("demo");
    expect(runDemo).toHaveBeenCalledOnce();
    expect(readLine).toHaveBeenCalledOnce();
    expect(readLine).toHaveBeenCalledWith("  > ");
    expect(saveKeyMock).not.toHaveBeenCalled();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(existsSync(KEYSTORE_PATH)).toBe(false);
  });

  it("skips without requesting or storing a key", async () => {
    const runDemo = vi.fn(async () => 0);
    const { outcome, readLine } = await runHarness(["s"], { runDemo });

    expect(outcome).toBe("exit");
    expect(readLine).toHaveBeenCalledOnce();
    expect(readLine).toHaveBeenCalledWith("  > ");
    expect(saveKeyMock).not.toHaveBeenCalled();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(runDemo).not.toHaveBeenCalled();
    expect(output).toContain("/keys set");
    expect(output).toContain("dirgha demo");
    expect(existsSync(KEYSTORE_PATH)).toBe(false);
  });

  it("rejects an invalid menu selection instead of saving it as a key", async () => {
    const { outcome, readLine, runDemo } = await runHarness(["999"]);

    expect(outcome).toBe("exit");
    expect(readLine).toHaveBeenCalledOnce();
    expect(saveKeyMock).not.toHaveBeenCalled();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(runDemo).not.toHaveBeenCalled();
    expect(output).toContain("Invalid selection");
    expect(output).toContain("dirgha setup");
    expect(existsSync(KEYSTORE_PATH)).toBe(false);
  });

  it.each(["x", "not a key", "   "])(
    "rejects an empty or invalid pasted key (%j) with actionable guidance",
    async (invalidKey) => {
      const { outcome } = await runHarness(["2", invalidKey]);

      expect(outcome).toBe("exit");
      expect(saveKeyMock).not.toHaveBeenCalled();
      expect(hydrateEnvMock).not.toHaveBeenCalled();
      expect(output).toContain("Invalid API key");
      expect(output).toContain("dirgha setup");
      expect(output).not.toContain("Key saved");
    },
  );

  it("exits with guidance when input reaches EOF at the first prompt", async () => {
    const { outcome, readLine } = await runHarness([null]);

    expect(outcome).toBe("exit");
    expect(readLine).toHaveBeenCalledOnce();
    expect(saveKeyMock).not.toHaveBeenCalled();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(output).toContain("Input closed");
    expect(output).toContain("dirgha setup");
  });

  it("exits with guidance when input reaches EOF at the key prompt", async () => {
    const { outcome, readLine } = await runHarness(["2", null]);

    expect(outcome).toBe("exit");
    expect(readLine).toHaveBeenCalledTimes(2);
    expect(saveKeyMock).not.toHaveBeenCalled();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(output).toContain("Input closed");
    expect(output).toContain("dirgha setup");
  });

  it("never prompts or runs the demo in a non-TTY context", async () => {
    const readLine = vi.fn(async () => {
      throw new Error("Non-TTY wizard must not prompt");
    });
    const runDemo = vi.fn(async () => 0);
    const outcome = await showWelcomeWizard({
      isTTY: false,
      readLine,
      probeOllama: async () => ({ running: true, models: ["llama3.2:3b"] }),
      runDemo,
    });

    expect(outcome).toBe("exit");
    expect(readLine).not.toHaveBeenCalled();
    expect(runDemo).not.toHaveBeenCalled();
    expect(saveKeyMock).not.toHaveBeenCalled();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(output).toContain("dirgha keys set");
    expect(output).toContain("dirgha demo");
  });

  it("falls through to key paste when the Ollama probe fails", async () => {
    const key = "sk-or-v1-w35-probe-fixture";
    const probeOllama = vi.fn(async () => {
      throw new Error("probe unavailable");
    });
    const { outcome } = await runHarness([key], { probeOllama });

    expect(outcome).toBe("launch");
    expect(probeOllama).toHaveBeenCalledOnce();
    expect(saveKeyMock).toHaveBeenCalledExactlyOnceWith("OPENROUTER_API_KEY", key);
    expect(output).not.toContain("probe unavailable");
  });

  it("reports keystore failures actionably without echoing the key", async () => {
    const key = "sk-or-v1-w35-save-secret-fixture";
    saveKeyMock.mockRejectedValueOnce(new Error(`could not write ${key}`));
    const { outcome } = await runHarness([key]);

    expect(outcome).toBe("exit");
    expect(saveKeyMock).toHaveBeenCalledOnce();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(output).toContain("Could not save the key");
    expect(output).toContain("dirgha keys set");
    expect(output).not.toContain(key);
    expect(output).not.toContain("could not write");
  });

  it("reports hydration failures actionably without echoing the key", async () => {
    const key = "sk-or-v1-w35-hydrate-secret-fixture";
    hydrateEnvMock.mockRejectedValueOnce(new Error(`could not load ${key}`));
    const { outcome } = await runHarness([key]);

    expect(outcome).toBe("exit");
    expect(saveKeyMock).toHaveBeenCalledExactlyOnceWith("OPENROUTER_API_KEY", key);
    expect(hydrateEnvMock).toHaveBeenCalledOnce();
    expect(readConfiguredModel()).toBe(PROVIDER_DEFAULTS.OPENROUTER_API_KEY);
    expect(output).toContain("Key saved");
    expect(output).toContain("could not be loaded");
    expect(output).toContain("dirgha");
    expect(output).not.toContain(key);
    expect(output).not.toContain("could not load");
  });

  it("reports demo failures actionably without echoing error details", async () => {
    const secret = "sk-or-v1-w35-demo-secret-fixture";
    const runDemo = vi.fn(async () => {
      throw new Error(`demo crashed with ${secret}`);
    });
    const { outcome, readLine } = await runHarness(["d"], { runDemo });

    expect(outcome).toBe("exit");
    expect(runDemo).toHaveBeenCalledOnce();
    expect(readLine).toHaveBeenCalledOnce();
    expect(saveKeyMock).not.toHaveBeenCalled();
    expect(hydrateEnvMock).not.toHaveBeenCalled();
    expect(output).toContain("Demo failed");
    expect(output).toContain("dirgha demo");
    expect(output).not.toContain(secret);
    expect(output).not.toContain("demo crashed");
  });
});
