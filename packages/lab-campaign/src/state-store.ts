/**
 * Durable campaign run state with atomic saves and schema migrations.
 *
 * The current schema is `dirgha.lab.campaign-state/2`. Legacy v1 files are
 * migrated deterministically on load and can be re-saved as v2. Saves write a
 * temp file beside the target, fsync it, then rename over the target so a crash
 * never leaves a half-written state file.
 */

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  CAMPAIGN_STOP_REASONS,
  validateCampaignObjective,
  validateExperimentResult,
  type CampaignObjective,
  type CampaignStopReason,
  type ExperimentResult,
  type OptimizationPolicy,
} from "../../lab-contracts/src/index.js";
import { digest, isRecord, sameParameters } from "./internal.js";

export const CAMPAIGN_STATE_SCHEMA = "dirgha.lab.campaign-state/2" as const;
export const CAMPAIGN_STATE_VERSION = 2 as const;
export const LEGACY_CAMPAIGN_STATE_SCHEMA_V1 = "dirgha.lab.campaign-state/1" as const;

export interface CampaignLogEntry {
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface CampaignRunState {
  readonly schema: typeof CAMPAIGN_STATE_SCHEMA;
  readonly schema_version: typeof CAMPAIGN_STATE_VERSION;
  readonly campaign_id: string;
  readonly objective: CampaignObjective;
  readonly policy: OptimizationPolicy;
  readonly seed: number;
  readonly agent: string;
  readonly policy_version: string;
  readonly harness_version: string;
  readonly started_at: string;
  readonly status: "running" | "completed";
  readonly history: readonly ExperimentResult[];
  readonly total_cost_cents: number;
  readonly best_value: number | null;
  readonly best_parameters: Readonly<Record<string, number>> | null;
  readonly stopped_reason: CampaignStopReason | null;
  readonly event_log: readonly CampaignLogEntry[];
  readonly report_sha256: string | null;
}

export type CampaignStateErrorCode =
  | "CAMPAIGN_STATE_IO"
  | "CAMPAIGN_STATE_INVALID"
  | "CAMPAIGN_STATE_MIGRATION"
  | "CAMPAIGN_STATE_MISMATCH";

export class CampaignStateError extends Error {
  readonly code: CampaignStateErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: CampaignStateErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = "CampaignStateError";
    this.code = code;
    this.details = { ...details };
  }
}

const SHA256_HEX = /^[a-f0-9]{64}$/;
const POLICIES = ["random", "grid", "kernel-ucb"] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPolicy(value: unknown): value is OptimizationPolicy {
  return typeof value === "string" && (POLICIES as readonly string[]).includes(value);
}

function isStopReason(value: unknown): value is CampaignStopReason {
  return typeof value === "string" && (CAMPAIGN_STOP_REASONS as readonly string[]).includes(value);
}

function validateHistory(objective: CampaignObjective, raw: unknown, errors: string[]): void {
  if (!Array.isArray(raw)) {
    errors.push("history must be an array");
    return;
  }
  const names = Object.keys(objective.bounds).sort();
  const ids = new Set<string>();
  raw.forEach((experiment, index) => {
    const resultErrors = validateExperimentResult(experiment);
    errors.push(...resultErrors.map((error) => `history[${index}]: ${error}`));
    if (!isRecord(experiment)) return;
    if (isNonEmptyString(experiment.experiment_id)) {
      if (ids.has(experiment.experiment_id)) errors.push(`history[${index}]: duplicate experiment_id`);
      else ids.add(experiment.experiment_id);
    }
    if (!isRecord(experiment.parameters)) return;
    const actualNames = Object.keys(experiment.parameters).sort();
    if (actualNames.length !== names.length || actualNames.some((name, position) => name !== names[position])) {
      errors.push(`history[${index}]: parameters must exactly match objective bounds`);
      return;
    }
    for (const name of names) {
      const value = experiment.parameters[name];
      const bound = objective.bounds[name]!;
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      if (value < bound.min || value > bound.max) {
        errors.push(`history[${index}]: parameters.${name} is outside bounds`);
      }
    }
  });
}

