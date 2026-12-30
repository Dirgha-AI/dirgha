# Tinker Lab recipes — fine-tuning with a receipt, not a trainer

<!-- evidence: src/tinker/__tests__/tinker-recipe-runner.test.ts -->

Tinker Lab (`src/tinker/`) is the recipe + routing + receipt layer for
fine-tuning runs. Two training providers sit behind the same port: the
offline `FakeTrainingProvider` (artifacts stamped `synthetic-fake-provider`)
for tests and dry runs, and the live `KilnTrainingProvider`
(`kiln-provider.ts`, documented in [kiln.md](kiln.md)) which drives TRL
`SFTTrainer` on one box and stamps artifacts `kiln-trl-<trl-version>`.

## What a recipe is

A recipe (`dirgha.tinker-recipe.v1`) is a versioned data document:

- **base model + exact revision digest** — a repository id plus the
  `sha256:` digest of the exact revision. A floating branch name is not a
  recipe input.
- **dataset reference + digest** — a plain reference string and its
  content digest.
- **method as data** — `lora`, `qlora` or `sft`, with parameters as scalar
  data only (numbers, booleans, enum-string lists such as module names).
  The parameter allowlist is closed per method. There is deliberately no
  `command`, `script`, callback or shell-string field: a recipe is rerun
  by a provider, not executed by Dirgha.
- **seed**, **eval suite reference**, **max spend (USD)**, a GPU-hour
  estimate range, **region**, **deadline**, and an **idempotency key**.

Unknown fields at any level are a rejection. The recipe digest is SHA-256
over the canonical document, so the same recipe on the same inputs
targets the same artifact digest on every rerun.

## What a run proves — and what it does not

A completed run produces a signed receipt (`dirgha.tinker-receipt.v1`)
that binds, offline-verifiably:

- the recipe digest and the derived GPU job digest;
- the base-model revision digest and the dataset digest;
- the capacity provider and offer that admitted the run, and the
  reproduced-benchmark digest that offer was admitted on;
- the claimed artifact digest and the training-log digest;
- eval results per metric;
- cost as quoted (the high estimate), actual (metered GPU-seconds × the
  offer rate), and the delta between them;
- the outcome and the run window.

Verification is offline (`verifyTinkerReceipt`): the hash is recomputed
and the Ed25519 signature checked against the signer's public key. A
tampered body fails by hash; a body re-hashed without the signing key
fails by signature.

What a receipt does **not** prove:

- **No quality claim.** Eval metrics and step losses demonstrate the
  receipt shape, not model quality; sealed evaluation is a separate gate.
  A fake run's receipt says so in the stamp (`synthetic-fake-provider`), a
  live kiln run's stamp names the trainer (`kiln-trl-<trl-version>`), and
  verification refuses a mismatched stamp/provider pair (fake stamp with a
  non-fake provider, live stamp with a non-kiln provider, or any other
  stamp), even if re-hashed and re-signed.
- **A fake run trained nothing.** `FakeTrainingProvider` is deterministic
  and offline; only `KilnTrainingProvider` runs a trainer.

## How a recipe becomes a job

A recipe becomes a GPU job only through the existing admission gate in
`src/gpu/admission.ts` — signed offer, reproduced benchmark, capacity
proof, price ceiling, terms attestation, in that order. The runner
derives a GPU job document from the recipe (task class `fine-tuning`,
model pinned to the revision digest, dataset digest as the input
reference) and submits it to `admitCapacityOffer`. If the gate refuses,
the recipe run refuses with the same check id and reason, and the
provider is never called. There is no second admission path.

The cost estimate is computed from the **admitted offer's rate**:
estimated GPU-hours (the recipe's low–high range) × price per GPU-hour,
shown as a range and labelled an estimate — never a measurement. If the
high estimate exceeds the recipe's max spend, the run refuses with
`spend_cap` before any provider call.

## The provider port

Training capacity sits behind one port, `TrainingProvider` in
`src/tinker/fake-provider.ts`:

```ts
interface TrainingProvider {
  readonly id: string;
  readonly live: boolean;
  run(input: { recipe; recipeDigest; jobId; now }): Promise<TrainingRunResult>;
}
```

Two implementations exist:

- `FakeTrainingProvider` (`fake-provider.ts`) — deterministic, offline; the
  default for tests and dry runs.
- `KilnTrainingProvider` (`kiln-provider.ts`) — the live adapter. It
  requires a licence record (`dirgha.kiln-licences.v1`), checks the dataset
  file's sha256 against the recipe's `datasetDigest`, spawns the vendored
  TRL SFTTrainer (`kiln/train_sft.py`) as a child process, and returns a
  live-stamped (`kiln-trl-<trl-version>`) result whose artifact digest binds
  every output file. See [kiln.md](kiln.md) for the CLI and the smoke.

The runner refuses a fake stamp from a live provider and a live stamp from
the fake provider, and applies the licence gate before admission whenever
the provider is live.

## Build vs integrate note

Per `POLICY.md`: no trainer is built (TRL, Unsloth and Axolotl exist and
stay provider-side — the Python trainer script is a thin caller of TRL),
no validation library is added (the closed-allowlist validators follow the
existing `src/gpu/job-spec.ts` pattern), and the receipt reuses the existing
JCS/SHA-256/Ed25519 primitives in `src/safety/lokahi-crypto.ts` plus the GPU
admission gate and cost rounding in `src/gpu/`. The Node dependency set is
unchanged; the trainer's Python dependencies are optional and only needed
for a live GPU run.
