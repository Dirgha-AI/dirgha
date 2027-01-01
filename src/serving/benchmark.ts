/**
 * Serving benchmark harness — measures throughput, latency and cost against a
 * vLLM (or any OpenAI-compatible) server under a pinned `ServingBenchConfig`.
 *
 * Closed-loop concurrency: exactly `batching.concurrency` requests are
 * in flight at a time, `workload.requests` requests run in total, after
 * `workload.warmup_requests` unmeasured warm-up calls. Throughput is measured
 * over the wall time of the timed block, so it reflects what a
 * fixed-concurrency client actually receives.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { normalizeVllmBaseUrl } from "../providers/vllm.js";
import type { ServingBenchConfig } from "./config.js";
import {
  runServingCompletion,
  type ServingClientOptions,
  type ServingCompletionSample,
} from "./client.js";

export interface ServingModelInfo {
  id: string;
  max_model_len?: number;
}

export interface ServingProbeResult {
  endpoint: string;
  reachable: boolean;
  models: ServingModelInfo[];
  /** Selected `vllm:*` Prometheus gauges/counters when /metrics answers. */
  metrics: Record<string, number>;
  error?: string;
}

export interface LatencyStats {
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
}

export interface ServingBenchmarkMetrics {
  requests_total: number;
  requests_ok: number;
  requests_failed: number;
  wall_ms: number;
  wall_seconds: number;
  throughput: {
    output_tokens_per_second: number;
    total_tokens_per_second: number;
    requests_per_second: number;
    per_request_output_tokens_per_second_mean: number;
  };
  latency_ms: LatencyStats | null;
  ttft_ms: LatencyStats | null;
  tokens: {
    prompt_total: number;
    completion_total: number;
    prompt_mean: number;
    completion_mean: number;
  };
  tokens_source: "usage" | "delta_count" | "mixed";
  finish_reasons: Record<string, number>;
  cost: {
    usd_per_hour: number;
    basis: string;
    wall_hours: number;
    usd: number;
    usd_per_million_output_tokens: number | null;
    usd_per_million_total_tokens: number | null;
  };
  errors: string[];
}

export interface ServingBenchmarkResult {
  metrics: ServingBenchmarkMetrics;
  samples: ServingCompletionSample[];
}

export interface ServingBenchmarkOptions {
  config: ServingBenchConfig;
  /** Overrides config.server.base_url. */
  baseUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function stats(values: number[], digits = 3): LatencyStats | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[rank]!;
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    mean: roundTo(sum / sorted.length, digits),
    p50: roundTo(pick(0.5), digits),
    p95: roundTo(pick(0.95), digits),
    p99: roundTo(pick(0.99), digits),
    min: roundTo(sorted[0]!, digits),
    max: roundTo(sorted[sorted.length - 1]!, digits),
  };
}

export function resolveServingBaseUrl(
  config: ServingBenchConfig,
  override?: string,
): string {
  const raw = override ?? config.server?.base_url ?? process.env.VLLM_BASE_URL ?? process.env.VLLM_URL;
  return normalizeVllmBaseUrl(raw);
}

export function summarizeSamples(
  samples: ServingCompletionSample[],
  wallMs: number,
  config: ServingBenchConfig,
): ServingBenchmarkMetrics {
  const ok = samples.filter((s) => s.ok);
  const failed = samples.filter((s) => !s.ok);
  const wallSeconds = Math.max(wallMs / 1000, 1e-9);

  const promptTotal = ok.reduce((acc, s) => acc + s.prompt_tokens, 0);
  const completionTotal = ok.reduce((acc, s) => acc + s.completion_tokens, 0);
  const totalTokens = promptTotal + completionTotal;

  const latencyValues = ok.map((s) => s.total_ms);
  const ttftValues = ok
    .map((s) => s.ttft_ms)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const perRequestTps = ok
    .filter((s) => s.total_ms > 0)
    .map((s) => (s.completion_tokens / s.total_ms) * 1000);

  const sources = new Set(ok.map((s) => s.tokens_source));
  const tokensSource: ServingBenchmarkMetrics["tokens_source"] =
    sources.size === 0
      ? "usage"
      : sources.size > 1
        ? "mixed"
        : sources.has("usage")
          ? "usage"
          : "delta_count";

  const finishReasons: Record<string, number> = {};
  for (const s of ok) {
    const key = s.finish_reason ?? "none";
    finishReasons[key] = (finishReasons[key] ?? 0) + 1;
  }

  const wallHours = wallMs / 3_600_000;
  const usd = wallHours * config.cost.usd_per_hour;
  const usdPerMillionOutput =
    completionTotal > 0 ? usd / (completionTotal / 1_000_000) : null;
  const usdPerMillionTotal =
    totalTokens > 0 ? usd / (totalTokens / 1_000_000) : null;

  return {
    requests_total: samples.length,
    requests_ok: ok.length,
    requests_failed: failed.length,
    wall_ms: roundTo(wallMs, 3),
    wall_seconds: roundTo(wallMs / 1000, 6),
    throughput: {
      output_tokens_per_second: roundTo(completionTotal / wallSeconds, 3),
      total_tokens_per_second: roundTo(totalTokens / wallSeconds, 3),
      requests_per_second: roundTo(ok.length / wallSeconds, 3),
      per_request_output_tokens_per_second_mean: roundTo(
        perRequestTps.length > 0 ? perRequestTps.reduce((a, b) => a + b, 0) / perRequestTps.length : 0,
        3,
      ),
    },
    latency_ms: stats(latencyValues),
    ttft_ms: stats(ttftValues),
    tokens: {
      prompt_total: promptTotal,
      completion_total: completionTotal,
      prompt_mean: ok.length > 0 ? roundTo(promptTotal / ok.length, 3) : 0,
      completion_mean: ok.length > 0 ? roundTo(completionTotal / ok.length, 3) : 0,
    },
    tokens_source: tokensSource,
    finish_reasons: finishReasons,
    cost: {
      usd_per_hour: config.cost.usd_per_hour,
      basis: config.cost.basis,
      wall_hours: roundTo(wallHours, 9),
      usd: roundTo(usd, 6),
      usd_per_million_output_tokens: usdPerMillionOutput === null ? null : roundTo(usdPerMillionOutput, 6),
      usd_per_million_total_tokens: usdPerMillionTotal === null ? null : roundTo(usdPerMillionTotal, 6),
    },
    errors: failed.slice(0, 5).map((s) => s.error ?? "unknown error"),
  };
}

