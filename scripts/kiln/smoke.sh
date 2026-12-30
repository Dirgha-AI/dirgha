#!/usr/bin/env bash
# Kiln end-to-end smoke: recipe → local offer → admission → licence gate →
# live provider (kiln) → signed receipt → offline verify.
#
#   bash scripts/kiln/smoke.sh            # live provider path, stdlib fake trainer (no GPU)
#   bash scripts/kiln/smoke.sh --real     # real TRL SFTTrainer (needs torch/trl/peft + GPU)
#
# Run `npm run build` first so bin/dirgha.mjs can load dist/cli/main.js.
# Everything is written to a temp dir and removed on exit.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MODE="${1:-}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if [ "$MODE" = "--real" ]; then
  TRAINER="$ROOT/src/tinker/kiln/train_sft.py"
else
  TRAINER="$ROOT/scripts/kiln/fake_trainer.py"
fi

node --input-type=module - "$WORK" <<'NODE'
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const dir = process.argv[2];
const dataset = '{"text":"kiln smoke: governed fine-tuning with a signed receipt."}\n';
writeFileSync(join(dir, "train.jsonl"), dataset);
const datasetDigest = "sha256:" + createHash("sha256").update(dataset).digest("hex");
const recipe = {
  schemaVersion: "dirgha.tinker-recipe.v1",
  baseModel: "Qwen/Qwen2.5-0.5B-Instruct",
  baseModelRevisionDigest: "sha256:" + "c".repeat(64),
  datasetRef: "local/kiln-smoke",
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
  maxSpendUsd: 50,
  estimatedGpuHours: { gpuHoursLow: 0.2, gpuHoursHigh: 0.5 },
  region: "IN",
  deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  idempotencyKey: "kiln-smoke-0001",
};
writeFileSync(join(dir, "recipe.json"), JSON.stringify(recipe, null, 2) + "\n");
const licences = {
  schemaVersion: "dirgha.kiln-licences.v1",
  models: {
    "Qwen/Qwen2.5-0.5B-Instruct": {
      licence: "Apache-2.0",
      source: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct",
    },
  },
  datasets: {
    "local/kiln-smoke": { licence: "LicenseRef-internal", source: "smoke fixture" },
  },
};
writeFileSync(join(dir, "licences.json"), JSON.stringify(licences, null, 2) + "\n");
NODE

CLI=(node "$ROOT/bin/dirgha.mjs")

echo "== 1/4 offer init (local self-hosted offer + harness run + keys)"
"${CLI[@]}" kiln offer init --recipe "$WORK/recipe.json" --out "$WORK/local" >/dev/null

echo "== 2/4 kiln run (live provider, trainer: $TRAINER)"
"${CLI[@]}" kiln run \
  --recipe "$WORK/recipe.json" \
  --offer "$WORK/local/offer.json" \
  --partner-id self-hosted \
  --partner-public-key "$WORK/local/partner.pub.pem" \
  --harness-run "$WORK/local/harness-run.json" \
  --price-ceiling 1 \
  --signing-key "$WORK/local/signing.key.pem" \
  --provider kiln \
  --licences "$WORK/licences.json" \
  --dataset "$WORK/train.jsonl" \
  --output-dir "$WORK/runs" \
  --trainer-script "$TRAINER" \
  --receipt-out "$WORK/receipt.json"

echo "== 3/4 receipt verify (offline)"
"${CLI[@]}" kiln receipt verify "$WORK/receipt.json" \
  --public-key "$WORK/local/signing.pub.pem"

echo "== 4/4 receipt summary"
node --input-type=module - "$WORK/receipt.json" <<'NODE'
import { readFileSync } from "node:fs";
const r = JSON.parse(readFileSync(process.argv[2], "utf8"));
console.log(JSON.stringify({
  receiptId: r.receiptId,
  trainingProviderId: r.trainingProviderId,
  stamp: r.stamp,
  artifactDigest: r.artifactDigest,
  evalResults: r.evalResults,
  cost: { quotedUsd: r.cost.quotedUsd, actualUsd: r.cost.actualUsd },
}, null, 2));
NODE
echo "smoke ok"
