/**
 * SIEM exporter runtime knobs. Parsed strictly at startup: a malformed value
 * is a named configuration error, never a silent default that drops events.
 */

export interface SiemRuntimeConfig {
  /** Scheduler period in milliseconds; `0` disables the timer (manual flush still works). */
  intervalMs: number;
  /** Default events per batch when a workspace config omits `batchSize`. */
  batchSize: number;
  /** Consecutive delivery failures before a batch is moved to the dead-letter queue. */
  maxAttempts: number;
  /** Per-delivery timeout in milliseconds. */
  timeoutMs: number;
  /** Upper bound on batches drained by one flush call. */
  maxBatchesPerRun: number;
}

export const DEFAULT_SIEM_RUNTIME: SiemRuntimeConfig = {
  intervalMs: 60_000,
  batchSize: 100,
  maxAttempts: 5,
  timeoutMs: 5_000,
  maxBatchesPerRun: 20,
};

function strictInt(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

export function loadSiemConfig(env: NodeJS.ProcessEnv): SiemRuntimeConfig {
  return {
    intervalMs: strictInt("DIRGHA_SIEM_INTERVAL_MS", env.DIRGHA_SIEM_INTERVAL_MS, DEFAULT_SIEM_RUNTIME.intervalMs, 0, 86_400_000),
    batchSize: strictInt("DIRGHA_SIEM_BATCH_SIZE", env.DIRGHA_SIEM_BATCH_SIZE, DEFAULT_SIEM_RUNTIME.batchSize, 1, 1_000),
    maxAttempts: strictInt("DIRGHA_SIEM_MAX_ATTEMPTS", env.DIRGHA_SIEM_MAX_ATTEMPTS, DEFAULT_SIEM_RUNTIME.maxAttempts, 1, 100),
    timeoutMs: strictInt("DIRGHA_SIEM_TIMEOUT_MS", env.DIRGHA_SIEM_TIMEOUT_MS, DEFAULT_SIEM_RUNTIME.timeoutMs, 100, 60_000),
    maxBatchesPerRun: strictInt(
      "DIRGHA_SIEM_MAX_BATCHES_PER_RUN",
      env.DIRGHA_SIEM_MAX_BATCHES_PER_RUN,
      DEFAULT_SIEM_RUNTIME.maxBatchesPerRun,
      1,
      1_000,
    ),
  };
}
