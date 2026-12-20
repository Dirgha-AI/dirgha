/**
 * Play staged-rollout gate logic.
 *
 * Rollout moves through fixed percentage stages. A stage advances only when
 * the reliability gate has enough evidence and passes, the push SLO (when
 * supplied) passes, and the stage has been observed for the minimum window.
 * A crash-free/ANR breach halts the rollout; a halt is sticky in the
 * controller so a later lucky sample cannot silently resume a bad build -
 * a person has to reset it after a rollback.
 */

import { evaluateReliabilityGate } from "./reliability.ts";
import type {
  ReliabilityGateResult,
  ReliabilityThresholds,
  SessionRecord,
} from "./reliability.ts";
import { evaluatePushSlo } from "./push-slo.ts";
import type {
  PushDeliveryRecord,
  PushSloResult,
  PushSloThresholds,
} from "./push-slo.ts";

export interface RolloutStage {
  id: string;
  /** Percentage of production users served; 0 for internal/closed tracks. */
  percent: number;
}

export const PLAY_ROLLOUT_STAGES: readonly RolloutStage[] = [
  { id: "internal", percent: 0 },
  { id: "closed-testing", percent: 0 },
  { id: "production-5", percent: 5 },
  { id: "production-20", percent: 20 },
  { id: "production-50", percent: 50 },
  { id: "production-100", percent: 100 },
];

export type RolloutDecision = "advance" | "hold" | "halt";

export interface RolloutHealth {
  sessions: readonly SessionRecord[];
  /** Optional: when present, a push SLO breach holds the rollout. */
  push?: readonly PushDeliveryRecord[];
  at?: number;
}

export interface RolloutSignals {
  reliability: ReliabilityGateResult;
  push: PushSloResult | null;
}

export interface RolloutEvaluation {
  decision: RolloutDecision;
  stage: RolloutStage;
  nextStage: RolloutStage | null;
  reasons: string[];
  signals: RolloutSignals;
  at: number;
}

export interface RolloutOptions {
  stages?: readonly RolloutStage[];
  reliability?: ReliabilityThresholds;
  push?: PushSloThresholds;
  /** Minimum time on a stage before it may advance. */
  minStageDurationMs?: number;
  now?: () => number;
}

function validatedStages(stages: readonly RolloutStage[]): RolloutStage[] {
  if (stages.length === 0) throw new Error("rollout needs at least one stage");
  let previous = -1;
  return stages.map((stage) => {
    if (!stage.id || stage.percent < 0 || stage.percent > 100) {
      throw new Error(`invalid rollout stage: ${JSON.stringify(stage)}`);
    }
    if (stage.percent < previous) {
      throw new Error("rollout stages must not decrease in percentage");
    }
    previous = stage.percent;
    return { id: stage.id, percent: stage.percent };
  });
}

/**
 * Evaluate one stage. `halted` makes a previous halt sticky.
 */
export function evaluateRollout(input: {
  stageIndex: number;
  stageStartedAt: number;
  health: RolloutHealth;
  options?: RolloutOptions;
  halted?: boolean;
}): RolloutEvaluation {
  const options = input.options ?? {};
  const stages = validatedStages(options.stages ?? PLAY_ROLLOUT_STAGES);
  const index = Math.min(Math.max(0, input.stageIndex), stages.length - 1);
  const stage = stages[index];
  const at = input.health.at ?? (options.now ?? Date.now)();

  const reliability = evaluateReliabilityGate(
    input.health.sessions,
    options.reliability,
  );
  const push =
    input.health.push !== undefined
      ? evaluatePushSlo(input.health.push, options.push)
      : null;

  const reasons: string[] = [];
  const enoughData =
    reliability.checks.find((check) => check.id === "data-sufficiency")
      ?.pass ?? false;
  const crashFree = reliability.checks.find(
    (check) => check.id === "crash-free",
  );
  const anr = reliability.checks.find((check) => check.id === "anr");

  if (input.halted) {
    return {
      decision: "halt",
      stage,
      nextStage: null,
      reasons: ["rollout is halted; reset after rollback"],
      signals: { reliability, push },
      at,
    };
  }

  if (enoughData && (!crashFree?.pass || !anr?.pass)) {
    if (!crashFree?.pass) reasons.push("crash-free gate breached");
    if (!anr?.pass) reasons.push("ANR gate breached");
    return {
      decision: "halt",
      stage,
      nextStage: null,
      reasons,
      signals: { reliability, push },
      at,
    };
  }

  if (!enoughData) reasons.push("insufficient session evidence");

  if (push && !push.pass) {
    reasons.push(`push SLO not met (${push.reason})`);
  }

  const minDuration = options.minStageDurationMs ?? 0;
  const elapsed = Math.max(0, at - input.stageStartedAt);
  if (elapsed < minDuration) {
    reasons.push("stage observation window not elapsed");
  }

  if (reasons.length > 0) {
    return {
      decision: "hold",
      stage,
      nextStage: null,
      reasons,
      signals: { reliability, push },
      at,
    };
  }

  if (index === stages.length - 1) {
    return {
      decision: "hold",
      stage,
      nextStage: null,
      reasons: ["full rollout reached"],
      signals: { reliability, push },
      at,
    };
  }

  return {
    decision: "advance",
    stage,
    nextStage: stages[index + 1],
    reasons: ["gates passed"],
    signals: { reliability, push },
    at,
  };
}

export interface RolloutControllerOptions extends RolloutOptions {
  initialStageIndex?: number;
  /** Bound on retained evaluations. */
  maxHistory?: number;
}

export class RolloutController {
  private readonly options: RolloutControllerOptions;
  private readonly stages: RolloutStage[];
  private index: number;
  private startedAt: number;
  private halted = false;
  private readonly evaluations: RolloutEvaluation[] = [];

  constructor(options: RolloutControllerOptions = {}) {
    this.options = options;
    this.stages = validatedStages(options.stages ?? PLAY_ROLLOUT_STAGES);
    this.index = Math.min(
      Math.max(0, options.initialStageIndex ?? 0),
      this.stages.length - 1,
    );
    this.startedAt = (options.now ?? Date.now)();
  }

  get stage(): RolloutStage {
    return this.stages[this.index];
  }

  get isHalted(): boolean {
    return this.halted;
  }

  evaluate(health: RolloutHealth): RolloutEvaluation {
    const result = evaluateRollout({
      stageIndex: this.index,
      stageStartedAt: this.startedAt,
      health,
      options: this.options,
      halted: this.halted,
    });

    if (result.decision === "halt") this.halted = true;
    if (result.decision === "advance" && result.nextStage) {
      this.index = Math.min(this.index + 1, this.stages.length - 1);
      this.startedAt = result.at;
    }

    this.evaluations.push(result);
    const max = Math.max(1, this.options.maxHistory ?? 50);
    while (this.evaluations.length > max) this.evaluations.shift();
    return result;
  }

  history(): RolloutEvaluation[] {
    return this.evaluations.map((entry) => ({ ...entry }));
  }

  /** Clear a halt (only after the bad build was rolled back). */
  reset(stageIndex = 0, at?: number): void {
    this.index = Math.min(Math.max(0, stageIndex), this.stages.length - 1);
    this.startedAt = at ?? (this.options.now ?? Date.now)();
    this.halted = false;
  }
}
