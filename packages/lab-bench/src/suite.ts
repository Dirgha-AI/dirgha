/**
 * Composite deterministic benchmark report: scheduling, optimization and
 * evidence throughput in one sorted structure.
 *
 * Everything in the report is deterministic except `evidence.elapsed_ms`,
 * which is measured data and must not be asserted on.
 */

import {
  runEvidenceThroughputBenchmark,
  type EvidenceThroughputResult,
} from "./evidence-throughput.js";
import {
  OPTIMIZATION_BENCHMARK_POLICIES,
  runOptimizationBenchmark,
  type OptimizationBenchmarkSection,
} from "./optimization-benchmark.js";
import { validateBenchmarkObjectiveSpec } from "./objectives.js";
import {
  SCHEDULING_POLICIES,
  runSchedulingBenchmark,
  validateSchedulingFixture,
  type SchedulingBenchmarkSection,
} from "./scheduling.js";
import type { BenchmarkObjectiveSpec } from "./types.js";

export const LAB_BENCHMARK_REPORT_SCHEMA = "dirgha.lab.benchmark-report/1" as const;

export interface LabBenchmarkReport {
  readonly schema: typeof LAB_BENCHMARK_REPORT_SCHEMA;
  readonly generated_for: string;
  readonly scheduling: SchedulingBenchmarkSection;
  readonly optimization: OptimizationBenchmarkSection;
  readonly evidence: EvidenceThroughputResult;
}

export interface RunLabBenchmarksOptions {
  /** Label naming the consumer of this report. Defaults to "offline". */
  readonly generated_for?: string;
  /** Number of canonical hashes in the evidence micro-benchmark. */
  readonly evidence_operations?: number;
}

