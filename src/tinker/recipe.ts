/**
 * tinker/recipe.ts — versioned, validated fine-tuning recipe documents.
 *
 * A recipe is data, not code: the base model and dataset are pinned by
 * digest, the training method is parameters (`lora|qlora|sft` as scalar
 * data), never a script, callback or shell string. The allowlist is closed
 * at every level — an unknown field, an unknown method parameter, or a
 * string value that could carry code is a rejection, not a default.
 *
 * The recipe digest is SHA-256 over the RFC 8785 canonical form (the same
 * primitives `src/gpu/job-spec.ts` uses, via `src/safety/lokahi-crypto.ts`),
 * so the same document always derives the same digest and the same rerun
 * targets the same artifact digest.
 *
 * The recipe only names parameters as data. The live provider
 * (`kiln-provider.ts`) runs TRL behind the `TrainingProvider` port; Unsloth
 * and Axolotl remain other maintained frameworks the same port can carry.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../safety/lokahi-crypto.js";

export const TINKER_RECIPE_SCHEMA_VERSION = "dirgha.tinker-recipe.v1" as const;

export type TinkerMethod = "lora" | "qlora" | "sft";

export type TinkerMethodParamValue = string | number | boolean | string[];

export interface TinkerRecipeEstimate {
  /** Lower bound of the caller's GPU-hour estimate. An estimate, never a measurement. */
  gpuHoursLow: number;
  /** Upper bound. The spend-cap check uses this bound. */
  gpuHoursHigh: number;
}

export interface TinkerRecipe {
  schemaVersion: typeof TINKER_RECIPE_SCHEMA_VERSION;
  /** Repository id, e.g. `meta-llama/Llama-3.1-8B-Instruct` (no revision suffix). */
  baseModel: string;
  /** Exact base-model revision, pinned by content digest (`sha256:<64 hex>`). */
  baseModelRevisionDigest: string;
  /** Dataset reference (a name or URI-shaped string, never a command). */
  datasetRef: string;
  /** Dataset content digest (`sha256:<64 hex>`). */
  datasetDigest: string;
  method: TinkerMethod;
  /** Method parameters as data: scalars and enum-string lists only, closed per method. */
  methodParams: Record<string, TinkerMethodParamValue>;
  seed: number;
  /** Registered eval suite the run is scored against. */
  evalSuiteRef: string;
  /** Hard ceiling in USD; an estimate above it refuses before any provider call. */
  maxSpendUsd: number;
  estimatedGpuHours: TinkerRecipeEstimate;
  /** Residency class the admitted capacity must cover (e.g. `IN`, `EU`, `US`). */
  region: string;
  /** ISO-8601 UTC instant by which the run must finish. */
  deadline: string;
  /** Caller-supplied key; the same key and document rerun idempotently. */
  idempotencyKey: string;
}

export interface TinkerRecipeValidation {
  valid: boolean;
  errors: string[];
  recipe?: TinkerRecipe;
}

const ALLOWED_FIELDS = new Set([
  "schemaVersion",
  "baseModel",
  "baseModelRevisionDigest",
  "datasetRef",
  "datasetDigest",
  "method",
  "methodParams",
  "seed",
  "evalSuiteRef",
  "maxSpendUsd",
  "estimatedGpuHours",
  "region",
  "deadline",
  "idempotencyKey",
]);

const ESTIMATE_FIELDS = new Set(["gpuHoursLow", "gpuHoursHigh"]);

