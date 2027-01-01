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
import {
  addDataset,
  readDatasetManifest,
  readDatasetManifestFile,
  sealDataset,
  type KilnDatasetManifest,
} from "../../tinker/dataset.js";
import {
  DEFAULT_KILN_GATE_POLICY,
  loadPredictionsFile,
  parseGatePolicy,
  runKilnEval,
} from "../../tinker/eval-run.js";
import {
  buildServePolicy,
  parseDecisionMap,
  verifyServePolicy,
} from "../../tinker/serve-policy.js";
import {
  KILN_DECISION_RECEIPT_SCHEMA_VERSION,
  KILN_DEPLOY_RECEIPT_SCHEMA_VERSION,
  startKilnServe,
  createCommandPredictor,
  verifyKilnServeReceipt,
} from "../../tinker/serve.js";
import type { GatePolicy } from "../../eval/gate.js";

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
  data add <train.jsonl> --name <name> --licence <spdx> --source <uri>
           [--store <dir>] [--json]
                                 Ingest a private JSONL dataset: content digest,
                                 licence check, secret/PII scan, dedup report
  data seal <name> --eval <eval.jsonl> [--store <dir>] [--json]
                                 Pin the sealed eval split; refuses eval rows
                                 leaking into the train split
  eval run --manifest <manifest.json>|--dataset <name> [--store <dir>]
           --baseline-predictions <jsonl> --candidate-predictions <jsonl>
           [--gate-file <json>] [--model <id>] [--out <report.json>] [--json]
                                 Score base vs candidate on the sealed split and
                                 run the paired exact McNemar gate
  policy map --run-receipt <file> --run-public-key <file>
             --eval-report <file> --manifest <manifest.json>
             --map <label=effect,...> --signing-key <key> --out <policy.json>
             [--json]
                                 Map a passing eval to a signed serving policy
  policy verify <policy.json> --public-key <file> [--json]
                                 Verify a signed serving policy
  serve --policy <policy.json> --public-key <file> --signing-key <key>
        --predictor <executable> [--host <addr>] [--port <n>]
        [--receipts <jsonl>] [--deploy-receipt <json>] [--json]
                                 Serve the policy behind a receipted loopback
                                 endpoint (POST /decide, GET /health)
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

function storeDirFromFlags(
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): string {
  return resolve(ctx.cwd, flagString(flags, "store") ?? ".kiln");
}

function emitRefusal(
  asJson: boolean,
  verb: string,
  reason: string,
  errors?: string[],
): number {
  if (asJson) {
    emitJson({ ok: false, verb, refusedBy: reason, reason, ...(errors ? { errors } : {}) });
  } else {
    stdout.write(`${verb} refused · ${reason}${errors?.length ? ` · ${errors.join("; ")}` : ""}\n`);
  }
  return 1;
}

function runDataAdd(argv: string[], ctx: SubcommandCtx, asJson: boolean): number {
  const { flags, positionals } = parseFlags(argv);
  const verb = "kiln data add";
  const path = positionals[0];
  const name = flagString(flags, "name");
  const licence = flagString(flags, "licence") ?? flagString(flags, "license");
  const source = flagString(flags, "source");
  if (!path || !name || !licence || !source) {
    return usageError(
      "dirgha kiln data add: <train.jsonl> --name <name> --licence <spdx> --source <uri> are required",
    );
  }
  const result = addDataset({
    path: resolve(ctx.cwd, path),
    name,
    licence,
    source,
    storeDir: storeDirFromFlags(flags, ctx),
  });
  if (!result.ok) return emitRefusal(asJson, verb, result.reason, result.errors);
  if (asJson) {
    emitJson({
      ok: true,
      verb,
      dataset: result.manifest.name,
      licence: result.manifest.licence,
      trainDigest: result.manifest.train.sha256,
      rows: result.manifest.train.rows,
      scan: result.manifest.trainScan,
      manifest: result.manifestPath,
    });
  } else {
    const scan = result.manifest.trainScan;
    stdout.write(
      `dataset ${result.manifest.name} added · ${result.manifest.train.rows} rows · ${result.manifest.train.sha256}\n` +
        `  scan: secrets ${scan.secrets.count} · pii ${scan.pii.count} · duplicates ${scan.duplicates}\n` +
        `  manifest ${result.manifestPath}\n`,
    );
  }
  return 0;
}