/** Run every benchmark once and return the sorted composite report. */
export async function runLabBenchmarks(options: RunLabBenchmarksOptions = {}): Promise<LabBenchmarkReport> {
  const generatedFor = options.generated_for ?? "offline";
  if (typeof generatedFor !== "string" || generatedFor.trim() === "") {
    throw new Error("generated_for must be a non-empty string");
  }
  const scheduling = runSchedulingBenchmark();
  const optimization = await runOptimizationBenchmark();
  const evidence = runEvidenceThroughputBenchmark(
    options.evidence_operations === undefined ? {} : { operations: options.evidence_operations },
  );
  return {
    schema: LAB_BENCHMARK_REPORT_SCHEMA,
    generated_for: generatedFor,
    scheduling,
    optimization,
    evidence,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

function validateSchedulingResult(raw: unknown, path: string): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return [`${path} must be an object`];
  if (!(SCHEDULING_POLICIES as readonly unknown[]).includes(raw.policy)) errors.push(`${path}.policy is unknown`);
  if (!isFiniteNumber(raw.makespan_s) || raw.makespan_s <= 0) errors.push(`${path}.makespan_s must be positive`);
  if (!isFiniteNumber(raw.utilization) || raw.utilization < 0 || raw.utilization > 1) {
    errors.push(`${path}.utilization must be within [0, 1]`);
  }
  if (!isFiniteNumber(raw.total_duration_s) || raw.total_duration_s <= 0) {
    errors.push(`${path}.total_duration_s must be positive`);
  }

  if (!Array.isArray(raw.per_instrument)) errors.push(`${path}.per_instrument must be an array`);
  else {
    const instrumentIds: string[] = [];
    raw.per_instrument.forEach((entry, index) => {
      const entryPath = `${path}.per_instrument[${index}]`;
      if (!isRecord(entry)) {
        errors.push(`${entryPath} must be an object`);
        return;
      }
      if (!isNonEmptyString(entry.instrument_id)) errors.push(`${entryPath}.instrument_id must be a non-empty string`);
      else instrumentIds.push(entry.instrument_id);
      if (!isFiniteNumber(entry.busy_s) || entry.busy_s < 0) errors.push(`${entryPath}.busy_s must be non-negative`);
      if (!isFiniteNumber(entry.idle_s) || entry.idle_s < 0) errors.push(`${entryPath}.idle_s must be non-negative`);
    });
    if (!isSortedUnique(instrumentIds)) errors.push(`${path}.per_instrument must be sorted by unique instrument_id`);
  }

  if (!Array.isArray(raw.assignment)) errors.push(`${path}.assignment must be an array`);
  else {
    let previousStart = Number.NEGATIVE_INFINITY;
    let previousTask = "";
    raw.assignment.forEach((entry, index) => {
      const entryPath = `${path}.assignment[${index}]`;
      if (!isRecord(entry)) {
        errors.push(`${entryPath} must be an object`);
        return;
      }
      if (!isNonEmptyString(entry.task_id)) errors.push(`${entryPath}.task_id must be a non-empty string`);
      if (!isNonEmptyString(entry.instrument_id)) errors.push(`${entryPath}.instrument_id must be a non-empty string`);
      if (!isFiniteNumber(entry.starts_at_s) || entry.starts_at_s < 0) errors.push(`${entryPath}.starts_at_s must be non-negative`);
      if (!isFiniteNumber(entry.ends_at_s) || !isFiniteNumber(entry.starts_at_s) || entry.ends_at_s <= entry.starts_at_s) {
        errors.push(`${entryPath}.ends_at_s must be greater than starts_at_s`);
      }
      if (isFiniteNumber(entry.starts_at_s) && isNonEmptyString(entry.task_id)) {
        if (entry.starts_at_s < previousStart || (entry.starts_at_s === previousStart && entry.task_id <= previousTask)) {
          errors.push(`${path}.assignment must be sorted by starts_at_s then task_id`);
        }
        previousStart = entry.starts_at_s;
        previousTask = entry.task_id;
      }
    });
  }
  return errors;
}

function validateSchedulingSection(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["scheduling must be an object"];
  if (isRecord(raw.fixture)) errors.push(...validateSchedulingFixture(raw.fixture).map((error) => `scheduling.fixture: ${error}`));
  else errors.push("scheduling.fixture must be an object");

  if (!Array.isArray(raw.results) || raw.results.length === 0) {
    errors.push("scheduling.results must be a non-empty array");
    return errors;
  }
  const policies: string[] = [];
  raw.results.forEach((entry, index) => {
    errors.push(...validateSchedulingResult(entry, `scheduling.results[${index}]`));
    if (isRecord(entry) && typeof entry.policy === "string") policies.push(entry.policy);
  });
  if (!isSortedUnique(policies)) errors.push("scheduling.results must be sorted by unique policy");

  if (raw.best_makespan_policy !== null && typeof raw.best_makespan_policy !== "string") {
    errors.push("scheduling.best_makespan_policy must be a string or null");
  } else if (typeof raw.best_makespan_policy === "string") {
    const candidates = raw.results.filter(
      (entry): entry is Record<string, unknown> & { policy: string; makespan_s: number } =>
        isRecord(entry) && typeof entry.policy === "string" && isFiniteNumber(entry.makespan_s),
    );
    if (candidates.length === raw.results.length) {
      const expected = [...candidates].sort(
        (left, right) => left.makespan_s - right.makespan_s || (left.policy < right.policy ? -1 : left.policy > right.policy ? 1 : 0),
      )[0];
      if (expected?.policy !== raw.best_makespan_policy) {
        errors.push("scheduling.best_makespan_policy must name the result with the smallest makespan");
      }
    }
  }
  return errors;
}

function validateOptimizationPolicyResult(raw: unknown, path: string): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return [`${path} must be an object`];
  if (!(OPTIMIZATION_BENCHMARK_POLICIES as readonly unknown[]).includes(raw.policy)) errors.push(`${path}.policy is unknown`);
  if (raw.best_value !== null && !isFiniteNumber(raw.best_value)) errors.push(`${path}.best_value must be a finite number or null`);
  if (!Number.isSafeInteger(raw.evaluations) || (raw.evaluations as number) <= 0) {
    errors.push(`${path}.evaluations must be a positive safe integer`);
  }
  if (typeof raw.reproducible !== "boolean") errors.push(`${path}.reproducible must be a boolean`);
  if (typeof raw.reproducibility_sha256 !== "string" || !SHA256_HEX.test(raw.reproducibility_sha256)) {
    errors.push(`${path}.reproducibility_sha256 must be lowercase sha256 hex`);
  }
  return errors;
}

