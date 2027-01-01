/**
 * Serving benchmark harness: config pinning and digest, server probe,
 * closed-loop concurrency, throughput/latency/cost aggregation and the
 * failure path.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  probeVllmServer,
  runServingBenchmark,
  servingConfigDigest,
  validateServingConfig,
  type ServingBenchConfig,
} from "../index.js";
import { runServingCompletion } from "../client.js";

function rawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "dirgha.serve.config/v1",
    model: { id: "Qwen/Qwen3-8B" },
    quantisation: "bf16",
    hardware: { gpu: { model: "L4", count: 1, vram_mib: 24576, driver: "550.54.14", cuda: "12.4" } },
    batching: { concurrency: 2, max_num_seqs: 16 },
    kv_cache: {
      gpu_memory_utilization: 0.9,
      max_model_len: 8192,
      block_size: 16,
      kv_cache_dtype: "auto",
      enable_prefix_caching: false,
    },
    workload: {
      prompt: "Write one sentence about deterministic systems.",
      max_output_tokens: 16,
      requests: 4,
    },
    cost: { usd_per_hour: 1.2, basis: "InstaBox GPU-hour, grant credits" },
    ...overrides,
  };
}

function validConfig(overrides: Record<string, unknown> = {}): ServingBenchConfig {
  const result = validateServingConfig(rawConfig(overrides));
  if (!result.valid || !result.config) throw new Error(`invalid fixture: ${result.errors.join(", ")}`);
  return result.config;
}

function sseBody(options: { content?: string[]; includeUsage?: boolean } = {}): string {
  const content = options.content ?? ["hel", "lo", " world"];
  const lines: string[] = [];
  lines.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}`);
  for (const piece of content) {
    lines.push(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}`,
    );
  }
  lines.push(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "length" }],
      ...(options.includeUsage === false ? {} : { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
    })}`,
  );
  lines.push("data: [DONE]");
  return `${lines.join("\n\n")}\n\n`;
}

function sseResponse(body: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function tickingClock(step = 1): () => number {
  let value = 0;
  return () => {
    value += step;
    return value;
  };
}

describe("validateServingConfig", () => {
  it("normalises defaults into the pinned config and computes a stable digest", () => {
    const result = validateServingConfig(rawConfig());
    expect(result.valid).toBe(true);
    const config = result.config!;
    expect(config.batching.max_num_batched_tokens).toBe(2048);
    expect(config.workload).toMatchObject({ warmup_requests: 0, temperature: 0, seed: 42 });
    expect(config.kv_cache).toMatchObject({ block_size: 16, kv_cache_dtype: "auto", enable_prefix_caching: false, swap_space_gib: 0 });

    const reordered = validateServingConfig(
      JSON.parse(JSON.stringify({ ...rawConfig(), quantisation: "bf16" })) as unknown,
    );
    expect(servingConfigDigest(config)).toBe(servingConfigDigest(reordered.config!));

    const changedKv = validConfig({ kv_cache: { ...(rawConfig().kv_cache as object), gpu_memory_utilization: 0.8 } });
    expect(servingConfigDigest(changedKv)).not.toBe(servingConfigDigest(config));
  });

  it("rejects an unpinned or out-of-range config", () => {
    expect(validateServingConfig({}).valid).toBe(false);
    expect(validateServingConfig(rawConfig({ quantisation: "" })).valid).toBe(false);
    expect(validateServingConfig(rawConfig({ hardware: { gpu: { model: "L4", count: 1, vram_mib: 0 } } })).valid).toBe(false);
    expect(validateServingConfig(rawConfig({ kv_cache: { gpu_memory_utilization: 1.5, max_model_len: 8192 } })).valid).toBe(false);
    expect(validateServingConfig(rawConfig({ batching: { concurrency: 0, max_num_seqs: 8 } })).valid).toBe(false);
    expect(validateServingConfig(rawConfig({ workload: { prompt: "", max_output_tokens: 8, requests: 1 } })).valid).toBe(false);
    expect(validateServingConfig(rawConfig({ cost: { usd_per_hour: -1, basis: "x" } })).valid).toBe(false);
  });
});

describe("runServingMetadata / probe", () => {
  it("probes served models and vllm metrics", async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "Qwen/Qwen3-8B", max_model_len: 8192 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/metrics")) {
        return new Response("vllm:gpu_cache_usage_perc 0.12\nvllm:num_requests_running 1\nother 2\n", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const probe = await probeVllmServer("http://127.0.0.1:8000", { fetchImpl: fakeFetch });
    expect(probe).toMatchObject({
      endpoint: "http://127.0.0.1:8000/v1",
      reachable: true,
      models: [{ id: "Qwen/Qwen3-8B", max_model_len: 8192 }],
    });
    expect(probe.metrics["vllm:gpu_cache_usage_perc"]).toBe(0.12);
    expect(probe.metrics).not.toHaveProperty("other");
    expect(calls).toContain("http://127.0.0.1:8000/v1/models");
  });

  it("reports an unreachable server instead of throwing", async () => {
    const fakeFetch: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8000");
    };
    const probe = await probeVllmServer("http://127.0.0.1:8000", { fetchImpl: fakeFetch });
    expect(probe.reachable).toBe(false);
    expect(probe.error).toContain("ECONNREFUSED");
  });
});

describe("runServingCompletion", () => {
  it("parses SSE content, usage and timing, and falls back to delta count without usage", async () => {
    const fakeFetch: typeof fetch = async () => sseResponse(sseBody());
    const sample = await runServingCompletion(
      { baseUrl: "http://127.0.0.1:8000/v1", fetchImpl: fakeFetch, now: tickingClock(5) },
      { model: "Qwen/Qwen3-8B", prompt: "hi", maxOutputTokens: 8, temperature: 0, seed: 42 },
    );
    expect(sample.ok).toBe(true);
    expect(sample.prompt_tokens).toBe(10);
    expect(sample.completion_tokens).toBe(5);
    expect(sample.tokens_source).toBe("usage");
    expect(sample.finish_reason).toBe("length");
    expect(sample.ttft_ms).not.toBeNull();
    expect(sample.total_ms).toBeGreaterThanOrEqual(sample.ttft_ms!);

    const noUsage = await runServingCompletion(
      { baseUrl: "http://127.0.0.1:8000/v1", fetchImpl: async () => sseResponse(sseBody({ includeUsage: false })) },
      { model: "Qwen/Qwen3-8B", prompt: "hi", maxOutputTokens: 8, temperature: 0, seed: 42 },
    );
    expect(noUsage.tokens_source).toBe("delta_count");
    expect(noUsage.completion_tokens).toBe(3);
  });
});

describe("runServingBenchmark", () => {
  it("runs a closed-loop concurrent workload and aggregates throughput, latency and cost", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let chatCalls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/chat/completions")) {
        chatCalls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        return sseResponse(sseBody());
      }
      return new Response("{}", { status: 404 });
    };
    const result = await runServingBenchmark({
      config: validConfig({
        batching: { concurrency: 2, max_num_seqs: 16 },
        workload: { ...(rawConfig().workload as object), warmup_requests: 1, requests: 4 },
        cost: { usd_per_hour: 2.4, basis: "test GPU-hour" },
      }),
      baseUrl: "http://127.0.0.1:8000",
      fetchImpl: fakeFetch,
      now: tickingClock(3),
    });
    expect(chatCalls).toBe(5); // 1 warmup + 4 timed
    expect(maxInFlight).toBeLessThanOrEqual(2);
    const m = result.metrics;
    expect(m.requests_total).toBe(4);
    expect(m.requests_ok).toBe(4);
    expect(m.requests_failed).toBe(0);
    expect(m.tokens.prompt_total).toBe(40);
    expect(m.tokens.completion_total).toBe(20);
    expect(m.tokens_source).toBe("usage");
    expect(m.finish_reasons).toEqual({ length: 4 });
    expect(m.latency_ms).not.toBeNull();
    expect(m.ttft_ms).not.toBeNull();
    expect(m.throughput.output_tokens_per_second).toBeCloseTo(20 / m.wall_seconds, 2);
    expect(m.throughput.requests_per_second).toBeCloseTo(4 / m.wall_seconds, 2);
    expect(m.cost.usd).toBeCloseTo((m.wall_ms / 3_600_000) * 2.4, 5);
    expect(m.cost.usd_per_million_output_tokens).toBeCloseTo(m.cost.usd / (20 / 1_000_000), 2);
    expect(result.samples).toHaveLength(4);
  });

  it("records failed requests without poisoning the aggregate", async () => {
    let call = 0;
    const fakeFetch: typeof fetch = async () => {
      call += 1;
      if (call === 1) {
        return new Response("model overloaded", { status: 503 });
      }
      return sseResponse(sseBody());
    };
    const result = await runServingBenchmark({
      config: validConfig({
        batching: { concurrency: 1, max_num_seqs: 1 },
        workload: { ...(rawConfig().workload as object), requests: 2 },
      }),
      fetchImpl: fakeFetch,
      now: tickingClock(1),
    });
    expect(result.metrics.requests_failed).toBe(1);
    expect(result.metrics.requests_ok).toBe(1);
    expect(result.metrics.errors[0]).toContain("HTTP 503");
  });
});
