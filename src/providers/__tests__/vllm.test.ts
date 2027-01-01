/**
 * vLLM provider adapter: base-URL normalisation (root or /v1), env override,
 * model-prefix stripping and the OpenAI-compatible streaming call.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const compat = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("../openai-compat.js", () => ({ streamChatCompletions: compat.stream }));

import { normalizeVllmBaseUrl, VllmProvider } from "../vllm.js";
import type { StreamRequest } from "../../kernel/types.js";

function request(model: string): StreamRequest {
  return { model, messages: [{ role: "user", content: "hello" }] };
}

describe("VllmProvider", () => {
  beforeEach(() => {
    compat.stream.mockReset();
    compat.stream.mockReturnValue([]);
    delete process.env.VLLM_BASE_URL;
    delete process.env.VLLM_URL;
    delete process.env.VLLM_API_KEY;
  });

  it("normalises a root URL and a /v1 URL to one API base", () => {
    expect(normalizeVllmBaseUrl("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000/v1");
    expect(normalizeVllmBaseUrl("http://127.0.0.1:8000/")).toBe("http://127.0.0.1:8000/v1");
    expect(normalizeVllmBaseUrl("http://127.0.0.1:8000/v1")).toBe("http://127.0.0.1:8000/v1");
    expect(normalizeVllmBaseUrl("http://127.0.0.1:8000/v1///")).toBe("http://127.0.0.1:8000/v1");
    expect(normalizeVllmBaseUrl(undefined)).toBe("http://127.0.0.1:8000/v1");
  });

  it("builds a streaming request with the default local endpoint", () => {
    const provider = new VllmProvider({});
    expect(provider.id).toBe("vllm");
    expect(provider.supportsTools("Qwen/Qwen3-8B")).toBe(true);
    expect(provider.supportsThinking("Qwen/Qwen3-8B")).toBe(false);
    provider.stream(request("vllm/Qwen/Qwen3-8B"));
    expect(compat.stream).toHaveBeenCalledTimes(1);
    expect(compat.stream).toHaveBeenCalledWith(expect.objectContaining({
      providerName: "vllm",
      endpoint: "http://127.0.0.1:8000/v1/chat/completions",
      apiKey: "local",
      model: "Qwen/Qwen3-8B",
      timeoutMs: 120_000,
    }));
  });

  it("honours VLLM_BASE_URL, config overrides and VLLM_API_KEY", () => {
    process.env.VLLM_BASE_URL = "http://127.0.0.1:9000/";
    process.env.VLLM_API_KEY = "secret-key";
    const fromEnv = new VllmProvider({});
    fromEnv.stream(request("vllm/model-a"));
    expect(compat.stream).toHaveBeenLastCalledWith(expect.objectContaining({
      endpoint: "http://127.0.0.1:9000/v1/chat/completions",
      apiKey: "secret-key",
      model: "model-a",
    }));

    compat.stream.mockClear();
    const fromConfig = new VllmProvider({
      baseUrl: "http://127.0.0.1:9100/v1",
      apiKey: "cfg-key",
      timeoutMs: 1_234,
    });
    fromConfig.stream(request("model-b"));
    expect(compat.stream).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: "http://127.0.0.1:9100/v1/chat/completions",
      apiKey: "cfg-key",
      model: "model-b",
      timeoutMs: 1_234,
    }));
  });
});