function validateOptimizationSection(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["optimization must be an object"];

  if (!Array.isArray(raw.seeds) || raw.seeds.length === 0) errors.push("optimization.seeds must be a non-empty array");
  else {
    const seeds = raw.seeds;
    seeds.forEach((seed, index) => {
      if (!Number.isSafeInteger(seed) || (seed as number) < 0) errors.push(`optimization.seeds[${index}] must be a non-negative safe integer`);
      if (index > 0 && !(Number(seeds[index - 1]) < Number(seed))) errors.push("optimization.seeds must be strictly ascending");
    });
  }

  if (!Array.isArray(raw.policies) || raw.policies.length === 0) errors.push("optimization.policies must be a non-empty array");
  else {
    raw.policies.forEach((policy, index) => {
      if (!(OPTIMIZATION_BENCHMARK_POLICIES as readonly unknown[]).includes(policy)) errors.push(`optimization.policies[${index}] is unknown`);
    });
    const policies = raw.policies.filter((policy): policy is string => typeof policy === "string");
    if (!isSortedUnique(policies)) errors.push("optimization.policies must be sorted and unique");
  }

  if (!Array.isArray(raw.objectives) || raw.objectives.length === 0) {
    errors.push("optimization.objectives must be a non-empty array");
    return errors;
  }
  const objectiveIds: string[] = [];
  raw.objectives.forEach((entry, index) => {
    const path = `optimization.objectives[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (!isNonEmptyString(entry.objective_id)) errors.push(`${path}.objective_id must be a non-empty string`);
    else objectiveIds.push(entry.objective_id);

    if (!isRecord(entry.objective_spec)) errors.push(`${path}.objective_spec must be an object`);
    else if (!isRecord(entry.objective_spec.bounds)) errors.push(`${path}.objective_spec.bounds must be an object`);
    else {
      errors.push(
        ...validateBenchmarkObjectiveSpec(entry.objective_spec as unknown as BenchmarkObjectiveSpec).map(
          (error) => `${path}.objective_spec: ${error}`,
        ),
      );
    }

    if (!Array.isArray(entry.results) || entry.results.length === 0) errors.push(`${path}.results must be a non-empty array`);
    else {
      const policies: string[] = [];
      entry.results.forEach((result, resultIndex) => {
        errors.push(...validateOptimizationPolicyResult(result, `${path}.results[${resultIndex}]`));
        if (isRecord(result) && typeof result.policy === "string") policies.push(result.policy);
      });
      if (!isSortedUnique(policies)) errors.push(`${path}.results must be sorted by unique policy`);
    }
  });
  if (!isSortedUnique(objectiveIds)) errors.push("optimization.objectives must be sorted by unique objective_id");
  return errors;
}

function validateEvidenceSection(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["evidence must be an object"];
  if (!isNonEmptyString(raw.document_id)) errors.push("evidence.document_id must be a non-empty string");
  if (!Number.isSafeInteger(raw.document_bytes) || (raw.document_bytes as number) <= 0) {
    errors.push("evidence.document_bytes must be a positive safe integer");
  }
  if (typeof raw.canonical_sha256 !== "string" || !SHA256_HEX.test(raw.canonical_sha256)) {
    errors.push("evidence.canonical_sha256 must be lowercase sha256 hex");
  }
  if (!Number.isSafeInteger(raw.operations) || (raw.operations as number) <= 0) {
    errors.push("evidence.operations must be a positive safe integer");
  }
  if (!isFiniteNumber(raw.elapsed_ms) || raw.elapsed_ms < 0) errors.push("evidence.elapsed_ms must be a non-negative finite number");
  return errors;
}

/** Structural validation for a composite benchmark report. Never throws. */
export function validateLabBenchmarkReport(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["benchmark report must be an object"];
  if (raw.schema !== LAB_BENCHMARK_REPORT_SCHEMA) errors.push(`schema must be ${LAB_BENCHMARK_REPORT_SCHEMA}`);
  if (!isNonEmptyString(raw.generated_for)) errors.push("generated_for must be a non-empty string");
  errors.push(...validateSchedulingSection(raw.scheduling));
  errors.push(...validateOptimizationSection(raw.optimization));
  errors.push(...validateEvidenceSection(raw.evidence));
  return errors;
}

export function assertLabBenchmarkReport(raw: unknown): asserts raw is LabBenchmarkReport {
  const errors = validateLabBenchmarkReport(raw);
  if (errors.length > 0) throw new Error(`invalid benchmark report: ${errors.join("; ")}`);
}
