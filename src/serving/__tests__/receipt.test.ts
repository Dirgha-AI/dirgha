/**
 * Serving benchmark receipts: a signed dirgha.receipt/v1 of kind
 * serve.benchmark binds the measured numbers to the pinned config; tampering
 * with numbers, pins or the config digest fails verification.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  signReceipt,
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyReceipt,
  type CanonicalReceipt,
} from "../../receipts/index.js";
import {
  SERVING_BENCHMARK_KIND,
  buildServingBenchmarkPayload,
  servingBenchmarkPayloadErrors,
  signServingBenchmarkReceipt,
  summarizeServingBenchmark,
  verifyServingBenchmarkReceipt,
  validateServingConfig,
  type ServingBenchmarkPayload,
  type ServingBenchmarkMetrics,
} from "../index.js";

const privateKey = toPrivateKeyObject(Buffer.alloc(32, 0x44));
const publicKey = toPublicKeyObject(privateKey);
const KEY_ID = "serve-bench-test";

function config() {
  const result = validateServingConfig({
    schema: "dirgha.serve.config/v1",
    model: { id: "Qwen/Qwen3-8B", revision: "a1b2c3d" },
    quantisation: "bf16",
    hardware: { gpu: { model: "L4", count: 1, vram_mib: 24576, driver: "550.54.14", cuda: "12.4" } },
    batching: { concurrency: 8, max_num_seqs: 16 },
    kv_cache: {
      gpu_memory_utilization: 0.9,
      max_model_len: 8192,
      block_size: 16,
      kv_cache_dtype: "auto",
      enable_prefix_caching: false,
    },
    workload: { prompt: "hello", max_output_tokens: 16, requests: 4 },
    cost: { usd_per_hour: 1.2, basis: "InstaBox GPU-hour, grant credits" },
  });
  if (!result.valid || !result.config) throw new Error("fixture invalid");
  return result.config;
}

function metrics(cfg: ReturnType<typeof config>): ServingBenchmarkMetrics {
  return {
    requests_total: 4,
    requests_ok: 4,
    requests_failed: 0,
    wall_ms: 2000,
    wall_seconds: 2,
    throughput: {
      output_tokens_per_second: 400,
      total_tokens_per_second: 520,
      requests_per_second: 2,
      per_request_output_tokens_per_second_mean: 90,
    },
    latency_ms: { mean: 950, p50: 900, p95: 1200, p99: 1250, min: 800, max: 1300 },
    ttft_ms: { mean: 90, p50: 85, p95: 120, p99: 130, min: 70, max: 140 },
    tokens: { prompt_total: 240, completion_total: 800, prompt_mean: 60, completion_mean: 200 },
    tokens_source: "usage",
    finish_reasons: { length: 4 },
    cost: {
      usd_per_hour: cfg.cost.usd_per_hour,
      basis: cfg.cost.basis,
      wall_hours: 2000 / 3_600_000,
      usd: 0.000667,
      usd_per_million_output_tokens: 0.8333,
      usd_per_million_total_tokens: 0.6411,
    },
    errors: [],
  };
}

function payload(): ServingBenchmarkPayload {
  const cfg = config();
  return buildServingBenchmarkPayload({
    config: cfg,
    endpoint: "http://127.0.0.1:8000/v1",
    probe: { endpoint: "http://127.0.0.1:8000/v1", reachable: true, models: [{ id: "Qwen/Qwen3-8B", max_model_len: 8192 }], metrics: {} },
    metrics: metrics(cfg),
    startedAt: "2026-12-31T04:00:00.000Z",
    endedAt: "2026-12-31T04:00:02.000Z",
  });
}

describe("serve.benchmark receipts", () => {
  it("signs and verifies offline, and carries the pins in the payload", () => {
    const receipt = signServingBenchmarkReceipt(payload(), { privateKey, keyId: KEY_ID });
    expect(receipt.kind).toBe(SERVING_BENCHMARK_KIND);
    expect(receipt.schema).toBe("dirgha.receipt/v1");
    const verified = verifyServingBenchmarkReceipt(receipt, { publicKey });
    expect(verified).toMatchObject({ ok: true, kind: SERVING_BENCHMARK_KIND, format: "canonical" });
    const summary = summarizeServingBenchmark(verified.payload);
    expect(summary).toMatchObject({
      model: "Qwen/Qwen3-8B",
      quantisation: "bf16",
      concurrency: 8,
      max_num_seqs: 16,
      output_tokens_per_second: 400,
      usd_per_million_output_tokens: 0.8333,
    });
    // The JSON round-trip stays verifiable.
    const roundTripped = JSON.parse(JSON.stringify(receipt)) as CanonicalReceipt;
    expect(verifyServingBenchmarkReceipt(roundTripped, { publicKey }).ok).toBe(true);
  });

  it("fails when a measured number is altered", () => {
    const receipt = signServingBenchmarkReceipt(payload(), { privateKey, keyId: KEY_ID });
    const tampered = JSON.parse(JSON.stringify(receipt)) as CanonicalReceipt;
    const payloadRecord = tampered.payload as Record<string, unknown>;
    const metricsRecord = payloadRecord.metrics as Record<string, unknown>;
    (metricsRecord.throughput as Record<string, unknown>).output_tokens_per_second = 9999;
    const verified = verifyServingBenchmarkReceipt(tampered, { publicKey });
    expect(verified.ok).toBe(false);
    expect(verified.state).toBe("failed");
  });

  it("fails pin re-labelling even when re-signed with a valid key", () => {
    const p = JSON.parse(JSON.stringify(payload())) as ServingBenchmarkPayload;
    p.hardware.gpu.model = "H100";
    const reSigned = signReceipt(p as unknown as Record<string, unknown>, privateKey, {
      keyId: KEY_ID,
      kind: SERVING_BENCHMARK_KIND,
      nonce: "00112233445566778899aabbccddeeff",
    });
    const verified = verifyServingBenchmarkReceipt(reSigned, { publicKey });
    expect(verified.ok).toBe(false);
    expect(verified.payload_errors).toContain("hardware_pin_mismatch");
    expect(verifyReceipt(reSigned, { publicKey }).ok).toBe(true); // signature alone is not enough
  });

  it("fails when kv-cache config or cost rate is altered", () => {
    const p = JSON.parse(JSON.stringify(payload())) as ServingBenchmarkPayload;
    p.config.kv_cache.gpu_memory_utilization = 0.5;
    const reSigned = signServingBenchmarkReceipt(p, { privateKey, keyId: KEY_ID });
    const verified = verifyServingBenchmarkReceipt(reSigned, { publicKey });
    expect(verified.ok).toBe(false);
    expect(verified.payload_errors).toContain("kv_cache_pin_mismatch");
    expect(verified.payload_errors?.some((e) => e.startsWith("config_digest_mismatch"))).toBe(true);

    const q = JSON.parse(JSON.stringify(payload())) as ServingBenchmarkPayload;
    q.cost.usd_per_hour = 0;
    const costReSigned = signServingBenchmarkReceipt(q, { privateKey, keyId: KEY_ID });
    const costVerified = verifyServingBenchmarkReceipt(costReSigned, { publicKey });
    expect(costVerified.payload_errors).toContain("cost_pin_mismatch");

    const r = JSON.parse(JSON.stringify(payload())) as ServingBenchmarkPayload;
    r.metrics.cost.usd_per_hour = 999;
    expect(servingBenchmarkPayloadErrors(r)).toContain("cost_rate_mismatch");
  });

  it("rejects a receipt of another kind", () => {
    const other = signReceipt(
      {
        schema: "dirgha.inference/v1",
        request_id: "req-1",
        output_digest: `sha256:${"a".repeat(64)}`,
        determinism_hash: `sha256:${"b".repeat(64)}`,
        finish_reason: "stop",
        output_tokens: 3,
      },
      privateKey,
      {
        keyId: KEY_ID,
        kind: "inference.generation",
        nonce: "00112233445566778899aabbccddeeff",
      },
    );
    const verified = verifyServingBenchmarkReceipt(other, { publicKey });
    expect(verified.ok).toBe(false);
    expect(verified.reason).toBe("kind_mismatch");
  });
});
