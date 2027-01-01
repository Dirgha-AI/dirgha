/**
 * Serving — benchmark harness and signed receipts for local model serving
 * (vLLM) behind the existing Provider port.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export {
  SERVING_CONFIG_SCHEMA,
  normalizeServingConfig,
  servingConfigDigest,
  servingConfigDigestError,
  validateServingConfig,
  type ServingBenchConfig,
  type ServingBatchingPin,
  type ServingConfigValidation,
  type ServingCostPin,
  type ServingGpuPin,
  type ServingHardwarePin,
  type ServingHostPin,
  type ServingKvCachePin,
  type ServingWorkloadPin,
} from "./config.js";
export {
  runServingBenchmark,
  probeVllmServer,
  resolveServingBaseUrl,
  summarizeSamples,
  type LatencyStats,
  type ServingBenchmarkMetrics,
  type ServingBenchmarkOptions,
  type ServingBenchmarkResult,
  type ServingModelInfo,
  type ServingProbeResult,
} from "./benchmark.js";
export {
  runServingCompletion,
  type ServingClientOptions,
  type ServingCompletionRequest,
  type ServingCompletionSample,
} from "./client.js";
export {
  SERVING_BENCHMARK_KIND,
  SERVING_BENCHMARK_SCHEMA,
  buildServingBenchmarkPayload,
  servingBenchmarkPayloadErrors,
  signServingBenchmarkReceipt,
  summarizeServingBenchmark,
  verifyServingBenchmarkReceipt,
  type ServingBenchmarkPayload,
  type ServingBenchmarkPayloadInput,
  type ServingBenchmarkSummary,
  type ServingBenchmarkVerification,
  type SignServingBenchmarkOptions,
} from "./receipt.js";
