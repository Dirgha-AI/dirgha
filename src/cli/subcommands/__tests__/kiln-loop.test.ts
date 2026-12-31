/**
 * CLI contract for the Kiln loop slice: data add → data seal (licence +
 * leakage) → run → eval run → policy map / verify → serve refusal.
 * Runs offline with the fake training provider.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TINKER_RECIPE_SCHEMA_VERSION } from "../../../tinker/recipe.js";
import { KILN_LICENCE_RECORD_SCHEMA_VERSION } from "../../../tinker/licence.js";
import { kilnSubcommand } from "../kiln.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const BASE_MODEL = "Qwen/Qwen2.5-0.5B-Instruct";
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-kiln-loop-cli-"));
  dirs.push(dir);
  return dir;
}

function writeJsonl(path: string, rows: unknown[]): void {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function evalItems(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `e${index + 1}`,
    input: `decision case ${index + 1}`,
    expected: index % 2 === 0 ? "allow" : "deny",
  }));
}

function predictions(items: ReturnType<typeof evalItems>, correctIds: Set<string>): string {
  return (
    items
      .map((item) => {
        const label = correctIds.has(item.id)
          ? item.expected
          : item.expected === "allow"
            ? "deny"
            : "allow";
        return JSON.stringify({ id: item.id, label });
      })
      .join("\n") + "\n"
  );
}

async function run(args: string[], cwd: string) {
  return capture(() => kilnSubcommand.run(args, { cwd }));
}

describe("dirgha kiln loop CLI", () => {
  it("walks ingest → seal → run → eval → policy → verify without a GPU", async () => {
    const dir = tempDir();
    const store = join(dir, "store");
    const trainPath = join(dir, "train.jsonl");
    writeJsonl(trainPath, [
      { id: "t1", input: "restart the router", label: "allow" },
      { id: "t2", input: "delete the audit log", label: "deny" },
      { id: "t3", input: "escalate the incident", label: "escalate" },
    ]);
    const items = evalItems(10);
    const evalPath = join(dir, "eval.jsonl");
    writeJsonl(evalPath, items);

    const add = await run(
      ["data", "add", trainPath, "--name", "acme-support", "--licence", "LicenseRef-acme-internal", "--source", "internal tickets", "--store", store, "--json"],
      dir,
    );
    expect(add.code).toBe(0);
    const addBody = JSON.parse(add.out) as {
      ok: boolean;
      trainDigest: string;
      manifest: string;
    };
    expect(addBody.ok).toBe(true);

    const seal = await run(
      ["data", "seal", "acme-support", "--eval", evalPath, "--store", store, "--json"],
      dir,
    );
    expect(seal.code).toBe(0);
    const sealBody = JSON.parse(seal.out) as { ok: boolean; splitDigest: string; leakage: { exactOverlap: number } };
    expect(sealBody.ok).toBe(true);
    expect(sealBody.leakage.exactOverlap).toBe(0);

    const recipePath = join(dir, "recipe.json");
    writeFileSync(
      recipePath,
      JSON.stringify({
        schemaVersion: TINKER_RECIPE_SCHEMA_VERSION,
        baseModel: BASE_MODEL,
        baseModelRevisionDigest: `sha256:${"c".repeat(64)}`,
        datasetRef: "local/acme-support",
        datasetDigest: addBody.trainDigest,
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
        evalSuiteRef: "acme-support-v1",
        maxSpendUsd: 10,
        estimatedGpuHours: { gpuHoursLow: 0.1, gpuHoursHigh: 0.2 },
        region: "IN",
        deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        idempotencyKey: "kiln-loop-cli-0001",
      }),
    );
    const licencesPath = join(dir, "licences.json");
    writeFileSync(
      licencesPath,
      JSON.stringify({
        schemaVersion: KILN_LICENCE_RECORD_SCHEMA_VERSION,
        models: {
          [BASE_MODEL]: {
            licence: "Apache-2.0",
            source: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct",
          },
        },
        datasets: {
          "local/acme-support": { licence: "LicenseRef-acme-internal", source: "customer registry" },
        },
      }),
    );

    const offer = await run(
      ["offer", "init", "--recipe", recipePath, "--out", join(dir, "offer"), "--json"],
      dir,
    );
    expect(offer.code).toBe(0);
    const offerBody = JSON.parse(offer.out) as {
      offer: string;
      harnessRun: string;
      partnerPublicKey: string;
      signingPrivateKey: string;
      signingPublicKey: string;
    };

    const receiptPath = join(dir, "receipt.json");
    const recipeRun = await run(
      [
        "run",
        "--recipe", recipePath,
        "--offer", offerBody.offer,
        "--partner-id", "self-hosted",
        "--partner-public-key", offerBody.partnerPublicKey,
        "--harness-run", offerBody.harnessRun,
        "--price-ceiling", "1",
        "--signing-key", offerBody.signingPrivateKey,
        "--receipt-out", receiptPath,
        "--json",
      ],
      dir,
    );
    expect(recipeRun.code).toBe(0);
    expect((JSON.parse(recipeRun.out) as { status: string }).status).toBe("completed");

    const baselinePath = join(dir, "baseline.jsonl");
    const candidatePath = join(dir, "candidate.jsonl");
    writeFileSync(baselinePath, predictions(items, new Set(["e1", "e2"])));
    writeFileSync(candidatePath, predictions(items, new Set(items.map((i) => i.id))));
    const reportPath = join(dir, "eval-report.json");
    const evalRun = await run(
      [
        "eval", "run",
        "--manifest", addBody.manifest,
        "--baseline-predictions", baselinePath,
        "--candidate-predictions", candidatePath,
        "--out", reportPath,
        "--json",
      ],
      dir,
    );
    expect(evalRun.code).toBe(0);
    const evalBody = JSON.parse(evalRun.out) as { ok: boolean; pass: boolean; liftPp: number };
    expect(evalBody.pass).toBe(true);
    expect(evalBody.liftPp).toBe(80);

    const policyPath = join(dir, "policy.json");
    const policyMap = await run(
      [
        "policy", "map",
        "--manifest", addBody.manifest,
        "--run-receipt", receiptPath,
        "--run-public-key", offerBody.signingPublicKey,
        "--eval-report", reportPath,
        "--map", "allow=allow,deny=deny,escalate=ask",
        "--signing-key", offerBody.signingPrivateKey,
        "--out", policyPath,
        "--json",
      ],
      dir,
    );
    expect(policyMap.code).toBe(0);
    const policyBody = JSON.parse(policyMap.out) as { ok: boolean; policyDigest: string; policyId: string };
    expect(policyBody.policyDigest).toMatch(/^sha256:[a-f0-9]{64}$/);

    const verify = await run(
      ["policy", "verify", policyPath, "--public-key", offerBody.signingPublicKey, "--json"],
      dir,
    );
    expect(verify.code).toBe(0);
    expect((JSON.parse(verify.out) as { valid: boolean }).valid).toBe(true);

    const tamperedPath = join(dir, "policy-tampered.json");
    const policy = JSON.parse(readFileSync(policyPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      tamperedPath,
      JSON.stringify({ ...policy, decisionMap: { allow: "allow", deny: "allow" } }),
    );
    const verifyTampered = await run(
      ["policy", "verify", tamperedPath, "--public-key", offerBody.signingPublicKey, "--json"],
      dir,
    );
    expect(verifyTampered.code).toBe(1);

    const serveRefused = await run(
      [
        "serve",
        "--policy", tamperedPath,
        "--public-key", offerBody.signingPublicKey,
        "--signing-key", offerBody.signingPrivateKey,
        "--predictor", "echo '{\"label\":\"allow\"}'",
        "--port", "0",
        "--json",
      ],
      dir,
    );
    expect(serveRefused.code).toBe(1);
    expect((JSON.parse(serveRefused.out) as { ok: boolean; refusedBy: string }).refusedBy).toContain(
      "policy_signature_invalid",
    );
  }, 30_000);

  it("refuses a leaked eval split and a failing eval at the CLI", async () => {
    const dir = tempDir();
    const store = join(dir, "store");
    const trainPath = join(dir, "train.jsonl");
    writeJsonl(trainPath, [{ id: "t1", input: "restart the router", label: "allow" }]);
    writeJsonl(join(dir, "eval.jsonl"), [
      { id: "e1", input: "restart the router", expected: "allow" },
      { id: "e2", input: "another decision", expected: "deny" },
    ]);
    const add = await run(
      ["data", "add", trainPath, "--name", "leaky", "--licence", "LicenseRef-internal", "--source", "fixture", "--store", store, "--json"],
      dir,
    );
    expect(add.code).toBe(0);
    const seal = await run(
      ["data", "seal", "leaky", "--eval", join(dir, "eval.jsonl"), "--store", store, "--json"],
      dir,
    );
    expect(seal.code).toBe(1);
    expect((JSON.parse(seal.out) as { refusedBy: string }).refusedBy).toBe("leakage:eval_in_train");

    const badEb = await run(
      ["data", "add", trainPath, "--name", "badname", "--licence", "GPL-3.0-only", "--source", "fixture", "--store", store, "--json"],
      dir,
    );
    expect(badEb.code).toBe(1);
    expect((JSON.parse(badEb.out) as { refusedBy: string }).refusedBy).toContain(
      "dataset_licence_not_permitted",
    );

    const evalFailure = await run(
      ["eval", "run", "--dataset", "missing", "--store", store, "--json"],
      dir,
    );
    expect(evalFailure.code).toBe(1);
  });
});
