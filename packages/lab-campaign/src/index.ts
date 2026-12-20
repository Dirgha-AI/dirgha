/** Budgeted closed-loop campaign orchestration with offline-verifiable evidence. */

import { existsSync } from "node:fs";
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
import { digest, isRecord, sameParameters } from "./internal.js";
import {
  CAMPAIGN_STATE_SCHEMA,
  CAMPAIGN_STATE_VERSION,
  CampaignStateError,
  loadCampaignState,
  saveCampaignState,
  validateCampaignRunState,
  type CampaignLogEntry,
  type CampaignRunState,
} from "./state-store.js";

export {
  CAMPAIGN_STATE_SCHEMA,
  CAMPAIGN_STATE_VERSION,
  CampaignStateError,
  LEGACY_CAMPAIGN_STATE_SCHEMA_V1,
  loadCampaignState,
  migrateCampaignState,
  restoreCampaignState,
  saveCampaignState,
  serializeCampaignState,
  validateCampaignRunState,
  type CampaignLogEntry,
  type CampaignRunState,
  type CampaignStateErrorCode,
} from "./state-store.js";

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

export interface CampaignSignal {
  readonly aborted: boolean;
}

export interface PersistentCampaignInput extends CampaignInput {
  readonly statePath: string;
  /** Cooperative interruption checked at experiment boundaries. */
  readonly signal?: CampaignSignal;
  readonly onCheckpoint?: (state: CampaignRunState) => void;
}

export interface PersistentCampaignRunResult extends CampaignRunResult {
  readonly state: CampaignRunState;
}

/** Thrown when a persistent campaign is interrupted at a checkpoint boundary. */
export class CampaignInterruptedError extends Error {
  readonly completed_experiments: number;
  readonly state_path: string;

  constructor(completed_experiments: number, state_path: string) {
    super(`Campaign interrupted after ${completed_experiments} completed experiments`);
    this.name = "CampaignInterruptedError";
    this.completed_experiments = completed_experiments;
    this.state_path = state_path;
  }
}

interface CampaignExecutionOptions {
  readonly statePath?: string;
  readonly signal?: CampaignSignal;
  readonly onCheckpoint?: (state: CampaignRunState) => void;
}

function validateInput(input: CampaignInput): void {
  if (!isRecord(input) || typeof input.campaign_id !== "string" || !input.campaign_id.trim()) {
    throw new Error("campaign_id must be a non-empty string");
  }
  if (typeof input.instrument !== "function") throw new Error("instrument must be a function");
  const objectiveErrors = validateCampaignObjective(input.objective);
  if (objectiveErrors.length > 0) throw new Error(`invalid objective: ${objectiveErrors.join("; ")}`);
  const seed = input.seed ?? 0;
  if (!Number.isInteger(seed) || seed < 0) throw new Error("seed must be a non-negative integer");
}

function initialState(
  input: CampaignInput,
  startedAt: string,
): CampaignRunState {
  const seed = input.seed ?? 0;
  return {
    schema: CAMPAIGN_STATE_SCHEMA,
    schema_version: CAMPAIGN_STATE_VERSION,
    campaign_id: input.campaign_id,
    objective: structuredClone(input.objective),
    policy: input.policy,
    seed,
    agent: input.agent ?? "dirgha-lab-campaign",
    policy_version: input.policy_version ?? "0.1.0",
    harness_version: input.harness_version ?? "0.1.0",
    started_at: startedAt,
    status: "running",
    history: [],
    total_cost_cents: 0,
    best_value: null,
    best_parameters: null,
    stopped_reason: null,
    event_log: [{ type: "campaign_started", payload: { campaign_id: input.campaign_id, policy: input.policy, seed } }],
    report_sha256: null,
  };
}

