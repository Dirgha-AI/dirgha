/**
 * Serving benchmark config — the pinned hardware, quantisation, batching and
 * KV-cache contract a throughput run is measured under.
 *
 * Stage 2 DoD (Neon ruling 30 Dec 2026): pin exact hardware, quantisation,
 * batch/concurrency and KV-cache configs; numbers bound to signed
 * dirgha.receipt/v1 artifacts. `ServingBenchConfig` is that pin: every field
 * that changes a token/s or $/M-tokens number lives here, normalization fills
 * documented defaults so the digest covers them, and the same normalized
 * object is embedded in the signed receipt. Changing any pin changes
 * `servingConfigDigest(config)`, which the receipt verifier re-computes.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalSha256, isRecord } from "../receipts/canonical.js";

export const SERVING_CONFIG_SCHEMA = "dirgha.serve.config/v1" as const;

export interface ServingGpuPin {
  model: string;
  count: number;
  vram_mib: number;
  driver?: string;
  cuda?: string;
}

export interface ServingHostPin {
  cpu?: string;
  cpu_cores?: number;
  ram_mib?: number;
  hostname?: string;
}

export interface ServingHardwarePin {
  gpu: ServingGpuPin;
  host?: ServingHostPin;
}

export interface ServingBatchingPin {
  concurrency: number;
  max_num_seqs: number;
  max_num_batched_tokens: number;
}

export interface ServingKvCachePin {
  gpu_memory_utilization: number;
  max_model_len: number;
  block_size: number;
  kv_cache_dtype: string;
  enable_prefix_caching: boolean;
  swap_space_gib: number;
}

export interface ServingWorkloadPin {
  prompt: string;
  max_output_tokens: number;
  requests: number;
  warmup_requests: number;
  temperature: number;
  seed: number;
}

export interface ServingCostPin {
  usd_per_hour: number;
  basis: string;
}

export interface ServingBenchConfig {
  schema: typeof SERVING_CONFIG_SCHEMA;
  benchmark_id?: string;
  model: { id: string; revision?: string };
  quantisation: string;
  hardware: ServingHardwarePin;
  batching: ServingBatchingPin;
  kv_cache: ServingKvCachePin;
  workload: ServingWorkloadPin;
  cost: ServingCostPin;
  server?: { base_url?: string };
}

export interface ServingConfigValidation {
  valid: boolean;
  errors: string[];
  config?: ServingBenchConfig;
}

const VALID_BLOCK_SIZES = new Set([1, 8, 16, 32]);

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function validateServingConfig(raw: unknown): ServingConfigValidation {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, errors: ["config must be a JSON object"] };
  }
  if (raw.schema !== SERVING_CONFIG_SCHEMA) {
    errors.push(`schema must be "${SERVING_CONFIG_SCHEMA}"`);
  }

  const model = isRecord(raw.model) ? raw.model : undefined;
  if (!model || !nonEmptyString(model.id)) {
    errors.push("model.id must be a non-empty string (the served model name, e.g. Qwen/Qwen3-8B)");
  }

  if (!nonEmptyString(raw.quantisation)) {
    errors.push("quantisation must be a non-empty string (e.g. fp16, bf16, fp8, awq-int4)");
  }

  const hardware = isRecord(raw.hardware) ? raw.hardware : undefined;
  const gpu = hardware && isRecord(hardware.gpu) ? hardware.gpu : undefined;
  if (!gpu) {
    errors.push("hardware.gpu is required (model, count, vram_mib)");
  } else {
    if (!nonEmptyString(gpu.model)) errors.push("hardware.gpu.model must be a non-empty string");
    if (!isPositiveInt(gpu.count)) errors.push("hardware.gpu.count must be a positive integer");
    if (!isPositiveInt(gpu.vram_mib)) errors.push("hardware.gpu.vram_mib must be a positive integer");
    if (gpu.driver !== undefined && !nonEmptyString(gpu.driver)) {
      errors.push("hardware.gpu.driver must be a non-empty string when set");
    }
    if (gpu.cuda !== undefined && !nonEmptyString(gpu.cuda)) {
      errors.push("hardware.gpu.cuda must be a non-empty string when set");
    }
  }
  if (hardware && hardware.host !== undefined) {
    if (!isRecord(hardware.host)) {
      errors.push("hardware.host must be an object when set");
    } else {
      const host = hardware.host;
      if (host.cpu !== undefined && !nonEmptyString(host.cpu)) errors.push("hardware.host.cpu must be a non-empty string when set");
      if (host.hostname !== undefined && !nonEmptyString(host.hostname)) errors.push("hardware.host.hostname must be a non-empty string when set");
      if (host.cpu_cores !== undefined && !isPositiveInt(host.cpu_cores)) errors.push("hardware.host.cpu_cores must be a positive integer when set");
      if (host.ram_mib !== undefined && !isPositiveInt(host.ram_mib)) errors.push("hardware.host.ram_mib must be a positive integer when set");
    }
  }

  const batching = isRecord(raw.batching) ? raw.batching : undefined;
  if (!batching) {
    errors.push("batching is required (concurrency, max_num_seqs, max_num_batched_tokens)");
  } else {
    if (!isPositiveInt(batching.concurrency)) errors.push("batching.concurrency must be a positive integer");
    if (!isPositiveInt(batching.max_num_seqs)) errors.push("batching.max_num_seqs must be a positive integer");
    if (batching.max_num_batched_tokens !== undefined && !isPositiveInt(batching.max_num_batched_tokens)) {
      errors.push("batching.max_num_batched_tokens must be a positive integer when set");
    }
  }

  const kv = isRecord(raw.kv_cache) ? raw.kv_cache : undefined;
  if (!kv) {
    errors.push("kv_cache is required (gpu_memory_utilization, max_model_len, block_size, kv_cache_dtype)");
  } else {
    if (!isFiniteNumber(kv.gpu_memory_utilization) || kv.gpu_memory_utilization <= 0 || kv.gpu_memory_utilization > 1) {
      errors.push("kv_cache.gpu_memory_utilization must be a number in (0, 1]");
    }
    if (!isPositiveInt(kv.max_model_len)) errors.push("kv_cache.max_model_len must be a positive integer");
    if (kv.block_size !== undefined && !(typeof kv.block_size === "number" && VALID_BLOCK_SIZES.has(kv.block_size))) {
      errors.push("kv_cache.block_size must be one of 1, 8, 16, 32");
    }
    if (kv.kv_cache_dtype !== undefined && !nonEmptyString(kv.kv_cache_dtype)) {
      errors.push("kv_cache.kv_cache_dtype must be a non-empty string when set");
    }
    if (kv.enable_prefix_caching !== undefined && typeof kv.enable_prefix_caching !== "boolean") {
      errors.push("kv_cache.enable_prefix_caching must be a boolean when set");
    }
    if (kv.swap_space_gib !== undefined && (!isFiniteNumber(kv.swap_space_gib) || kv.swap_space_gib < 0)) {
      errors.push("kv_cache.swap_space_gib must be a non-negative number when set");
    }
  }

  const workload = isRecord(raw.workload) ? raw.workload : undefined;
  if (!workload) {
    errors.push("workload is required (prompt, max_output_tokens, requests)");
  } else {
    if (!nonEmptyString(workload.prompt)) errors.push("workload.prompt must be a non-empty string");
    if (!isPositiveInt(workload.max_output_tokens)) errors.push("workload.max_output_tokens must be a positive integer");
    if (!isPositiveInt(workload.requests)) errors.push("workload.requests must be a positive integer");
    if (workload.warmup_requests !== undefined && !isNonNegativeInt(workload.warmup_requests)) {
      errors.push("workload.warmup_requests must be a non-negative integer when set");
    }
    if (workload.temperature !== undefined && (!isFiniteNumber(workload.temperature) || workload.temperature < 0 || workload.temperature > 2)) {
      errors.push("workload.temperature must be a number in [0, 2] when set");
    }
    if (workload.seed !== undefined && !isNonNegativeInt(workload.seed)) {
      errors.push("workload.seed must be a non-negative integer when set");
    }
  }

  const cost = isRecord(raw.cost) ? raw.cost : undefined;
  if (!cost) {
    errors.push("cost is required (usd_per_hour, basis)");
  } else {
    if (!isFiniteNumber(cost.usd_per_hour) || cost.usd_per_hour < 0) {
      errors.push("cost.usd_per_hour must be a non-negative number");
    }
    if (!nonEmptyString(cost.basis)) errors.push("cost.basis must be a non-empty string (what the hourly rate is)");
  }

  if (raw.server !== undefined) {
    if (!isRecord(raw.server)) {
      errors.push("server must be an object when set");
    } else if (raw.server.base_url !== undefined && !nonEmptyString(raw.server.base_url)) {
      errors.push("server.base_url must be a non-empty string when set");
    }
  }

  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors: [], config: normalizeServingConfig(raw as Record<string, unknown>) };
}

/**
 * Fill documented defaults so the normalized object (and its digest) pins
 * every value even when the author omitted it. Assumes validation passed.
 */
