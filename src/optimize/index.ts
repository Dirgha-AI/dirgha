/**
 * Public surface for AV10 optimizer loops: benchmark hill-climb, DB/schema
 * audit, and Kubernetes/Terraform right-sizing audit. All drafts are
 * approval-gated and never auto-applied or pushed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export {
  OPTIMIZATION_APPROVAL_KIND,
  OPTIMIZATION_DRAFT_KIND,
  applyApprovedDraft,
  createApprovalDecision,
  createOptimizationDraft,
  sha256Hex,
  verifyDraftDigest,
  type ApplyDraftResult,
  type ApprovalDecision,
  type CreateDecisionInput,
  type DraftInput,
  type OptimizationDraft,
} from "./approval.js";
export {
  DEFAULT_NOISE_POLICY,
  MIN_BENCHMARK_REPETITIONS,
  compareBenchmark,
  median,
  medianAbsoluteDeviation,
  runBenchmarkCommand,
  type BenchmarkCommandSpec,
  type BenchmarkComparison,
  type BenchmarkRunResult,
  type BenchmarkSummary,
  type NoisePolicy,
  type RejectionReason,
} from "./benchmark.js";
export {
  HILL_CLIMB_PROPOSAL_KIND,
  createIsolatedWorktree,
  disposeHillClimbCampaign,
  removeIsolatedWorktree,
  runHillClimbCampaign,
  type BenchmarkCandidate,
  type HillClimbCampaignResult,
  type HillClimbCandidateResult,
  type HillClimbOptions,
  type HillClimbProposal,
} from "./hill-climb.js";
export {
  FIXTURE_BASELINE_SOURCE,
  FIXTURE_BENCHMARK_SCRIPT,
  FIXTURE_BENCHMARK_SOURCE,
  FIXTURE_BROKEN_SOURCE,
  FIXTURE_IMPROVED_SOURCE,
  FIXTURE_NOISE_SOURCE,
  FIXTURE_REGRESSED_SOURCE,
  FIXTURE_TARGET_FILE,
  createFixtureBenchmarkRepo,
  fixtureCandidates,
} from "./fixture.js";
export {
  auditDatabaseDirectory,
  auditDatabaseFiles,
  type DbAuditResult,
  type DbFinding,
  type DbRule,
  type SqlSource,
} from "./db-audit.js";
export {
  auditInfraDirectory,
  auditInfraFiles,
  type InfraAuditResult,
  type InfraFinding,
  type InfraRule,
  type InfraSource,
} from "./infra-audit.js";
export { createUnifiedDiff } from "./diff.js";
