/**
 * First-run onboarding tests.
 *
 * Covers the ordered key-prefix table (including the old `gsk_ -> Gemini`
 * bug), provider defaults against the live price catalogue, and the
 * non-blocking Ollama probe. No network access: every probe uses an
 * injected fetch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ORDERED_KEY_PREFIXES,
  PROVIDER_DEFAULTS,
  checkFirstRun,
  detectProviderFromKey,
  firstRunHint,
  probeLocalOllama,
  showWelcomeWizard,
} from "../first-run.js";
import { PRICES } from "../../intelligence/prices.js";
import { routeModel } from "../../providers/dispatch.js";
import { saveKey, hydrateEnvFromKeyStore } from "../../auth/keystore.js";

vi.mock("../../auth/keystore.js", () => ({
  saveKey: vi.fn(async (envVar: string, key: string) => {
    process.env[envVar] = key;
  }),
  hydrateEnvFromKeyStore: vi.fn(async () => undefined),
}));

const KEYSTORE_PATH = join(homedir(), ".dirgha", "keys.json");
const CONFIG_PATH = join(homedir(), ".dirgha", "config.json");

const ENV_TOUCHED = [
  "DIRGHA_OLLAMA_URL",
  "OLLAMA_URL",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "NVIDIA_API_KEY",
  "GEMINI_API_KEY",
  "FIREWORKS_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "CEREBRAS_API_KEY",
  "TOGETHER_API_KEY",
  "PERPLEXITY_API_KEY",
  "XAI_API_KEY",
  "ZAI_API_KEY",
] as const;

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_TOUCHED) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  rmSync(KEYSTORE_PATH, { force: true });
  rmSync(CONFIG_PATH, { force: true });
});

afterEach(() => {
  for (const key of ENV_TOUCHED) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(KEYSTORE_PATH, { force: true });
  rmSync(CONFIG_PATH, { force: true });
});

describe("detectProviderFromKey — ordered prefixes", () => {
  it("maps gsk_ to Groq, not Gemini (regression)", () => {
    expect(detectProviderFromKey("gsk_abc123")).toBe("GROQ_API_KEY");
  });

  it("maps AIza to Gemini", () => {
    expect(detectProviderFromKey("AIzaSyExampleKey")).toBe("GEMINI_API_KEY");
  });

  it("maps sk-ant to Anthropic", () => {
    expect(detectProviderFromKey("sk-ant-api03-abc")).toBe(
      "ANTHROPIC_API_KEY",
    );
  });

  it("maps sk-or-v1 to OpenRouter before the generic sk- rule", () => {
    expect(detectProviderFromKey("sk-or-v1-abc")).toBe("OPENROUTER_API_KEY");
  });

  it("maps sk-proj to OpenAI", () => {
    expect(detectProviderFromKey("sk-proj-abc")).toBe("OPENAI_API_KEY");
  });

  it("maps generic sk- to OpenAI", () => {
    expect(detectProviderFromKey("sk-abc")).toBe("OPENAI_API_KEY");
  });

  it("maps nvapi- to NVIDIA", () => {
    expect(detectProviderFromKey("nvapi-abc")).toBe("NVIDIA_API_KEY");
  });

  it("maps sk-deepseek to DeepSeek before the generic sk- rule", () => {
    expect(detectProviderFromKey("sk-deepseek-abc")).toBe("DEEPSEEK_API_KEY");
  });

  it("maps fw_, mLzHL and coa- to their providers", () => {
    expect(detectProviderFromKey("fw_abc")).toBe("FIREWORKS_API_KEY");
    expect(detectProviderFromKey("mLzHLabc")).toBe("MISTRAL_API_KEY");
    expect(detectProviderFromKey("coa-abc")).toBe("COHERE_API_KEY");
  });

  it("falls back to OpenRouter for unknown formats", () => {
    expect(detectProviderFromKey("unrecognised-value")).toBe(
      "OPENROUTER_API_KEY",
    );
  });

  it("checks the generic sk- rule last", () => {
    const generic = ORDERED_KEY_PREFIXES.findIndex(([prefix]) => prefix === "sk-");
    expect(generic).toBe(ORDERED_KEY_PREFIXES.length - 1);
    for (const [prefix] of ORDERED_KEY_PREFIXES) {
      if (prefix === "sk-") continue;
      const index = ORDERED_KEY_PREFIXES.findIndex(([p]) => p === prefix);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(generic);
    }
  });

  it("no longer contains a gsk_ -> Gemini rule", () => {
    const gsk = ORDERED_KEY_PREFIXES.find(([prefix]) => prefix === "gsk_");
    expect(gsk?.[1]).toBe("GROQ_API_KEY");
    expect(gsk?.[2]).toBe("Groq");
  });
});

describe("PROVIDER_DEFAULTS — active catalogue ids only", () => {
  it("does not point any provider at a speculative gpt-5 model", () => {
    for (const model of Object.values(PROVIDER_DEFAULTS)) {
      expect(model).not.toMatch(/^openai\/?gpt-5/);
      expect(model).not.toMatch(/^gpt-5/);
    }
  });

  it("uses gpt-4o-mini for OpenAI", () => {
    expect(PROVIDER_DEFAULTS.OPENAI_API_KEY).toBe("gpt-4o-mini");
  });

  it("uses catalogue ids, never speculative entries", () => {
    const catalogueIds = new Set(PRICES.map((price) => price.model));
    const estimated = new Set(
      PRICES.filter((price) => price.estimated).map((price) => price.model),
    );

    for (const [envVar, model] of Object.entries(PROVIDER_DEFAULTS)) {
      // Fireworks ids live in the provider's own namespace and are not
      // mirrored in the local price catalogue.
      if (envVar === "FIREWORKS_API_KEY") continue;
      expect(catalogueIds.has(model), `${envVar} -> ${model} not in PRICES`).toBe(
        true,
      );
      expect(estimated.has(model), `${envVar} -> ${model} is estimated`).toBe(
        false,
      );
    }
  });

  it("routes each default to the provider whose key it uses", () => {
    expect(routeModel(PROVIDER_DEFAULTS.OPENAI_API_KEY!)).toBe("openai");
    expect(routeModel(PROVIDER_DEFAULTS.ANTHROPIC_API_KEY!)).toBe("anthropic");
    expect(routeModel(PROVIDER_DEFAULTS.GEMINI_API_KEY!)).toBe("gemini");
    expect(routeModel(PROVIDER_DEFAULTS.OPENROUTER_API_KEY!)).toBe("openrouter");
    expect(routeModel(PROVIDER_DEFAULTS.GROQ_API_KEY!)).toBe("groq");
    expect(routeModel(PROVIDER_DEFAULTS.MISTRAL_API_KEY!)).toBe("mistral");
    expect(routeModel(PROVIDER_DEFAULTS.DEEPSEEK_API_KEY!)).toBe("deepseek");
    expect(routeModel(PROVIDER_DEFAULTS.NVIDIA_API_KEY!)).toBe("nvidia");
    expect(routeModel(PROVIDER_DEFAULTS.CEREBRAS_API_KEY!)).toBe("cerebras");
    expect(routeModel(PROVIDER_DEFAULTS.PERPLEXITY_API_KEY!)).toBe(
      "perplexity",
    );
    expect(routeModel(PROVIDER_DEFAULTS.XAI_API_KEY!)).toBe("xai");
    expect(routeModel(PROVIDER_DEFAULTS.ZAI_API_KEY!)).toBe("zai");
    expect(routeModel(PROVIDER_DEFAULTS.COHERE_API_KEY!)).toBe("cohere");
  });
});

describe("probeLocalOllama", () => {
  it("parses model names from a healthy Ollama response", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          models: [{ name: "llama3.2:3b" }, { model: "qwen2.5-coder:7b" }],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const result = await probeLocalOllama({ fetchImpl });
    expect(result).toEqual({
      running: true,
      models: ["llama3.2:3b", "qwen2.5-coder:7b"],
    });
  });

  it("returns not-running on a non-ok response", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("nope", { status: 500 }),
    ) as unknown as typeof fetch;
    await expect(probeLocalOllama({ fetchImpl })).resolves.toEqual({
      running: false,
      models: [],
    });
  });

  it("returns not-running when fetch rejects", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(probeLocalOllama({ fetchImpl })).resolves.toEqual({
      running: false,
      models: [],
    });
  });

  it("returns not-running on malformed JSON", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("not-json", { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(probeLocalOllama({ fetchImpl })).resolves.toEqual({
      running: false,
      models: [],
    });
  });

  it("settles within the timeout when fetch never resolves", async () => {
    const fetchImpl = vi.fn(
      () => new Promise<Response>(() => undefined),
    ) as unknown as typeof fetch;

    const started = Date.now();
    const result = await probeLocalOllama({ fetchImpl, timeoutMs: 40 });
    const elapsed = Date.now() - started;

    expect(result).toEqual({ running: false, models: [] });
    expect(elapsed).toBeLessThan(1_000);
  });

  it("uses DIRGHA_OLLAMA_URL and appends /api/tags when missing", async () => {
    process.env.DIRGHA_OLLAMA_URL = "http://ollama.test:1234";
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await probeLocalOllama({ fetchImpl });
    expect(calls).toEqual(["http://ollama.test:1234/api/tags"]);
    expect(result).toEqual({ running: true, models: [] });
  });
});

describe("showWelcomeWizard", () => {
  it("returns exit on non-TTY without prompting", async () => {
    const readLine = vi.fn();
    const outcome = await showWelcomeWizard({
      isTTY: false,
      readLine,
      probeOllama: async () => ({ running: false, models: [] }),
    });
    expect(outcome).toBe("exit");
    expect(readLine).not.toHaveBeenCalled();
  });

  it("saves a pasted key, hydrates env and returns launch", async () => {
    const outcome = await showWelcomeWizard({
      isTTY: true,
      readLine: async (prompt) =>
        prompt.includes("Paste API key") ? "gsk_test_key_123" : "2",
      probeOllama: async () => ({ running: false, models: [] }),
      runDemo: async () => 0,
    });

    expect(outcome).toBe("launch");
    expect(process.env.GROQ_API_KEY).toBe("gsk_test_key_123");

    expect(saveKey).toHaveBeenCalledWith("GROQ_API_KEY", "gsk_test_key_123");
    expect(hydrateEnvFromKeyStore).toHaveBeenCalledOnce();

    const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as {
      model?: string;
    };
    expect(config.model).toBe(PROVIDER_DEFAULTS.GROQ_API_KEY);
  });

  it("selects a running local Ollama model and returns launch", async () => {
    const outcome = await showWelcomeWizard({
      isTTY: true,
      readLine: async () => "1",
      probeOllama: async () => ({
        running: true,
        models: ["llama3.2:3b"],
      }),
      runDemo: async () => 0,
    });

    expect(outcome).toBe("launch");
    const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as {
      model?: string;
    };
    expect(config.model).toBe("ollama/llama3.2:3b");
    expect(existsSync(KEYSTORE_PATH)).toBe(false);
  });

  it("runs the zero-key demo when Enter is pressed", async () => {
    const runDemo = vi.fn(async () => 0);
    const outcome = await showWelcomeWizard({
      isTTY: true,
      readLine: async () => "",
      probeOllama: async () => ({ running: false, models: [] }),
      runDemo,
    });

    expect(outcome).toBe("demo");
    expect(runDemo).toHaveBeenCalledTimes(1);
    expect(existsSync(KEYSTORE_PATH)).toBe(false);
  });

  it("skips without writing a key", async () => {
    const outcome = await showWelcomeWizard({
      isTTY: true,
      readLine: async () => "s",
      probeOllama: async () => ({ running: false, models: [] }),
      runDemo: async () => 0,
    });

    expect(outcome).toBe("exit");
    expect(existsSync(KEYSTORE_PATH)).toBe(false);
  });

  it("returns desktop when the desktop option is chosen", async () => {
    const outcome = await showWelcomeWizard({
      isTTY: true,
      readLine: async () => "u",
      probeOllama: async () => ({ running: false, models: [] }),
      runDemo: async () => 0,
    });

    expect(outcome).toBe("desktop");
    expect(existsSync(KEYSTORE_PATH)).toBe(false);
    expect(existsSync(CONFIG_PATH)).toBe(false);
  });

  it("exits cleanly when Ollama was requested but is not running", async () => {
    const outcome = await showWelcomeWizard({
      isTTY: true,
      readLine: async () => "o",
      probeOllama: async () => ({ running: false, models: [] }),
      runDemo: async () => 0,
    });

    expect(outcome).toBe("exit");
    expect(existsSync(CONFIG_PATH)).toBe(false);
  });

  it("reports demo failure as exit", async () => {
    const outcome = await showWelcomeWizard({
      isTTY: true,
      readLine: async () => "d",
      probeOllama: async () => ({ running: false, models: [] }),
      runDemo: async () => 1,
    });

    expect(outcome).toBe("exit");
  });
});

describe("firstRunHint", () => {
  it("gives one-shot users the same zero-key and guided paths as the wizard", () => {
    const hint = firstRunHint();
    expect(hint).toContain("New to Dirgha?");
    expect(hint).toContain("dirgha setup");
    expect(hint).toContain("dirgha demo");
    expect(hint).toContain("7/7 checks");
    expect(hint).not.toContain("API_KEY");
    expect(hint).not.toContain("sk-");
  });
});

describe("checkFirstRun - local zero-key path", () => {
  it("returns true when nothing is configured", () => {
    expect(checkFirstRun()).toBe(true);
  });

  it("returns false when DIRGHA_OLLAMA_URL is configured", () => {
    process.env.DIRGHA_OLLAMA_URL = "http://127.0.0.1:11434";
    expect(checkFirstRun()).toBe(false);
  });

  it("returns false when the saved model is a local Ollama model", async () => {
    const outcome = await showWelcomeWizard({
      isTTY: true,
      readLine: async () => "1",
      probeOllama: async () => ({
        running: true,
        models: ["llama3.2:3b"],
      }),
      runDemo: async () => 0,
    });
    expect(outcome).toBe("launch");
    expect(checkFirstRun()).toBe(false);
  });
});
