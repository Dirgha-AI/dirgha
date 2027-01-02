/**
 * Tests for the live Kiln training provider behind the TrainingProvider port:
 *  - a run through the runner completes with a live `kiln-trl-<version>` stamp
 *    and a receipt that verifies offline;
 *  - the licence gate refuses before admission/provider call;
 *  - a dataset whose bytes do not match the recipe digest is refused;
 *  - fake and live stamps cannot be swapped, in the runner or the receipt;
 *  - the trainer seam is injectable (in-memory fake executor);
 *  - the vendored trainer script contract is exercised with the stdlib-only
 *    fake trainer when python3 is present.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateEd25519Keypair,
  sha256Hex,
  signManifestEd25519,
} from "../../safety/lokahi-crypto.js";
import type { HarnessRun } from "../../gpu/admission.js";
import { TINKER_RECIPE_SCHEMA_VERSION } from "../recipe.js";
import { FAKE_TRAINING_PROVIDER_STAMP, type TrainingProvider } from "../fake-provider.js";
import {
  KILN_PROVIDER_ID,
  KilnTrainingProvider,
  PythonTrainerExecutor,
  isKilnLiveStamp,
  kilnStampFromVersion,
  type KilnTrainerExecutor,
  type KilnTrainerJob,
  type KilnTrainerOutput,
} from "../kiln-provider.js";
import {
  KILN_LICENCE_RECORD_SCHEMA_VERSION,
  checkTrainingLicence,
  validateLicenceRecord,
} from "../licence.js";
import { tinkerReceiptHash, verifyTinkerReceipt } from "../receipt.js";
import { runRecipe } from "../runner.js";

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, "..", "..", "..");
const BASE_MODEL = "Qwen/Qwen2.5-0.5B-Instruct";
const BASE_REVISION_DIGEST = `sha256:${"c".repeat(64)}`;
const JOB_MODEL = `${BASE_MODEL}@${BASE_REVISION_DIGEST.slice("sha256:".length)}`;

const dirs: string[] = [];
const partner = generateEd25519Keypair();
const signer = generateEd25519Keypair();

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-kiln-"));
  dirs.push(dir);
  return dir;
}

function writeDataset(dir: string, content = '{"text":"kiln smoke sample"}\n') {
  const path = join(dir, "train.jsonl");
  writeFileSync(path, content);
  return { path, digest: `sha256:${sha256Hex(content)}` };
}

function recipeRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const deadline = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  return {
    schemaVersion: TINKER_RECIPE_SCHEMA_VERSION,
    baseModel: BASE_MODEL,
    baseModelRevisionDigest: BASE_REVISION_DIGEST,
    datasetRef: "local/kiln-dataset",
    datasetDigest: `sha256:${"d".repeat(64)}`,
    method: "lora",
    methodParams: {
      epochs: 1,
      learningRate: 0.0002,
      batchSize: 2,
      loraRank: 8,
      loraAlpha: 16,
      targetModules: ["q_proj", "v_proj"],
    },
    seed: 42,
    evalSuiteRef: "tinker-eval-v1",
    maxSpendUsd: 100,
    estimatedGpuHours: { gpuHoursLow: 1, gpuHoursHigh: 2 },
    region: "IN",
    deadline,
    idempotencyKey: "kiln-0001-abcd",
    ...overrides,
  };
}

function licenceRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: KILN_LICENCE_RECORD_SCHEMA_VERSION,
    models: {
      [BASE_MODEL]: { licence: "Apache-2.0", source: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct" },
    },
    datasets: {
      "local/kiln-dataset": { licence: "LicenseRef-internal", source: "customer dataset registry" },
    },
    ...overrides,
  };
}

function signedOffer(): Record<string, unknown> {
  const now = new Date();
  const nowIso = now.toISOString();
  const today = nowIso.slice(0, 10);
  const digest = `sha256:${"b".repeat(64)}`;
  const draft = {
    schemaVersion: "dirgha.gpu-offer.v1",
    offerId: "offer-local-1",
    providerId: "self-hosted",
    sku: "local-gpu",
    gpuModel: "local GPU",
    vramGb: 24,
    region: "IN-LOCAL",
    residencyClasses: ["IN"],
    interruption: "none",
    interruptionNoticeS: 0,
    priceUsdPerGpuHour: 0.5,
    capacityGpus: 1,
    capacityProofDigest: digest,
    capacityAttestedAt: nowIso,
    availableFrom: new Date(now.getTime() - 60_000).toISOString(),
    availableUntil: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    identity: {
      legalEntity: "Local operator",
      registrationId: "LOCAL-1",
      jurisdiction: "IN",
      sanctionsScreenedOn: today,
      signingKeyFingerprint: partner.keyFingerprintSha256,
    },
    benchmark: {
      benchmarkId: "dirgha-admission-v1",
      engine: "local",
      model: JOB_MODEL,
      quantization: "bf16",
      tokensPerSecondC1: 100,
      measuredOn: today,
      artifactDigest: digest,
    },
    terms: {
      tosUrl: "https://example.invalid/kiln-local-terms",
      allowedJobClasses: ["fine-tuning"],
      attestedOn: today,
      attestationDigest: digest,
    },
  };
  return signManifestEd25519(
    draft as unknown as Record<string, unknown>,
    partner.privateKeyPem,
  ).signedManifest as unknown as Record<string, unknown>;
}

function harnessRun(): HarnessRun {
  return {
    offerId: "offer-local-1",
    benchmarkId: "dirgha-admission-v1",
    model: JOB_MODEL,
    tokensPerSecondC1: 100,
    withinBand: true,
    artifactDigest: `sha256:${"e".repeat(64)}`,
    runBy: "dirgha-harness",
    completedAt: new Date().toISOString(),
  };
}

class FakeTrainerExecutor implements KilnTrainerExecutor {
  calls: KilnTrainerJob[] = [];
  trlVersion = "0.29.0";

  async run(job: KilnTrainerJob): Promise<KilnTrainerOutput> {
    this.calls.push(job);
    mkdirSync(join(job.outputDir, "adapter"), { recursive: true });
    writeFileSync(
      join(job.outputDir, "adapter", "adapter_config.json"),
      `${JSON.stringify({ peft_type: "LORA", r: job.recipe.methodParams.loraRank })}\n`,
    );
    const ended = Date.now();
    return {
      trlVersion: this.trlVersion,
      peftVersion: "0.14.0",
      torchVersion: "2.6.0",
      trainingLog: [
        { step: 1, loss: 2.1 },
        { step: 2, loss: 1.4 },
      ],
      evalResults: [
        { metric: "eval_loss", value: 1.5 },
        { metric: "accuracy", value: 0.6 },
      ],
      trainerArgs: {
        gradient_checkpointing: false,
        padding_free: true,
        packing: false,
        learning_rate: 0.0002,
      },
      gpuSeconds: 12,
      startedAt: new Date(ended - 12_000).toISOString(),
      endedAt: new Date(ended).toISOString(),
    };
  }
}

async function runKiln(opts: {
  datasetPath: string;
  outputRoot: string;
  executor?: KilnTrainerExecutor;
  recipe?: Record<string, unknown>;
  licences?: unknown;
}) {
  const executor = opts.executor ?? new FakeTrainerExecutor();
  const provider = new KilnTrainingProvider({
    outputRoot: opts.outputRoot,
    datasetPath: opts.datasetPath,
    licenceRecord: opts.licences ?? licenceRecord(),
    executor,
  });
  const result = await runRecipe({
    recipe: opts.recipe ?? recipeRaw(),
    offer: signedOffer(),
    partnerPublicKeys: { "self-hosted": partner.publicKeyPem },
    harnessRun: harnessRun(),
    priceCeilingUsdPerGpuHour: 1,
    signingKeyPem: signer.privateKeyPem,
    provider,
    licenceRecord: opts.licences ?? licenceRecord(),
  });
  return { result, executor, provider };
}

describe("kiln live provider through the runner", () => {
  it("completes a live run, stamps it kiln-trl-<version>, and verifies the receipt", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const { result, executor } = await runKiln({
      datasetPath: dataset.path,
      outputRoot: join(dir, "runs"),
      recipe: recipeRaw({ datasetDigest: dataset.digest }),
    });

    expect(result.status, result.reason).toBe("completed");
    expect(result.run?.providerId).toBe(KILN_PROVIDER_ID);
    expect(result.run?.stamp).toBe("kiln-trl-0.29.0");
    expect(result.run?.artifactDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(result.receipt?.trainingProviderId).toBe("kiln");
    expect(result.receipt?.stamp).toBe("kiln-trl-0.29.0");
    expect(result.receipt?.artifactDigest).toBe(result.run?.artifactDigest);
    expect(result.run?.trainerArgs?.gradient_checkpointing).toBe(false);
    expect(result.run?.trainerArgs?.padding_free).toBe(true);
    expect(result.receipt?.trainerArgs).toEqual(result.run?.trainerArgs);
    expect(result.licences?.baseModel.licence).toBe("Apache-2.0");

    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0]!.schemaVersion).toBe("dirgha.kiln-train-job.v1");
    expect(executor.calls[0]!.datasetPath).toBe(dataset.path);

    const verification = verifyTinkerReceipt(result.receipt, signer.publicKeyPem);
    expect(verification.valid).toBe(true);
    expect(verification.signatureValid).toBe(true);
  });

  it("refuses at the licence gate before admission and never calls the trainer", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const denied = licenceRecord({
      models: {
        [BASE_MODEL]: { licence: "GPL-3.0-only", source: "https://example.invalid/model" },
      },
    });
    const { result, executor } = await runKiln({
      datasetPath: dataset.path,
      outputRoot: join(dir, "runs"),
      recipe: recipeRaw({ datasetDigest: dataset.digest }),
      licences: denied,
    });
    expect(result.status).toBe("refused");
    expect(result.refusedBy).toBe("licence_gate");
    expect(result.reason).toBe("model_licence_not_permitted:GPL-3.0-only");
    expect(result.decision).toBeUndefined();
    expect(executor.calls).toHaveLength(0);
  });

  it("refuses a live run with no licence record at all", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const executor = new FakeTrainerExecutor();
    const provider = new KilnTrainingProvider({
      outputRoot: join(dir, "runs"),
      datasetPath: dataset.path,
      licenceRecord: licenceRecord(),
      executor,
    });
    const result = await runRecipe({
      recipe: recipeRaw({ datasetDigest: dataset.digest }),
      offer: signedOffer(),
      partnerPublicKeys: { "self-hosted": partner.publicKeyPem },
      harnessRun: harnessRun(),
      priceCeilingUsdPerGpuHour: 1,
      signingKeyPem: signer.privateKeyPem,
      provider,
    });
    expect(result.status).toBe("refused");
    expect(result.refusedBy).toBe("licence_gate");
    expect(result.reason).toBe("licence_record_missing");
    expect(executor.calls).toHaveLength(0);
  });

  it("refuses when the dataset bytes do not match the recipe digest", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir, '{"text":"different bytes"}\n');
    const { result, executor } = await runKiln({
      datasetPath: dataset.path,
      outputRoot: join(dir, "runs"),
      recipe: recipeRaw({ datasetDigest: `sha256:${"d".repeat(64)}` }),
    });
    expect(result.status).toBe("refused");
    expect(result.refusedBy).toBe("kiln_provider");
    expect(result.reason).toMatch(/^dataset_digest_mismatch:/);
    expect(executor.calls).toHaveLength(0);
  });

  it("refuses a live provider whose artifact carries the fake stamp", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const now = new Date().toISOString();
    const bogus: TrainingProvider = {
      id: "kiln",
      live: true,
      run: async () => ({
        providerId: "fake",
        stamp: FAKE_TRAINING_PROVIDER_STAMP,
        artifactDigest: `sha256:${"a".repeat(64)}`,
        trainingLog: [{ step: 1, loss: 1 }],
        evalResults: [{ metric: "eval_loss", value: 1 }],
        gpuSeconds: 1,
        startedAt: now,
        endedAt: now,
      }),
    };
    const result = await runRecipe({
      recipe: recipeRaw({ datasetDigest: dataset.digest }),
      offer: signedOffer(),
      partnerPublicKeys: { "self-hosted": partner.publicKeyPem },
      harnessRun: harnessRun(),
      priceCeilingUsdPerGpuHour: 1,
      signingKeyPem: signer.privateKeyPem,
      provider: bogus,
      licenceRecord: licenceRecord(),
    });
    expect(result.status).toBe("refused");
    expect(result.refusedBy).toBe("unstamped_artifact");
    expect(result.reason).toBe("artifact_stamp_invalid:provider_id:fake");
  });

  it("binds trainerArgs in the receipt hash and rejects tampering", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const { result } = await runKiln({
      datasetPath: dataset.path,
      outputRoot: join(dir, "runs"),
      recipe: recipeRaw({ datasetDigest: dataset.digest }),
    });
    const receipt = result.receipt!;
    expect(receipt.trainerArgs).toBeDefined();
    const tampered = {
      ...receipt,
      trainerArgs: { ...receipt.trainerArgs!, gradient_checkpointing: true },
    };
    const verification = verifyTinkerReceipt(tampered, signer.publicKeyPem);
    expect(verification.valid).toBe(false);
    expect(verification.hashValid).toBe(false);
    expect(verification.reason).toBe("hash_mismatch");

    const nonScalar = {
      ...receipt,
      trainerArgs: { nested: { a: 1 } } as unknown as Record<string, boolean>,
    };
    const shapeCheck = verifyTinkerReceipt(nonScalar, signer.publicKeyPem);
    expect(shapeCheck.valid).toBe(false);
    expect(shapeCheck.reason).toBe("trainer_args_invalid");
  });

  it("refuses a trainer result whose trainerArgs is not plain scalar data", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const executor = new FakeTrainerExecutor();
    const original = executor.run.bind(executor);
    executor.run = async (job) => ({
      ...(await original(job)),
      trainerArgs: { nested: { a: 1 } } as unknown as Record<string, boolean>,
    });
    const { result } = await runKiln({
      datasetPath: dataset.path,
      outputRoot: join(dir, "runs"),
      recipe: recipeRaw({ datasetDigest: dataset.digest }),
      executor,
    });
    expect(result.status).toBe("refused");
    expect(result.refusedBy).toBe("kiln_provider");
    expect(result.reason).toBe("trainer_result_invalid:trainer_args_value");
  });

  it("refuses a live-stamped receipt that names the fake provider", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const { result } = await runKiln({
      datasetPath: dataset.path,
      outputRoot: join(dir, "runs"),
      recipe: recipeRaw({ datasetDigest: dataset.digest }),
    });
    const receipt = result.receipt!;
    const presented = { ...receipt, trainingProviderId: "fake" };
    const rehashed = { ...presented, hash: tinkerReceiptHash(presented) };
    const resigned = signManifestEd25519(
      rehashed as unknown as Record<string, unknown>,
      signer.privateKeyPem,
    ).signedManifest as unknown as typeof receipt;
    const verification = verifyTinkerReceipt(resigned, signer.publicKeyPem);
    expect(verification.valid).toBe(false);
    expect(verification.reason).toBe("kiln_stamp_provider_mismatch:fake");
  });
});

describe("kiln licence and stamp helpers", () => {
  it("validates licence records and fails closed", () => {
    expect(validateLicenceRecord(licenceRecord()).valid).toBe(true);
    expect(validateLicenceRecord({}).valid).toBe(false);
    expect(
      validateLicenceRecord({ ...licenceRecord(), extra: true }).errors,
    ).toContain("unknown_field:extra");

    const allowed = checkTrainingLicence(
      validateLicenceRecord(licenceRecord()).record,
      { baseModel: BASE_MODEL, datasetRef: "local/kiln-dataset" },
    );
    expect(allowed.allowed).toBe(true);

    const noModel = checkTrainingLicence(
      validateLicenceRecord(licenceRecord()).record,
      { baseModel: "unknown/model", datasetRef: "local/kiln-dataset" },
    );
    expect(noModel.reason).toBe("model_licence_missing:unknown/model");

    const agpl = checkTrainingLicence(
      validateLicenceRecord(
        licenceRecord({
          datasets: { "local/kiln-dataset": { licence: "AGPL-3.0-only", source: "x" } },
        }),
      ).record,
      { baseModel: BASE_MODEL, datasetRef: "local/kiln-dataset" },
    );
    expect(agpl.reason).toBe("dataset_licence_not_permitted:AGPL-3.0-only");
  });

  it("builds and recognises live stamps", () => {
    expect(kilnStampFromVersion("0.29.0")).toBe("kiln-trl-0.29.0");
    expect(isKilnLiveStamp("kiln-trl-0.29.0")).toBe(true);
    expect(isKilnLiveStamp(FAKE_TRAINING_PROVIDER_STAMP)).toBe(false);
    expect(isKilnLiveStamp("kiln-trl-")).toBe(false);
    expect(() => kilnStampFromVersion("   ")).toThrow();
  });
});

function python3Available(): boolean {
  try {
    execFileSync("python3", ["-c", "import sys"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!python3Available())("kiln trainer script contract", () => {
  it("spawns the fake trainer through PythonTrainerExecutor and receipts the live path", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const provider = new KilnTrainingProvider({
      outputRoot: join(dir, "runs"),
      datasetPath: dataset.path,
      licenceRecord: licenceRecord(),
      executor: new PythonTrainerExecutor({
        python: "python3",
        scriptPath: resolve(REPO_ROOT, "scripts", "kiln", "fake_trainer.py"),
      }),
    });
    const result = await runRecipe({
      recipe: recipeRaw({ datasetDigest: dataset.digest }),
      offer: signedOffer(),
      partnerPublicKeys: { "self-hosted": partner.publicKeyPem },
      harnessRun: harnessRun(),
      priceCeilingUsdPerGpuHour: 1,
      signingKeyPem: signer.privateKeyPem,
      provider,
      licenceRecord: licenceRecord(),
    });
    expect(result.status).toBe("completed");
    expect(result.run?.stamp).toBe("kiln-trl-0.0.0-fake-trainer");
    expect(result.run?.trainingLog.length).toBeGreaterThanOrEqual(4);
    expect(result.receipt?.trainerArgs).toEqual({
      gradient_checkpointing: false,
      padding_free: true,
      packing: false,
    });
    expect(verifyTinkerReceipt(result.receipt, signer.publicKeyPem).valid).toBe(true);
  });

  it("resolves packing to disable padding_free in the trainer args record", async () => {
    const dir = tempDir();
    const dataset = writeDataset(dir);
    const provider = new KilnTrainingProvider({
      outputRoot: join(dir, "runs"),
      datasetPath: dataset.path,
      licenceRecord: licenceRecord(),
      executor: new PythonTrainerExecutor({
        python: "python3",
        scriptPath: resolve(REPO_ROOT, "scripts", "kiln", "fake_trainer.py"),
      }),
    });
    const recipe = recipeRaw({ datasetDigest: dataset.digest });
    (recipe.methodParams as Record<string, unknown>).packing = true;
    (recipe.methodParams as Record<string, unknown>).gradientCheckpointing = true;
    const result = await runRecipe({
      recipe,
      offer: signedOffer(),
      partnerPublicKeys: { "self-hosted": partner.publicKeyPem },
      harnessRun: harnessRun(),
      priceCeilingUsdPerGpuHour: 1,
      signingKeyPem: signer.privateKeyPem,
      provider,
      licenceRecord: licenceRecord(),
    });
    expect(result.status).toBe("completed");
    expect(result.receipt?.trainerArgs).toEqual({
      gradient_checkpointing: true,
      padding_free: false,
      packing: true,
    });
    expect(verifyTinkerReceipt(result.receipt, signer.publicKeyPem).valid).toBe(true);
  });
});