const BASE_MODEL_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/;
const REGION_RE = /^[A-Z]{2,8}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
/** Strings that are data may never carry shell or code punctuation. */
const SHELL_CHARS_RE = /[\u0000-\u001f;|&`$()<>]/;
/** Enum-like parameter strings (module names, flags): identifiers only. */
const SAFE_PARAM_STRING_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const MAX_SEED = 2_147_483_647;
const MAX_ESTIMATE_HOURS = 8_760; // one year of GPU-hours is not an estimate

/**
 * Closed per-method parameter allowlists with the kind each value must have.
 * A parameter outside its method's list is `method_param_unknown`, so a
 * `command`- or `script`-shaped key can never ride along as data.
 */
type ParamKind =
  | "epochs"
  | "learningRate"
  | "batchSize"
  | "maxSeqLen"
  | "loraRank"
  | "loraAlpha"
  | "targetModules"
  | "quantizationBits"
  | "boolean";

const COMMON_PARAMS: Record<string, ParamKind> = {
  epochs: "epochs",
  learningRate: "learningRate",
  batchSize: "batchSize",
  maxSeqLen: "maxSeqLen",
  // Trainer knobs. Defaults are owned by the driver (train_sft.py), not by
  // TRL: SFTConfig turns gradient_checkpointing ON, which made the 500-step
  // run 40% slower (0.310 vs 0.222 s/step).
  // Measured on one A10G, Qwen2.5-1.5B LoRA r=16, batch 4, maxSeqLen 512,
  // 500 steps (plans/2027-01-02-unsloth-parity.md):
  //   gradientCheckpointing=false  0.222 s/step, 8.26 GB VRAM (default)
  //   gradientCheckpointing=true   0.310 s/step, 3.45 GB VRAM
  //   paddingFree=true (default)   0.208 s/step, 6.28 GB VRAM
  //   packing=true (opt-in)        1.45x wall per example vs new default;
  //                                disables
  //                                padding_free, packed step counts differ.
  gradientCheckpointing: "boolean",
  paddingFree: "boolean",
  packing: "boolean",
};

const METHOD_PARAMS: Record<TinkerMethod, Record<string, ParamKind>> = {
  lora: {
    ...COMMON_PARAMS,
    loraRank: "loraRank",
    loraAlpha: "loraAlpha",
    targetModules: "targetModules",
  },
  qlora: {
    ...COMMON_PARAMS,
    loraRank: "loraRank",
    loraAlpha: "loraAlpha",
    targetModules: "targetModules",
    quantizationBits: "quantizationBits",
    doubleQuant: "boolean",
  },
  sft: {
    ...COMMON_PARAMS,
  },
};

const REQUIRED_PARAMS: Record<TinkerMethod, string[]> = {
  lora: ["epochs", "learningRate", "batchSize", "loraRank"],
  qlora: ["epochs", "learningRate", "batchSize", "loraRank"],
  sft: ["epochs", "learningRate", "batchSize"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIntInRange(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isPositiveFinite(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validateParamValue(
  kind: ParamKind,
  value: unknown,
  key: string,
  errors: string[],
): boolean {
  switch (kind) {
    case "epochs":
      if (!isIntInRange(value, 1, 100)) errors.push(`method_param_invalid:${key}`);
      return isIntInRange(value, 1, 100);
    case "batchSize":
      if (!isIntInRange(value, 1, 4096)) errors.push(`method_param_invalid:${key}`);
      return isIntInRange(value, 1, 4096);
    case "maxSeqLen":
      if (!isIntInRange(value, 128, 1_048_576)) errors.push(`method_param_invalid:${key}`);
      return isIntInRange(value, 128, 1_048_576);
    case "loraRank":
      if (!isIntInRange(value, 1, 512)) errors.push(`method_param_invalid:${key}`);
      return isIntInRange(value, 1, 512);
    case "quantizationBits":
      if (value !== 4 && value !== 8) errors.push(`method_param_invalid:${key}`);
      return value === 4 || value === 8;
    case "learningRate":
    case "loraAlpha":
      if (!isPositiveFinite(value)) errors.push(`method_param_invalid:${key}`);
      return isPositiveFinite(value);
    case "boolean":
      if (typeof value !== "boolean") errors.push(`method_param_invalid:${key}`);
      return typeof value === "boolean";
    case "targetModules": {
      if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
        errors.push(`method_param_invalid:${key}`);
        return false;
      }
      for (const item of value) {
        if (typeof item !== "string" || !SAFE_PARAM_STRING_RE.test(item)) {
          // A module name carrying shell/code punctuation is code, not data.
          errors.push(`method_param_code_like:${key}`);
          return false;
        }
      }
      return true;
    }
  }
}

/**
 * Validate a recipe document. Fails closed: any unknown field (top-level,
 * estimate, or method parameter), wrong type, unpinned digest, past
 * deadline or code-shaped string is an error and no partially valid recipe
 * is returned.
 */
export function validateTinkerRecipe(
  raw: unknown,
  opts: { now?: Date } = {},
): TinkerRecipeValidation {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, errors: ["recipe_must_be_object"] };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FIELDS.has(key)) errors.push(`unknown_field:${key}`);
  }

  if (raw.schemaVersion !== TINKER_RECIPE_SCHEMA_VERSION) {
    errors.push(`schema_version_unsupported:${String(raw.schemaVersion)}`);
  }

  if (typeof raw.baseModel !== "string" || !BASE_MODEL_RE.test(raw.baseModel)) {
    errors.push("base_model_invalid: expected '<org>/<name>' (revision is the digest field)");
  } else if (SHELL_CHARS_RE.test(raw.baseModel)) {
    errors.push("shell_character_in:baseModel");
  }

  for (const field of ["baseModelRevisionDigest", "datasetDigest"] as const) {
    if (typeof raw[field] !== "string" || !DIGEST_RE.test(String(raw[field]))) {
      errors.push(`${field}_invalid: expected 'sha256:<64 hex>'`);
    }
  }

  for (const field of ["datasetRef", "evalSuiteRef"] as const) {
    if (typeof raw[field] !== "string" || !REF_RE.test(String(raw[field]))) {
      errors.push(`${field}_invalid: expected a plain reference string`);
    } else if (SHELL_CHARS_RE.test(String(raw[field]))) {
      errors.push(`shell_character_in:${field}`);
    }
  }

  const method = raw.method;
  if (method !== "lora" && method !== "qlora" && method !== "sft") {
    errors.push(`method_unsupported:${String(method)}`);
  }

  if (!isRecord(raw.methodParams)) {
    errors.push("method_params_invalid: expected an object of scalar data");
  } else if (method === "lora" || method === "qlora" || method === "sft") {
    const allowed = METHOD_PARAMS[method];
    for (const key of Object.keys(raw.methodParams)) {
      const kind = allowed[key];
      if (!kind) {
        errors.push(`method_param_unknown:${key}`);
        continue;
      }
      validateParamValue(kind, raw.methodParams[key], key, errors);
    }
    for (const required of REQUIRED_PARAMS[method]) {
      if (!(required in raw.methodParams)) {
        errors.push(`method_param_missing:${required}`);
      }
    }
  }

  if (!isIntInRange(raw.seed, 0, MAX_SEED)) {
    errors.push("seed_invalid: expected an integer between 0 and 2147483647");
  }

  if (!isPositiveFinite(raw.maxSpendUsd)) {
    errors.push("max_spend_invalid: expected a positive finite USD amount");
  }

  if (!isRecord(raw.estimatedGpuHours)) {
    errors.push("estimated_gpu_hours_invalid: expected {gpuHoursLow, gpuHoursHigh}");
  } else {
    for (const key of Object.keys(raw.estimatedGpuHours)) {
      if (!ESTIMATE_FIELDS.has(key)) errors.push(`unknown_field:estimatedGpuHours.${key}`);
    }
    const low = raw.estimatedGpuHours.gpuHoursLow;
    const high = raw.estimatedGpuHours.gpuHoursHigh;
    if (
      !isPositiveFinite(low) ||
      !isPositiveFinite(high) ||
      Number(low) > MAX_ESTIMATE_HOURS ||
      Number(high) > MAX_ESTIMATE_HOURS ||
      Number(low) > Number(high)
    ) {
      errors.push(
        "estimated_gpu_hours_invalid: expected 0 < low <= high <= 8760 GPU-hours",
      );
    }
  }

  if (typeof raw.region !== "string" || !REGION_RE.test(raw.region)) {
    errors.push("region_invalid: expected an uppercase residency class (e.g. IN, EU, US)");
  }

  if (typeof raw.deadline !== "string" || !ISO_DATETIME_RE.test(raw.deadline)) {
    errors.push("deadline_invalid: expected an ISO-8601 UTC date-time");
  } else if (!Number.isFinite(Date.parse(raw.deadline))) {
    errors.push("deadline_invalid: unparseable date-time");
  } else if (Date.parse(raw.deadline) <= (opts.now ?? new Date()).getTime()) {
    errors.push("deadline_not_in_future");
  }

  if (
    typeof raw.idempotencyKey !== "string" ||
    !IDEMPOTENCY_RE.test(raw.idempotencyKey)
  ) {
    errors.push("idempotency_key_invalid: expected 8-128 chars of [A-Za-z0-9._:-]");
  }

  if (errors.length > 0) return { valid: false, errors };

  const params = raw.methodParams as Record<string, TinkerMethodParamValue>;
  const copiedParams: Record<string, TinkerMethodParamValue> = {};
  for (const [key, value] of Object.entries(params)) {
    copiedParams[key] = Array.isArray(value) ? [...value] : value;
  }

  return {
    valid: true,
    errors: [],
    recipe: {
      schemaVersion: TINKER_RECIPE_SCHEMA_VERSION,
      baseModel: String(raw.baseModel),
      baseModelRevisionDigest: String(raw.baseModelRevisionDigest),
      datasetRef: String(raw.datasetRef),
      datasetDigest: String(raw.datasetDigest),
      method: method as TinkerMethod,
      methodParams: copiedParams,
      seed: Number(raw.seed),
      evalSuiteRef: String(raw.evalSuiteRef),
      maxSpendUsd: Number(raw.maxSpendUsd),
      estimatedGpuHours: {
        gpuHoursLow: Number(
          (raw.estimatedGpuHours as Record<string, unknown>).gpuHoursLow,
        ),
        gpuHoursHigh: Number(
          (raw.estimatedGpuHours as Record<string, unknown>).gpuHoursHigh,
        ),
      },
      region: String(raw.region),
      deadline: String(raw.deadline),
      idempotencyKey: String(raw.idempotencyKey),
    },
  };
}

/** SHA-256 over the recipe's RFC 8785 canonical form (bare hex, like the GPU job digest). */
export function tinkerRecipeDigest(recipe: TinkerRecipe): string {
  return sha256Hex(canonicalizeJcs(recipe as unknown as Record<string, unknown>));
}

/** Deterministic recipe id derived from the recipe digest. */
export function tinkerRecipeIdFromDigest(recipeDigest: string): string {
  return `tinker-${recipeDigest.slice(0, 24)}`;
}