/** Validate the current v2 state shape and all cross-field invariants. */
export function validateCampaignRunState(raw: unknown): string[] {
  if (!isRecord(raw)) return ["campaign state must be an object"];
  const errors: string[] = [];
  if (raw.schema !== CAMPAIGN_STATE_SCHEMA) errors.push(`schema must be ${CAMPAIGN_STATE_SCHEMA}`);
  if (raw.schema_version !== CAMPAIGN_STATE_VERSION) errors.push(`schema_version must be ${CAMPAIGN_STATE_VERSION}`);
  if (!isNonEmptyString(raw.campaign_id)) errors.push("campaign_id must be a non-empty string");
  const objectiveErrors = validateCampaignObjective(raw.objective);
  errors.push(...objectiveErrors.map((error) => `objective: ${error}`));
  if (!isPolicy(raw.policy)) errors.push("policy is unknown");
  if (!Number.isInteger(raw.seed) || (raw.seed as number) < 0) errors.push("seed must be a non-negative integer");
  if (!isNonEmptyString(raw.agent)) errors.push("agent must be a non-empty string");
  if (!isNonEmptyString(raw.policy_version)) errors.push("policy_version must be a non-empty string");
  if (!isNonEmptyString(raw.harness_version)) errors.push("harness_version must be a non-empty string");
  if (!isTimestamp(raw.started_at)) errors.push("started_at must be an ISO timestamp");
  if (raw.status !== "running" && raw.status !== "completed") errors.push("status must be running or completed");

  const objectiveValid = objectiveErrors.length === 0;
  if (objectiveValid) validateHistory(raw.objective as CampaignObjective, raw.history, errors);
  else if (!Array.isArray(raw.history)) errors.push("history must be an array");

  const history = Array.isArray(raw.history) ? raw.history : [];
  const summedCost = history.reduce((total, experiment) => {
    if (!isRecord(experiment) || !isFiniteNumber(experiment.cost_cents) || experiment.cost_cents < 0) return total;
    return total + experiment.cost_cents;
  }, 0);
  if (!isFiniteNumber(raw.total_cost_cents) || raw.total_cost_cents < 0) {
    errors.push("total_cost_cents must be non-negative");
  } else if (Array.isArray(raw.history) && raw.total_cost_cents !== summedCost) {
    errors.push("total_cost_cents must equal the sum of history costs");
  }

  if (raw.best_value !== null && !isFiniteNumber(raw.best_value)) errors.push("best_value must be finite or null");
  if (raw.best_parameters !== null) {
    if (!isRecord(raw.best_parameters) || Object.values(raw.best_parameters).some((value) => !isFiniteNumber(value))) {
      errors.push("best_parameters must be an object of finite numbers or null");
    } else if (objectiveValid) {
      const names = Object.keys((raw.objective as CampaignObjective).bounds).sort();
      const actualNames = Object.keys(raw.best_parameters).sort();
      if (actualNames.length !== names.length || actualNames.some((name, position) => name !== names[position])) {
        errors.push("best_parameters must match objective bounds");
      }
    }
  }
  if ((raw.best_value === null) !== (raw.best_parameters === null)) {
    errors.push("best_value and best_parameters must both be set or both be null");
  }
  if (history.length === 0 && raw.best_value !== null) errors.push("best_value must be null when history is empty");
  if (history.length > 0 && raw.best_value !== null && raw.best_parameters !== null && isRecord(raw.best_parameters)) {
    const matches = history.some((experiment) =>
      isRecord(experiment)
      && experiment.value === raw.best_value
      && isRecord(experiment.parameters)
      && sameParameters(experiment.parameters as Record<string, number>, raw.best_parameters as Record<string, number>));
    if (!matches) errors.push("best_value and best_parameters must match a history entry");
  }

  if (raw.stopped_reason !== null && !isStopReason(raw.stopped_reason)) errors.push("stopped_reason is unknown");
  if (raw.report_sha256 !== null && (typeof raw.report_sha256 !== "string" || !SHA256_HEX.test(raw.report_sha256))) {
    errors.push("report_sha256 must be lowercase sha256 hex or null");
  }
  if (raw.status === "running") {
    if (raw.stopped_reason !== null) errors.push("running state must not have a stopped_reason");
    if (raw.report_sha256 !== null) errors.push("running state must not have a report_sha256");
  } else if (raw.status === "completed") {
    if (raw.stopped_reason === null) errors.push("completed state requires a stopped_reason");
    if (raw.report_sha256 === null) errors.push("completed state requires a report_sha256");
  }

  if (!Array.isArray(raw.event_log)) {
    errors.push("event_log must be an array");
  } else {
    raw.event_log.forEach((entry, index) => {
      if (!isRecord(entry)) {
        errors.push(`event_log[${index}] must be an object`);
        return;
      }
      if (!isNonEmptyString(entry.type)) errors.push(`event_log[${index}].type must be a non-empty string`);
      if (!isRecord(entry.payload)) errors.push(`event_log[${index}].payload must be an object`);
    });
  }
  return errors;
}

