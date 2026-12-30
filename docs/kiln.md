# Kiln — the live training adapter behind Tinker recipes

<!-- evidence: src/tinker/__tests__/kiln-provider.test.ts; src/cli/subcommands/__tests__/kiln.test.ts -->

Kiln is the first real `TrainingProvider`: it runs an open-source trainer —
TRL `SFTTrainer` with PEFT LoRA/QLoRA or full SFT — on a single box, behind
the existing Tinker recipe port (`src/tinker/recipe.ts`), admission gate
(`src/gpu/admission.ts`), licence gate (`src/tinker/licence.ts`) and signed
receipt (`src/tinker/receipt.ts`). The offline `FakeTrainingProvider` stays
where it was for tests and dry runs.

## What changed

- `src/tinker/kiln-provider.ts` — `KilnTrainingProvider` (`id: "kiln"`,
  `live: true`) spawns the vendored trainer script as a child process
  (`python3 src/tinker/kiln/train_sft.py --job <job.json>`, argv only, no
  shell), hashes every artifact file the trainer wrote, and returns the same
  `TrainingRunResult` shape the fake provider does. Its stamp is
  `kiln-trl-<trl-version>`; the receipt verifier accepts either the fake
  stamp (`synthetic-fake-provider` + provider `fake`) or a live stamp
  (`kiln-trl-…` + provider `kiln`) and refuses any other pairing.
- `src/tinker/licence.ts` — the licence gate. A live run requires a
  `dirgha.kiln-licences.v1` record: the base model's SPDX licence must be in
  the training allowlist (Apache-2.0, MIT, BSD, ISC, CC0, CC-BY-4.0, Llama
  community) and the dataset's licence must be allowlisted or an internal
  `LicenseRef-…`. The gate runs in `runRecipe` before admission and again in
  the provider before the trainer starts; refusals are named
  (`model_licence_missing:<id>`, `model_licence_not_permitted:<spdx>`, …) and
  never call the trainer.
- `src/tinker/runner.ts` — live-provider support: licence gate before
  admission, `KilnProviderError` mapped to a refused result, per-provider
  stamp check, and the admitted licence entries carried on the result.
- `src/tinker/kiln/train_sft.py` — TRL SFTTrainer driver: loads a JSONL
  dataset (`text`, `messages` or `prompt`+`completion`), runs LoRA / QLoRA /
  full SFT with seeded training, evaluates on a holdout (10% when the dataset
  has ≥10 rows), saves the adapter/model and writes `result.json`.
- `src/cli/subcommands/kiln.ts` — the `dirgha kiln` CLI (below).

## CLI

```
dirgha kiln recipe validate <recipe.json> [--json]
dirgha kiln licence check --licences <file> --recipe <recipe.json> [--json]
dirgha kiln offer init --recipe <recipe.json> --out <dir> [--provider-id <id>] [--price <usd>] [--json]
dirgha kiln run --recipe <file> --offer <file> --partner-id <id>
                --partner-public-key <file> --harness-run <file>
                --price-ceiling <usd> --signing-key <file>
                [--provider fake|kiln] [--licences <file>] [--dataset <jsonl>]
                [--output-dir <dir>] [--trainer-script <py>] [--python <bin>]
                [--receipt-out <file>] [--json]
dirgha kiln receipt verify <receipt.json> --public-key <file> [--json]
```

`--provider fake` is the default (offline, no compute). `--provider kiln`
opts into the live trainer and requires `--licences`, `--dataset` (its sha256
must equal `recipe.datasetDigest`) and `--output-dir`. `kiln offer init`
builds a local self-hosted capacity offer, a harness run and the partner /
signing keypairs for one recipe so a single box can pass the real five-check
admission gate without a cloud partner.

## End-to-end smoke (single box, no GPU required)

Build once, then run the smoke script. It walks recipe validation → local
offer → admission → licence gate → live provider → signed receipt → offline
verify, using the stdlib fake trainer (`scripts/kiln/fake_trainer.py`) that
speaks the same `--job` contract as the TRL script:

```bash
npm run build
bash scripts/kiln/smoke.sh
```

Expected tail: `receipt valid · hash ok · signature verified`, a receipt with
`trainingProviderId: "kiln"` and `stamp: "kiln-trl-0.0.0-fake-trainer"`, then
`smoke ok`.

On a GPU box with `torch`, `transformers`, `trl`, `peft`, `datasets` (and
`bitsandbytes` for QLoRA) installed, run the real trainer instead:

```bash
bash scripts/kiln/smoke.sh --real
```

That uses `src/tinker/kiln/train_sft.py` and receipts a real adapter; the
stamp names the installed TRL version (e.g. `kiln-trl-0.29.0`). The smoke
recipe pins `Qwen/Qwen2.5-0.5B-Instruct` (Apache-2.0) for a 24 GB card; any
model with an allowlisted licence works by editing the recipe and the
licence record.

Verified on CPU (30 Dec 2026) against `hf-internal-testing/tiny-random-LlamaForCausalLM`
with `torch 2.16.0+cpu`, `transformers 5.27.1`, `trl 1.21.0`, `peft 0.22.0`:
the run completed with stamp `kiln-trl-1.21.0`, wrote a real PEFT adapter and
evaluation metrics, and the receipt verified offline (`valid: true`). A GPU
1–3B run on an approved GPU box has not been executed by the author of this
change; that is the next verification step.

## What a kiln receipt proves — and what it does not

A completed live run binds, offline-verifiably: recipe digest, derived GPU
job digest, base-model revision digest, dataset digest, admitted capacity
offer + reproduced-benchmark digest, the live stamp (`kiln-trl-<version>`),
the artifact digest (SHA-256 over the trainer's output files), the training
log digest, eval metrics, quoted vs actual cost and the run window. It proves
the run happened with those inputs on the admitted capacity; it does **not**
claim model quality (sealed evaluation is a separate gate).

The `kiln-trl-0.0.0-fake-trainer` stamp marks a smoke artifact produced by
the synthetic trainer: it exercises the wiring, not training.

## Gates kept intact

1. Recipe validation (`validateTinkerRecipe`) and canonical recipe digest.
2. Five-check admission (`admitCapacityOffer`): signed offer, reproduced
   benchmark, capacity proof, price ceiling, terms attestation.
3. Spend cap: high estimate above `maxSpendUsd` refuses before any provider
   call.
4. Licence gate (live provider): record required, model + dataset checked,
   fail closed before admission and again before the trainer spawns.
5. Dataset digest pinning: dataset bytes on disk must hash to the recipe's
   `datasetDigest`.
6. Provider stamp: fake result must carry the fake stamp; live result must
   carry `kiln-trl-<version>` and provider `kiln`.
7. Signed receipt: Ed25519 signature over the RFC 8785 canonical body,
   verifiable offline (`kiln receipt verify` / `verifyTinkerReceipt`).
