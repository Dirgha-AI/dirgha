/**
 * tinker/kiln-provider.ts — the live `TrainingProvider`: TRL SFTTrainer on
 * one box, behind the same port the fake provider satisfies.
 *
 * `KilnTrainingProvider` drives a vendored trainer script
 * (`kiln/train_sft.py`, TRL `SFTTrainer` + PEFT LoRA/QLoRA) as a child
 * process, then wraps the run in the same artifact shape the runner
 * receipts: a training log, eval metrics, metered GPU-seconds, run window
 * and a content-addressed artifact digest over every file the trainer
 * wrote. Its stamp names the engine and version (`kiln-trl-<version>`), so
 * a live artifact can never be confused with the fake provider's
 * `synthetic-fake-provider` stamp.
 *
 * Gates stay in front of the trainer: the licence record is checked in the
 * runner before admission and re-checked here before the trainer starts,
 * and the dataset on disk must hash to the recipe's pinned `datasetDigest`.
 * A refusal throws `KilnProviderError` with a named reason; the runner
 * turns it into a refused result with no receipt.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJcs, sha256Hex } from "../safety/lokahi-crypto.js";
import type { TinkerRecipe } from "./recipe.js";
import {
  checkTrainingLicence,
  validateLicenceRecord,
  type KilnLicenceEntry,
  type KilnLicenceRecord,
} from "./licence.js";
import type {
  EvalMetricResult,
  TrainerArgs,
  TrainingLogStep,
  TrainingProvider,
  TrainingRunInput,
  TrainingRunResult,
} from "./fake-provider.js";

export const KILN_TRAIN_JOB_SCHEMA_VERSION = "dirgha.kiln-train-job.v1" as const;
export const KILN_ARTIFACT_SCHEMA_VERSION = "dirgha.kiln-artifact.v1" as const;
export const KILN_PROVIDER_ID = "kiln" as const;
export const KILN_STAMP_PREFIX = "kiln-trl-" as const;

const KILN_STAMP_RE = /^kiln-trl-[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A live-training refusal with a stable, named reason. */
export class KilnProviderError extends Error {
  constructor(
    readonly reason: string,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = "KilnProviderError";
  }
}

/** `kiln-trl-<version>`, with any version punctuation folded to a safe token. */
export function kilnStampFromVersion(version: string): string {
  const token = version.trim().replace(/[^A-Za-z0-9._+-]/g, "_").slice(0, 32);
  const stamp = `${KILN_STAMP_PREFIX}${token}`;
  if (!KILN_STAMP_RE.test(stamp)) {
    throw new KilnProviderError(`trainer_version_invalid:${version}`);
  }
  return stamp;
}

/** True only for a stamp the live kiln trainer can produce. */
export function isKilnLiveStamp(stamp: string): boolean {
  return KILN_STAMP_RE.test(stamp);
}

/** The trainer job manifest written next to the trainer output. */
export interface KilnTrainerJob {
  schemaVersion: typeof KILN_TRAIN_JOB_SCHEMA_VERSION;
  recipeDigest: string;
  jobId: string;
  recipe: TinkerRecipe;
  datasetPath: string;
  outputDir: string;
  licences: { baseModel: KilnLicenceEntry; dataset: KilnLicenceEntry };
}

/** What a trainer executor returns; file hashes are computed by the provider. */
export interface KilnTrainerOutput {
  trlVersion: string;
  peftVersion?: string;
  torchVersion?: string;
  trainingLog: TrainingLogStep[];
  evalResults: EvalMetricResult[];
  /** Effective SFTConfig arguments the driver resolved (scalar data only). */
  trainerArgs?: TrainerArgs;
  gpuSeconds: number;
  startedAt: string;
  endedAt: string;
}

/** The trainer seam: the live path spawns the Python script; tests use a fake. */
export interface KilnTrainerExecutor {
  run(job: KilnTrainerJob): Promise<KilnTrainerOutput>;
}

export interface KilnTrainerFileRef {
  path: string;
  bytes: number;
  sha256: string;
}

export interface PythonTrainerExecutorOptions {
  /** Interpreter, default `$DIRGHA_KILN_PYTHON` or `python3`. */
  python?: string;
  /** Trainer script, default the vendored `kiln/train_sft.py`. */
  scriptPath?: string;
  /** Extra environment for the trainer process. */
  env?: NodeJS.ProcessEnv;
}

