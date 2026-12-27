/**
 * C11 onboarding contract: fresh-HOME detection, injectable local server
 * probing (Ollama + LM Studio, never throws), scripted fresh-HOME first
 * response in <=3 actions with a mock local model, skip, BYOK persistence,
 * and zero network calls in offline mode.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectOnboardingState,
  persistOnboardingConfig,
  probeLocalServers,
  runOnboarding,
} from "../onboarding.js";
import { ProviderRegistry } from "../../providers/index.js";
import type { AgentEvent } from "../../kernel/types.js";

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-onboarding-test-"));
  tempDirs.push(dir);
  return dir;
}

function scripted(lines: Array<string | null>) {
  let i = 0;
  return vi.fn(async (_prompt: string): Promise<string | null> => {
    if (i >= lines.length) throw new Error("readLine exhausted");
    return lines[i++]!;
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

beforeEach(() => {
  delete process.env.DIRGHA_OFFLINE;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectOnboardingState", () => {
  it("treats an empty home as fresh", () => {
    const state = detectOnboardingState({ home: makeHome(), env: {} });
    expect(state.freshHome).toBe(true);
    expect(state.existing).toEqual({
      config: false,
      keys: false,
      credentials: false,
      envKey: false,
      localEnv: false,
    });
  });

  it("detects an existing config file and its model", () => {
    const home = makeHome();
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    writeFileSync(
      join(home, ".dirgha", "config.json"),
      JSON.stringify({ model: "ollama/existing:1b" }),
    );
    const state = detectOnboardingState({ home, env: {} });
    expect(state.freshHome).toBe(false);
    expect(state.existing.config).toBe(true);
    expect(state.configuredModel).toBe("ollama/existing:1b");
  });

  it("detects existing keys, credentials, env keys, or local URL env", () => {
    const withKeys = makeHome();
    mkdirSync(join(withKeys, ".dirgha"), { recursive: true });
    writeFileSync(
      join(withKeys, ".dirgha", "keys.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-test" }),
    );
    expect(detectOnboardingState({ home: withKeys, env: {} }).freshHome).toBe(
      false,
    );

    const withEnvKey = makeHome();
    expect(
      detectOnboardingState({
        home: withEnvKey,
        env: { OPENROUTER_API_KEY: "sk-or-v1-test" },
      }).freshHome,
    ).toBe(false);

    const withLocal = makeHome();
    expect(
      detectOnboardingState({
        home: withLocal,
        env: { OLLAMA_URL: "http://127.0.0.1:11434" },
      }).freshHome,
    ).toBe(false);
  });
});

describe("probeLocalServers", () => {
  it("reports both servers absent honestly and never throws", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    const result = await probeLocalServers({
      env: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ollama.available).toBe(false);
    expect(result.lmstudio.available).toBe(false);
    expect(result.ollama.reason).toContain("ECONNREFUSED");
    expect(result.lmstudio.reason).toContain("ECONNREFUSED");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("detects Ollama and LM Studio models when present", async () => {
    const fetchImpl = vi.fn(async (url: unknown) => {
      const target = String(url);
      if (target.includes(":11434/api/tags")) {
        return new Response(
          JSON.stringify({ models: [{ name: "llama3.2:3b" }] }),
          { status: 200 },
        );
      }
      if (target.includes(":1234/v1/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "qwen2.5-coder-7b" }] }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });
    const result = await probeLocalServers({
      env: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ollama.available).toBe(true);
    expect(result.ollama.models).toEqual(["llama3.2:3b"]);
    expect(result.lmstudio.available).toBe(true);
    expect(result.lmstudio.models).toEqual(["qwen2.5-coder-7b"]);
  });

  it("makes zero fetch calls and reports unavailable in offline mode", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const result = await probeLocalServers({
      env: { DIRGHA_OFFLINE: "1" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.ollama.available).toBe(false);
    expect(result.lmstudio.available).toBe(false);
    expect(result.ollama.reason).toBe("offline mode");
    expect(result.lmstudio.reason).toBe("offline mode");
  });
});

describe("runOnboarding", () => {
  it("skips prompting when configuration already exists", async () => {
    const home = makeHome();
    persistOnboardingConfig(home, { model: "ollama/existing:1b" });
    const readLine = scripted([]);
    const output: string[] = [];
    const result = await runOnboarding({
      isTTY: true,
      home,
      env: {},
      readLine,
      write: (s) => output.push(s),
    });
    expect(result.outcome).toBe("existing");
    expect(result.actions).toBe(0);
    expect(readLine).not.toHaveBeenCalled();
    expect(output.join("")).toContain("Existing configuration");
  });

  it("starts from defaults in clean mode without reading or writing user state", async () => {
    const home = makeHome();
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    const configPath = join(home, ".dirgha", "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ model: "openai/user-secret-model" }),
    );
    const readLine = scripted([]);
    const probeLocal = vi.fn(async () => {
      throw new Error("clean mode must not probe");
    });
    const output: string[] = [];
    const result = await runOnboarding({
      isTTY: true,
      home,
      env: { DIRGHA_CLEAN: "1" },
      readLine,
      probeLocal,
      write: (s) => output.push(s),
    });
    expect(result.outcome).toBe("existing");
    expect(result.actions).toBe(0);
    expect(result.state.configuredModel).toBeUndefined();
    expect(readLine).not.toHaveBeenCalled();
    expect(probeLocal).not.toHaveBeenCalled();
    expect(output.join("")).toContain("Clean mode");
    const persisted = JSON.parse(readFileSync(configPath, "utf8")) as {
      model?: string;
    };
    expect(persisted.model).toBe("openai/user-secret-model");
  });

  it("skip persists nothing", async () => {
    const home = makeHome();
    const result = await runOnboarding({
      isTTY: true,
      home,
      env: {},
      readLine: scripted(["s"]),
      probeLocal: async () => ({
        ollama: {
          kind: "ollama",
          label: "Ollama",
          available: false,
          url: "http://127.0.0.1:11434/api/tags",
          baseUrl: "http://127.0.0.1:11434",
          models: [],
          reason: "not running",
        },
        lmstudio: {
          kind: "lmstudio",
          label: "LM Studio",
          available: false,
          url: "http://127.0.0.1:1234/v1/models",
          baseUrl: "http://127.0.0.1:1234/v1",
          models: [],
          reason: "not running",
        },
      }),
      write: () => {},
    });
    expect(result.outcome).toBe("skip");
    expect(result.actions).toBe(1);
    expect(existsSync(join(home, ".dirgha", "config.json"))).toBe(false);
    expect(existsSync(join(home, ".dirgha", "keys.json"))).toBe(false);
  });

  it("persists a pasted BYOK key and default model", async () => {
    const home = makeHome();
    const env: NodeJS.ProcessEnv = {};
    const key = "sk-or-v1-onboarding-fixture";
    const validateModel = vi.fn(
      async (_envVar: string, _key: string, candidate: string) => ({
        model: candidate,
        validated: true,
        adjusted: false,
      }),
    );
    const result = await runOnboarding({
      isTTY: true,
      home,
      env,
      readLine: scripted([key]),
      validateModel,
      probeLocal: async () => ({
        ollama: {
          kind: "ollama",
          label: "Ollama",
          available: false,
          url: "u",
          baseUrl: "u",
          models: [],
          reason: "not running",
        },
        lmstudio: {
          kind: "lmstudio",
          label: "LM Studio",
          available: false,
          url: "u",
          baseUrl: "u",
          models: [],
          reason: "not running",
        },
      }),
      write: () => {},
    });
    expect(result.outcome).toBe("launch");
    expect(result.actions).toBe(1);
    expect(result.model).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(validateModel).toHaveBeenCalledWith(
      "OPENROUTER_API_KEY",
      key,
      "nvidia/nemotron-3.5-lightning:free",
    );
    expect(env.OPENROUTER_API_KEY).toBe(key);
    const keys = JSON.parse(
      readFileSync(join(home, ".dirgha", "keys.json"), "utf8"),
    ) as Record<string, string>;
    expect(keys.OPENROUTER_API_KEY).toBe(key);
    const config = JSON.parse(
      readFileSync(join(home, ".dirgha", "config.json"), "utf8"),
    ) as { model?: string };
    expect(config.model).toBe("nvidia/nemotron-3.5-lightning:free");
  });

  it("replaces a dead onboarding default with the live-catalogue model", async () => {
    const home = makeHome();
    const env: NodeJS.ProcessEnv = {};
    const output: string[] = [];
    const result = await runOnboarding({
      isTTY: true,
      home,
      env,
      readLine: scripted(["[redacted]"]),
      validateModel: async () => ({
        model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
        validated: true,
        adjusted: true,
        liveCount: 496,
      }),
      probeLocal: async () => ({
        ollama: {
          kind: "ollama",
          label: "Ollama",
          available: false,
          url: "u",
          baseUrl: "u",
          models: [],
          reason: "not running",
        },
        lmstudio: {
          kind: "lmstudio",
          label: "LM Studio",
          available: false,
          url: "u",
          baseUrl: "u",
          models: [],
          reason: "not running",
        },
      }),
      write: (s) => output.push(s),
    });
    expect(result.outcome).toBe("launch");
    expect(result.model).toBe("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free");
    const config = JSON.parse(
      readFileSync(join(home, ".dirgha", "config.json"), "utf8"),
    ) as { model?: string };
    expect(config.model).toBe("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free");
    expect(output.join("")).toContain("live OpenRouter catalogue");
  });

  it("keeps the static default when live validation throws", async () => {
    const home = makeHome();
    const env: NodeJS.ProcessEnv = {};
    const result = await runOnboarding({
      isTTY: true,
      home,
      env,
      readLine: scripted(["[redacted]"]),
      validateModel: async () => {
        throw new Error("catalogue unreachable");
      },
      probeLocal: async () => ({
        ollama: {
          kind: "ollama",
          label: "Ollama",
          available: false,
          url: "u",
          baseUrl: "u",
          models: [],
          reason: "not running",
        },
        lmstudio: {
          kind: "lmstudio",
          label: "LM Studio",
          available: false,
          url: "u",
          baseUrl: "u",
          models: [],
          reason: "not running",
        },
      }),
      write: () => {},
    });
    expect(result.outcome).toBe("launch");
    expect(result.model).toBe("nvidia/nemotron-3.5-lightning:free");
  });

  it("reaches first response in <=3 actions with a mock local model on a fresh HOME", async () => {
    const home = makeHome();
    const fetchSpy = vi.fn(async (url: unknown) => {
      const target = String(url);
      if (target.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({ models: [{ name: "mock-local:1b" }] }),
          { status: 200 },
        );
      }
      if (target.endsWith("/v1/models")) {
        return new Response("not found", { status: 404 });
      }
      if (target.includes("/chat/completions")) {
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"hello from mock local"}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      return new Response("unexpected", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const output: string[] = [];
    const onboarding = await runOnboarding({
      isTTY: true,
      home,
      env: {},
      readLine: scripted(["1"]),
      write: (s) => output.push(s),
    });

    expect(onboarding.outcome).toBe("launch");
    expect(onboarding.actions).toBeLessThanOrEqual(3);
    expect(onboarding.model).toBe("ollama/mock-local:1b");
    expect(output.join("")).toContain("Local Ollama: available");

    const persisted = JSON.parse(
      readFileSync(join(home, ".dirgha", "config.json"), "utf8"),
    ) as { model: string };
    expect(persisted.model).toBe("ollama/mock-local:1b");

    // First response through the real provider layer using the persisted model.
    const provider = new ProviderRegistry().forModel(persisted.model);
    const texts: string[] = [];
    for await (const event of provider.stream({
      model: persisted.model,
      messages: [{ role: "user", content: "ping" }],
    })) {
      const ev = event as AgentEvent & { delta?: string };
      if (ev.type === "text_delta" && typeof ev.delta === "string") {
        texts.push(ev.delta);
      }
    }
    expect(texts.join("")).toContain("hello from mock local");
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("selects a detected LM Studio model and persists its local endpoint", async () => {
    const home = makeHome();
    const env: NodeJS.ProcessEnv = {};
    const result = await runOnboarding({
      isTTY: true,
      home,
      env,
      readLine: scripted(["1"]),
      probeLocal: async () => ({
        ollama: {
          kind: "ollama",
          label: "Ollama",
          available: false,
          url: "http://127.0.0.1:11434/api/tags",
          baseUrl: "http://127.0.0.1:11434",
          models: [],
          reason: "not running",
        },
        lmstudio: {
          kind: "lmstudio",
          label: "LM Studio",
          available: true,
          url: "http://127.0.0.1:1234/v1/models",
          baseUrl: "http://127.0.0.1:1234/v1",
          models: ["qwen2.5-coder-7b"],
        },
      }),
      write: () => {},
    });
    expect(result.outcome).toBe("launch");
    expect(result.provider).toBe("lmstudio");
    expect(result.model).toBe("llamacpp/qwen2.5-coder-7b");
    expect(env.LLAMACPP_URL).toBe("http://127.0.0.1:1234/v1");
    const config = JSON.parse(
      readFileSync(join(home, ".dirgha", "config.json"), "utf8"),
    ) as { model?: string; localBaseUrl?: string };
    expect(config.model).toBe("llamacpp/qwen2.5-coder-7b");
    expect(config.localBaseUrl).toBe("http://127.0.0.1:1234/v1");
  });

  it("does not invoke the local prober or fetch in offline mode", async () => {
    const home = makeHome();
    const probeLocal = vi.fn(async () => {
      throw new Error("probe must not run offline");
    });
    const fetchSpy = vi.fn(async () => {
      throw new Error("fetch must not run offline");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const result = await runOnboarding({
      isTTY: true,
      home,
      env: { DIRGHA_OFFLINE: "1" },
      readLine: scripted(["s"]),
      probeLocal,
      write: () => {},
    });
    expect(result.outcome).toBe("skip");
    expect(probeLocal).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.local?.ollama.reason).toBe("offline mode");
    expect(result.local?.lmstudio.reason).toBe("offline mode");
  });

  it("returns exit with guidance on non-TTY fresh HOME", async () => {
    const home = makeHome();
    const readLine = scripted([]);
    const output: string[] = [];
    const result = await runOnboarding({
      isTTY: false,
      home,
      env: {},
      readLine,
      write: (s) => output.push(s),
    });
    expect(result.outcome).toBe("exit");
    expect(readLine).not.toHaveBeenCalled();
    expect(output.join("")).toContain("Non-interactive setup");
  });
});
