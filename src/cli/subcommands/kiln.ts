/**
 * `dirgha kiln` — first-party fine-tuning adapter entry.
 *
 * Verbs:
 *   dirgha kiln recipe validate <file> [--json]
 *   dirgha kiln licence check --licences <file> --recipe <file> [--json]
 *   dirgha kiln offer init --recipe <file> --out <dir> [--provider-id <id>]
 *                           [--price <usd>] [--region <CODE>] [--json]
 *   dirgha kiln run --recipe <file> --offer <file> --partner-id <id>
 *                   --partner-public-key <file> --harness-run <file>
 *                   --price-ceiling <usd> --signing-key <file>
 *                   [--provider fake|kiln] [--licences <file>]
 *                   [--dataset <jsonl>] [--output-dir <dir>]
 *                   [--trainer-script <py>] [--python <bin>]
 *                   [--receipt-out <file>] [--json]
 *   dirgha kiln receipt verify <file> --public-key <file> [--json]
 *
 * `run` keeps every gate: recipe validation, the five-check admission gate,
 * the spend cap, the licence gate (live provider) and the signed receipt.
 * The default provider is `fake` (offline, no compute); `--provider kiln`
 * runs TRL SFTTrainer through the live adapter and requires an output
 * directory, a local dataset file matching the recipe digest, and a licence
 * record.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  generateEd25519Keypair,
  sha256Hex,
  signManifestEd25519,
} from "../../safety/lokahi-crypto.js";
import {
  tinkerRecipeDigest,
  validateTinkerRecipe,
  type TinkerRecipe,
} from "../../tinker/recipe.js";
import { FakeTrainingProvider, type TrainingProvider } from "../../tinker/fake-provider.js";
import { KilnProviderError, KilnTrainingProvider } from "../../tinker/kiln-provider.js";
import { checkTrainingLicence, validateLicenceRecord } from "../../tinker/licence.js";
import { runRecipe } from "../../tinker/runner.js";
import { verifyTinkerReceipt } from "../../tinker/receipt.js";

const HELP = `Usage: dirgha kiln <command> [options]

First-party fine-tuning adapter — TRL SFTTrainer on one box, behind the
Tinker recipe port, with admission, licence, spend-cap and signed-receipt
gates intact.

Commands:
  recipe validate <recipe.json> [--json]
                                 Validate a dirgha.tinker-recipe.v1 document
  licence check --licences <file> --recipe <recipe.json> [--json]
                                 Check base-model and dataset licences
  offer init --recipe <recipe.json> --out <dir> [--provider-id <id>]
             [--price <usd>] [--region <CODE>] [--json]
                                 Create a local self-hosted offer + harness
                                 run + partner/signing keys for one recipe
  run --recipe <file> --offer <file> --partner-id <id>
      --partner-public-key <file> --harness-run <file>
      --price-ceiling <usd> --signing-key <file>
      [--provider fake|kiln] [--licences <file>] [--dataset <jsonl>]
      [--output-dir <dir>] [--trainer-script <py>] [--python <bin>]
      [--receipt-out <file>] [--json]
                                 Run one recipe through admission and the
                                 provider port; prints the signed receipt
  receipt verify <receipt.json> --public-key <file> [--json]
                                 Verify a kiln receipt offline

  --provider     fake (default; offline, no compute) or kiln (live TRL)
  --licences     dirgha.kiln-licences.v1 JSON; required for --provider kiln
  --dataset      Local JSONL file whose sha256 must equal recipe.datasetDigest
  --output-dir   Directory for the live run artifacts + receipt
  --receipt-out  Write the signed receipt JSON to this path

Exit codes: 0 completed / valid · 1 refused / invalid · 2 usage error
`;

function readTextFile(path: string): string {
  return readFileSync(path, "utf8");
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readTextFile(path)) as unknown;
}

function emitJson(payload: Record<string, unknown>): void {
  stdout.write(`${JSON.stringify(payload)}\n`);
}

function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function usageError(message: string): number {
  stdout.write(`${message}\n`);
  return 2;
}

function validateRecipeFile(
  pathArg: string,
  ctx: SubcommandCtx,
  now: Date,
): { ok: true; recipe: TinkerRecipe; digest: string } | { ok: false; errors: string[]; reason: string } {
  const path = resolve(ctx.cwd, pathArg);
  let raw: unknown;
  try {
    raw = readJsonFile(path);
  } catch (error) {
    return { ok: false, errors: [], reason: `recipe_unreadable:${(error as Error).message}` };
  }
  const validation = validateTinkerRecipe(raw, { now });
  if (!validation.valid || !validation.recipe) {
    return { ok: false, errors: validation.errors, reason: "invalid_recipe" };
  }
  return { ok: true, recipe: validation.recipe, digest: tinkerRecipeDigest(validation.recipe) };
}

function runRecipeValidate(target: string, ctx: SubcommandCtx, asJson: boolean): number {
  const result = validateRecipeFile(target, ctx, new Date());
  if (asJson) {
    emitJson(
      result.ok
        ? { ok: true, verb: "kiln recipe validate", valid: true, digest: result.digest }
        : { ok: false, verb: "kiln recipe validate", valid: false, reason: result.reason, errors: result.errors },
    );
  } else if (result.ok) {
    stdout.write(`recipe valid · ${result.recipe.method} · ${result.recipe.baseModel} · sha256:${result.digest}\n`);
  } else {
    stdout.write(`recipe invalid · ${result.reason}${result.errors.length ? ` · ${result.errors.join("; ")}` : ""}\n`);
  }
  return result.ok ? 0 : 1;
}

function runLicenceCheck(argv: string[], ctx: SubcommandCtx, asJson: boolean): number {
  const { flags } = parseFlags(argv);
  if (flags.help === true || flags.h === true) {
    stdout.write(`${HELP}\n`);
    return 0;
  }
  const licencesPath = flagString(flags, "licences");
  const recipePath = flagString(flags, "recipe");
  if (!licencesPath || !recipePath) {
    return usageError("dirgha kiln licence check: --licences <file> and --recipe <file> are required");
  }
  const recipeResult = validateRecipeFile(recipePath, ctx, new Date());
  if (!recipeResult.ok) {
    if (asJson) emitJson({ ok: false, verb: "kiln licence check", reason: recipeResult.reason, errors: recipeResult.errors });
    else stdout.write(`licence check refused · ${recipeResult.reason}\n`);
    return 1;
  }
  let raw: unknown;
  try {
    raw = readJsonFile(resolve(ctx.cwd, licencesPath));
  } catch (error) {
    if (asJson) emitJson({ ok: false, verb: "kiln licence check", reason: `licence_record_unreadable:${(error as Error).message}` });
    else stdout.write(`licence check refused · licence_record_unreadable\n`);
    return 1;
  }
  const validation = validateLicenceRecord(raw);
  if (!validation.valid || !validation.record) {
    if (asJson) emitJson({ ok: false, verb: "kiln licence check", reason: "licence_record_invalid", errors: validation.errors });
    else stdout.write(`licence check refused · licence_record_invalid · ${validation.errors.join("; ")}\n`);
    return 1;
  }
  const decision = checkTrainingLicence(validation.record, {
    baseModel: recipeResult.recipe.baseModel,
    datasetRef: recipeResult.recipe.datasetRef,
  });
  if (asJson) {
    emitJson({
      ok: decision.allowed,
      verb: "kiln licence check",
      allowed: decision.allowed,
      ...(decision.reason ? { reason: decision.reason } : {}),
      baseModel: decision.baseModel ?? null,
      dataset: decision.dataset ?? null,
    });
  } else if (decision.allowed) {
    stdout.write(
      `licences allowed · model ${decision.baseModel!.licence} · dataset ${decision.dataset!.licence}\n`,
    );
  } else {
    stdout.write(`licence check refused · ${decision.reason}\n`);
  }
  return decision.allowed ? 0 : 1;
}

function runOfferInit(argv: string[], ctx: SubcommandCtx, asJson: boolean): number {
  const { flags } = parseFlags(argv);
  if (flags.help === true || flags.h === true) {
    stdout.write(`${HELP}\n`);
    return 0;
  }
  const recipePath = flagString(flags, "recipe");
  const outFlag = flagString(flags, "out");
  if (!recipePath || !outFlag) {
    return usageError("dirgha kiln offer init: --recipe <file> and --out <dir> are required");
  }
  const now = new Date();
  const recipeResult = validateRecipeFile(recipePath, ctx, now);
  if (!recipeResult.ok) {
    if (asJson) emitJson({ ok: false, verb: "kiln offer init", reason: recipeResult.reason, errors: recipeResult.errors });
    else stdout.write(`offer init refused · ${recipeResult.reason}\n`);
    return 1;
  }
  const recipe = recipeResult.recipe;
  const providerId = flagString(flags, "provider-id") ?? "self-hosted";
  const price = flags.price !== undefined ? Number(flags.price) : 0.5;
  if (!Number.isFinite(price) || price <= 0) {
    return usageError("dirgha kiln offer init: --price must be a positive USD amount per GPU-hour");
  }
  const region = flagString(flags, "region") ?? recipe.region;
  const termsUrl = flagString(flags, "terms-url") ?? "https://example.invalid/kiln-local-terms";

  const outDir = resolve(ctx.cwd, outFlag);
  mkdirSync(outDir, { recursive: true });
  const partner = generateEd25519Keypair();
  const signer = generateEd25519Keypair();
  writeFileSync(join(outDir, "partner.key.pem"), partner.privateKeyPem, { mode: 0o600 });
  writeFileSync(join(outDir, "partner.pub.pem"), partner.publicKeyPem);
  writeFileSync(join(outDir, "signing.key.pem"), signer.privateKeyPem, { mode: 0o600 });
  writeFileSync(join(outDir, "signing.pub.pem"), signer.publicKeyPem);

  const nowIso = now.toISOString();
  const today = nowIso.slice(0, 10);
  const revisionHex = recipe.baseModelRevisionDigest.slice("sha256:".length);
  const jobModel = `${recipe.baseModel}@${revisionHex}`;
  const offerId = `offer-local-${sha256Hex(`${providerId}:${recipeResult.digest}`).slice(0, 12)}`;
  const capacityProofDigest = `sha256:${sha256Hex(`kiln-local-capacity:${providerId}:${recipeResult.digest}`)}`;
  const harnessDigest = `sha256:${sha256Hex(`kiln-local-harness:${providerId}:${jobModel}`)}`;
  const attestationDigest = `sha256:${sha256Hex(`kiln-local-terms:${providerId}:${termsUrl}`)}`;
  const benchmarkDigest = `sha256:${sha256Hex(`kiln-local-benchmark:${providerId}:${jobModel}`)}`;

  const draft = {
    schemaVersion: "dirgha.gpu-offer.v1",
    offerId,
    providerId,
    sku: "local-gpu",
    gpuModel: "local GPU (self-hosted)",
    vramGb: 24,
    region,
    residencyClasses: [recipe.region],
    interruption: "none",
    interruptionNoticeS: 0,
    priceUsdPerGpuHour: price,
    capacityGpus: 1,
    capacityProofDigest,
    capacityAttestedAt: nowIso,
    availableFrom: new Date(now.getTime() - 60_000).toISOString(),
    availableUntil: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    identity: {
      legalEntity: "Local self-hosted operator",
      registrationId: "LOCAL-SELF-HOSTED",
      jurisdiction: recipe.region,
      sanctionsScreenedOn: today,
      signingKeyFingerprint: partner.keyFingerprintSha256,
    },
    benchmark: {
      benchmarkId: "dirgha-admission-v1",
      engine: "local",
      model: jobModel,
      quantization: "bf16",
      tokensPerSecondC1: 100,
      measuredOn: today,
      artifactDigest: benchmarkDigest,
    },
    terms: {
      tosUrl: termsUrl,
      allowedJobClasses: ["fine-tuning"],
      attestedOn: today,
      attestationDigest,
    },
  };
  const signedOffer = signManifestEd25519(draft, partner.privateKeyPem).signedManifest;
  writeFileSync(join(outDir, "offer.json"), `${JSON.stringify(signedOffer, null, 2)}\n`);
  const harnessRun = {
    offerId,
    benchmarkId: "dirgha-admission-v1",
    model: jobModel,
    tokensPerSecondC1: 100,
    withinBand: true,
    artifactDigest: harnessDigest,
    runBy: "dirgha-harness",
    completedAt: nowIso,
  };
  writeFileSync(join(outDir, "harness-run.json"), `${JSON.stringify(harnessRun, null, 2)}\n`);

  const summary = {
    outDir,
    offerId,
    providerId,
    offer: join(outDir, "offer.json"),
    harnessRun: join(outDir, "harness-run.json"),
    partnerPublicKey: join(outDir, "partner.pub.pem"),
    partnerPrivateKey: join(outDir, "partner.key.pem"),
    signingPublicKey: join(outDir, "signing.pub.pem"),
    signingPrivateKey: join(outDir, "signing.key.pem"),
  };
  if (asJson) {
    emitJson({ ok: true, verb: "kiln offer init", ...summary });
  } else {
    stdout.write(
      `local offer created · ${providerId} · $${price}/gpu-h · residence ${recipe.region}\n` +
        `  ${join(outDir, "offer.json")}\n  ${join(outDir, "harness-run.json")}\n` +
        `  keys: partner.pub.pem / signing.key.pem (private keys mode 0600)\n`,
    );
  }
  return 0;
}

function writeReceiptOut(path: string, receipt: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
}

async function runKilnRun(argv: string[], ctx: SubcommandCtx, asJson: boolean): Promise<number> {
  const { flags } = parseFlags(argv);
  if (flags.help === true || flags.h === true) {
    stdout.write(`${HELP}\n`);
    return 0;
  }
  const recipePath = flagString(flags, "recipe");
  const offerPath = flagString(flags, "offer");
  const partnerId = flagString(flags, "partner-id");
  const partnerKeyPath = flagString(flags, "partner-public-key");
  const harnessPath = flagString(flags, "harness-run");
  const signingKeyPath = flagString(flags, "signing-key");
  const priceCeiling = Number(flagString(flags, "price-ceiling") ?? "");
  if (!recipePath || !offerPath || !partnerId || !partnerKeyPath || !harnessPath || !signingKeyPath) {
    return usageError(
      "dirgha kiln run: --recipe, --offer, --partner-id, --partner-public-key, --harness-run, --price-ceiling and --signing-key are required",
    );
  }
  if (!Number.isFinite(priceCeiling) || priceCeiling <= 0) {
    return usageError("dirgha kiln run: --price-ceiling must be a positive USD amount per GPU-hour");
  }
  const providerKind = flagString(flags, "provider") ?? "fake";
  if (providerKind !== "fake" && providerKind !== "kiln") {
    return usageError("dirgha kiln run: --provider must be fake or kiln");
  }

  let recipeRaw: unknown;
  let offer: unknown;
  let harnessRun: unknown;
  let partnerPublicKeyPem: string;
  let signingKeyPem: string;
  try {
    recipeRaw = readJsonFile(resolve(ctx.cwd, recipePath));
    offer = readJsonFile(resolve(ctx.cwd, offerPath));
    harnessRun = readJsonFile(resolve(ctx.cwd, harnessPath));
    partnerPublicKeyPem = readTextFile(resolve(ctx.cwd, partnerKeyPath));
    signingKeyPem = readTextFile(resolve(ctx.cwd, signingKeyPath));
  } catch (error) {
    return usageError(`dirgha kiln run: cannot read input file: ${(error as Error).message}`);
  }

  let rawLicenceRecord: unknown;
  let provider: TrainingProvider;
  if (providerKind === "kiln") {
    const licencesPath = flagString(flags, "licences");
    const datasetPath = flagString(flags, "dataset");
    const outputDir = flagString(flags, "output-dir");
    if (!licencesPath || !datasetPath || !outputDir) {
      return usageError(
        "dirgha kiln run --provider kiln: --licences, --dataset and --output-dir are required",
      );
    }
    try {
      rawLicenceRecord = readJsonFile(resolve(ctx.cwd, licencesPath));
    } catch (error) {
      return usageError(`dirgha kiln run: cannot read licence record: ${(error as Error).message}`);
    }
    try {
      provider = new KilnTrainingProvider({
        outputRoot: resolve(ctx.cwd, outputDir),
        datasetPath: resolve(ctx.cwd, datasetPath),
        licenceRecord: rawLicenceRecord,
        ...(flagString(flags, "python") ? { python: flagString(flags, "python")! } : {}),
        ...(flagString(flags, "trainer-script")
          ? { trainerScript: resolve(ctx.cwd, flagString(flags, "trainer-script")!) }
          : {}),
      });
    } catch (error) {
      const reason = error instanceof KilnProviderError ? error.reason : (error as Error).message;
      if (asJson) emitJson({ ok: false, verb: "kiln run", status: "refused", refusedBy: "licence_gate", reason });
      else stdout.write(`kiln run refused · refusedBy licence_gate · ${reason}\n`);
      return 1;
    }
  } else {
    provider = new FakeTrainingProvider();
  }

  const result = await runRecipe({
    recipe: recipeRaw,
    offer,
    partnerPublicKeys: { [partnerId]: partnerPublicKeyPem },
    harnessRun: harnessRun as Parameters<typeof runRecipe>[0]["harnessRun"],
    priceCeilingUsdPerGpuHour: priceCeiling,
    signingKeyPem,
    provider,
    ...(providerKind === "kiln" ? { licenceRecord: rawLicenceRecord } : {}),
  });

  const receiptOut = flagString(flags, "receipt-out");
  if (result.status === "completed" && result.receipt && receiptOut) {
    writeReceiptOut(resolve(ctx.cwd, receiptOut), result.receipt);
  }
  const outputDir = flagString(flags, "output-dir");
  if (result.status === "completed" && result.receipt && !receiptOut && providerKind === "kiln" && outputDir && result.jobId) {
    writeReceiptOut(resolve(ctx.cwd, outputDir, `receipt-${result.jobId}.json`), result.receipt);
  }

  if (asJson) {
    emitJson({
      ok: result.status === "completed",
      verb: "kiln run",
      provider: providerKind,
      ...result,
    });
  } else if (result.status === "completed") {
    stdout.write(
      `kiln run completed · job ${result.jobId} · provider ${providerKind} · stamp ${result.run?.stamp}\n` +
        `  artifact ${result.run?.artifactDigest}\n` +
        `  receipt ${result.receipt?.receiptId} · hash ${result.receipt?.hash}\n`,
    );
  } else {
    stdout.write(
      `kiln run refused · job ${result.jobId ?? "-"} · refusedBy ${result.refusedBy ?? "unknown"} · ${result.reason ?? ""}\n`,
    );
  }
  return result.status === "completed" ? 0 : 1;
}

function runReceiptVerify(argv: string[], ctx: SubcommandCtx, asJson: boolean): number {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true || positionals.length === 0) {
    stdout.write(`${HELP}\n`);
    return positionals.length === 0 ? 2 : 0;
  }
  const receiptPath = resolve(ctx.cwd, positionals[0]!);
  const publicKeyPath = flagString(flags, "public-key");
  if (!publicKeyPath) {
    return usageError("dirgha kiln receipt verify: --public-key <file> is required");
  }
  let receipt: unknown;
  let publicKeyPem: string;
  try {
    receipt = readJsonFile(receiptPath);
    publicKeyPem = readTextFile(resolve(ctx.cwd, publicKeyPath));
  } catch (error) {
    return usageError(`dirgha kiln receipt verify: cannot read file: ${(error as Error).message}`);
  }
  const verification = verifyTinkerReceipt(receipt, publicKeyPem);
  if (asJson) {
    emitJson({ ok: verification.valid, verb: "kiln receipt verify", ...verification });
  } else if (verification.valid) {
    stdout.write(
      `receipt valid · hash ok · signature ${verification.signatureValid === true ? "verified" : "unsigned"}\n`,
    );
  } else {
    stdout.write(`receipt invalid · ${verification.reason ?? "unknown"}\n`);
  }
  return verification.valid ? 0 : 1;
}

export const kilnSubcommand: Subcommand = {
  name: "kiln",
  description: "First-party fine-tuning adapter (TRL SFTTrainer on one box)",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const asJson = flags.json === true;
    const group = positionals[0];

    if (!group || group === "help" || flags.help === true || flags.h === true) {
      stdout.write(`${HELP}\n`);
      return group || flags.help === true || flags.h === true ? 0 : 2;
    }
    const rest = positionals.slice(1);

    if (group === "recipe") {
      if (rest[0] !== "validate") return usageError("dirgha kiln recipe: expected 'validate <recipe.json>'");
      if (!rest[1]) return usageError("dirgha kiln recipe validate: <recipe.json> is required");
      return runRecipeValidate(rest[1], ctx, asJson);
    }
    if (group === "licence" || group === "license") {
      if (rest[0] !== "check") return usageError("dirgha kiln licence: expected 'check --licences <file> --recipe <file>'");
      return runLicenceCheck(argv.slice(2), ctx, asJson);
    }
    if (group === "offer") {
      if (rest[0] !== "init") return usageError("dirgha kiln offer: expected 'init --recipe <file> --out <dir>'");
      return runOfferInit(argv.slice(2), ctx, asJson);
    }
    if (group === "run") {
      return runKilnRun(argv.slice(1), ctx, asJson);
    }
    if (group === "receipt") {
      if (rest[0] !== "verify") return usageError("dirgha kiln receipt: expected 'verify <receipt.json> --public-key <file>'");
      return runReceiptVerify(argv.slice(2), ctx, asJson);
    }
    if (group === "verify") {
      return runReceiptVerify(argv.slice(1), ctx, asJson);
    }
    return usageError(`dirgha kiln: unknown command "${group}"\n\n${HELP}`);
  },
};
