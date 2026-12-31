/**
 * Kiln loop slice: dataset ingest + leakage gates → paired eval gate →
 * signed serving policy → receipted endpoint. Runs fully offline.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateEd25519Keypair,
  signManifestEd25519,
} from "../../safety/lokahi-crypto.js";
import { runRecipe } from "../runner.js";
import { FakeTrainingProvider } from "../fake-provider.js";
import { TINKER_RECIPE_SCHEMA_VERSION } from "../recipe.js";
import type { HarnessRun } from "../../gpu/admission.js";
import {
  addDataset,
  checkLeakage,
  readDatasetManifest,
  sealDataset,
  verifyDatasetFiles,
} from "../dataset.js";
import { loadPredictionsFile, runKilnEval } from "../eval-run.js";
import {
  buildServePolicy,
  kilnPolicyDigest,
  parseDecisionMap,
  resolvePolicyEffect,
  verifyServePolicy,
} from "../serve-policy.js";
import {
  startKilnServe,
  verifyKilnDecisionChain,
  verifyKilnServeReceipt,
} from "../serve.js";

const NOW = new Date("2026-12-31T05:00:00.000Z");
const LATER = new Date("2026-12-31T05:05:00.000Z");
const BASE_MODEL = "Qwen/Qwen2.5-0.5B-Instruct";
const DATASET_REF = "local/kiln-loop";
const DATASET_LICENCE = "LicenseRef-internal";
const partner = generateEd25519Keypair();
const signer = generateEd25519Keypair();

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-kiln-loop-"));
  dirs.push(dir);
  return dir;
}

function writeJsonl(path: string, rows: unknown[]): void {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function evalItems(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `e${index + 1}`,
    input: `case ${index + 1}: tool call ${index + 1}`,
    expected: index % 2 === 0 ? "allow" : "deny",
  }));
}

function trainRows() {
  return [
    { id: "t1", input: "restart the router", label: "allow" },
    { id: "t2", input: "delete the audit log", label: "deny" },
    { id: "t3", input: "escalate the incident", label: "escalate" },
  ];
}

function addFixtureDataset(storeDir: string) {
  const dir = tempDir();
  const trainPath = join(dir, "train.jsonl");
  writeJsonl(trainPath, trainRows());
  const added = addDataset({
    path: trainPath,
    name: "kiln-loop",
    licence: DATASET_LICENCE,
    source: "unit fixture",
    storeDir,
    now: NOW,
  });
  expect(added.ok).toBe(true);
  if (!added.ok) throw new Error("addDataset failed");

  const evalPath = join(dir, "eval.jsonl");
  const items = evalItems(10);
  writeJsonl(evalPath, items);
  const sealed = sealDataset({ name: "kiln-loop", evalPath, storeDir, now: NOW });
  expect(sealed.ok).toBe(true);
  if (!sealed.ok) throw new Error("sealDataset failed");
  return { manifest: sealed.manifest, trainPath, evalPath, items };
}

async function fakeRunReceipt(datasetDigest: string) {
  const recipe = {
    schemaVersion: TINKER_RECIPE_SCHEMA_VERSION,
    baseModel: BASE_MODEL,
    baseModelRevisionDigest: `sha256:${"c".repeat(64)}`,
    datasetRef: DATASET_REF,
    datasetDigest,
    method: "qlora",
    methodParams: {
      epochs: 1,
      learningRate: 0.0002,
      batchSize: 2,
      loraRank: 8,
      loraAlpha: 16,
      targetModules: ["q_proj", "v_proj"],
    },
    seed: 42,
    evalSuiteRef: "kiln-loop-eval-v1",
    maxSpendUsd: 10,
    estimatedGpuHours: { gpuHoursLow: 0.1, gpuHoursHigh: 0.2 },
    region: "IN",
    deadline: new Date(NOW.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    idempotencyKey: "kiln-loop-test-0001",
  };
  const jobModel = `${BASE_MODEL}@${recipe.baseModelRevisionDigest.slice("sha256:".length)}`;
  const offerDraft = {
    schemaVersion: "dirgha.gpu-offer.v1",
    offerId: "offer-loop-1",
    providerId: "sovereign-in",
    sku: "local-gpu",
    gpuModel: "local GPU (self-hosted)",
    vramGb: 24,
    region: "IN",
    residencyClasses: ["IN"],
    interruption: "none",
    interruptionNoticeS: 0,
    priceUsdPerGpuHour: 1,
    capacityGpus: 1,
    capacityProofDigest: `sha256:${"b".repeat(64)}`,
    capacityAttestedAt: NOW.toISOString(),
    availableFrom: new Date(NOW.getTime() - 60_000).toISOString(),
    availableUntil: new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    identity: {
      legalEntity: "Local self-hosted operator",
      registrationId: "LOCAL-SELF-HOSTED",
      jurisdiction: "IN",
      sanctionsScreenedOn: "2026-12-31",
      signingKeyFingerprint: partner.keyFingerprintSha256,
    },
    benchmark: {
      benchmarkId: "dirgha-admission-v1",
      engine: "local",
      model: jobModel,
      quantization: "bf16",
      tokensPerSecondC1: 100,
      measuredOn: "2026-12-31",
      artifactDigest: `sha256:${"e".repeat(64)}`,
    },
    terms: {
      tosUrl: "https://example.invalid/kiln-terms",
      allowedJobClasses: ["fine-tuning"],
      attestedOn: "2026-12-31",
      attestationDigest: `sha256:${"b".repeat(64)}`,
    },
  };
  const offer = signManifestEd25519(offerDraft, partner.privateKeyPem).signedManifest;
  const harnessRun: HarnessRun = {
    offerId: "offer-loop-1",
    benchmarkId: "dirgha-admission-v1",
    model: jobModel,
    tokensPerSecondC1: 100,
    withinBand: true,
    artifactDigest: `sha256:${"e".repeat(64)}`,
    runBy: "dirgha-harness",
    completedAt: NOW.toISOString(),
  };
  const result = await runRecipe({
    recipe,
    offer,
    partnerPublicKeys: { "sovereign-in": partner.publicKeyPem },
    harnessRun,
    priceCeilingUsdPerGpuHour: 1,
    signingKeyPem: signer.privateKeyPem,
    provider: new FakeTrainingProvider(),
    now: NOW,
  });
  expect(result.status).toBe("completed");
  if (!result.receipt) throw new Error("no receipt");
  return result.receipt;
}

function predictionsText(items: ReturnType<typeof evalItems>, correct: Set<string>, model: string) {
  return items
    .map((item) => {
      const label = correct.has(item.id)
        ? item.expected
        : item.expected === "allow"
          ? "deny"
          : "allow";
      return JSON.stringify({ id: item.id, label, model });
    })
    .join("\n") + "\n";
}

describe("kiln dataset gates", () => {
  it("ingests a private dataset, records scan results and refuses secrets", () => {
    const storeDir = tempDir();
    const dir = tempDir();
    const trainPath = join(dir, "train.jsonl");
    writeJsonl(trainPath, [
      { id: "t1", input: "reset the router", label: "allow" },
      { id: "t2", input: "contact ops@example.com about the outage", label: "ask" },
      { id: "t3", input: "reset the router", label: "allow" },
    ]);
    const added = addDataset({
      path: trainPath,
      name: "private-ops",
      licence: DATASET_LICENCE,
      source: "internal tickets",
      storeDir,
      now: NOW,
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.manifest.train.rows).toBe(3);
    expect(added.manifest.train.sha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(added.manifest.trainScan.pii).toEqual({ count: 1, kinds: ["email"] });
    expect(added.manifest.trainScan.duplicates).toBe(1);
    expect(readFileSync(added.manifestPath, "utf8")).toContain("private-ops");

    const secretPath = join(dir, "secret.jsonl");
    const fakeAwsKey = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    writeJsonl(secretPath, [
      { id: "s1", input: `token ${fakeAwsKey} leaked`, label: "deny" },
    ]);
    const refused = addDataset({
      path: secretPath,
      name: "leaky",
      licence: DATASET_LICENCE,
      source: "fixture",
      storeDir,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reason).toBe("scan_secrets_found");
      expect(refused.errors).toContain("secret:aws_access_key");
    }

    const badLicence = addDataset({
      path: trainPath,
      name: "gpl-data",
      licence: "GPL-3.0-only",
      source: "fixture",
      storeDir,
    });
    expect(badLicence.ok).toBe(false);
    if (!badLicence.ok) expect(badLicence.reason).toContain("dataset_licence_not_permitted");
  });

  it("seals the split and refuses leaked eval rows (exact, normalised or id)", () => {
    const storeDir = tempDir();
    const dir = tempDir();
    const trainPath = join(dir, "train.jsonl");
    writeJsonl(trainPath, trainRows());
    addDataset({
      path: trainPath,
      name: "kiln-loop",
      licence: DATASET_LICENCE,
      source: "fixture",
      storeDir,
    });

    const leakPath = join(dir, "leak.jsonl");
    writeJsonl(leakPath, [
      { id: "e1", input: "  RESTART   the router ", expected: "allow" },
    ]);
    const refused = sealDataset({ name: "kiln-loop", evalPath: leakPath, storeDir });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reason).toBe("leakage:eval_in_train");
      expect(refused.errors).toContain("exact_overlap:1");
    }

    const idLeakPath = join(dir, "id-leak.jsonl");
    writeJsonl(idLeakPath, [{ id: "t2", input: "something else", expected: "deny" }]);
    const idRefused = sealDataset({ name: "kiln-loop", evalPath: idLeakPath, storeDir });
    expect(idRefused.ok).toBe(false);
    if (!idRefused.ok) expect(idRefused.errors).toContain("id_overlap:1");

    const cleanEval = join(dir, "clean.jsonl");
    writeJsonl(cleanEval, evalItems(4));
    const sealed = sealDataset({ name: "kiln-loop", evalPath: cleanEval, storeDir });
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) return;
    expect(sealed.manifest.splitDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(sealed.leakage.exactOverlap).toBe(0);
    expect(sealed.leakage.idOverlap).toBe(0);

    const loaded = readDatasetManifest(storeDir, "kiln-loop");
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(verifyDatasetFiles(storeDir, loaded.manifest).ok).toBe(true);

    const tampered = join(storeDir, "datasets", "kiln-loop", "train.jsonl");
    writeFileSync(tampered, readFileSync(tampered, "utf8") + '{"id":"x","input":"tampered"}\n');
    const tamperCheck = verifyDatasetFiles(storeDir, loaded.manifest);
    expect(tamperCheck.ok).toBe(false);
    if (!tamperCheck.ok) expect(tamperCheck.reason).toBe("dataset_tampered:train");
  });

  it("reports overlap counts directly", () => {
    const report = checkLeakage(
      [{ id: "a", input: "Hello World" }, { id: "b", input: "other" }],
      [{ id: "c", input: "hello   world" }],
    );
    expect(report.exactOverlap).toBe(1);
    expect(report.sample[0]?.by).toBe("content");
  });
});

describe("kiln eval run and policy mapping", () => {
  it("scores predictions on the sealed split and applies the paired gate", () => {
    const storeDir = tempDir();
    const { manifest, items } = addFixtureDataset(storeDir);
    const predictionsDir = tempDir();
    const baselinePath = join(predictionsDir, "baseline.jsonl");
    const candidatePath = join(predictionsDir, "candidate.jsonl");
    writeFileSync(baselinePath, predictionsText(items, new Set(["e1", "e2"]), "base"));
    writeFileSync(candidatePath, predictionsText(items, new Set(items.map((i) => i.id)), "candidate"));

    const baseline = loadPredictionsFile(baselinePath);
    const candidate = loadPredictionsFile(candidatePath);
    expect(baseline.ok && candidate.ok).toBe(true);
    if (!baseline.ok || !candidate.ok) return;

    const passed = runKilnEval({
      manifest,
      storeDir,
      baselinePredictions: baseline.predictions,
      candidatePredictions: candidate.predictions,
      now: LATER,
    });
    expect(passed.ok).toBe(true);
    if (!passed.ok) return;
    expect(passed.report.pass).toBe(true);
    expect(passed.report.baseline.passed).toBe(2);
    expect(passed.report.candidate.passed).toBe(10);
    expect(passed.report.liftPp).toBe(80);
    expect(passed.report.pValue).toBeLessThan(0.05);
    expect(passed.report.datasetDigest).toBe(manifest.splitDigest);

    const regressed = runKilnEval({
      manifest,
      storeDir,
      baselinePredictions: candidate.predictions,
      candidatePredictions: baseline.predictions,
      now: LATER,
    });
    expect(regressed.ok).toBe(true);
    if (!regressed.ok) return;
    expect(regressed.report.pass).toBe(false);
    expect(regressed.report.reasons.length).toBeGreaterThan(0);
  });

  it("builds a signed serving policy only from a passing eval and a valid receipt", async () => {
    const storeDir = tempDir();
    const { manifest, items } = addFixtureDataset(storeDir);
    const receipt = await fakeRunReceipt(manifest.train.sha256);
    const evalPass = runKilnEval({
      manifest,
      storeDir,
      baselinePredictions: Object.fromEntries(items.map((i) => [i.id, "nope"])),
      candidatePredictions: Object.fromEntries(items.map((i) => [i.id, i.expected])),
      now: LATER,
    });
    expect(evalPass.ok).toBe(true);
    if (!evalPass.ok) return;

    const map = parseDecisionMap("allow=allow,deny=deny,escalate=ask");
    expect(map.ok).toBe(true);
    if (!map.ok) return;

    const built = buildServePolicy({
      runReceipt: receipt,
      runReceiptPublicKeyPem: signer.publicKeyPem,
      evalReport: evalPass.report,
      manifest,
      decisionMap: map.map,
      signingKeyPem: signer.privateKeyPem,
      now: LATER,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.policy.defaultEffect).toBe("deny");
    expect(built.policy.model.artifactDigest).toBe(receipt.artifactDigest);

    const verified = verifyServePolicy(built.policy, signer.publicKeyPem);
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.policyDigest).toBe(built.policyDigest);
    expect(built.policyDigest).toBe(kilnPolicyDigest(built.policy));

    const wrongKey = generateEd25519Keypair();
    expect(verifyServePolicy(built.policy, wrongKey.publicKeyPem).ok).toBe(false);

    const tampered = { ...built.policy, decisionMap: { allow: "allow", deny: "allow" } };
    expect(verifyServePolicy(tampered, signer.publicKeyPem).ok).toBe(false);
  });

  it("refuses a policy when the eval gate fails or the dataset digest moved", async () => {
    const storeDir = tempDir();
    const { manifest, items } = addFixtureDataset(storeDir);
    const receipt = await fakeRunReceipt(manifest.train.sha256);
    const evalFail = runKilnEval({
      manifest,
      storeDir,
      baselinePredictions: Object.fromEntries(items.map((i) => [i.id, i.expected])),
      candidatePredictions: Object.fromEntries(items.map((i) => [i.id, "nope"])),
      now: LATER,
    });
    expect(evalFail.ok).toBe(true);
    if (!evalFail.ok) return;
    expect(evalFail.report.pass).toBe(false);

    const map = parseDecisionMap("allow=allow,deny=deny");
    if (!map.ok) return;
    const refused = buildServePolicy({
      runReceipt: receipt,
      runReceiptPublicKeyPem: signer.publicKeyPem,
      evalReport: evalFail.report,
      manifest,
      decisionMap: map.map,
      signingKeyPem: signer.privateKeyPem,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe("eval_gate_not_passed");

    const passReport = runKilnEval({
      manifest,
      storeDir,
      baselinePredictions: Object.fromEntries(items.map((i) => [i.id, "nope"])),
      candidatePredictions: Object.fromEntries(items.map((i) => [i.id, i.expected])),
      now: LATER,
    });
    if (!passReport.ok) return;
    const mismatch = buildServePolicy({
      runReceipt: receipt,
      runReceiptPublicKeyPem: signer.publicKeyPem,
      evalReport: passReport.report,
      manifest: { ...manifest, train: { ...manifest.train, sha256: `sha256:${"a".repeat(64)}` } },
      decisionMap: map.map,
      signingKeyPem: signer.privateKeyPem,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.reason).toBe("dataset_digest_mismatch");
  });
});

describe("kiln receipted endpoint", () => {
  async function preparePolicy() {
    const storeDir = tempDir();
    const { manifest, items } = addFixtureDataset(storeDir);
    const receipt = await fakeRunReceipt(manifest.train.sha256);
    const evalReport = runKilnEval({
      manifest,
      storeDir,
      baselinePredictions: Object.fromEntries(items.map((i) => [i.id, "nope"])),
      candidatePredictions: Object.fromEntries(items.map((i) => [i.id, i.expected])),
      now: LATER,
    });
    if (!evalReport.ok) throw new Error("eval failed");
    const map = parseDecisionMap("allow=allow,deny=deny,escalate=ask");
    if (!map.ok) throw new Error("map failed");
    const built = buildServePolicy({
      runReceipt: receipt,
      runReceiptPublicKeyPem: signer.publicKeyPem,
      evalReport: evalReport.report,
      manifest,
      decisionMap: map.map,
      signingKeyPem: signer.privateKeyPem,
      now: LATER,
    });
    if (!built.ok) throw new Error(built.reason);
    return built.policy;
  }

  it("serves decisions behind the policy and signs every receipt", async () => {
    const policy = await preparePolicy();
    const dir = tempDir();
    const decisionLog = join(dir, "decisions.jsonl");
    const deployReceiptPath = join(dir, "deploy.json");
    const handle = await startKilnServe({
      policy,
      policyPublicKeyPem: signer.publicKeyPem,
      signingKeyPem: signer.privateKeyPem,
      predictor: (input) => (input.includes("delete") ? "deny" : input.includes("escalate") ? "escalate" : "allow"),
      port: 0,
      host: "127.0.0.1",
      decisionLogPath: decisionLog,
      deployReceiptPath,
      now: () => LATER,
    });
    try {
      const health = await fetch(`${handle.url}/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as { ok: boolean; policyDigest: string };
      expect(healthBody.ok).toBe(true);
      expect(healthBody.policyDigest).toBe(handle.policyDigest);

      const allow = await fetch(`${handle.url}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "restart the router" }),
      });
      expect(allow.status).toBe(200);
      const allowBody = (await allow.json()) as {
        decision: string;
        label: string;
        receiptHash: string;
      };
      expect(allowBody.decision).toBe("allow");
      expect(allowBody.label).toBe("allow");

      const deny = await fetch(`${handle.url}/decide`, {
        method: "POST",
        body: JSON.stringify({ input: "delete the audit log" }),
      });
      expect(((await deny.json()) as { decision: string }).decision).toBe("deny");

      const ask = await fetch(`${handle.url}/decide`, {
        method: "POST",
        body: JSON.stringify({ input: "escalate the incident" }),
      });
      expect(((await ask.json()) as { decision: string }).decision).toBe("ask");

      const invalid = await fetch(`${handle.url}/decide`, {
        method: "POST",
        body: JSON.stringify({ input: "" }),
      });
      expect(invalid.status).toBe(400);
      expect(((await invalid.json()) as { decision: string }).decision).toBe("deny");

      expect(handle.decisions().length).toBe(4);
      expect(readFileSync(decisionLog, "utf8").trim().split("\n").length).toBe(4);

      const deploy = handle.deployReceipt;
      expect(deploy.policyDigest).toBe(handle.policyDigest);
      expect(deploy.artifactDigest).toBe(policy.model.artifactDigest);
      expect(readFileSync(deployReceiptPath, "utf8")).toContain(deploy.receiptId);

      const deployCheck = verifyKilnServeReceipt(deploy, signer.publicKeyPem);
      expect(deployCheck.valid).toBe(true);
      const decisionCheck = verifyKilnServeReceipt(handle.decisions()[0], signer.publicKeyPem);
      expect(decisionCheck.valid).toBe(true);
      expect(verifyKilnDecisionChain(handle.decisions(), signer.publicKeyPem)).toEqual({
        valid: true,
        count: 4,
      });

      const tampered = { ...handle.decisions()[0], effect: "deny" } as Record<string, unknown>;
      expect(verifyKilnServeReceipt(tampered, signer.publicKeyPem).valid).toBe(false);
      const brokenChain = [handle.decisions()[1], handle.decisions()[0]];
      expect(verifyKilnDecisionChain(brokenChain, signer.publicKeyPem).valid).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it("resolves unmapped or missing labels to deny", () => {
    const policy = { decisionMap: { allow: "allow", escalate: "ask" }, defaultEffect: "deny" as const };
    expect(resolvePolicyEffect(policy, "allow")).toEqual({ effect: "allow", reason: "mapped" });
    expect(resolvePolicyEffect(policy, "escalate")).toEqual({ effect: "ask", reason: "mapped" });
    expect(resolvePolicyEffect(policy, "something-new")).toEqual({ effect: "deny", reason: "unmapped_label" });
    expect(resolvePolicyEffect(policy, null)).toEqual({ effect: "deny", reason: "no_label" });
    expect(resolvePolicyEffect(policy, "")).toEqual({ effect: "deny", reason: "no_label" });
    expect(resolvePolicyEffect(policy, "toString")).toEqual({ effect: "deny", reason: "unmapped_label" });
  });

  it("fails closed on a predictor error and refuses an unverified policy", async () => {
    const policy = await preparePolicy();
    const handle = await startKilnServe({
      policy,
      policyPublicKeyPem: signer.publicKeyPem,
      signingKeyPem: signer.privateKeyPem,
      predictor: () => {
        throw new Error("predictor down");
      },
      port: 0,
    });
    try {
      const response = await fetch(`${handle.url}/decide`, {
        method: "POST",
        body: JSON.stringify({ input: "anything" }),
      });
      const body = (await response.json()) as { decision: string; reason: string };
      expect(body.decision).toBe("deny");
      expect(body.reason).toBe("predictor_error");
      expect(handle.decisions()[0]?.effect).toBe("deny");
    } finally {
      await handle.close();
    }

    const tamperedPolicy = { ...policy, decisionMap: { allow: "allow" } };
    await expect(
      startKilnServe({
        policy: tamperedPolicy as typeof policy,
        policyPublicKeyPem: signer.publicKeyPem,
        signingKeyPem: signer.privateKeyPem,
        predictor: () => "allow",
        port: 0,
      }),
    ).rejects.toThrow(/serve_refused/);
  });
});
