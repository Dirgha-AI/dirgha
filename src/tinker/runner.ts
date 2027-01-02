/**
 * tinker/runner.ts — recipe → admitted GPU job → fake run → receipt.
 *
 * The deterministic outer loop of a Tinker Lab run:
 *
 *   1. The recipe document is validated (closed allowlists, digests only).
 *   2. The recipe becomes a GPU job only through the existing admission
 *      gate in `src/gpu/admission.ts` — signed offer, reproduced benchmark,
 *      capacity proof, price ceiling, terms attestation, in that order.
 *      There is no second admission path: a refusal here carries the
 *      gate's check id and reason verbatim, and the provider is never
 *      called.
 *   3. The cost estimate (GPU-hours × the admitted offer's rate, shown as
 *      a range and labelled an estimate) is checked against the recipe's
 *      max spend. An estimate above the cap refuses before any provider
 *      call.
 *   4. For a live provider (`KilnTrainingProvider`), the licence gate runs
 *      before admission: a missing record or an unpermitted model/dataset
 *      licence refuses with `licence_gate`, so the provider is never called.
 *   5. The training provider port runs. `FakeTrainingProvider` stamps its
 *      artifacts `synthetic-fake-provider`; the live kiln trainer stamps
 *      `kiln-trl-<version>`. A stamp that does not match the provider's own
 *      kind fails closed.
 *   6. A signed, offline-verifiable receipt binds the recipe digest, the
 *      artifact digest, eval results and quoted/actual cost.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  gpuJobIdFromDigest,
  gpuJobSpecDigest,
  validateGpuJobSpec,
  GPU_JOB_SCHEMA_VERSION,
  type GpuJobSpec,
} from "../gpu/job-spec.js";
import {
  admitCapacityOffer,
  type AdmissionDecision,
  type HarnessRun,
} from "../gpu/admission.js";
import { roundUsd } from "../gpu/cost-ledger.js";
import {
  tinkerRecipeDigest,
  validateTinkerRecipe,
  type TinkerRecipe,
} from "./recipe.js";
import {
  FAKE_TRAINING_PROVIDER_STAMP,
  FakeTrainingProvider,
  trainingLogDigest,
  type TrainingProvider,
  type TrainingRunResult,
} from "./fake-provider.js";
import { isKilnLiveStamp, KilnProviderError } from "./kiln-provider.js";
import {
  checkTrainingLicence,
  validateLicenceRecord,
  type KilnLicenceEntry,
} from "./licence.js";
import {
  buildTinkerReceipt,
  type TinkerCostEstimate,
  type TinkerJobReceipt,
} from "./receipt.js";

export interface RunRecipeInput {
  recipe: unknown;
  offer: unknown;
  /** Partner public keys, keyed by provider id. A missing key is a gate refusal. */
  partnerPublicKeys: Record<string, string>;
  /** Absent means the benchmark was not re-run, which is a gate refusal. */
  harnessRun?: HarnessRun;
  priceCeilingUsdPerGpuHour: number;
  /** Ed25519 private key for the receipt. Runs always sign. */
  signingKeyPem: string;
  /** Defaults to a fresh `FakeTrainingProvider`. */
  provider?: TrainingProvider;
  /** Licence record; required when the provider is live (fail closed). */
  licenceRecord?: unknown;
  now?: Date;
}

export type RunRecipeStatus = "refused" | "completed";

export interface RunRecipeResult {
  status: RunRecipeStatus;
  jobId?: string;
  recipeDigest?: string;
  jobSpecDigest?: string;
  /** The gate check, `spend_cap`, or recipe/job validation that refused. */
  refusedBy?: string;
  reason?: string;
  errors?: string[];
  decision?: AdmissionDecision;
  estimate?: TinkerCostEstimate;
  /** Licence entries that admitted a live run. */
  licences?: { baseModel: KilnLicenceEntry; dataset: KilnLicenceEntry };
  run?: TrainingRunResult;
  receipt?: TinkerJobReceipt;
}

/**
 * The cost estimate for a recipe at an offer rate: GPU-hours × rate at both
 * bounds of the caller's range, rounded once. This is an estimate derived
 * from the admission offer's price — never a measurement.
 */
