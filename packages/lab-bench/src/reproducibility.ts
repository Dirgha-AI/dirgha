/** Canonical trace and metric comparison for benchmark reproducibility. */

import { canonicalJson, sha256 } from "./canonical.js";
import type { BenchmarkReport } from "./types.js";

export interface ReproducibilityResult {
  readonly ok: boolean;
  readonly identity_matches: boolean;
  readonly experiment_sequences_match: boolean;
  readonly metrics_match: boolean;
  readonly canonical_sequence_sha256_a: string;
  readonly canonical_sequence_sha256_b: string;
  readonly differences: readonly string[];
}

function sequence(report: BenchmarkReport): string {
  return canonicalJson(report.experiments.map((experiment) => ({
    experiment_id: experiment.experiment_id,
    parameters: experiment.parameters,
    value: experiment.value,
    cost_cents: experiment.cost_cents,
    raw_sha256: experiment.raw_sha256,
  })));
}

function metricSnapshot(report: BenchmarkReport): Record<string, unknown> {
  return {
    best_value: report.best_value,
    best_parameters: report.best_parameters,
    experiments_to_target: report.experiments_to_target,
    cost_to_target: report.cost_to_target,
    total_cost_cents: report.total_cost_cents,
    stopped_reason: report.stopped_reason,
  };
}

export function verifyReproducibility(reportA: BenchmarkReport, reportB: BenchmarkReport): ReproducibilityResult {
  const sequenceA = sequence(reportA);
  const sequenceB = sequence(reportB);
  const metricsA = canonicalJson(metricSnapshot(reportA));
  const metricsB = canonicalJson(metricSnapshot(reportB));
  const differences: string[] = [];

  const identityA = canonicalJson({
    policy: reportA.policy,
    policy_version: reportA.policy_version,
    seed: reportA.seed,
    objective_spec: reportA.objective_spec,
  });
  const identityB = canonicalJson({
    policy: reportB.policy,
    policy_version: reportB.policy_version,
    seed: reportB.seed,
    objective_spec: reportB.objective_spec,
  });
  const identityMatches = identityA === identityB;
  if (!identityMatches) differences.push("policy, version, seed, or objective spec differs");
  if (sequenceA !== sequenceB) differences.push("canonical experiment sequences differ");
  if (metricsA !== metricsB) differences.push("benchmark metrics differ");

  return {
    ok: differences.length === 0,
    identity_matches: identityMatches,
    experiment_sequences_match: sequenceA === sequenceB,
    metrics_match: metricsA === metricsB,
    canonical_sequence_sha256_a: sha256(JSON.parse(sequenceA) as unknown),
    canonical_sequence_sha256_b: sha256(JSON.parse(sequenceB) as unknown),
    differences,
  };
}
