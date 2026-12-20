/**
 * Deterministic benchmark hill-climb measurement and comparison.
 *
 * A benchmark command is run N times and its last stdout line must be a JSON
 * object `{ "metric": number, "unit"?: string, "checksum"?: string|number }`.
 * Lower metric values are better (latency, cost, work units). Comparisons use
 * the median (p50) of samples and reject changes that do not clear the noise
 * floor, so an unverified speedup claim never becomes a draft proposal.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { safeEnvironment } from "../utils/env.js";

const pexec = promisify(execFile);

export const MIN_BENCHMARK_REPETITIONS = 3;
export const DEFAULT_NOISE_POLICY: Required<NoisePolicy> = {
  minRelativeImprovement: 0.02,
  noiseMultiplier: 2,
  minRepetitions: MIN_BENCHMARK_REPETITIONS,
};

export type RejectionReason =
  | "benchmark_failed"
  | "benchmark_invalid_output"
  | "invalid_metric"
  | "insufficient_repetitions"
  | "correctness_mismatch"
  | "no_improvement"
  | "regressed"
  | "below_noise_threshold";

export interface BenchmarkCommandSpec {
  /** Executable to run, e.g. process.execPath. */
  command?: string;
  args?: string[];
  cwd: string;
  repetitions: number;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface BenchmarkSummary {
  samples: number[];
  median: number;
  p50: number;
  min: number;
  max: number;
  mad: number;
  repetitions: number;
  unit: string;
  checksum?: string | number;
}

export type BenchmarkRunResult =
  | { ok: true; summary: BenchmarkSummary }
  | { ok: false; reason: RejectionReason; error: string; samples: number[] };

export interface NoisePolicy {
  /** Minimum relative improvement (0.02 = 2%) required to accept a change. */
  minRelativeImprovement?: number;
  /** Multiplier applied to the baseline/candidate mean absolute deviation. */
  noiseMultiplier?: number;
  minRepetitions?: number;
}