export function estimateRecipeCost(
  recipe: TinkerRecipe,
  priceUsdPerGpuHour: number,
): TinkerCostEstimate {
  const { gpuHoursLow, gpuHoursHigh } = recipe.estimatedGpuHours;
  return {
    kind: "estimate",
    basis: "estimated_gpu_hours_x_offer_price",
    lowUsd: roundUsd(gpuHoursLow * priceUsdPerGpuHour),
    highUsd: roundUsd(gpuHoursHigh * priceUsdPerGpuHour),
    priceUsdPerGpuHour,
    gpuHoursLow,
    gpuHoursHigh,
  };
}

/**
 * Derive the admitted GPU job document for a recipe. The job's model is the
 * base model pinned to its exact revision digest, the input is the dataset
 * digest, and the task class is `fine-tuning` — the terms check in the gate
 * therefore governs training work explicitly.
 */
export function recipeToGpuJobSpec(recipe: TinkerRecipe): GpuJobSpec {
  const revisionHex = recipe.baseModelRevisionDigest.slice("sha256:".length);
  return {
    schemaVersion: GPU_JOB_SCHEMA_VERSION,
    model: `${recipe.baseModel}@${revisionHex}`,
    taskClass: "fine-tuning",
    inputRef: recipe.datasetDigest,
    maxSpendUsd: recipe.maxSpendUsd,
    deadline: recipe.deadline,
    region: recipe.region,
    idempotencyKey: recipe.idempotencyKey,
    estimatedGpuSeconds: Math.max(1, Math.ceil(recipe.estimatedGpuHours.gpuHoursLow * 3600)),
  };
}

/**
 * Run one recipe. Every refusal returns before the provider port is called,
 * so a refused run makes zero provider calls and spends nothing.
 */
