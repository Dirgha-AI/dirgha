/** Budgeted closed-loop campaign orchestration with offline-verifiable evidence. */

import { createHash } from "node:crypto";
import {
  CAMPAIGN_MANIFEST_SCHEMA,
  validateCampaignObjective,
  validateExperimentResult,
  validateOptimizationReport,
  validateReproducibilityManifest,
  type CampaignEvidenceBundle,
  type CampaignObjective,
  type CampaignStopReason,
  type ExperimentProposal,
  type ExperimentResult,
  type OptimizationPolicy,
  type OptimizationReport,
  type ReproducibilityManifest,
} from "../../lab-contracts/src/index.js";
import { CampaignEvidence, verificationKeyForSeal, verifyCampaignBundle, type CampaignSealOptions } from "../../lab-evidence/src/index.js";
import { createOptimizer } from "../../lab-optimize/src/index.js";

export type CampaignInstrument = (proposal: ExperimentProposal) => Promise<ExperimentResult> | ExperimentResult;

export interface CampaignInput {
  readonly campaign_id: string;
  readonly objective: CampaignObjective;
  readonly policy: OptimizationPolicy;
  readonly seed?: number;
  readonly instrument: CampaignInstrument;
  readonly agent?: string;
  readonly seal?: CampaignSealOptions;
  readonly clock?: () => Date;
  readonly policy_version?: string;
  readonly harness_version?: string;
}

export interface CampaignRunResult {
  readonly ok: boolean;
  readonly report: OptimizationReport;
  readonly evidence: CampaignEvidenceBundle;
  readonly reproducibility: ReproducibilityManifest;
  readonly verification: ReturnType<typeof verifyCampaignBundle>;
  readonly errors: readonly string[];
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameParameters(left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && Object.is(left[key], right[key]));
}