function buildState(
  base: CampaignRunState,
  fields: {
    readonly status: "running" | "completed";
    readonly history: readonly ExperimentResult[];
    readonly total_cost_cents: number;
    readonly best_value: number | null;
    readonly best_parameters: Readonly<Record<string, number>> | null;
    readonly stopped_reason: CampaignStopReason | null;
    readonly event_log: readonly CampaignLogEntry[];
    readonly report_sha256: string | null;
  },
): CampaignRunState {
  return {
    schema: base.schema,
    schema_version: base.schema_version,
    campaign_id: base.campaign_id,
    objective: base.objective,
    policy: base.policy,
    seed: base.seed,
    agent: base.agent,
    policy_version: base.policy_version,
    harness_version: base.harness_version,
    started_at: base.started_at,
    status: fields.status,
    history: [...fields.history],
    total_cost_cents: fields.total_cost_cents,
    best_value: fields.best_value,
    best_parameters: fields.best_parameters === null ? null : { ...fields.best_parameters },
    stopped_reason: fields.stopped_reason,
    event_log: [...fields.event_log],
    report_sha256: fields.report_sha256,
  };
}

function assertStateMatchesInput(state: CampaignRunState, input: CampaignInput): void {
  if (state.campaign_id !== input.campaign_id) {
    throw new CampaignStateError(
      "CAMPAIGN_STATE_MISMATCH",
      `Campaign state is for ${state.campaign_id}, not ${input.campaign_id}`,
      { state_campaign_id: state.campaign_id, input_campaign_id: input.campaign_id },
    );
  }
  if (state.policy !== input.policy) {
    throw new CampaignStateError("CAMPAIGN_STATE_MISMATCH", `Campaign state policy ${state.policy} does not match ${input.policy}`);
  }
  if (state.seed !== (input.seed ?? 0)) {
    throw new CampaignStateError("CAMPAIGN_STATE_MISMATCH", `Campaign state seed ${state.seed} does not match ${input.seed ?? 0}`);
  }
  if (digest(state.objective) !== digest(input.objective)) {
    throw new CampaignStateError("CAMPAIGN_STATE_MISMATCH", "Campaign state objective does not match the input objective");
  }
  if (input.agent !== undefined && input.agent !== state.agent) {
    throw new CampaignStateError("CAMPAIGN_STATE_MISMATCH", `Campaign state agent ${state.agent} does not match ${input.agent}`);
  }
  if (input.policy_version !== undefined && input.policy_version !== state.policy_version) {
    throw new CampaignStateError("CAMPAIGN_STATE_MISMATCH", "Campaign state policy_version does not match the input");
  }
  if (input.harness_version !== undefined && input.harness_version !== state.harness_version) {
    throw new CampaignStateError("CAMPAIGN_STATE_MISMATCH", "Campaign state harness_version does not match the input");
  }
}