function runDataSeal(argv: string[], ctx: SubcommandCtx, asJson: boolean): number {
  const { flags, positionals } = parseFlags(argv);
  const verb = "kiln data seal";
  const name = positionals[0];
  const evalPath = flagString(flags, "eval") ?? flagString(flags, "eval-set");
  if (!name || !evalPath) {
    return usageError("dirgha kiln data seal: <name> --eval <eval.jsonl> are required");
  }
  const result = sealDataset({
    name,
    evalPath: resolve(ctx.cwd, evalPath),
    storeDir: storeDirFromFlags(flags, ctx),
  });
  if (!result.ok) return emitRefusal(asJson, verb, result.reason, result.errors);
  if (asJson) {
    emitJson({
      ok: true,
      verb,
      dataset: result.manifest.name,
      splitDigest: result.manifest.splitDigest,
      trainDigest: result.manifest.train.sha256,
      evalDigest: result.manifest.eval?.sha256,
      trainRows: result.manifest.train.rows,
      evalRows: result.manifest.eval?.rows,
      leakage: result.leakage,
      manifest: result.manifestPath,
    });
  } else {
    stdout.write(
      `dataset ${result.manifest.name} sealed · split ${result.manifest.splitDigest}\n` +
        `  train ${result.manifest.train.rows} rows · eval ${result.manifest.eval?.rows} rows · leakage 0\n`,
    );
  }
  return 0;
}

function loadManifestFromFlags(
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): { ok: true; manifest: KilnDatasetManifest; storeDir: string } | { ok: false; reason: string; errors?: string[] } {
  const manifestFlag = flagString(flags, "manifest");
  if (manifestFlag) {
    const manifestPath = resolve(ctx.cwd, manifestFlag);
    const loaded = readDatasetManifestFile(manifestPath);
    if (!loaded.ok) return loaded;
    const storeDir = dirname(dirname(dirname(manifestPath)));
    return { ok: true, manifest: loaded.manifest, storeDir };
  }
  const name = flagString(flags, "dataset");
  if (!name) return { ok: false, reason: "dataset_required" };
  const storeDir = storeDirFromFlags(flags, ctx);
  const loaded = readDatasetManifest(storeDir, name);
  if (!loaded.ok) return loaded;
  return { ok: true, manifest: loaded.manifest, storeDir };
}