export async function runServingBenchmark(
  opts: ServingBenchmarkOptions,
): Promise<ServingBenchmarkResult> {
  const { config } = opts;
  const baseUrl = resolveServingBaseUrl(config, opts.baseUrl);
  const clientOpts: ServingClientOptions = {
    baseUrl,
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  };
  const now = opts.now ?? (() => performance.now());
  const request = {
    model: config.model.id,
    prompt: config.workload.prompt,
    maxOutputTokens: config.workload.max_output_tokens,
    temperature: config.workload.temperature,
    seed: config.workload.seed,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };

  for (let i = 0; i < config.workload.warmup_requests; i += 1) {
    await runServingCompletion(clientOpts, request);
  }

  const samples: ServingCompletionSample[] = new Array(config.workload.requests);
  const concurrency = Math.min(config.batching.concurrency, config.workload.requests);
  let nextIndex = 0;
  const workers: Promise<void>[] = [];
  const wallStart = now();
  for (let w = 0; w < concurrency; w += 1) {
    workers.push(
      (async () => {
        for (;;) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= config.workload.requests) return;
          samples[index] = await runServingCompletion(clientOpts, request);
        }
      })(),
    );
  }
  await Promise.all(workers);
  const wallMs = Math.max(0, now() - wallStart);

  return {
    metrics: summarizeSamples(samples, wallMs, config),
    samples,
  };
}

export async function probeVllmServer(
  rawBaseUrl: string,
  options: { apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ServingProbeResult> {
  const baseUrl = normalizeVllmBaseUrl(rawBaseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  const signal = typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;

  let models: ServingModelInfo[] = [];
  try {
    const response = await fetchImpl(`${baseUrl}/models`, {
      headers,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      return {
        endpoint: baseUrl,
        reachable: false,
        models: [],
        metrics: {},
        error: `HTTP ${response.status} from ${baseUrl}/models`,
      };
    }
    const body = (await response.json()) as { data?: unknown };
    const data = Array.isArray(body.data) ? body.data : [];
    models = data
      .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
      .map((entry) => {
        const info: ServingModelInfo = { id: String(entry.id ?? "") };
        if (typeof entry.max_model_len === "number") info.max_model_len = entry.max_model_len;
        return info;
      })
      .filter((entry) => entry.id.length > 0);
  } catch (error) {
    return {
      endpoint: baseUrl,
      reachable: false,
      models: [],
      metrics: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const metrics: Record<string, number> = {};
  const root = baseUrl.replace(/\/v1$/, "");
  try {
    const metricsSignal = typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchImpl(`${root}/metrics`, {
      headers,
      ...(metricsSignal ? { signal: metricsSignal } : {}),
    });
    if (response.ok) {
      const text = await response.text();
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("vllm:")) continue;
        const match = /^(vllm:[A-Za-z0-9_:]+)(?:\{[^}]*\})?\s+([0-9.eE+-]+)$/.exec(line.trim());
        if (!match) continue;
        metrics[match[1]!] = Number(match[2]);
      }
    }
  } catch {
    // /metrics is optional (Prometheus not enabled); the probe stays useful.
  }

  return { endpoint: baseUrl, reachable: true, models, metrics };
}
