# GPU routing: one job class, one provider, one receipt

> **Experimental.** This is the first slice of the GPU verification product and
> is not part of the supported 2.x scope. It is offline by construction: no
> provider is contacted and no spend path runs.

The GPU market research (`research/gpu-marketplace/GPU-MARKET-RESEARCH.md`)
settled three things: the compute is a commodity with a published 4.7-5.7x
spread, nine of ten providers forbid reselling their access, and the defensible
product is *verified capacity with a receipt per job*. This milestone builds
only that: a versioned job document, a five-check admission gate, one provider
port with a fake implementation, a partial receipt for a preempted job, and a
cost ledger. It does not build an exchange, escrow, a token, a settlement rail,
a provider agent, a scheduler or an inference engine.

## 1. The job document

A job is data, not a command. `validateGpuJobSpec` accepts a closed allowlist:
an unknown field is a rejection, not a default. The only input reference is a
content digest, so a caller cannot smuggle a shell through the document.

```json
{
  "schemaVersion": "dirgha.gpu-job.v1",
  "model": "meta-llama/Llama-3.1-8B-Instruct@main",
  "taskClass": "batch-inference",
  "inputRef": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "maxSpendUsd": 10,
  "deadline": "2026-12-06T00:00:00.000Z",
  "region": "IN",
  "idempotencyKey": "job-0001-abcdef",
  "estimatedGpuSeconds": 3600
}
```

| Field | Rule |
|---|---|
| `schemaVersion` | exactly `dirgha.gpu-job.v1` |
| `model` | `<org>/<name>[@<revision>]`; no shell metacharacters |
| `taskClass` | `batch-inference` only (the single job class in this slice) |
| `inputRef` | `sha256:<64 hex>`; a content reference, never a command |
| `maxSpendUsd` | positive finite number; checked against the quote before `run` |
| `deadline` | ISO-8601 UTC instant, strictly in the future |
| `region` | residency class (`IN`, `EU`, `US`, …) |
| `idempotencyKey` | 8-128 chars of `[A-Za-z0-9._:-]` |
| `estimatedGpuSeconds` | integer 1..31,536,000; the basis of the *estimate* in the ledger |

The spec digest is SHA-256 over the RFC 8785 canonical form and the job id is
derived from it (`gpu-<first 24 hex>`), so the same document always names the
same job.

## 2. The admission gate

`admitCapacityOffer` runs five checks in a fixed order and **stops at the first
failure**. The decision records every check attempted, the failing check by
name, and the exact reason. There is no "best effort".

| # | Check | Passes when | Example refusal |
|---|---|---|---|
| 1 | `signed_offer` | the offer verifies with a known partner key, the identity fingerprint matches, and sanctions screening is within 90 days | `partner_key_unknown:<id>`, `offer_signature_invalid:<reason>`, `sanctions_screen_expired:<date>` |
| 2 | `reproduced_benchmark` | **our** harness re-ran `dirgha-admission-v1` on that SKU for that model, produced a `sha256:` artifact, landed in band, and the run is fresh | `benchmark_not_rerun`, `benchmark_not_our_harness`, `benchmark_outside_band:measured_X_claimed_Y`, `benchmark_run_expired:<ts>` |
| 3 | `capacity_proof` | capacity is attested with a `sha256:` proof within the max age, covers the job's residency class, and `availableUntil` is at or after the deadline | `capacity_unavailable:<n>`, `capacity_proof_missing`, `capacity_proof_stale:<ts>`, `capacity_window_too_short:<until>_<deadline>`, `residency_mismatch:<region>` |
| 4 | `price_ceiling` | the published price is finite, positive and at or under our routing ceiling | `price_ceiling_unmeasured`, `price_above_ceiling:<price>><ceiling>` |
| 5 | `terms_attestation` | the terms attestation is fresh, bound to an HTTPS `tosUrl`, and its allowed job classes include this task class | `terms_attestation_missing`, `terms_url_not_https`, `terms_attestation_expired:<date>`, `terms_forbid_job_class:<class>` |

The benchmark pass criterion is *our* re-run, never the partner's own number.
A partner may not submit the measurement that admits them.

Admission happens before the provider port is called. A refused job makes zero
provider calls, which the tests assert directly.

## 3. One provider behind one port

```ts
interface GpuJobProvider {
  readonly id: string;
  readonly live: boolean;
  run(submission: GpuSubmission): Promise<GpuRunResult>;
}
```

- `FakeProvider` is used by every test. It is offline, deterministic, scripted,
  and records the submissions it received. It is not a product surface.
- `RunPodJobProvider` wraps the existing `src/gpu/runpod.ts` adapter and is
  constructed only through `RunPodJobProvider.create()`, which requires
  `DIRGHA_GPU_RUNPOD_LIVE=1` **and** `RUNPOD_API_KEY`. In this milestone
  `run()` refuses with `runpod_live_not_implemented` before any request. The
  live seam exists so the next milestone has one place to wire, not so this one
  can spend.

The router never constructs a provider; it accepts an injected port. That is
what makes "no spend path" a test rather than a promise.

## 4. The receipt

`buildGpuReceipt` reuses the existing receipt primitives in
`src/safety/lokahi-crypto.ts` (RFC 8785/JCS, SHA-256, Ed25519 on `node:crypto`)
and binds:

