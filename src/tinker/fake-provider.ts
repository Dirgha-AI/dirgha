/**
 * tinker/fake-provider.ts — the provider port, and its fake implementation.
 *
 * `TrainingProvider` is the only way the recipe runner reaches training
 * capacity. The live implementation (`KilnTrainingProvider` in
 * `kiln-provider.ts`) runs TRL SFTTrainer on the local box behind this port;
 * this module remains its deterministic, offline counterpart.
 *
 * `FakeTrainingProvider` is deterministic and offline: it derives a
 * training log of step losses and eval metrics from the recipe and dataset
 * digests, so the same inputs always produce the same artifact digest. It
 * must be impossible to confuse with a real run — every result carries the
 * stamp `synthetic-fake-provider`, the receipt binds that stamp, and
 * verification refuses any artifact without it.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../safety/lokahi-crypto.js";
import type { TinkerRecipe } from "./recipe.js";

/** Stamp on every artifact the fake provider produces. Verification requires it. */
export const FAKE_TRAINING_PROVIDER_STAMP = "synthetic-fake-provider" as const;

export interface TrainingLogStep {
  step: number;
  loss: number;
}

export interface EvalMetricResult {
  metric: string;
  value: number;
}

/** Effective trainer arguments: plain scalar data only, as the receipt allows. */
export type TrainerArgValue = string | number | boolean | null;
export type TrainerArgs = Record<string, TrainerArgValue>;

export interface TrainingRunInput {
  recipe: TinkerRecipe;
  recipeDigest: string;
  jobId: string;
  now: Date;
}

export interface TrainingRunResult {
  /** `fake` for the offline provider, `kiln` for the live trainer adapter. */
  providerId: string;
  /** `synthetic-fake-provider` (fake) or `kiln-trl-<version>` (live). */
  stamp: string;
  /** Claimed artifact digest (`sha256:<64 hex>`), deterministic in the inputs. */
  artifactDigest: string;
  trainingLog: TrainingLogStep[];
  evalResults: EvalMetricResult[];
  /** Effective trainer arguments the live trainer ran with (absent for the fake provider). */
  trainerArgs?: TrainerArgs;
  /** Metered GPU-seconds (fake: from the recipe's low estimate). */
  gpuSeconds: number;
  startedAt: string;
  endedAt: string;
}

/**
 * The provider port. `live` is true only for a provider that executes a
 * real trainer (kiln); the fake provider is always offline and unstamped
 * as anything but fake.
 */
export interface TrainingProvider {
  readonly id: string;
  readonly live: boolean;
  run(input: TrainingRunInput): Promise<TrainingRunResult>;
}

/** Training steps per epoch in the fake log. Fixed so reruns are comparable. */
const STEPS_PER_EPOCH = 20;

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Deterministic pseudo-loss in [0, 1) derived from a digest and a label. */
function unitFromHash(digestSeed: string, label: string): number {
  const hex = sha256Hex(`${digestSeed}:${label}`).slice(0, 8);
  return parseInt(hex, 16) / 0xffffffff;
}

/**
 * Deterministic offline provider. It records every submission it receives so
 * a refusal can be proven to have made zero provider calls, and it shares no
 * state between instances.
 */
export class FakeTrainingProvider implements TrainingProvider {
  readonly id = "fake";
  readonly live = false;
  readonly submissions: TrainingRunInput[] = [];

  async run(input: TrainingRunInput): Promise<TrainingRunResult> {
    this.submissions.push(input);
    const { recipe, recipeDigest } = input;
    const epochs = Number(recipe.methodParams.epochs);
    const totalSteps = epochs * STEPS_PER_EPOCH;
    const decay = Math.max(1, totalSteps / 3);

    const trainingLog: TrainingLogStep[] = [];
    let finalLoss = 0;
    for (let step = 1; step <= totalSteps; step += 1) {
      const jitter = unitFromHash(recipeDigest, `loss:${step}`) * 0.05;
      const loss = round6(2.5 * Math.exp(-step / decay) + jitter);
      trainingLog.push({ step, loss });
      finalLoss = loss;
    }

    const evalLoss = round6(finalLoss * 1.1);
    const accuracy = round6(
      0.5 + unitFromHash(`${recipeDigest}:${recipe.datasetDigest}`, "accuracy") * 0.5,
    );
    const evalResults: EvalMetricResult[] = [
      { metric: "eval_loss", value: evalLoss },
      { metric: "accuracy", value: accuracy },
      { metric: "perplexity", value: round6(Math.exp(evalLoss)) },
    ];

    const artifactDigest = `sha256:${sha256Hex(
      canonicalizeJcs({
        stamp: FAKE_TRAINING_PROVIDER_STAMP,
        recipeDigest,
        baseModelRevisionDigest: recipe.baseModelRevisionDigest,
        datasetDigest: recipe.datasetDigest,
        method: recipe.method,
        seed: recipe.seed,
        finalLoss,
        evalResults,
      } as unknown as Record<string, unknown>),
    )}`;

    const gpuSeconds = Math.round(recipe.estimatedGpuHours.gpuHoursLow * 3600);
    const endedAtMs = input.now.getTime();

    return {
      providerId: "fake",
      stamp: FAKE_TRAINING_PROVIDER_STAMP,
      artifactDigest,
      trainingLog,
      evalResults,
      gpuSeconds,
      startedAt: new Date(endedAtMs - gpuSeconds * 1000).toISOString(),
      endedAt: new Date(endedAtMs).toISOString(),
    };
  }
}

/** SHA-256 over the canonical training log, so a receipt binds the exact log. */
export function trainingLogDigest(trainingLog: TrainingLogStep[]): string {
  return sha256Hex(
    canonicalizeJcs({ trainingLog } as unknown as Record<string, unknown>),
  );
}
