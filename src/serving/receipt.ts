/**
 * Serving benchmark receipts — bind a measured throughput/cost result to the
 * exact config it was measured under, in a signed `dirgha.receipt/v1`
 * artifact of kind `serve.benchmark`.
 *
 * The payload embeds the normalized `ServingBenchConfig` and its digest, and
 * mirrors the pins (hardware, quantisation, batching, KV-cache, cost) at the
 * top level. Verification re-hashes the embedded config and re-checks every
 * mirrored pin, so numbers cannot be re-labelled with a different hardware,
 * quantisation, batch/concurrency or KV-cache setting without breaking the
 * signature or the digest check.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  signReceipt,
  verifyReceipt,
  type CanonicalReceipt,
  type CryptoKeyInput,
  type ReceiptVerification,
  type ReceiptVerifyOptions,
} from "../receipts/index.js";
import {
  servingConfigDigest,
  servingConfigDigestError,
  type ServingBenchConfig,
} from "./config.js";
import type { ServingBenchmarkMetrics, ServingProbeResult } from "./benchmark.js";

export const SERVING_BENCHMARK_SCHEMA = "dirgha.serve.benchmark/v1" as const;
export const SERVING_BENCHMARK_KIND = "serve.benchmark" as const;

export interface ServingBenchmarkPayload {
  schema: typeof SERVING_BENCHMARK_SCHEMA;
  benchmark_id: string;
  model: string;
  endpoint: string;
  config: ServingBenchConfig;
  config_digest: string;
  hardware: ServingBenchConfig["hardware"];
  quantisation: string;
  batching: ServingBenchConfig["batching"];
  kv_cache: ServingBenchConfig["kv_cache"];
  cost: ServingBenchConfig["cost"];
  probe: ServingProbeResult | null;
  metrics: ServingBenchmarkMetrics;
  started_at: string;
  ended_at: string;
}

export interface ServingBenchmarkPayloadInput {
  config: ServingBenchConfig;
  endpoint: string;
  probe: ServingProbeResult | null;
  metrics: ServingBenchmarkMetrics;
  startedAt: string;
  endedAt: string;
  benchmarkId?: string;
}

export function buildServingBenchmarkPayload(
  input: ServingBenchmarkPayloadInput,
): ServingBenchmarkPayload {
  const { config } = input;
  return {
    schema: SERVING_BENCHMARK_SCHEMA,
    benchmark_id: input.benchmarkId ?? config.benchmark_id ?? `serve-${config.model.id}`,
    model: config.model.id,
    endpoint: input.endpoint,
    config,
    config_digest: servingConfigDigest(config),
    hardware: config.hardware,
    quantisation: config.quantisation,
    batching: config.batching,
    kv_cache: config.kv_cache,
    cost: config.cost,
    probe: input.probe,
    metrics: input.metrics,
    started_at: input.startedAt,
    ended_at: input.endedAt,
  };
}

export interface SignServingBenchmarkOptions {
  privateKey: CryptoKeyInput;
  keyId: string;
  issuedAt?: string;
  nonce?: string;
}

export function signServingBenchmarkReceipt(
  payload: ServingBenchmarkPayload,
  options: SignServingBenchmarkOptions,
): CanonicalReceipt {
  return signReceipt(payload as unknown as Record<string, unknown>, options.privateKey, {
    keyId: options.keyId,
    kind: SERVING_BENCHMARK_KIND,
    ...(options.issuedAt !== undefined ? { issuedAt: options.issuedAt } : {}),
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
  });
}

export interface ServingBenchmarkVerification extends ReceiptVerification {
  payload_errors?: string[];
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalizeJcs(a) === canonicalizeJcs(b);
}

export function servingBenchmarkPayloadErrors(
  payload: unknown,
): string[] {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return ["payload_not_object"];
  }
  const record = payload as Record<string, unknown>;
  const errors: string[] = [];
  if (record.schema !== SERVING_BENCHMARK_SCHEMA) errors.push("schema_mismatch");
  const config = record.config;
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    errors.push("config_missing");
    return errors;
  }
  const digestError = servingConfigDigestError(config, record.config_digest);
  if (digestError !== null) errors.push(digestError);
  const cfg = config as ServingBenchConfig;
  if (!sameJson(record.hardware, cfg.hardware)) errors.push("hardware_pin_mismatch");
  if (record.quantisation !== cfg.quantisation) errors.push("quantisation_pin_mismatch");
  if (!sameJson(record.batching, cfg.batching)) errors.push("batching_pin_mismatch");
  if (!sameJson(record.kv_cache, cfg.kv_cache)) errors.push("kv_cache_pin_mismatch");
  if (!sameJson(record.cost, cfg.cost)) errors.push("cost_pin_mismatch");
  if (record.model !== cfg.model.id) errors.push("model_pin_mismatch");
  const metrics = record.metrics;
  if (typeof metrics !== "object" || metrics === null || Array.isArray(metrics)) {
    errors.push("metrics_missing");
  } else {
    const cost = (metrics as Record<string, unknown>).cost;
    if (typeof cost !== "object" || cost === null || Array.isArray(cost)) {
      errors.push("metrics_cost_missing");
    } else {
      const costUsd = (cost as Record<string, unknown>).usd_per_hour;
      if (costUsd !== cfg.cost.usd_per_hour) errors.push("cost_rate_mismatch");
    }
  }
  if (typeof record.started_at !== "string" || record.started_at.length === 0) {
    errors.push("started_at_missing");
  }
  if (typeof record.ended_at !== "string" || record.ended_at.length === 0) {
    errors.push("ended_at_missing");
  }
  return errors;
}

export function verifyServingBenchmarkReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): ServingBenchmarkVerification {
  const verification = verifyReceipt(receipt, options);
  if (!verification.ok) return verification;
  if (verification.kind !== SERVING_BENCHMARK_KIND) {
    return {
      ...verification,
      ok: false,
      state: "failed",
      reason: "kind_mismatch",
    };
  }
  const errors = servingBenchmarkPayloadErrors(verification.payload);
  if (errors.length > 0) {
    return {
      ...verification,
      ok: false,
      state: "failed",
      reason: errors[0]!,
      payload_errors: errors,
    };
  }
  return verification;
}

export interface ServingBenchmarkSummary {
  benchmark_id: string;
  model: string;
  quantisation: string;
  concurrency: number;
  max_num_seqs: number;
  kv_cache: ServingBenchConfig["kv_cache"];
  hardware: ServingBenchConfig["hardware"];
  output_tokens_per_second: number;
  total_tokens_per_second: number;
  requests_per_second: number;
  ttft_p50_ms: number | null;
  latency_p95_ms: number | null;
  usd_per_million_output_tokens: number | null;
  requests_ok: number;
  requests_failed: number;
}

export function summarizeServingBenchmark(payload: unknown): ServingBenchmarkSummary | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Partial<ServingBenchmarkPayload>;
  if (!p.config || !p.metrics) return null;
  return {
    benchmark_id: p.benchmark_id ?? "",
    model: p.model ?? "",
    quantisation: p.quantisation ?? "",
    concurrency: p.batching?.concurrency ?? 0,
    max_num_seqs: p.batching?.max_num_seqs ?? 0,
    kv_cache: p.kv_cache!,
    hardware: p.hardware!,
    output_tokens_per_second: p.metrics.throughput.output_tokens_per_second,
    total_tokens_per_second: p.metrics.throughput.total_tokens_per_second,
    requests_per_second: p.metrics.throughput.requests_per_second,
    ttft_p50_ms: p.metrics.ttft_ms?.p50 ?? null,
    latency_p95_ms: p.metrics.latency_ms?.p95 ?? null,
    usd_per_million_output_tokens: p.metrics.cost.usd_per_million_output_tokens,
    requests_ok: p.metrics.requests_ok,
    requests_failed: p.metrics.requests_failed,
  };
}