async function executeCampaign(
  input: CampaignInput,
  options: CampaignExecutionOptions = {},
): Promise<{ result: CampaignRunResult; state: CampaignRunState }> {
  validateInput(input);
  const seed = input.seed ?? 0;
  const clock = input.clock ?? (() => new Date());
  // Validate the policy before touching state or invoking the clock.
  createOptimizer(input.policy, seed);

  let state: CampaignRunState;
  if (options.statePath !== undefined) {
    if (typeof options.statePath !== "string" || options.statePath.trim().length === 0) {
      throw new CampaignStateError("CAMPAIGN_STATE_IO", "statePath must be a non-empty string");
    }
    if (existsSync(options.statePath)) {
      state = loadCampaignState(options.statePath);
      assertStateMatchesInput(state, input);
    } else {
      state = initialState(input, clock().toISOString());
      saveCampaignState(options.statePath, state);
      options.onCheckpoint?.(state);
    }
  } else {
    state = initialState(input, clock().toISOString());
  }

  const optimizer = createOptimizer(state.policy, state.seed);
  for (let index = 0; index < state.history.length; index += 1) {
    const replay = optimizer.propose(state.objective, state.history.slice(0, index));
    if (!sameParameters(replay.parameters, state.history[index]!.parameters)) {
      throw new CampaignStateError(
        "CAMPAIGN_STATE_MISMATCH",
        `Replayed proposal ${index} does not match the recorded experiment parameters`,
      );
    }
  }

  const evidence = new CampaignEvidence({
    schema: CAMPAIGN_MANIFEST_SCHEMA,
    campaign_id: state.campaign_id,
    protocol: { protocol_id: state.campaign_id, version: "1.0.0", sha256: digest(state.objective) },
    workcell_id: "campaign",
    created_at: state.started_at,
    agent: state.agent,
    provenance: "simulated",
    metadata: { policy: state.policy, seed: state.seed, objective: state.objective },
  });
  for (const entry of state.event_log) evidence.append(entry.type, entry.payload);

  const history: ExperimentResult[] = [...state.history];
  const eventLog: CampaignLogEntry[] = [...state.event_log];
  let totalCost = state.total_cost_cents;
  let bestValue = state.best_value;
  let bestParameters: Readonly<Record<string, number>> | null = state.best_parameters;
  const wasCompleted = state.status === "completed";
  let stoppedReason: CampaignStopReason = state.stopped_reason ?? "budget_experiments";
  const started = new Date(state.started_at);

  const append = (type: string, payload: Readonly<Record<string, unknown>>): void => {
    evidence.append(type, payload);
    eventLog.push({ type, payload });
  };

  if (!wasCompleted) {
    for (let index = history.length; index < state.objective.max_experiments; index += 1) {
      if (options.signal?.aborted) {
        throw new CampaignInterruptedError(history.length, options.statePath ?? "");
      }
      if (state.objective.max_duration_s !== undefined && (clock().getTime() - started.getTime()) / 1000 >= state.objective.max_duration_s) {
        stoppedReason = "wallclock";
        break;
      }
      if (state.objective.max_cost_cents !== undefined && totalCost >= state.objective.max_cost_cents) {
        stoppedReason = "budget_cost";
        break;
      }
      let proposal: ExperimentProposal;
      try {
        proposal = optimizer.propose(state.objective, history);
      } catch (error) {
        append("proposal_failed", { error: error instanceof Error ? error.message : String(error) });
        stoppedReason = "proposer_failure";
        break;
      }
      append("experiment_proposed", { proposal_id: proposal.proposal_id, parameters: proposal.parameters, rationale: proposal.rationale });
      let result: ExperimentResult;
      try {
        result = await input.instrument(proposal);
      } catch (error) {
        append("experiment_failed", { proposal_id: proposal.proposal_id, error: error instanceof Error ? error.message : String(error) });
        stoppedReason = "instrument_failure";
        break;
      }
      const resultErrors = validateExperimentResult(result);
      if (resultErrors.length > 0 || !sameParameters(result.parameters, proposal.parameters)) {
        append("experiment_rejected", { proposal_id: proposal.proposal_id, errors: resultErrors.length > 0 ? resultErrors : ["parameters do not match proposal"] });
        stoppedReason = "instrument_failure";
        break;
      }
      if (history.some((entry) => entry.experiment_id === result.experiment_id)) {
        append("experiment_rejected", { proposal_id: proposal.proposal_id, errors: ["duplicate experiment_id"] });
        stoppedReason = "instrument_failure";
        break;
      }
      history.push(result);
      totalCost += result.cost_cents;
      const improved = bestValue === null
        || (state.objective.direction === "maximize" ? result.value > bestValue : result.value < bestValue);
      if (improved) {
        bestValue = result.value;
        bestParameters = { ...result.parameters };
      }
      append("experiment_completed", { experiment_id: result.experiment_id, value: result.value, cost_cents: result.cost_cents, improved });
      if (state.objective.target !== undefined && (state.objective.direction === "maximize" ? result.value >= state.objective.target : result.value <= state.objective.target)) {
        stoppedReason = "target_reached";
        break;
      }
      if (state.objective.max_cost_cents !== undefined && totalCost >= state.objective.max_cost_cents) {
        stoppedReason = "budget_cost";
        break;
      }
      const runningState = buildState(state, {
        status: "running",
        history,
        total_cost_cents: totalCost,
        best_value: bestValue,
        best_parameters: bestParameters,
        stopped_reason: null,
        event_log: eventLog,
        report_sha256: null,
      });
      if (options.statePath !== undefined) saveCampaignState(options.statePath, runningState);
      options.onCheckpoint?.(runningState);
      if (options.signal?.aborted) {
        throw new CampaignInterruptedError(history.length, options.statePath ?? "");
      }
    }
  }

  const report: OptimizationReport = {
    policy: state.policy,
    experiments: history,
    best_value: bestValue,
    best_parameters: bestParameters,
    total_cost_cents: totalCost,
    stopped_reason: stoppedReason,
  };
  const errors: string[] = [];
  if (stoppedReason === "instrument_failure" || stoppedReason === "proposer_failure") {
    errors.push(`campaign stopped: ${stoppedReason}`);
  }
  errors.push(...validateOptimizationReport(report).map((error) => `report: ${error}`));
  const reproducibility: ReproducibilityManifest = {
    schema: "dirgha.lab.reproducibility/1",
    campaign_id: state.campaign_id,
    policy: state.policy,
    seed: state.seed,
    objective: state.objective,
    policy_version: state.policy_version,
    harness_version: state.harness_version,
    experiments: history,
    report_sha256: digest(report),
  };
  errors.push(...validateReproducibilityManifest(reproducibility).map((error) => `reproducibility: ${error}`));
  if (wasCompleted) {
    if (state.report_sha256 !== reproducibility.report_sha256) {
      throw new CampaignStateError(
        "CAMPAIGN_STATE_INVALID",
        "Completed campaign state report_sha256 does not match the replayed report",
      );
    }
  } else {
    append("campaign_completed", { best_value: report.best_value, total_cost_cents: totalCost, stopped_reason: stoppedReason });
  }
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

  const finalState = buildState(state, {
    status: "completed",
    history,
    total_cost_cents: totalCost,
    best_value: bestValue,
    best_parameters: bestParameters,
    stopped_reason: stoppedReason,
    event_log: eventLog,
    report_sha256: reproducibility.report_sha256,
  });
  const stateErrors = validateCampaignRunState(finalState);
  if (stateErrors.length > 0) {
    throw new CampaignStateError("CAMPAIGN_STATE_INVALID", `Final campaign state is invalid: ${stateErrors.join("; ")}`, {
      errors: stateErrors,
    });
  }
  if (options.statePath !== undefined && !wasCompleted) {
    saveCampaignState(options.statePath, finalState);
    options.onCheckpoint?.(finalState);
  }

  return {
    result: { ok: errors.length === 0, report, evidence: bundle, reproducibility, verification, errors },
    state: finalState,
  };
}

export async function runCampaign(input: CampaignInput): Promise<CampaignRunResult> {
  const { result } = await executeCampaign(input);
  return result;
}

/**
 * Run or resume a campaign backed by an atomic JSON state file. Interrupting
 * at a checkpoint and resuming with the same inputs yields byte-identical
 * persisted state and the same report digest as an uninterrupted run.
 */
export async function runPersistentCampaign(input: PersistentCampaignInput): Promise<PersistentCampaignRunResult> {
  if (!isRecord(input) || typeof input.statePath !== "string" || input.statePath.trim().length === 0) {
    throw new CampaignStateError("CAMPAIGN_STATE_IO", "statePath must be a non-empty string");
  }
  if (input.onCheckpoint !== undefined && typeof input.onCheckpoint !== "function") {
    throw new CampaignStateError("CAMPAIGN_STATE_INVALID", "onCheckpoint must be a function");
  }
  const { result, state } = await executeCampaign(input, {
    statePath: input.statePath,
    signal: input.signal,
    onCheckpoint: input.onCheckpoint,
  });
  return { ...result, state };
}