function computeBest(
  objective: CampaignObjective,
  history: readonly ExperimentResult[],
): { best_value: number | null; best_parameters: Readonly<Record<string, number>> | null } {
  let best: ExperimentResult | null = null;
  for (const experiment of history) {
    const improved = best === null
      || (objective.direction === "maximize" ? experiment.value > best.value : experiment.value < best.value);
    if (improved) best = experiment;
  }
  return {
    best_value: best?.value ?? null,
    best_parameters: best === null ? null : { ...best.parameters },
  };
}

function reconstructLegacyEvents(
  history: readonly ExperimentResult[],
  objective: CampaignObjective,
  stoppedReason: CampaignStopReason | null,
  bestValue: number | null,
  totalCost: number,
): CampaignLogEntry[] {
  const entries: CampaignLogEntry[] = [];
  let bestSoFar: ExperimentResult | null = null;
  history.forEach((experiment, index) => {
    entries.push({
      type: "experiment_proposed",
      payload: {
        proposal_id: `legacy-${String(index + 1).padStart(6, "0")}`,
        parameters: { ...experiment.parameters },
        rationale: "Migrated from legacy campaign state.",
      },
    });
    const improved = bestSoFar === null
      || (objective.direction === "maximize" ? experiment.value > bestSoFar.value : experiment.value < bestSoFar.value);
    if (improved) bestSoFar = experiment;
    entries.push({
      type: "experiment_completed",
      payload: {
        experiment_id: experiment.experiment_id,
        value: experiment.value,
        cost_cents: experiment.cost_cents,
        improved,
      },
    });
  });
  if (stoppedReason !== null) {
    entries.push({
      type: "campaign_completed",
      payload: {
        best_value: bestValue,
        total_cost_cents: totalCost,
        stopped_reason: stoppedReason,
      },
    });
  }
  return entries;
}

function buildLegacyReport(
  policy: OptimizationPolicy,
  history: readonly ExperimentResult[],
  bestValue: number | null,
  bestParameters: Readonly<Record<string, number>> | null,
  totalCost: number,
  stoppedReason: CampaignStopReason,
): Record<string, unknown> {
  return {
    policy,
    experiments: history,
    best_value: bestValue,
    best_parameters: bestParameters,
    total_cost_cents: totalCost,
    stopped_reason: stoppedReason,
  };
}

/**
 * Migrate a legacy v1 state, or validate and clone a current v2 state.
 * Migration is pure and deterministic; the same legacy bytes always yield the
 * same v2 state.
 */
