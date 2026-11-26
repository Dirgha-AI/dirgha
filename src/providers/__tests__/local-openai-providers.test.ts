import { beforeEach, describe, expect, it, vi } from "vitest";

const compat = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("../openai-compat.js", () => ({ streamChatCompletions: compat.stream }));

import { FireworksProvider } from "../fireworks.js";
import { LlamaCppProvider } from "../llamacpp.js";
import { OllamaProvider } from "../ollama.js";
import { ProviderError } from "../iface.js";
import type { StreamRequest } from "../../kernel/types.js";

function request(model: string): StreamRequest {
  return { model, messages: [{ role: "user", content: "hello" }] };
}

describe("local and OpenAI-compatible provider adapters", () => {
  beforeEach(() => {
    compat.stream.mockReset();
    compat.stream.mockReturnValue([]);
    delete process.env.LLAMACPP_URL;
    delete process.env.FIREWORKS_API_KEY;
  });

  it("builds an Ollama streaming request with defaults", () => {
    const provider = new OllamaProvider({});
    expect(provider.id).toBe("ollama");
    expect(provider.supportsTools("llama3")).toBe(true);
    expect(provider.supportsThinking("llama3")).toBe(false);
    provider.stream(request("ollama/llama3"));
    expect(compat.stream).toHaveBeenCalledTimes(1);
    expect(compat.stream).toHaveBeenCalledWith(expect.objectContaining({
      providerName: "ollama",
      endpoint: "http://localhost:11434/v1/chat/completions",
      apiKey: "local",
      model: "llama3",
      timeoutMs: 120_000,
    }));
  });

  it("honours Ollama base URL and timeout overrides", () => {
    const provider = new OllamaProvider({ baseUrl: "http://127.0.0.1:9999/v1///", timeoutMs: 1_234 });
    provider.stream(request("model-a"));
    expect(compat.stream).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: "http://127.0.0.1:9999/v1/chat/completions",
      model: "model-a",
      timeoutMs: 1_234,
    }));
  });

  it("uses the llama.cpp environment URL unless config overrides it", () => {
    process.env.LLAMACPP_URL = "http://127.0.0.1:7777/v1/";
    const fromEnv = new LlamaCppProvider({});
    expect(fromEnv.id).toBe("llamacpp");
    expect(fromEnv.supportsTools("qwen")).toBe(true);
    expect(fromEnv.supportsThinking("qwen")).toBe(false);
    fromEnv.stream(request("llamacpp/qwen"));
    expect(compat.stream).toHaveBeenCalledWith(expect.objectContaining({
      providerName: "llamacpp",
      endpoint: "http://127.0.0.1:7777/v1/chat/completions",
      apiKey: "local",
      model: "qwen",
      timeoutMs: 120_000,
    }));

    compat.stream.mockClear();
    const fromConfig = new LlamaCppProvider({ baseUrl: "http://127.0.0.1:8888/v1", timeoutMs: 2_000 });
    fromConfig.stream(request("qwen"));
    expect(compat.stream).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: "http://127.0.0.1:8888/v1/chat/completions",
      timeoutMs: 2_000,
    }));
  });

  it("requires a Fireworks API key and strips the model prefix", () => {
    expect(() => new FireworksProvider({})).toThrow(ProviderError);
    process.env.FIREWORKS_API_KEY = "env-key";
    const fromEnv = new FireworksProvider({});
    expect(fromEnv.id).toBe("fireworks");
    expect(fromEnv.supportsTools("accounts/fireworks/models/llama")).toBe(true);
    expect(fromEnv.supportsThinking("accounts/fireworks/models/llama")).toBe(false);
    fromEnv.stream(request("fireworks/accounts/fireworks/models/llama"));
    expect(compat.stream).toHaveBeenCalledWith(expect.objectContaining({
      providerName: "fireworks",
      endpoint: "https://api.fireworks.ai/inference/v1/chat/completions",
      apiKey: "env-key",
      model: "accounts/fireworks/models/llama",
      timeoutMs: 60_000,
    }));

    compat.stream.mockClear();
    const configured = new FireworksProvider({ apiKey: "cfg-key", baseUrl: "https://fw.example/v1///", timeoutMs: 3_000 });
    configured.stream(request("model-b"));
    expect(compat.stream).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: "https://fw.example/v1/chat/completions",
      apiKey: "cfg-key",
      timeoutMs: 3_000,
    }));
  });
});
