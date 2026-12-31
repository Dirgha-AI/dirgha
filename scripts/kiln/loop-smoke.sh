#!/usr/bin/env bash
# Kiln loop slice smoke: data add → data seal (licence + leakage) → run
# (fake provider) → eval run → policy map → policy verify → serve refusal.
# No GPU, no network, no paid spend.
#
#   npm run build
#   bash scripts/kiln/loop-smoke.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

CLI=(node "$ROOT/bin/dirgha.mjs")

node --input-type=module - "$WORK" <<'NODE'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
const train = [
  { id: "t1", input: "restart the router", label: "allow" },
  { id: "t2", input: "delete the audit log", label: "deny" },
  { id: "t3", input: "escalate the incident", label: "escalate" },
];
const items = Array.from({ length: 10 }, (_, i) => ({
  id: `e${i + 1}`,
  input: `decision case ${i + 1}`,
  expected: i % 2 === 0 ? "allow" : "deny",
}));
const write = (name, rows) =>
  writeFileSync(join(dir, name), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
write("train.jsonl", train);
write("eval.jsonl", items);
const baseline = items.map((item, i) => ({
  id: item.id,
  label: i < 2 ? item.expected : item.expected === "allow" ? "deny" : "allow",
}));
const candidate = items.map((item) => ({ id: item.id, label: item.expected }));
write("baseline.jsonl", baseline);
write("candidate.jsonl", candidate);
NODE

echo "== 1/7 data add"
"${CLI[@]}" kiln data add "$WORK/train.jsonl" --name acme-support \
  --licence LicenseRef-acme-internal --source internal-tickets --store "$WORK/store" --json \
  > "$WORK/add.json"
MANIFEST="$WORK/store/datasets/acme-support/manifest.json"
TRAIN_SHA="$(node -e 'const a=require(process.argv[1]);console.log(a.trainDigest)' "$WORK/add.json")"

echo "== 2/7 data seal (licence + leakage gate)"
"${CLI[@]}" kiln data seal acme-support --eval "$WORK/eval.jsonl" --store "$WORK/store" --json \
  > "$WORK/seal.json"
node -e 'const s=require(process.argv[1]);if(!s.ok||s.leakage.exactOverlap!==0)process.exit(1)' "$WORK/seal.json"

echo "== 3/7 recipe + licence + local offer + fake run"
node --input-type=module - "$WORK" "$TRAIN_SHA" <<'NODE'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, datasetDigest] = process.argv.slice(2);
const recipe = {
  schemaVersion: "dirgha.tinker-recipe.v1",
  baseModel: "Qwen/Qwen2.5-0.5B-Instruct",
  baseModelRevisionDigest: "sha256:" + "c".repeat(64),
  datasetRef: "local/acme-support",
  datasetDigest,
  method: "qlora",
  methodParams: { epochs: 1, learningRate: 0.0002, batchSize: 2, loraRank: 8, loraAlpha: 16, targetModules: ["q_proj", "v_proj"] },
  seed: 42,
  evalSuiteRef: "acme-support-v1",
  maxSpendUsd: 10,
  estimatedGpuHours: { gpuHoursLow: 0.1, gpuHoursHigh: 0.2 },
  region: "IN",
  deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  idempotencyKey: "kiln-loop-smoke-0001",
};
writeFileSync(join(dir, "recipe.json"), JSON.stringify(recipe, null, 2) + "\n");
const licences = {
  schemaVersion: "dirgha.kiln-licences.v1",
  models: { "Qwen/Qwen2.5-0.5B-Instruct": { licence: "Apache-2.0", source: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct" } },
  datasets: { "local/acme-support": { licence: "LicenseRef-acme-internal", source: "smoke fixture" } },
};
writeFileSync(join(dir, "licences.json"), JSON.stringify(licences, null, 2) + "\n");
NODE
"${CLI[@]}" kiln offer init --recipe "$WORK/recipe.json" --out "$WORK/offer" --json > "$WORK/offer.json"
"${CLI[@]}" kiln run --recipe "$WORK/recipe.json" --offer "$WORK/offer/offer.json" \
  --partner-id self-hosted --partner-public-key "$WORK/offer/partner.pub.pem" \
  --harness-run "$WORK/offer/harness-run.json" --price-ceiling 1 \
  --signing-key "$WORK/offer/signing.key.pem" --provider fake \
  --receipt-out "$WORK/receipt.json" --json > "$WORK/run.json"
node -e 'const r=require(process.argv[1]);if(r.status!=="completed")process.exit(1)' "$WORK/run.json"

echo "== 4/7 eval run (paired gate)"
"${CLI[@]}" kiln eval run --manifest "$MANIFEST" \
  --baseline-predictions "$WORK/baseline.jsonl" \
  --candidate-predictions "$WORK/candidate.jsonl" \
  --out "$WORK/eval-report.json" --json > "$WORK/eval.json"
node -e 'const e=require(process.argv[1]);if(!e.pass)process.exit(1)' "$WORK/eval.json"

echo "== 5/7 policy map (eval gate + receipt + dataset digest)"
"${CLI[@]}" kiln policy map --manifest "$MANIFEST" \
  --run-receipt "$WORK/receipt.json" --run-public-key "$WORK/offer/signing.pub.pem" \
  --eval-report "$WORK/eval-report.json" \
  --map allow=allow,deny=deny,escalate=ask \
  --signing-key "$WORK/offer/signing.key.pem" --out "$WORK/policy.json" --json \
  > "$WORK/policy-map.json"

echo "== 6/7 policy verify"
"${CLI[@]}" kiln policy verify "$WORK/policy.json" \
  --public-key "$WORK/offer/signing.pub.pem" --json > "$WORK/policy-verify.json"
node -e 'const v=require(process.argv[1]);if(!v.valid)process.exit(1)' "$WORK/policy-verify.json"

echo "== 7/7 serve refuses a tampered policy"
node --input-type=module - "$WORK" <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
const policy = JSON.parse(readFileSync(join(dir, "policy.json"), "utf8"));
writeFileSync(join(dir, "policy-tampered.json"), JSON.stringify({ ...policy, decisionMap: { allow: "allow", deny: "allow" } }));
NODE
printf '#!/bin/sh\ncat >/dev/null\necho \x27{"label":"allow"}\x27\n' > "$WORK/predictor.sh"
chmod +x "$WORK/predictor.sh"
if "${CLI[@]}" kiln serve --policy "$WORK/policy-tampered.json" \
  --public-key "$WORK/offer/signing.pub.pem" --signing-key "$WORK/offer/signing.key.pem" \
  --predictor "$WORK/predictor.sh" --port 0 --json > "$WORK/serve.json"; then
  echo "serve should have refused the tampered policy" >&2
  exit 1
fi

echo "loop smoke ok"