export async function runCampaign(input: CampaignInput): Promise<CampaignRunResult> {
  if (!isRecord(input) || typeof input.campaign_id !== "string" || !input.campaign_id.trim()) throw new Error("campaign_id must be a non-empty string");
  if (typeof input.instrument !== "function") throw new Error("instrument must be a function");
  const objectiveErrors = validateCampaignObjective(input.objective);
  if (objectiveErrors.length > 0) throw new Error(`invalid objective: ${objectiveErrors.join("; ")}`);
  const seed = input.seed ?? 0;
  if (!Number.isInteger(seed) || seed < 0) throw new Error("seed must be a non-negative integer");
  const clock = input.clock ?? (() => new Date());
  const started = clock();
  const optimizer = createOptimizer(input.policy, seed);
  const history: ExperimentResult[] = [];
  const errors: string[] = [];
  let stoppedReason: CampaignStopReason = "budget_experiments";
  let totalCost = 0;
  let best: ExperimentResult | null = null;

  const evidence = new CampaignEvidence({
    schema: CAMPAIGN_MANIFEST_SCHEMA,
    campaign_id: input.campaign_id,
    protocol: { protocol_id: input.campaign_id, version: "1.0.0", sha256: digest(input.objective) },
    workcell_id: "campaign",
    created_at: started.toISOString(),
    agent: input.agent ?? "dirgha-lab-campaign",
    provenance: "simulated",
    metadata: { policy: input.policy, seed, objective: input.objective },
  });
  evidence.append("campaign_started", { campaign_id: input.campaign_id, policy: input.policy, seed });

  for (let index = 0; index < input.objective.max_experiments; index += 1) {
    if (input.objective.max_duration_s !== undefined && (clock().getTime() - started.getTime()) / 1000 >= input.objective.max_duration_s) {
      stoppedReason = "wallclock";
      break;
    }
    if (input.objective.max_cost_cents !== undefined && totalCost >= input.objective.max_cost_cents) {
      stoppedReason = "budget_cost";
      break;
    }
    let proposal: ExperimentProposal;
    try {
      proposal = optimizer.propose(input.objective, history);
    } catch (error) {
      evidence.append("proposal_failed", { error: error instanceof Error ? error.message : String(error) });
      stoppedReason = "proposer_failure";
      break;
    }
    evidence.append("experiment_proposed", { proposal_id: proposal.proposal_id, parameters: proposal.parameters, rationale: proposal.rationale });
    let result: ExperimentResult;
    try {
      result = await input.instrument(proposal);
    } catch (error) {
      evidence.append("experiment_failed", { proposal_id: proposal.proposal_id, error: error instanceof Error ? error.message : String(error) });
      stoppedReason = "instrument_failure";
      break;
    }
    const resultErrors = validateExperimentResult(result);
    if (resultErrors.length > 0 || !sameParameters(result.parameters, proposal.parameters)) {
      evidence.append("experiment_rejected", { proposal_id: proposal.proposal_id, errors: resultErrors.length > 0 ? resultErrors : ["parameters do not match proposal"] });
      stoppedReason = "instrument_failure";
      break;
    }
    if (history.some((entry) => entry.experiment_id === result.experiment_id)) {
      evidence.append("experiment_rejected", { proposal_id: proposal.proposal_id, errors: ["duplicate experiment_id"] });
      stoppedReason = "instrument_failure";
      break;
    }
    history.push(result);
    totalCost += result.cost_cents;
    const improved = best === null || (input.objective.direction === "maximize" ? result.value > best.value : result.value < best.value);
    if (improved) best = result;
    evidence.append("experiment_completed", { experiment_id: result.experiment_id, value: result.value, cost_cents: result.cost_cents, improved });
    if (input.objective.target !== undefined && (input.objective.direction === "maximize" ? result.value >= input.objective.target : result.value <= input.objective.target)) {
      stoppedReason = "target_reached";
      break;
    }
    if (input.objective.max_cost_cents !== undefined && totalCost >= input.objective.max_cost_cents) {
      stoppedReason = "budget_cost";
      break;
    }
  }

  const report: OptimizationReport = {
    policy: input.policy,
    experiments: history,
    best_value: best?.value ?? null,
    best_parameters: best?.parameters ?? null,
    total_cost_cents: totalCost,
    stopped_reason: stoppedReason,
  };
  if (stoppedReason === "instrument_failure" || stoppedReason === "proposer_failure") {
    errors.push(`campaign stopped: ${stoppedReason}`);
  }
  errors.push(...validateOptimizationReport(report).map((error) => `report: ${error}`));
  const reproducibility: ReproducibilityManifest = {
    schema: "dirgha.lab.reproducibility/1",
    campaign_id: input.campaign_id,
    policy: input.policy,
    seed,
    objective: input.objective,
    policy_version: input.policy_version ?? "0.1.0",
    harness_version: input.harness_version ?? "0.1.0",
    experiments: history,
    report_sha256: digest(report),
  };
  errors.push(...validateReproducibilityManifest(reproducibility).map((error) => `reproducibility: ${error}`));
  evidence.append("campaign_completed", { best_value: report.best_value, total_cost_cents: totalCost, stopped_reason: stoppedReason });
  evidence.attachArtifact({ sha256: digest(report), media_type: "application/json" });
  evidence.attachArtifact({ sha256: digest(reproducibility), media_type: "application/json" });
  const seal = input.seal ?? { scheme: "ed25519-v1" as const };
  evidence.seal(seal);
  const bundle = evidence.toBundle();
  const verificationKey = verificationKeyForSeal(seal);
  const verification = verifyCampaignBundle(bundle, {
    allowUnsigned: seal.scheme === "unsigned-dev",
    ...(seal.scheme === "hmac-sha256-dev" ? { hmacKey: seal.key as string | Uint8Array } : {}),
    ...(seal.scheme === "ed25519-v1" && verificationKey !== undefined ? { publicKey: verificationKey } : {}),
  });
  if (!verification.ok) errors.push(...verification.errors.map((error) => `evidence: ${error}`));
  return { ok: errors.length === 0, report, evidence: bundle, reproducibility, verification, errors };
}