```json
{
  "schemaVersion": "dirgha.gpu-receipt.v1",
  "receiptId": "gpu-receipt-...",
  "jobId": "gpu-...",
  "specDigest": "<64 hex>",
  "providerId": "sovereign-in",
  "offerId": "offer-in-1",
  "benchmarkDigest": "sha256:...",
  "startedAt": "2026-12-05T07:00:00.000Z",
  "endedAt": "2026-12-05T08:00:00.000Z",
  "metering": {
    "unit": "gpu-seconds",
    "gpuSeconds": 3600,
    "billableGpuSeconds": 1800,
    "tokensProcessed": 400
  },
  "cost": { "currency": "USD", "quotedUsd": 0.79, "actualUsd": 0.395 },
  "outcome": "preempted",
  "completion": {
    "completedUnits": ["shard-0"],
    "lostUnits": ["shard-1"],
    "partial": true
  },
  "hash": "<64 hex>",
  "signature_algorithm": "RFC8785-Ed25519",
  "signer_key_fingerprint": "<64 hex>",
  "signature": "ed25519:..."
}
```

`hash` is the SHA-256 of the canonical body; the body is then signed with
Ed25519. `verifyGpuReceipt` recomputes the hash and re-verifies the signature,
fails closed on unknown fields, and needs no network and no Dirgha service. One
altered byte fails. An attacker who recomputes the hash still cannot forge the
signature. Routing requires a signing key, so every receipt a routed job emits
is signed; a hash-only receipt can only be built by calling `buildGpuReceipt`
directly, and verification reports `signed: false` for it.

`benchmarkDigest` is the digest of **our** harness run that admitted the offer,
not the partner's own artifact: the receipt binds the measurement the gate
trusted.

Commercial invariants are enforced at build time, so an inconsistent receipt is
never produced:

- `billableGpuSeconds <= gpuSeconds`;
- a `completed` receipt has no lost units and bills the full metered total;
- a `preempted` receipt names both completed and lost units and bills strictly
  less than the metered total;
- `partial` is exactly "there are lost units".

A preemption before any shard finished is recorded as `failed` with zero
billable seconds, not as a partial receipt that claims a completed portion.

## 5. The cost ledger

Every routed job gets one entry with three labelled numbers:

```json
{
  "quoted": { "kind": "estimate", "usd": 0.79, "basis": "estimated_gpu_seconds_x_offer_price" },
  "actual": { "kind": "measurement", "usd": 0.395, "basis": "billable_gpu_seconds_x_offer_price" },
  "delta": {
    "usd": -0.395,
    "direction": "under",
    "why": "preempted: 3600s metered, 1800s of completed work billed; 1800s absorbed and not charged"
  }
}
```

The quote is an estimate derived from the caller's estimate; the actual is a
measurement derived from billable GPU-seconds. They are labelled differently so
an estimate is never presented as a measurement. If measured spend exceeds the
job's `maxSpendUsd`, the ledger records the overrun rather than hiding it.

The spend cap is checked against the quote **before** `run`; a job whose quote
exceeds its cap is refused with `spend_cap_exceeded` and makes no provider call.

## 6. Build vs integrate

This milestone adds no dependency. Per `POLICY.md`:

- **Reused, not rebuilt:** the receipt wire format (RFC 8785 canonicalization,
  SHA-256, Ed25519) comes from `src/safety/lokahi-crypto.ts`; the RunPod adapter
  comes from `src/gpu/runpod.ts`; randomness and crypto come from `node:crypto`.
- **Evaluated and not adopted:** `ajv` (MIT; maintained JSON Schema validator) for
  the job document. The document is a closed allowlist of nine fields; the
  schema compiler would be the first new runtime dependency in the CLI's
  dependency set for a fail-closed gate that must reject unknown fields
  deterministically. The dependency set is curated and no install was approved
  for this milestone. The strict allowlist is ~120 lines and is covered by
  tests. Recorded here and in the commit message, as `POLICY.md` requires of a
  built commodity.
- **Not built at all:** the exchange, escrow, settlement rail, provider agent,
  scheduler and inference engine. The research names the maintained
  implementations to integrate when those layers are needed: SkyPilot
  (Apache-2.0) for provisioning/catalogues, vLLM (Apache-2.0) for serving,
  LiteLLM (MIT outside `litellm/enterprise/`) for routing and fallbacks. None is
  a dependency of this slice because none of those layers is in it.

## 7. Not built (by design)

- No exchange, order book or price discovery.
- No escrow, bond custody, token or settlement.
- No resale of a provider's access, and no per-token price we set ourselves.
- No provider-side agent, scheduler, checkpoint server or inference engine.
- No live provider call, no key handling in prompts, no spend.

## 8. Tests

```
npx vitest run --dir src --config vitest.offline.config.ts src/gpu/__tests__/gpu-route-receipt.test.ts
```

The suite covers: unknown-field and shell-input rejection, a future deadline,
one refusal per admission check, idempotent submit and key reuse, a refused job
making zero provider calls, the spend-cap refusal, a scripted preemption
producing a partial receipt billed for completed work only, offline receipt
verification with `fetch` stubbed to throw, tamper detection (hash and
signature), and the live provider refusing without the explicit flag and key.