function runEvalRun(argv: string[], ctx: SubcommandCtx, asJson: boolean): number {
  const { flags } = parseFlags(argv);
  const verb = "kiln eval run";
  const loaded = loadManifestFromFlags(flags, ctx);
  if (!loaded.ok) return emitRefusal(asJson, verb, loaded.reason, loaded.errors);
  const baselinePath = flagString(flags, "baseline-predictions");
  const candidatePath = flagString(flags, "candidate-predictions");
  if (!baselinePath || !candidatePath) {
    return usageError(
      "dirgha kiln eval run: --baseline-predictions <jsonl> and --candidate-predictions <jsonl> are required",
    );
  }
  const baseline = loadPredictionsFile(resolve(ctx.cwd, baselinePath));
  if (!baseline.ok) return emitRefusal(asJson, verb, baseline.reason, baseline.errors);
  const candidate = loadPredictionsFile(resolve(ctx.cwd, candidatePath));
  if (!candidate.ok) return emitRefusal(asJson, verb, candidate.reason, candidate.errors);

  let gate: GatePolicy = DEFAULT_KILN_GATE_POLICY;
  const gateFile = flagString(flags, "gate-file") ?? flagString(flags, "gate");
  if (gateFile) {
    let raw: unknown;
    try {
      raw = readJsonFile(resolve(ctx.cwd, gateFile));
    } catch (error) {
      return usageError(`dirgha kiln eval run: cannot read gate file: ${(error as Error).message}`);
    }
    const parsed = parseGatePolicy(raw);
    if (!parsed.ok) return emitRefusal(asJson, verb, parsed.reason);
    gate = parsed.policy;
  }

  const result = runKilnEval({
    manifest: loaded.manifest,
    storeDir: loaded.storeDir,
    baselinePredictions: baseline.predictions,
    candidatePredictions: candidate.predictions,
    gate,
    ...(flagString(flags, "model") ? { model: flagString(flags, "model")! } : {}),
    ...(flagString(flags, "suite") ? { suite: flagString(flags, "suite")! } : {}),
  });
  if (!result.ok) return emitRefusal(asJson, verb, result.reason, result.errors);
  const outPath = flagString(flags, "out");
  if (outPath) {
    const target = resolve(ctx.cwd, outPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(result.report, null, 2)}\n`);
  }
  if (asJson) {
    emitJson({
      ok: true,
      verb,
      pass: result.report.pass,
      liftPp: result.report.liftPp,
      pValue: result.report.pValue ?? null,
      baseline: result.report.baseline,
      candidate: result.report.candidate,
      reasons: result.report.reasons,
      reportDigest: result.report.reportDigest,
      ...(outPath ? { report: resolve(ctx.cwd, outPath) } : {}),
    });
  } else {
    stdout.write(
      `eval ${result.report.pass ? "PASS" : "FAIL"} · lift ${result.report.liftPp}pp · ` +
        `base ${result.report.baseline.passed}/${result.report.baseline.total} · ` +
        `candidate ${result.report.candidate.passed}/${result.report.candidate.total}\n` +
        `  ${result.report.reasons.join("; ") || "gate passed"}\n`,
    );
  }
  return result.report.pass ? 0 : 1;
}

function runPolicyMap(argv: string[], ctx: SubcommandCtx, asJson: boolean): number {
  const { flags } = parseFlags(argv);
  const verb = "kiln policy map";
  const runReceiptPath = flagString(flags, "run-receipt");
  const runPublicKeyPath = flagString(flags, "run-public-key");
  const evalReportPath = flagString(flags, "eval-report");
  const mapSpec = flagString(flags, "map");
  const signingKeyPath = flagString(flags, "signing-key");
  const outPath = flagString(flags, "out");
  if (!runReceiptPath || !runPublicKeyPath || !evalReportPath || !mapSpec || !signingKeyPath || !outPath) {
    return usageError(
      "dirgha kiln policy map: --run-receipt, --run-public-key, --eval-report, --map, --signing-key and --out are required",
    );
  }
  const loaded = loadManifestFromFlags(flags, ctx);
  if (!loaded.ok) return emitRefusal(asJson, verb, loaded.reason, loaded.errors);
  const mapResult = parseDecisionMap(mapSpec);
  if (!mapResult.ok) return emitRefusal(asJson, verb, mapResult.reason);
  let runReceipt: unknown;
  let evalReport: unknown;
  try {
    runReceipt = readJsonFile(resolve(ctx.cwd, runReceiptPath));
    evalReport = readJsonFile(resolve(ctx.cwd, evalReportPath));
  } catch (error) {
    return usageError(`dirgha kiln policy map: cannot read input: ${(error as Error).message}`);
  }
  let runPublicKeyPem: string;
  let signingKeyPem: string;
  try {
    runPublicKeyPem = readTextFile(resolve(ctx.cwd, runPublicKeyPath));
    signingKeyPem = readTextFile(resolve(ctx.cwd, signingKeyPath));
  } catch (error) {
    return usageError(`dirgha kiln policy map: cannot read key: ${(error as Error).message}`);
  }
  const result = buildServePolicy({
    runReceipt,
    runReceiptPublicKeyPem: runPublicKeyPem,
    evalReport,
    manifest: loaded.manifest,
    decisionMap: mapResult.map,
    signingKeyPem,
  });
  if (!result.ok) return emitRefusal(asJson, verb, result.reason, result.errors);
  const target = resolve(ctx.cwd, outPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(result.policy, null, 2)}\n`);
  if (asJson) {
    emitJson({
      ok: true,
      verb,
      policyId: result.policy.policyId,
      policyDigest: result.policyDigest,
      decisionMap: result.policy.decisionMap,
      defaultEffect: result.policy.defaultEffect,
      policy: target,
    });
  } else {
    stdout.write(
      `serving policy ${result.policy.policyId} mapped · ${result.policyDigest}\n  ${target}\n`,
    );
  }
  return 0;
}

function runPolicyVerify(argv: string[], ctx: SubcommandCtx, asJson: boolean): number {
  const { flags, positionals } = parseFlags(argv);
  const verb = "kiln policy verify";
  const policyPath = positionals[0];
  const publicKeyPath = flagString(flags, "public-key");
  if (!policyPath || !publicKeyPath) {
    return usageError("dirgha kiln policy verify: <policy.json> --public-key <file> are required");
  }
  let policy: unknown;
  let publicKeyPem: string;
  try {
    policy = readJsonFile(resolve(ctx.cwd, policyPath));
    publicKeyPem = readTextFile(resolve(ctx.cwd, publicKeyPath));
  } catch (error) {
    return usageError(`dirgha kiln policy verify: cannot read file: ${(error as Error).message}`);
  }
  const result = verifyServePolicy(policy, publicKeyPem);
  if (asJson) {
    emitJson({
      ok: result.ok,
      verb,
      valid: result.ok,
      ...(result.ok ? { policyDigest: result.policyDigest } : { reason: result.reason }),
    });
  } else if (result.ok) {
    stdout.write(`policy valid · ${result.policyDigest}\n`);
  } else {
    stdout.write(`policy invalid · ${result.reason}\n`);
  }
  return result.ok ? 0 : 1;
}