export async function runRecipe(input: RunRecipeInput): Promise<RunRecipeResult> {
  const now = input.now ?? new Date();
  const provider = input.provider ?? new FakeTrainingProvider();

  const recipeValidation = validateTinkerRecipe(input.recipe, { now });
  if (!recipeValidation.valid || !recipeValidation.recipe) {
    return {
      status: "refused",
      refusedBy: "invalid_recipe",
      reason: recipeValidation.errors.join(";"),
      errors: recipeValidation.errors,
    };
  }
  const recipe = recipeValidation.recipe;
  const recipeDigest = tinkerRecipeDigest(recipe);

  const jobSpec = recipeToGpuJobSpec(recipe);
  const jobValidation = validateGpuJobSpec(jobSpec, { now });
  if (!jobValidation.valid || !jobValidation.spec) {
    return {
      status: "refused",
      refusedBy: "invalid_job_spec",
      reason: jobValidation.errors.join(";"),
      errors: jobValidation.errors,
      recipeDigest,
    };
  }
  const spec = jobValidation.spec;
  const jobSpecDigest = gpuJobSpecDigest(spec);
  const jobId = gpuJobIdFromDigest(jobSpecDigest);

  // A live provider only runs under a licence record: the gate sits before
  // admission so a refused run is never admitted and never calls the trainer.
  let admittedLicences: { baseModel: KilnLicenceEntry; dataset: KilnLicenceEntry } | undefined;
  if (provider.live) {
    const licenceValidation = validateLicenceRecord(input.licenceRecord);
    if (!licenceValidation.valid || !licenceValidation.record) {
      return {
        status: "refused",
        jobId,
        recipeDigest,
        jobSpecDigest,
        refusedBy: "licence_gate",
        reason: licenceValidation.errors.join(";") || "licence_record_missing",
        errors: licenceValidation.errors,
      };
    }
    const licence = checkTrainingLicence(licenceValidation.record, {
      baseModel: recipe.baseModel,
      datasetRef: recipe.datasetRef,
    });
    if (!licence.allowed || !licence.baseModel || !licence.dataset) {
      return {
        status: "refused",
        jobId,
        recipeDigest,
        jobSpecDigest,
        refusedBy: "licence_gate",
        reason: licence.reason ?? "licence_gate_refused",
      };
    }
    admittedLicences = { baseModel: licence.baseModel, dataset: licence.dataset };
  }

  const decision = admitCapacityOffer({
    offer: input.offer,
    job: spec,
    specDigest: jobSpecDigest,
    partnerPublicKeys: input.partnerPublicKeys,
    ...(input.harnessRun ? { harnessRun: input.harnessRun } : {}),
    priceCeilingUsdPerGpuHour: input.priceCeilingUsdPerGpuHour,
    now,
  });

  if (decision.verdict !== "ALLOW" || !decision.offer) {
    return {
      status: "refused",
      jobId,
      recipeDigest,
      jobSpecDigest,
      decision,
      ...(decision.refusedBy ? { refusedBy: decision.refusedBy } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
    };
  }

  const offer = decision.offer;
  const benchmarkDigest = decision.benchmarkDigest;
  if (!benchmarkDigest) {
    // An ALLOW without the admitting run's digest cannot bind a receipt to
    // a reproduced benchmark; fail closed instead.
    return {
      status: "refused",
      jobId,
      recipeDigest,
      jobSpecDigest,
      decision,
      refusedBy: "reproduced_benchmark",
      reason: "benchmark_digest_missing",
    };
  }

  const estimate = estimateRecipeCost(recipe, offer.priceUsdPerGpuHour);
  if (estimate.highUsd > recipe.maxSpendUsd) {
    return {
      status: "refused",
      jobId,
      recipeDigest,
      jobSpecDigest,
      decision,
      estimate,
      refusedBy: "spend_cap",
      reason: `spend_cap_exceeded:estimate_high_${estimate.highUsd}>max_${recipe.maxSpendUsd}`,
    };
  }

  let run: TrainingRunResult;
  try {
    run = await provider.run({ recipe, recipeDigest, jobId, now });
  } catch (error) {
    if (error instanceof KilnProviderError) {
      return {
        status: "refused",
        jobId,
        recipeDigest,
        jobSpecDigest,
        decision,
        estimate,
        refusedBy: "kiln_provider",
        reason: error.reason,
      };
    }
    throw error;
  }

  const stampProblem = stampMismatch(provider, run);
  if (stampProblem) {
    // A fake artifact must carry the fake stamp; a live artifact must carry
    // the kiln live stamp and name the provider that produced it.
    return {
      status: "refused",
      jobId,
      recipeDigest,
      jobSpecDigest,
      decision,
      estimate,
      refusedBy: "unstamped_artifact",
      reason: `artifact_stamp_invalid:${stampProblem}`,
      run,
    };
  }

  const quotedUsd = estimate.highUsd;
  const actualUsd = roundUsd((offer.priceUsdPerGpuHour * run.gpuSeconds) / 3600);

  const receipt: TinkerJobReceipt = buildTinkerReceipt(
    {
      recipeDigest,
      jobSpecDigest,
      baseModelRevisionDigest: recipe.baseModelRevisionDigest,
      datasetDigest: recipe.datasetDigest,
      providerId: offer.providerId,
      trainingProviderId: run.providerId,
      offerId: offer.offerId,
      benchmarkDigest,
      stamp: run.stamp,
      artifactDigest: run.artifactDigest,
      trainingLogDigest: trainingLogDigest(run.trainingLog),
      evalResults: run.evalResults,
      ...(run.trainerArgs ? { trainerArgs: run.trainerArgs } : {}),
      cost: {
        currency: "USD",
        quotedUsd,
        actualUsd,
        deltaUsd: roundUsd(actualUsd - quotedUsd),
        estimate,
      },
      outcome: "completed",
      startedAt: run.startedAt,
      endedAt: run.endedAt,
    },
    { privateKeyPem: input.signingKeyPem },
  );

  return {
    status: "completed",
    jobId,
    recipeDigest,
    jobSpecDigest,
    decision,
    estimate,
    ...(admittedLicences ? { licences: admittedLicences } : {}),
    run,
    receipt,
  };
}

function stampMismatch(provider: TrainingProvider, run: TrainingRunResult): string | null {
  if (provider.live) {
    if (run.providerId !== provider.id) return `provider_id:${run.providerId}`;
    if (!isKilnLiveStamp(run.stamp)) return run.stamp;
    return null;
  }
  if (run.providerId !== "fake") return `provider_id:${run.providerId}`;
  if (run.stamp !== FAKE_TRAINING_PROVIDER_STAMP) return run.stamp;
  return null;
}