export function normalizeServingConfig(raw: Record<string, unknown>): ServingBenchConfig {
  const r = raw;
  const model = r.model as Record<string, unknown>;
  const hardware = r.hardware as Record<string, unknown>;
  const gpu = hardware.gpu as Record<string, unknown>;
  const host = isRecord(hardware.host) ? hardware.host : undefined;
  const batching = r.batching as Record<string, unknown>;
  const kv = r.kv_cache as Record<string, unknown>;
  const workload = r.workload as Record<string, unknown>;
  const cost = r.cost as Record<string, unknown>;
  const server = isRecord(r.server) ? r.server : undefined;

  const benchmarkId = optionalString(r.benchmark_id);
  const revision = optionalString(model.revision);
  const driver = optionalString(gpu.driver);
  const cuda = optionalString(gpu.cuda);

  const hostPin: ServingHostPin = {};
  if (host) {
    const cpu = optionalString(host.cpu);
    if (cpu !== undefined) hostPin.cpu = cpu;
    if (isPositiveInt(host.cpu_cores)) hostPin.cpu_cores = host.cpu_cores;
    if (isPositiveInt(host.ram_mib)) hostPin.ram_mib = host.ram_mib;
    const hostname = optionalString(host.hostname);
    if (hostname !== undefined) hostPin.hostname = hostname;
  }

  const gpuPin: ServingGpuPin = {
    model: String(gpu.model).trim(),
    count: gpu.count as number,
    vram_mib: gpu.vram_mib as number,
    ...(driver !== undefined ? { driver } : {}),
    ...(cuda !== undefined ? { cuda } : {}),
  };

  const hardwarePin: ServingHardwarePin = {
    gpu: gpuPin,
    ...(Object.keys(hostPin).length > 0 ? { host: hostPin } : {}),
  };

  const concurrency = batching.concurrency as number;
  const batchingPin: ServingBatchingPin = {
    concurrency,
    max_num_seqs: batching.max_num_seqs as number,
    max_num_batched_tokens: isPositiveInt(batching.max_num_batched_tokens)
      ? batching.max_num_batched_tokens
      : Math.max(concurrency * 1024, 2048),
  };

  const kvPin: ServingKvCachePin = {
    gpu_memory_utilization: kv.gpu_memory_utilization as number,
    max_model_len: kv.max_model_len as number,
    block_size: typeof kv.block_size === "number" ? kv.block_size : 16,
    kv_cache_dtype: optionalString(kv.kv_cache_dtype) ?? "auto",
    enable_prefix_caching: typeof kv.enable_prefix_caching === "boolean" ? kv.enable_prefix_caching : false,
    swap_space_gib: isFiniteNumber(kv.swap_space_gib) ? kv.swap_space_gib : 0,
  };

  const workloadPin: ServingWorkloadPin = {
    prompt: workload.prompt as string,
    max_output_tokens: workload.max_output_tokens as number,
    requests: workload.requests as number,
    warmup_requests: isNonNegativeInt(workload.warmup_requests) ? workload.warmup_requests : 0,
    temperature: isFiniteNumber(workload.temperature) ? workload.temperature : 0,
    seed: isNonNegativeInt(workload.seed) ? workload.seed : 42,
  };

  const costPin: ServingCostPin = {
    usd_per_hour: cost.usd_per_hour as number,
    basis: String(cost.basis).trim(),
  };

  const baseUrl = server && optionalString(server.base_url);

  return {
    schema: SERVING_CONFIG_SCHEMA,
    ...(benchmarkId !== undefined ? { benchmark_id: benchmarkId } : {}),
    model: {
      id: String(model.id).trim(),
      ...(revision !== undefined ? { revision } : {}),
    },
    quantisation: String(r.quantisation).trim(),
    hardware: hardwarePin,
    batching: batchingPin,
    kv_cache: kvPin,
    workload: workloadPin,
    cost: costPin,
    ...(baseUrl !== undefined ? { server: { base_url: baseUrl } } : {}),
  };
}

/** SHA-256 over the RFC 8785 canonical JSON of the normalized config. */
export function servingConfigDigest(config: ServingBenchConfig): string {
  return `sha256:${canonicalSha256(config)}`;
}

/**
 * Recompute the digest of an embedded config and compare with the claimed
 * one. Returns the reason when they differ, `null` when they match.
 */
export function servingConfigDigestError(
  config: unknown,
  claimed: unknown,
): string | null {
  if (!isRecord(config)) return "config_missing";
  if (typeof claimed !== "string" || claimed.length === 0) return "config_digest_missing";
  let normalized: ServingBenchConfig;
  try {
    normalized = normalizeServingConfig(config);
  } catch {
    return "config_unreadable";
  }
  const digest = servingConfigDigest(normalized);
  if (digest !== claimed) return `config_digest_mismatch: claimed ${claimed}, recomputed ${digest}`;
  return null;
}