export interface BenchmarkComparison {
  accepted: boolean;
  reason?: RejectionReason;
  direction: "lower-is-better";
  baseline: BenchmarkSummary;
  candidate: BenchmarkSummary;
  improvement: {
    absolute: number;
    relative: number;
    percent: number;
  };
  noiseFloor: {
    relative: number;
    absolute: number;
  };
  measured: {
    baselineMedian: number;
    baselineP50: number;
    baselineMad: number;
    candidateMedian: number;
    candidateP50: number;
    candidateMad: number;
    repetitions: number;
  };
  summary: string;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function medianAbsoluteDeviation(values: readonly number[], center = median(values)): number {
  if (values.length === 0) return Number.NaN;
  return median(values.map((value) => Math.abs(value - center)));
}

function parseBenchmarkLine(stdout: string): {
  ok: boolean;
  metric?: number;
  unit?: string;
  checksum?: string | number;
  error?: string;
} {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  if (last === undefined) return { ok: false, error: "benchmark_no_output" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(last);
  } catch {
    return { ok: false, error: "benchmark_invalid_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "benchmark_invalid_output" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.metric !== "number" || !Number.isFinite(record.metric) || record.metric < 0) {
    return { ok: false, error: "invalid_metric" };
  }
  const unit =
    typeof record.unit === "string" && record.unit.trim().length > 0
      ? record.unit.trim().slice(0, 40)
      : "metric";
  const checksum =
    typeof record.checksum === "number" || typeof record.checksum === "string"
      ? record.checksum
      : undefined;
  return { ok: true, metric: record.metric, unit, checksum };
}

/** Run one benchmark command repeatedly and summarize its metric samples. */
export async function runBenchmarkCommand(spec: BenchmarkCommandSpec): Promise<BenchmarkRunResult> {
  const repetitions = Number.isInteger(spec.repetitions) ? spec.repetitions : 0;
  if (repetitions < 1 || repetitions > 100) {
    return {
      ok: false,
      reason: "insufficient_repetitions",
      error: "repetitions must be an integer between 1 and 100",
      samples: [],
    };
  }
  const command = spec.command ?? process.execPath;
  const args = spec.args ?? [];
  const timeoutMs = Math.max(100, Math.min(60_000, Math.floor(spec.timeoutMs ?? 15_000)));
  const env = { ...safeEnvironment(), ...(spec.env ?? {}) };

  const samples: number[] = [];
  let unit: string | undefined;
  let checksum: string | number | undefined;
  for (let index = 0; index < repetitions; index += 1) {
    let stdout = "";
    try {
      const result = await pexec(command, args, {
        cwd: spec.cwd,
        env,
        timeout: timeoutMs,
        maxBuffer: 128 * 1024,
      });
      stdout = result.stdout;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        reason: "benchmark_failed",
        error: detail.slice(0, 300),
        samples,
      };
    }
    const parsed = parseBenchmarkLine(stdout);
    if (!parsed.ok || parsed.metric === undefined) {
      const reason: RejectionReason =
        parsed.error === "invalid_metric" ? "invalid_metric" : "benchmark_invalid_output";
      return {
        ok: false,
        reason,
        error: parsed.error ?? "benchmark_invalid_output",
        samples,
      };
    }
    if (unit === undefined) unit = parsed.unit ?? "metric";
    else if (unit !== (parsed.unit ?? "metric")) {
      return {
        ok: false,
        reason: "benchmark_invalid_output",
        error: "inconsistent_unit",
        samples,
      };
    }
    if (parsed.checksum !== undefined) {
      if (checksum === undefined) checksum = parsed.checksum;
      else if (checksum !== parsed.checksum) {
        return {
          ok: false,
          reason: "benchmark_invalid_output",
          error: "inconsistent_checksum",
          samples,
        };
      }
    }
    samples.push(parsed.metric);
  }

  const p50 = median(samples);
  const summary: BenchmarkSummary = {
    samples,
    median: p50,
    p50,
    min: Math.min(...samples),
    max: Math.max(...samples),
    mad: medianAbsoluteDeviation(samples, p50),
    repetitions,
    unit: unit ?? "metric",
  };
  if (checksum !== undefined) summary.checksum = checksum;
  return { ok: true, summary };
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/**
 * Compare baseline and candidate summaries. Accept only when the candidate
 * improves the median above both the configured minimum relative improvement
 * and the measured noise floor, and any checksum carried by the benchmark
 * still matches.
 */
export function compareBenchmark(
  baseline: BenchmarkSummary,
  candidate: BenchmarkSummary,
  policy: NoisePolicy = {},
): BenchmarkComparison {
  const minRelative = Math.max(0, policy.minRelativeImprovement ?? DEFAULT_NOISE_POLICY.minRelativeImprovement);
  const noiseMultiplier = Math.max(0, policy.noiseMultiplier ?? DEFAULT_NOISE_POLICY.noiseMultiplier);
  const minRepetitions = Math.max(1, policy.minRepetitions ?? DEFAULT_NOISE_POLICY.minRepetitions);

  const absolute = baseline.median - candidate.median;
  const relative = baseline.median > 0 ? absolute / baseline.median : 0;
  const meanMad = (baseline.mad + candidate.mad) / 2;
  const noiseRelative =
    baseline.median > 0 ? Math.max(minRelative, (noiseMultiplier * meanMad) / baseline.median) : minRelative;
  const noiseAbsolute = noiseRelative * baseline.median;

  const measured = {
    baselineMedian: baseline.median,
    baselineP50: baseline.p50,
    baselineMad: baseline.mad,
    candidateMedian: candidate.median,
    candidateP50: candidate.p50,
    candidateMad: candidate.mad,
    repetitions: Math.min(baseline.repetitions, candidate.repetitions),
  };
  const baseResult = {
    direction: "lower-is-better" as const,
    baseline,
    candidate,
    improvement: { absolute, relative, percent: relative * 100 },
    noiseFloor: { relative: noiseRelative, absolute: noiseAbsolute },
    measured,
  };

  const reject = (reason: RejectionReason, detail: string): BenchmarkComparison => ({
    accepted: false,
    reason,
    ...baseResult,
    summary: `${detail} (baseline p50=${formatNumber(baseline.median)} ${baseline.unit}, candidate p50=${formatNumber(candidate.median)} ${candidate.unit}, improvement ${(relative * 100).toFixed(2)}%, noise floor ${(noiseRelative * 100).toFixed(2)}%)`,
  });

  if (
    baseline.repetitions < minRepetitions ||
    candidate.repetitions < minRepetitions ||
    baseline.samples.length < minRepetitions ||
    candidate.samples.length < minRepetitions
  ) {
    return reject("insufficient_repetitions", "insufficient repetitions");
  }
  if (baseline.median <= 0) {
    return reject("invalid_metric", "baseline median must be positive");
  }
  if (
    baseline.checksum !== undefined &&
    (candidate.checksum === undefined || candidate.checksum !== baseline.checksum)
  ) {
    return reject("correctness_mismatch", "benchmark checksum mismatch");
  }
  if (candidate.median > baseline.median) {
    return reject("regressed", "candidate regressed");
  }
  if (candidate.median === baseline.median || relative <= 0) {
    return reject("no_improvement", "no measurable improvement");
  }
  if (relative <= noiseRelative) {
    return reject("below_noise_threshold", "improvement is within the noise threshold");
  }

  return {
    accepted: true,
    ...baseResult,
    summary: `accepted: baseline p50=${formatNumber(baseline.median)} ${baseline.unit} -> candidate p50=${formatNumber(candidate.median)} ${candidate.unit}; improvement ${(relative * 100).toFixed(2)}% (absolute ${formatNumber(absolute)}), noise floor ${(noiseRelative * 100).toFixed(2)}%`,
  };
}