async function runServe(argv: string[], ctx: SubcommandCtx, asJson: boolean): Promise<number> {
  const { flags } = parseFlags(argv);
  const verb = "kiln serve";
  const policyPath = flagString(flags, "policy");
  const publicKeyPath = flagString(flags, "public-key");
  const signingKeyPath = flagString(flags, "signing-key");
  const predictorCommand = flagString(flags, "predictor");
  if (!policyPath || !publicKeyPath || !signingKeyPath || !predictorCommand) {
    return usageError(
      "dirgha kiln serve: --policy, --public-key, --signing-key and --predictor are required",
    );
  }
  const portRaw = flagString(flags, "port");
  const port = portRaw === undefined ? 8787 : Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return usageError("dirgha kiln serve: --port must be an integer 0–65535");
  }
  let policy: unknown;
  let policyPublicKeyPem: string;
  let signingKeyPem: string;
  try {
    policy = readJsonFile(resolve(ctx.cwd, policyPath));
    policyPublicKeyPem = readTextFile(resolve(ctx.cwd, publicKeyPath));
    signingKeyPem = readTextFile(resolve(ctx.cwd, signingKeyPath));
  } catch (error) {
    return usageError(`dirgha kiln serve: cannot read file: ${(error as Error).message}`);
  }
  const receiptsPath = resolve(ctx.cwd, flagString(flags, "receipts") ?? "kiln-decisions.jsonl");
  const deployReceiptPath = resolve(
    ctx.cwd,
    flagString(flags, "deploy-receipt") ?? "kiln-deploy-receipt.json",
  );
  let handle;
  try {
    handle = await startKilnServe({
      policy: policy as Parameters<typeof startKilnServe>[0]["policy"],
      policyPublicKeyPem,
      signingKeyPem,
      predictor: createCommandPredictor(predictorCommand),
      ...(flagString(flags, "host") ? { host: flagString(flags, "host")! } : {}),
      port,
      decisionLogPath: receiptsPath,
      deployReceiptPath,
    });
  } catch (error) {
    const message = (error as Error).message;
    const reason = message.startsWith("serve_refused:") ? message.slice("serve_refused:".length) : message;
    return emitRefusal(asJson, verb, reason);
  }
  if (asJson) {
    emitJson({
      ok: true,
      verb,
      url: handle.url,
      port: handle.port,
      policyId: handle.policyId,
      policyDigest: handle.policyDigest,
      decisions: receiptsPath,
      deployReceipt: deployReceiptPath,
      deployReceiptId: handle.deployReceipt.receiptId,
    });
  } else {
    stdout.write(
      `kiln serve listening · ${handle.url} · policy ${handle.policyId} · ${handle.policyDigest}\n` +
        `  POST ${handle.url}/decide · receipts ${receiptsPath} · deploy receipt ${deployReceiptPath}\n`,
    );
  }
  await new Promise<void>((resolvePromise) => {
    const stop = () => {
      void handle.close().finally(resolvePromise);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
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
  const schema =
    typeof receipt === "object" && receipt !== null
      ? (receipt as Record<string, unknown>).schemaVersion
      : undefined;
  const verification =
    schema === KILN_DEPLOY_RECEIPT_SCHEMA_VERSION || schema === KILN_DECISION_RECEIPT_SCHEMA_VERSION
      ? verifyKilnServeReceipt(receipt, publicKeyPem)
      : verifyTinkerReceipt(receipt, publicKeyPem);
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
    if (group === "data") {
      if (rest[0] === "add") return runDataAdd(argv.slice(2), ctx, asJson);
      if (rest[0] === "seal") return runDataSeal(argv.slice(2), ctx, asJson);
      return usageError("dirgha kiln data: expected 'add <train.jsonl>' or 'seal <name> --eval <eval.jsonl>'");
    }
    if (group === "eval") {
      if (rest[0] !== "run") return usageError("dirgha kiln eval: expected 'run --manifest <manifest.json> ...'");
      return runEvalRun(argv.slice(2), ctx, asJson);
    }
    if (group === "policy") {
      if (rest[0] === "map") return runPolicyMap(argv.slice(2), ctx, asJson);
      if (rest[0] === "verify") return runPolicyVerify(argv.slice(2), ctx, asJson);
      return usageError("dirgha kiln policy: expected 'map' or 'verify'");
    }
    if (group === "serve") {
      return runServe(argv.slice(1), ctx, asJson);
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