export function migrateCampaignState(raw: unknown): CampaignRunState {
  if (!isRecord(raw)) {
    throw new CampaignStateError("CAMPAIGN_STATE_MIGRATION", "Campaign state must be an object");
  }
  if (raw.schema === CAMPAIGN_STATE_SCHEMA && raw.schema_version === CAMPAIGN_STATE_VERSION) {
    const errors = validateCampaignRunState(raw);
    if (errors.length > 0) {
      throw new CampaignStateError("CAMPAIGN_STATE_INVALID", `Invalid campaign state: ${errors.join("; ")}`, { errors });
    }
    return structuredClone(raw) as unknown as CampaignRunState;
  }
  if (raw.schema !== LEGACY_CAMPAIGN_STATE_SCHEMA_V1) {
    throw new CampaignStateError(
      "CAMPAIGN_STATE_MIGRATION",
      `Unsupported campaign state schema: ${String(raw.schema)}`,
      { schema: raw.schema },
    );
  }

  const errors: string[] = [];
  if (!isNonEmptyString(raw.campaign_id)) errors.push("campaign_id must be a non-empty string");
  const objectiveErrors = validateCampaignObjective(raw.objective);
  errors.push(...objectiveErrors.map((error) => `objective: ${error}`));
  if (!isPolicy(raw.policy)) errors.push("policy is unknown");
  if (!Number.isInteger(raw.seed) || (raw.seed as number) < 0) errors.push("seed must be a non-negative integer");
  if (!isTimestamp(raw.started_at)) errors.push("started_at must be an ISO timestamp");
  if (objectiveErrors.length === 0) validateHistory(raw.objective as CampaignObjective, raw.history, errors);
  else if (!Array.isArray(raw.history)) errors.push("history must be an array");
  if (errors.length > 0) {
    throw new CampaignStateError("CAMPAIGN_STATE_MIGRATION", `Invalid legacy campaign state: ${errors.join("; ")}`, { errors });
  }

  const objective = raw.objective as CampaignObjective;
  const history = structuredClone(raw.history as ExperimentResult[]);
  const policy = raw.policy as OptimizationPolicy;
  const totalCost = history.reduce((total, experiment) => total + experiment.cost_cents, 0);
  const best = computeBest(objective, history);
  const legacyStatus = raw.status === "completed" || isStopReason(raw.stopped_reason);
  const stoppedReason: CampaignStopReason | null = isStopReason(raw.stopped_reason)
    ? raw.stopped_reason
    : legacyStatus
      ? "budget_experiments"
      : null;
  const status = legacyStatus ? "completed" : "running";
  const agent = isNonEmptyString(raw.agent) ? raw.agent : "dirgha-lab-campaign";
  const policyVersion = isNonEmptyString(raw.policy_version) ? raw.policy_version : "0.1.0";
  const harnessVersion = isNonEmptyString(raw.harness_version) ? raw.harness_version : "0.1.0";
  const reportSha = status === "completed" && stoppedReason !== null
    ? digest(buildLegacyReport(policy, history, best.best_value, best.best_parameters, totalCost, stoppedReason))
    : null;
  const migrated: CampaignRunState = {
    schema: CAMPAIGN_STATE_SCHEMA,
    schema_version: CAMPAIGN_STATE_VERSION,
    campaign_id: raw.campaign_id as string,
    objective,
    policy,
    seed: raw.seed as number,
    agent,
    policy_version: policyVersion,
    harness_version: harnessVersion,
    started_at: raw.started_at as string,
    status,
    history,
    total_cost_cents: totalCost,
    best_value: best.best_value,
    best_parameters: best.best_parameters,
    stopped_reason: stoppedReason,
    event_log: reconstructLegacyEvents(history, objective, stoppedReason, best.best_value, totalCost),
    report_sha256: reportSha,
  };
  const migratedErrors = validateCampaignRunState(migrated);
  if (migratedErrors.length > 0) {
    throw new CampaignStateError(
      "CAMPAIGN_STATE_MIGRATION",
      `Migrated campaign state is invalid: ${migratedErrors.join("; ")}`,
      { errors: migratedErrors },
    );
  }
  return migrated;
}

export function serializeCampaignState(state: CampaignRunState): string {
  const errors = validateCampaignRunState(state);
  if (errors.length > 0) {
    throw new CampaignStateError("CAMPAIGN_STATE_INVALID", `Invalid campaign state: ${errors.join("; ")}`, { errors });
  }
  return `${JSON.stringify(state, null, 2)}\n`;
}

let tempCounter = 0;

/** Atomically persist a campaign state with temp file + fsync + rename. */
export function saveCampaignState(path: string, state: CampaignRunState): void {
  if (!isNonEmptyString(path)) throw new CampaignStateError("CAMPAIGN_STATE_IO", "path must be a non-empty string");
  const text = serializeCampaignState(state);
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${tempCounter++}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "w");
    writeSync(fd, text, null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Preserve the original failure.
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // The temp file may not exist.
    }
    throw new CampaignStateError(
      "CAMPAIGN_STATE_IO",
      `Failed to save campaign state to ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { path },
    );
  }
}

/** Load a campaign state, migrating legacy files to the current schema. */
export function loadCampaignState(path: string): CampaignRunState {
  if (!isNonEmptyString(path)) throw new CampaignStateError("CAMPAIGN_STATE_IO", "path must be a non-empty string");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new CampaignStateError(
      "CAMPAIGN_STATE_IO",
      `Failed to read campaign state from ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { path },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CampaignStateError(
      "CAMPAIGN_STATE_INVALID",
      `Campaign state at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { path },
    );
  }
  return migrateCampaignState(parsed);
}

/** Restore a validated backup over a target atomically. */
export function restoreCampaignState(backupPath: string, targetPath: string): CampaignRunState {
  const restored = loadCampaignState(backupPath);
  saveCampaignState(targetPath, restored);
  return restored;
}
