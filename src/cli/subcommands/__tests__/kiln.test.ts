/**
 * CLI contract tests for `dirgha kiln`: recipe validation, local offer
 * creation, the end-to-end run (fake provider and the live kiln provider
 * spawned through a stub interpreter), licence refusals and offline receipt
 * verification.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../../safety/lokahi-crypto.js";
import { TINKER_RECIPE_SCHEMA_VERSION } from "../../../tinker/recipe.js";
import { KILN_LICENCE_RECORD_SCHEMA_VERSION } from "../../../tinker/licence.js";
import { kilnSubcommand } from "../kiln.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const BASE_MODEL = "Qwen/Qwen2.5-0.5B-Instruct";
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function fixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-kiln-cli-"));
  dirs.push(dir);
  const dataset = '{"text":"kiln cli smoke"}\n';
  const datasetPath = join(dir, "train.jsonl");
  writeFileSync(datasetPath, dataset);
  const datasetDigest = `sha256:${sha256Hex(dataset)}`;
  const recipePath = join(dir, "recipe.json");
  writeFileSync(
    recipePath,
    JSON.stringify({
      schemaVersion: TINKER_RECIPE_SCHEMA_VERSION,
      baseModel: BASE_MODEL,
      baseModelRevisionDigest: `sha256:${"c".repeat(64)}`,
      datasetRef: "local/kiln-dataset",
      datasetDigest,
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
      deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      idempotencyKey: "kiln-cli-0001",
    }),
  );
  const licencesPath = join(dir, "licences.json");
  writeFileSync(
    licencesPath,
    JSON.stringify({
      schemaVersion: KILN_LICENCE_RECORD_SCHEMA_VERSION,
      models: {
        [BASE_MODEL]: { licence: "Apache-2.0", source: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct" },
      },
      datasets: {
        "local/kiln-dataset": { licence: "LicenseRef-internal", source: "customer registry" },
      },
    }),
  );
  return { dir, datasetPath, datasetDigest, recipePath, licencesPath };
}

async function initOffer(dir: string, recipePath: string) {
  const { code, out } = await capture(() =>
    kilnSubcommand.run(
      ["offer", "init", "--recipe", recipePath, "--out", join(dir, "local"), "--json"],
      { cwd: dir },
    ),
  );
  expect(code).toBe(0);
  return JSON.parse(out) as {
    offer: string;
    harnessRun: string;
    partnerPublicKey: string;
    signingPrivateKey: string;
    signingPublicKey: string;
  };
}

function baseRunArgs(fx: ReturnType<typeof fixtureDir>, offer: Awaited<ReturnType<typeof initOffer>>) {
  return [
    "run",
    "--recipe",
    fx.recipePath,
    "--offer",
    offer.offer,
    "--partner-id",
    "self-hosted",
    "--partner-public-key",
    offer.partnerPublicKey,
    "--harness-run",
    offer.harnessRun,
    "--price-ceiling",
    "1",
    "--signing-key",
    offer.signingPrivateKey,
  ];
}

function stubPython(dir: string): string {
  const ended = new Date();
  const started = new Date(ended.getTime() - 2000);
  const result = {
    trlVersion: "0.29.0",
    peftVersion: "0.14.0",
    torchVersion: "2.6.0",
    trainingLog: [
      { step: 1, loss: 2.0 },
      { step: 2, loss: 1.2 },
    ],
    evalResults: [
      { metric: "eval_loss", value: 1.3 },
      { metric: "accuracy", value: 0.7 },
    ],
    gpuSeconds: 2,
    startedAt: started.toISOString(),
    endedAt: ended.toISOString(),
  };
  const stub = join(dir, "python-stub.sh");
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      "mkdir -p adapter",
      'printf \'{"synthetic":true}\\n\' > adapter/adapter_config.json',
      `cat > result.json <<'JSON'`,
      JSON.stringify(result),
      "JSON",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  return stub;
}

describe("dirgha kiln", () => {
  it("prints help and refuses an unknown command", async () => {
    const help = await capture(() => kilnSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha kiln");
    const unknown = await capture(() => kilnSubcommand.run(["bogus"], { cwd: process.cwd() }));
    expect(unknown.code).toBe(2);
  });

  it("validates a recipe and checks licences", async () => {
    const fx = fixtureDir();
    const validate = await capture(() =>
      kilnSubcommand.run(["recipe", "validate", fx.recipePath, "--json"], { cwd: fx.dir }),
    );
    expect(validate.code).toBe(0);
    expect((JSON.parse(validate.out) as { valid: boolean }).valid).toBe(true);

    const licence = await capture(() =>
      kilnSubcommand.run(
        ["licence", "check", "--licences", fx.licencesPath, "--recipe", fx.recipePath, "--json"],
        { cwd: fx.dir },
      ),
    );
    expect(licence.code).toBe(0);
    expect((JSON.parse(licence.out) as { allowed: boolean }).allowed).toBe(true);
  });

  it("runs the fake provider end to end and verifies the signed receipt", async () => {
    const fx = fixtureDir();
    const offer = await initOffer(fx.dir, fx.recipePath);
    const receiptOut = join(fx.dir, "receipt.json");
    const run = await capture(() =>
      kilnSubcommand.run(
        [...baseRunArgs(fx, offer), "--receipt-out", receiptOut, "--json"],
        { cwd: fx.dir },
      ),
    );
    expect(run.code).toBe(0);
    const envelope = JSON.parse(run.out) as {
      status: string;
      run: { stamp: string };
      receipt: { trainingProviderId: string; stamp: string };
    };
    expect(envelope.status).toBe("completed");
    expect(envelope.run.stamp).toBe("synthetic-fake-provider");
    expect(envelope.receipt.trainingProviderId).toBe("fake");

    const verify = await capture(() =>
      kilnSubcommand.run(
        ["receipt", "verify", receiptOut, "--public-key", offer.signingPublicKey, "--json"],
        { cwd: fx.dir },
      ),
    );
    expect(verify.code).toBe(0);
    expect((JSON.parse(verify.out) as { valid: boolean }).valid).toBe(true);
  });

  it("runs the live kiln provider through the stub trainer and verifies the receipt", async () => {
    const fx = fixtureDir();
    const offer = await initOffer(fx.dir, fx.recipePath);
    const python = stubPython(fx.dir);
    const outputDir = join(fx.dir, "runs");
    const receiptOut = join(fx.dir, "live-receipt.json");
    const run = await capture(() =>
      kilnSubcommand.run(
        [
          ...baseRunArgs(fx, offer),
          "--provider",
          "kiln",
          "--licences",
          fx.licencesPath,
          "--dataset",
          fx.datasetPath,
          "--output-dir",
          outputDir,
          "--python",
          python,
          "--receipt-out",
          receiptOut,
          "--json",
        ],
        { cwd: fx.dir },
      ),
    );
    expect(run.code).toBe(0);
    const envelope = JSON.parse(run.out) as {
      status: string;
      run: { providerId: string; stamp: string; artifactDigest: string };
      receipt: { trainingProviderId: string; stamp: string };
    };
    expect(envelope.status).toBe("completed");
    expect(envelope.run.providerId).toBe("kiln");
    expect(envelope.run.stamp).toBe("kiln-trl-0.29.0");
    expect(envelope.receipt.trainingProviderId).toBe("kiln");

    const verify = await capture(() =>
      kilnSubcommand.run(
        ["receipt", "verify", receiptOut, "--public-key", offer.signingPublicKey, "--json"],
        { cwd: fx.dir },
      ),
    );
    expect(verify.code).toBe(0);
    expect((JSON.parse(verify.out) as { valid: boolean }).valid).toBe(true);
  });

  it("refuses a live run at the licence gate with exit 1", async () => {
    const fx = fixtureDir();
    const offer = await initOffer(fx.dir, fx.recipePath);
    const python = stubPython(fx.dir);
    const badLicences = join(fx.dir, "bad-licences.json");
    writeFileSync(
      badLicences,
      JSON.stringify({
        schemaVersion: KILN_LICENCE_RECORD_SCHEMA_VERSION,
        models: {
          [BASE_MODEL]: { licence: "AGPL-3.0-only", source: "https://example.invalid/model" },
        },
        datasets: {
          "local/kiln-dataset": { licence: "LicenseRef-internal", source: "customer registry" },
        },
      }),
    );
    const run = await capture(() =>
      kilnSubcommand.run(
        [
          ...baseRunArgs(fx, offer),
          "--provider",
          "kiln",
          "--licences",
          badLicences,
          "--dataset",
          fx.datasetPath,
          "--output-dir",
          join(fx.dir, "runs"),
          "--python",
          python,
          "--json",
        ],
        { cwd: fx.dir },
      ),
    );
    expect(run.code).toBe(1);
    const envelope = JSON.parse(run.out) as { status: string; refusedBy: string; reason: string };
    expect(envelope.status).toBe("refused");
    expect(envelope.refusedBy).toBe("licence_gate");
    expect(envelope.reason).toBe("model_licence_not_permitted:AGPL-3.0-only");
    // No run directory is created for a refused run.
    expect(() => readFileSync(join(fx.dir, "runs", "receipt.json"))).toThrow();
  });

  it("reports a spend-cap refusal with exit 1", async () => {
    const fx = fixtureDir();
    const offer = await initOffer(fx.dir, fx.recipePath);
    const capped = JSON.parse(readFileSync(fx.recipePath, "utf8")) as Record<string, unknown>;
    capped.maxSpendUsd = 0.1;
    const cappedPath = join(fx.dir, "capped.json");
    writeFileSync(cappedPath, JSON.stringify(capped));
    const run = await capture(() =>
      kilnSubcommand.run(
        [
          ...baseRunArgs(fx, offer).map((arg) => (arg === fx.recipePath ? cappedPath : arg)),
          "--json",
        ],
        { cwd: fx.dir },
      ),
    );
    expect(run.code).toBe(1);
    const envelope = JSON.parse(run.out) as { refusedBy: string };
    expect(envelope.refusedBy).toBe("spend_cap");
  });
});