export function resolveTrainerScript(): string {
  const fromEnv = process.env.DIRGHA_KILN_TRAINER_SCRIPT;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv;
  return fileURLToPath(new URL("./kiln/train_sft.py", import.meta.url));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validateTrainerOutput(output: unknown): KilnTrainerOutput {
  if (!isRecord(output)) {
    throw new KilnProviderError("trainer_result_invalid:not_an_object");
  }
  const errors: string[] = [];
  if (typeof output.trlVersion !== "string" || output.trlVersion.trim().length === 0) {
    errors.push("trl_version");
  }
  if (!Array.isArray(output.trainingLog) || output.trainingLog.length === 0) {
    errors.push("training_log");
  } else {
    for (const step of output.trainingLog) {
      if (
        !isRecord(step) ||
        !Number.isInteger(step.step) ||
        Number(step.step) < 1 ||
        !isFiniteNonNegative(step.loss)
      ) {
        errors.push("training_log_step");
        break;
      }
    }
  }
  if (!Array.isArray(output.evalResults) || output.evalResults.length === 0) {
    errors.push("eval_results");
  } else {
    for (const result of output.evalResults) {
      if (
        !isRecord(result) ||
        typeof result.metric !== "string" ||
        result.metric.length === 0 ||
        !isFiniteNonNegative(result.value)
      ) {
        errors.push("eval_result");
        break;
      }
    }
  }
  if (output.trainerArgs !== undefined) {
    if (!isRecord(output.trainerArgs)) {
      errors.push("trainer_args");
    } else {
      for (const value of Object.values(output.trainerArgs)) {
        if (
          !(
            value === null ||
            typeof value === "string" ||
            typeof value === "boolean" ||
            (typeof value === "number" && Number.isFinite(value))
          )
        ) {
          errors.push("trainer_args_value");
          break;
        }
      }
    }
  }
  if (!isPositiveFinite(output.gpuSeconds)) errors.push("gpu_seconds");
  for (const field of ["startedAt", "endedAt"] as const) {
    if (
      typeof output[field] !== "string" ||
      !ISO_DATETIME_RE.test(String(output[field])) ||
      !Number.isFinite(Date.parse(String(output[field])))
    ) {
      errors.push(field);
    }
  }
  if (errors.length > 0) {
    throw new KilnProviderError(`trainer_result_invalid:${errors.join(";")}`);
  }
  return output as unknown as KilnTrainerOutput;
}

function runProcess(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = (stdout + String(chunk)).slice(-64_000);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = (stderr + String(chunk)).slice(-64_000);
    });
    child.on("error", (error) => {
      reject(new KilnProviderError("trainer_spawn_failed", error.message));
    });
    child.on("close", (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/**
 * Default executor: runs the vendored TRL trainer script as `python <script>
 * --job <job.json>` (argv only, no shell), then reads `result.json`.
 */
export class PythonTrainerExecutor implements KilnTrainerExecutor {
  readonly python: string;
  readonly scriptPath: string;
  readonly env: NodeJS.ProcessEnv;

  constructor(opts: PythonTrainerExecutorOptions = {}) {
    this.python =
      opts.python ??
      (process.env.DIRGHA_KILN_PYTHON && process.env.DIRGHA_KILN_PYTHON.trim().length > 0
        ? process.env.DIRGHA_KILN_PYTHON
        : "python3");
    this.scriptPath = opts.scriptPath ?? resolveTrainerScript();
    this.env = { ...process.env, ...(opts.env ?? {}) };
  }

  async run(job: KilnTrainerJob): Promise<KilnTrainerOutput> {
    const jobPath = join(job.outputDir, "job.json");
    const resultPath = join(job.outputDir, "result.json");
    const proc = await runProcess(this.python, [this.scriptPath, "--job", jobPath], {
      cwd: job.outputDir,
      env: this.env,
    });
    if (proc.code !== 0) {
      const detail = proc.stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 500);
      throw new KilnProviderError(
        `trainer_failed:exit_${proc.code}`,
        detail || `trainer exited ${proc.code}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resultPath, "utf8"));
    } catch (error) {
      throw new KilnProviderError(
        "trainer_result_missing",
        `cannot read ${resultPath}: ${(error as Error).message}`,
      );
    }
    return validateTrainerOutput(parsed);
  }
}

function listArtifactFiles(root: string): KilnTrainerFileRef[] {
  const files: KilnTrainerFileRef[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(root, full).split(sep).join("/");
        // job.json holds absolute paths, so it is excluded from the digest;
        // everything the trainer produced is bound.
        if (rel === "job.json") continue;
        const bytes = readFileSync(full);
        files.push({ path: rel, bytes: bytes.length, sha256: sha256Hex(bytes) });
      }
    }
  };
  walk(root);
  return files;
}

export interface KilnTrainingProviderOptions {
  /** Directory that holds one run directory per job id. */
  outputRoot: string;
  /** Local JSONL dataset whose sha256 must match the recipe's datasetDigest. */
  datasetPath: string;
  /** Licence record (`dirgha.kiln-licences.v1`) — required, fail-closed. */
  licenceRecord: unknown;
  executor?: KilnTrainerExecutor;
  python?: string;
  trainerScript?: string;
}

/**
 * The live training provider: TRL SFTTrainer on a single box. The runner
 * creates it only when the operator passes a licence record and dataset path;
 * `live` is true, so the runner's live gates apply rather than the fake stamp
 * path.
 */
export class KilnTrainingProvider implements TrainingProvider {
  readonly id = KILN_PROVIDER_ID;
  readonly live = true;
  readonly outputRoot: string;
  readonly datasetPath: string;
  private readonly licenceRecord: KilnLicenceRecord;
  private readonly executor: KilnTrainerExecutor;

  constructor(opts: KilnTrainingProviderOptions) {
    const validation = validateLicenceRecord(opts.licenceRecord);
    if (!validation.valid || !validation.record) {
      throw new KilnProviderError(
        `licence_record_invalid:${validation.errors.join(";") || "unknown"}`,
      );
    }
    this.licenceRecord = validation.record;
    this.outputRoot = opts.outputRoot;
    this.datasetPath = opts.datasetPath;
    this.executor =
      opts.executor ??
      new PythonTrainerExecutor({
        ...(opts.python ? { python: opts.python } : {}),
        ...(opts.trainerScript ? { scriptPath: opts.trainerScript } : {}),
      });
  }

  private verifyDatasetDigest(recipe: TinkerRecipe): void {
    let stats;
    try {
      stats = statSync(this.datasetPath);
    } catch {
      throw new KilnProviderError(`dataset_missing:${this.datasetPath}`);
    }
    if (!stats.isFile()) {
      throw new KilnProviderError(`dataset_not_a_file:${this.datasetPath}`);
    }
    const actual = `sha256:${sha256Hex(readFileSync(this.datasetPath))}`;
    if (actual !== recipe.datasetDigest) {
      throw new KilnProviderError(
        `dataset_digest_mismatch:${actual}!=${recipe.datasetDigest}`,
      );
    }
  }

  async run(input: TrainingRunInput): Promise<TrainingRunResult> {
    const { recipe, recipeDigest } = input;
    const licence = checkTrainingLicence(this.licenceRecord, {
      baseModel: recipe.baseModel,
      datasetRef: recipe.datasetRef,
    });
    if (!licence.allowed || !licence.baseModel || !licence.dataset) {
      throw new KilnProviderError(licence.reason ?? "licence_gate_refused");
    }

    this.verifyDatasetDigest(recipe);

    if (!JOB_ID_RE.test(input.jobId)) {
      throw new KilnProviderError(`job_id_invalid:${input.jobId}`);
    }
    const jobDir = join(this.outputRoot, input.jobId);
    rmSync(jobDir, { recursive: true, force: true });
    mkdirSync(jobDir, { recursive: true });

    const job: KilnTrainerJob = {
      schemaVersion: KILN_TRAIN_JOB_SCHEMA_VERSION,
      recipeDigest,
      jobId: input.jobId,
      recipe,
      datasetPath: this.datasetPath,
      outputDir: jobDir,
      licences: { baseModel: licence.baseModel, dataset: licence.dataset },
    };
    writeFileSync(join(jobDir, "job.json"), `${JSON.stringify(job, null, 2)}\n`);

    const output = validateTrainerOutput(await this.executor.run(job));
    const stamp = kilnStampFromVersion(output.trlVersion);
    const files = listArtifactFiles(jobDir);
    if (files.length === 0) {
      throw new KilnProviderError("artifact_missing:trainer_wrote_no_files");
    }

    const artifactDigest = `sha256:${sha256Hex(
      canonicalizeJcs({
        schemaVersion: KILN_ARTIFACT_SCHEMA_VERSION,
        providerId: KILN_PROVIDER_ID,
        stamp,
        recipeDigest,
        jobId: input.jobId,
        trlVersion: output.trlVersion,
        peftVersion: output.peftVersion ?? null,
        torchVersion: output.torchVersion ?? null,
        files: files.map((file) => ({
          path: file.path,
          bytes: file.bytes,
          sha256: file.sha256,
        })),
      } as unknown as Record<string, unknown>),
    )}`;

    return {
      providerId: KILN_PROVIDER_ID,
      stamp,
      artifactDigest,
      trainingLog: output.trainingLog,
      evalResults: output.evalResults,
      ...(output.trainerArgs ? { trainerArgs: output.trainerArgs } : {}),
      gpuSeconds: Math.max(1, Math.round(output.gpuSeconds)),
      startedAt: output.startedAt,
      endedAt: output.endedAt,
    };
  }
}
