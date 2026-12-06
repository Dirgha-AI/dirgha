/**
 * gpu/job-spec.ts — versioned, strictly validated GPU job documents.
 *
 * A job is a data document, not a shell command. Every field is typed, the
 * allowlist is closed (an unknown field is a rejection, not a default), and
 * the only input reference accepted is a content digest. There is deliberately
 * no `command`, `script`, `image` or `env` field: a caller cannot smuggle a
 * shell through the job spec.
 *
 * The spec digest is SHA-256 over the RFC 8785 canonical form, so the same
 * document always derives the same digest and the same job id.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../safety/lokahi-crypto.js";

export const GPU_JOB_SCHEMA_VERSION = "dirgha.gpu-job.v1" as const;

/**
 * Task classes admitted by the gate. `fine-tuning` was added by
 * tinker-M1-recipe-runner so a training recipe routes through the same
 * five-check admission instead of masquerading as batch inference; the
 * terms check compares this string generically.
 */
export type GpuJobTaskClass = "batch-inference" | "fine-tuning";

export interface GpuJobSpec {
  schemaVersion: typeof GPU_JOB_SCHEMA_VERSION;
  /** Hugging Face repo id, optionally pinned with `@revision`. */
  model: string;
  taskClass: GpuJobTaskClass;
  /** Content digest of the input batch (`sha256:<64 hex>`), never a command. */
  inputRef: string;
  /** Hard ceiling in USD for this job. */
  maxSpendUsd: number;
  /** ISO-8601 UTC instant by which the job must finish. */
  deadline: string;
  /** Residency class the job requires (ISO 3166-1 alpha-2 or a region class). */
  region: string;
  /** Caller-supplied key; a replay with the same key and spec is idempotent. */
  idempotencyKey: string;
  /** Caller estimate used for the quote; the ledger labels it an estimate. */
  estimatedGpuSeconds: number;
}

export interface GpuJobSpecValidation {
  valid: boolean;
  errors: string[];
  spec?: GpuJobSpec;
}

const ALLOWED_FIELDS = new Set([
  "schemaVersion",
  "model",
  "taskClass",
  "inputRef",
  "maxSpendUsd",
  "deadline",
  "region",
  "idempotencyKey",
  "estimatedGpuSeconds",
]);

const MODEL_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9._-]+)?$/;
const INPUT_REF_RE = /^sha256:[a-f0-9]{64}$/;
const REGION_RE = /^[A-Z]{2,8}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Control characters and shell metacharacters; no string field may carry one. */
const SHELL_CHARS_RE = /[\u0000-\u001f;|&`$()<>]/;

const MAX_ESTIMATE_SECONDS = 31_536_000; // 365 days

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasShellChars(value: string): boolean {
  return SHELL_CHARS_RE.test(value);
}

/**
 * Validate a job document. Fails closed: any unknown field, wrong type,
 * unsupported task class, past deadline or shell-shaped string is an error and
 * no partially valid spec is returned.
 */
export function validateGpuJobSpec(
  raw: unknown,
  opts: { now?: Date } = {},
): GpuJobSpecValidation {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, errors: ["job_spec_must_be_object"] };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FIELDS.has(key)) errors.push(`unknown_field:${key}`);
  }

  if (raw.schemaVersion !== GPU_JOB_SCHEMA_VERSION) {
    errors.push(`schema_version_unsupported:${String(raw.schemaVersion)}`);
  }

  if (typeof raw.model !== "string" || !MODEL_RE.test(raw.model)) {
    errors.push("model_invalid: expected '<org>/<name>[@<revision>]'");
  } else if (hasShellChars(raw.model)) {
    errors.push("shell_character_in:model");
  }

  if (raw.taskClass !== "batch-inference" && raw.taskClass !== "fine-tuning") {
    errors.push(`task_class_unsupported:${String(raw.taskClass)}`);
  }

  if (typeof raw.inputRef !== "string" || !INPUT_REF_RE.test(raw.inputRef)) {
    errors.push("input_ref_invalid: expected 'sha256:<64 hex>'; shell input is not accepted");
  } else if (hasShellChars(raw.inputRef)) {
    errors.push("shell_character_in:inputRef");
  }

  if (
    typeof raw.maxSpendUsd !== "number" ||
    !Number.isFinite(raw.maxSpendUsd) ||
    raw.maxSpendUsd <= 0
  ) {
    errors.push("max_spend_invalid: expected a positive finite USD amount");
  }

  if (typeof raw.deadline !== "string" || !ISO_DATETIME_RE.test(raw.deadline)) {
    errors.push("deadline_invalid: expected an ISO-8601 UTC date-time");
  } else if (hasShellChars(raw.deadline)) {
    errors.push("shell_character_in:deadline");
  } else {
    const deadlineMs = Date.parse(raw.deadline);
    if (!Number.isFinite(deadlineMs)) {
      errors.push("deadline_invalid: unparseable date-time");
    } else if (deadlineMs <= (opts.now ?? new Date()).getTime()) {
      errors.push("deadline_not_in_future");
    }
  }

  if (typeof raw.region !== "string" || !REGION_RE.test(raw.region)) {
    errors.push("region_invalid: expected an uppercase residency class (e.g. IN, EU, US)");
  } else if (hasShellChars(raw.region)) {
    errors.push("shell_character_in:region");
  }

  if (typeof raw.idempotencyKey !== "string" || !IDEMPOTENCY_RE.test(raw.idempotencyKey)) {
    errors.push("idempotency_key_invalid: expected 8-128 chars of [A-Za-z0-9._:-]");
  } else if (hasShellChars(raw.idempotencyKey)) {
    errors.push("shell_character_in:idempotencyKey");
  }

  if (
    typeof raw.estimatedGpuSeconds !== "number" ||
    !Number.isInteger(raw.estimatedGpuSeconds) ||
    raw.estimatedGpuSeconds < 1 ||
    raw.estimatedGpuSeconds > MAX_ESTIMATE_SECONDS
  ) {
    errors.push("estimated_gpu_seconds_invalid: expected an integer between 1 and 31536000");
  }

  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    errors: [],
    spec: {
      schemaVersion: GPU_JOB_SCHEMA_VERSION,
      model: String(raw.model),
      taskClass: raw.taskClass as GpuJobTaskClass,
      inputRef: String(raw.inputRef),
      maxSpendUsd: Number(raw.maxSpendUsd),
      deadline: String(raw.deadline),
      region: String(raw.region),
      idempotencyKey: String(raw.idempotencyKey),
      estimatedGpuSeconds: Number(raw.estimatedGpuSeconds),
    },
  };
}

/** SHA-256 over the spec's RFC 8785 canonical form. */
export function gpuJobSpecDigest(spec: GpuJobSpec): string {
  return sha256Hex(canonicalizeJcs(spec as unknown as Record<string, unknown>));
}

/** Deterministic job id derived from the spec digest. */
export function gpuJobIdFromDigest(specDigest: string): string {
  return `gpu-${specDigest.slice(0, 24)}`;
}
