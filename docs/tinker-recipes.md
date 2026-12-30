# Tinker Lab recipes — fine-tuning with a receipt, not a trainer

<!-- evidence: src/tinker/__tests__/tinker-recipe-runner.test.ts -->

Tinker Lab (`src/tinker/`) is the recipe + routing + receipt layer for
fine-tuning runs. It does not train anything itself, it does not ship a
trainer, and in this milestone it cannot spend money: the only training
provider is an offline fake whose artifacts are stamped
`synthetic-fake-provider`.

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

What a receipt does **not** prove in this milestone:

- **No quality claim.** The eval metrics and step losses come from the
  fake provider. They demonstrate the receipt shape, not model quality.
  A fake run's receipt says so in the stamp, and verification refuses any
  artifact without the `synthetic-fake-provider` stamp (or naming a
  provider other than the fake one), even if re-hashed and re-signed.
- **No training happened.** No trainer ships or is installed here.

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

## The provider port (RunPod / Modal / HF later)

Training capacity sits behind one port, `TrainingProvider` in
`src/tinker/fake-provider.ts`:

```ts
interface TrainingProvider {
  readonly id: string;
  readonly live: boolean;
  run(input: { recipe; recipeDigest; jobId; now }): Promise<TrainingRunResult>;
}
```

A live implementation for a GPU provider (RunPod, Modal, Hugging Face, …)
would run a maintained training framework — Unsloth, Axolotl or TRL —
behind this port and return a training log, eval results and an artifact
digest in the same shape. That wiring is a later milestone gated on a
live-spend decision; nothing in M1 constructs a live provider, and the
runner fails closed on any result that is not stamped by the fake
provider.

## Build vs integrate note

Per `POLICY.md`: no trainer is built (Unsloth/Axolotl/TRL exist and stay
provider-side), no validation library is added (the dependency set is
curated and no install was approved; the closed-allowlist validators
follow the existing `src/gpu/job-spec.ts` pattern), and the receipt reuses
the existing JCS/SHA-256/Ed25519 primitives in `src/safety/lokahi-crypto.ts`
plus the GPU admission gate and cost rounding in `src/gpu/`. No new
dependency, so no new NOTICE entry.
