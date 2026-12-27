# Trace-Safety G6 — controlled receipt bridge between Savvy, Dirgha Guard and Abundance

<!-- evidence: src/evidence/__tests__/receipt-bridge.test.ts -->

G6 maps existing receipt formats into the canonical evidence chain entry
format without losing provenance. A versioned adapter turns one source record
into a `dirgha.receipt-chain-entry/v1` entry wrapping a signed
`dirgha.receipt/v1` receipt of kind `evidence.bridge`. The bridge payload
preserves the source format and version, the lossless source record, a SHA-256
digest over the canonical source record, the adapter-derived meaning, and the
native verification result (originating key id, key fingerprint and state).

The bridge signature proves integrity and authorship of the mapping only. It
never replaces native verification: a legacy or unsigned source record stays
explicitly `legacy-unchecked` and is never promoted to `verified`. Unknown
adapters, adapter versions, source formats and source versions fail closed.
`legal_conformance` is always `NOT_ASSESSED` and `trustedTime` is always
`false`. Verification makes no network calls.

## Source adapters

| Source format | Version | Source kind | Native verification | Meaning projection |
|---|---|---|---|---|
| `savvy.signed-v1` | `1` | record `kind` (e.g. `action`) | Exact Savvy signed-v1 record keys, `v: 1`, `seq`/`prev` shape, RFC 8785 body hash, forbidden payload keys, Ed25519 signature over `savvy-receipt-v1\0` + JCS(`{v,seq,prev,kind,payload,hash}`) against a trusted key whose `key_id` is `ed25519:<sha256(raw public key)>`. | `domain`, `source_kind`, `payload_kind`, `status`, `seq`, `prev`, `record_hash`. |
| `savvy.legacy-hash-chain` | `1` | record `kind` | Exact legacy record keys `{seq, prev, kind, payload, hash}`, RFC 8785 hash `sha256(JCS({seq, prev, kind, payload}))`, forbidden payload keys. There is no signature, so the result is always `legacy-unchecked`. | Same projection with `domain: "savvy.legacy-hash-chain"`. |
| `dirgha.decision-receipt` | `1` | `decision` | `dirgha.decision-receipt/1` required fields, decision vocabulary (`ALLOW`, `DENY`, `INDETERMINATE`, `ESCALATE`), `fieldDigests` when present, issuer fingerprint and Ed25519 signature against a trusted key. An unsigned receipt (`signature: null`) is `legacy-unchecked`. | `domain`, `action_id`, `action_digest`, `decision`, `reason_code`, `issued_at`, `issuer`, `receipt_id`, `policy_keys`, approval/obligation/evidence-ref counts, `outcome_ref`. |
| `abundance.order-receipt` | `1` | `order-receipt` | `abundance.order-receipt.v1` key fields and enums (schema, job_id, generated_at, terms, execution, financial, approvals, disputes, events), digest formats (`sha256:<64 hex>`). The receipt bundle carries no signature, so the result is always `legacy-unchecked`. | `domain`, `job_id`, `generated_at`, `terms_digest`, `accepted_terms_digest`, `execution_state`, `funds_state`, `paid`, `ledger_transaction_refs`, `operation_request_digests`, `execution_receipt_digests`, `approval_input_digests`, `chain_head`, `chain_valid`. |

### Abundance source note

An earlier G6 scope note named `src/mandates/escrow.ts` in the Abundance
repository. That path does not exist in the Abundance repository (it is
listed as a phantom path in the research audit). The real escrow-linked
receipt format is
`abundance.order-receipt.v1` from `src/orders/schema.ts`, built by
`OrdersService.getReceipts` in `src/orders/service.ts`. It carries the terms
and accepted-terms digests, operation request digests, delivery
execution-receipt digests, approval input digests, ledger transaction
references and the event chain head, which is the closest real match to the
brief's "mandate/action/execution digests, settlement reference". The receipt
bundle is unsigned, so the bridge maps it to `legacy-unchecked` and never
claims verified authorization or settlement. The adapter validates the
bundle's key fields, enums and digest formats; it is not a full Abundance
schema validator, so a malformed bundle the Abundance schema would reject
can still be bridged as `legacy-unchecked` (never `verified`).

### Savvy source note

Savvy signed-v1 records are the RFC 8785 canonical, Ed25519-signed records
from `src/savvy/receipt_v1.py`. The earlier Savvy hash-only chain
(`{seq, prev, kind, payload, hash}`) is a different, unsigned format; the
bridge keeps the two versions separate (`savvy.signed-v1` vs
`savvy.legacy-hash-chain`) and never infers a signature for the legacy chain.
The legacy adapter verifies the RFC 8785 canonical hash preimage only.

## Bridge payload (`evidence.bridge-payload/1`)

The canonical receipt has `kind: "evidence.bridge"` and payload:

| Field | Content |
|---|---|
| `schema` | `evidence.bridge-payload/1`. |
| `adapter` | `{ id, version }`; the adapter id equals the source format and `version` is the adapter implementation version (`1`). |
| `source` | `{ format, version, kind, digest, record }`. `digest` is `sha256:<64 hex>` over the RFC 8785 canonical JSON of `record`; `record` is the lossless source record. |
| `meaning` | Adapter-derived semantic projection (see the table above). |
| `native` | `{ state, algorithm, keyId, keyFingerprint, reason }`. `state` is `verified` or `legacy-unchecked`; `keyId` and `keyFingerprint` (`key:sha256:<SPKI DER>`) identify the trusted key used for native verification, or are `null` for an unsigned source. |

The chain entry is the canonical `dirgha.receipt-chain-entry/v1`:
`entry_hash = SHA-256(JCS({schema, seq, prev_hash, receipt}))`, with
`prev_hash: null` at sequence 0 and the previous `entry_hash` afterwards.

## Verification

`verifyBridgeChain(entries, options)` (CLI: `dirgha evidence bridge verify`)
checks every entry offline:

1. **Chain linkage**: `dirgha.receipt-chain-entry/v1` schema, contiguous
   `seq`, `prev_hash` linkage and `entry_hash` recomputation.
2. **Canonical receipt**: `dirgha.receipt/v1` shape, payload digest, Ed25519
   signature against the bridge trust store (`evidence.trust-store/1`) or a
   pinned bridge public key, and key validity at the verification clock.
3. **Kind/meaning validation**: the canonical receipt kind must be
   `evidence.bridge`, the payload must carry the `evidence.bridge-payload/1`
   marker, the adapter id/version must be known, the source format/version
   must be one that adapter handles, the source kind must equal the
   adapter-derived kind, and the meaning block must equal the
   adapter-derived meaning.
4. **Source digest binding**: `source.digest` must equal
   `sha256(JCS(source.record))`.
5. **Native verification**: the adapter re-verifies `source.record` against
   the source trust store at the verification clock. The recorded `native`
   block must match the native result exactly (`state`, `algorithm`, `keyId`,
   `keyFingerprint`, `reason`). A recorded `verified` state whose native
   verification fails is a failure; a recorded `legacy-unchecked` state whose
   native result is `verified` is a failure; a legacy source can never be
   promoted to `verified`.

Per-entry state is `verified` only when every check passes and native
verification is `verified`. A structurally valid entry whose source is
unsigned is `legacy-unchecked`. Any failure is `failed`. The report state is
`failed` if any entry failed, `legacy-unchecked` if any entry is
legacy-unchecked and none failed, and `verified` only when every entry is
verified. `verified` is true only for the last case.

Tampering with the old source signature or the recorded trust while the new
envelope hash remains correct fails: the chain linkage and `entry_hash` can be
recomputed, but native verification of the source record or the recorded
native block comparison fails. A tampered canonical receipt signature fails
the canonical layer even when `entry_hash` is recomputed.

## Trust stores

- **Bridge trust store** (`--trust-store`) or **pinned bridge public key**
  (`--bridge-public-key`): `evidence.trust-store/1` with the bridge signing
  key(s), or a single pinned Ed25519 public key PEM. Key validity
  (`notBefore`, `notAfter`, `revokedAt`, `status`) is evaluated at the
  verification clock; a key revoked with a `revokedAt` after the verification
  time remains valid for that historical check.
- **Source trust store** (`--source-trust-store`): either
  `evidence.trust-store/1` (usable for every signed source) or the Savvy /
  trace-safety `dirgha.trace-safety-trust-store/v1` format. In the Savvy
  format a key with `status: "revoked"` fails closed unconditionally, even
  when `revoked_at` is in the future; an `active` key with a past
  `revoked_at` also fails. Signed sources without a source trust store fail
  closed with `trust_store_required`; an unsigned source needs no key.

## CLI

```bash
dirgha evidence bridge emit <source.json|source.jsonl> --source <format> \
  --bridge-key <private.pem> --bridge-key-id <id> \
  [--source-trust-store <trust.json>] [--now <RFC3339>] \
  [--seq <n>] [--prev-hash <hex>] [--out <entries.jsonl>]

dirgha evidence bridge verify <entries.jsonl> \
  (--trust-store <bridge-trust.json> | --bridge-public-key <public.pem>) \
  [--source-trust-store <trust.json>] [--now <RFC3339>] \
  [--out <report.json>] [--text]
```

- `bridge emit` maps one source file into canonical JSONL chain entries.
  Savvy inputs are JSONL; `savvy.signed-v1` lines must equal their RFC 8785
  canonical encoding. Dirgha and Abundance inputs are JSON objects or arrays.
  Native verification runs before emitting; a malformed, unsupported or
  unverifiable source is refused with exit 2 and nothing is written.
  `--seq`/`--prev-hash` append to an existing chain.
- `bridge verify` emits `evidence.bridge-verification/1` (JSON is the machine
  truth; `--text` prints an escaped summary). Exit 0 when every entry is
  verified, 1 when any entry is `legacy-unchecked` or `failed`, 2 for
  malformed, unsupported or missing input.

### Try the committed fixtures

```bash
# Verify the mixed chain: 3 verified entries, 2 legacy-unchecked entries.
dirgha evidence bridge verify src/evidence/fixtures/trace-safety-g6/entries.jsonl \
  --trust-store src/evidence/fixtures/trace-safety-g6/bridge-trust-store.json \
  --source-trust-store src/evidence/fixtures/trace-safety-g6/source-trust-store.json \
  --now 2026-12-27T00:00:00Z
# exit 1, state legacy-unchecked, legal_conformance NOT_ASSESSED

# Verify the legacy-only chain: never verified.
dirgha evidence bridge verify src/evidence/fixtures/trace-safety-g6/entries.legacy-only.jsonl \
  --trust-store src/evidence/fixtures/trace-safety-g6/bridge-trust-store.json \
  --source-trust-store src/evidence/fixtures/trace-safety-g6/source-trust-store.json \
  --now 2026-12-27T00:00:00Z
# exit 1, state legacy-unchecked
```

The committed fixture tree under `src/evidence/fixtures/trace-safety-g6/`
contains the copied Savvy signed-v1 research vector (`savvy-signed-v1.jsonl`,
`savvy-trust.json`), deterministic test-key trust stores, the valid mixed and
legacy-only chains, source records for `bridge emit`, and negative artifacts
under `artifacts/` (tampered source signature, tampered native trust,
promoted legacy entry, tampered meaning, tampered source digest, tampered
source record, unknown source/adapter versions, wrong source kind, tampered
canonical signature, reordered entries, wrong canonical kind, tampered
payload schema, unknown adapter and unknown source format). Fixture keys are
deterministic test-only seeds; no private key file is committed.

## Limitations

- A valid bridge entry proves the mapping's integrity, the source digest
  binding and the native verification result at the verification clock. It
  does not prove the source statement is true, that an ALLOW authorized an
  action, that a settlement occurred, or legal conformance.
- `legal_conformance` is always `NOT_ASSESSED`; `trustedTime` is always
  `false`. Source timestamps and local clocks are not independently trusted
  time.
- The Abundance order receipt bundle is unsigned, so every Abundance entry is
  `legacy-unchecked`; the bridge does not invent a signature or promote it.
- The Savvy legacy hash-only adapter verifies the RFC 8785 canonical hash
  preimage; it does not accept the historical Rust pipe-hash preimage.
- Source formats are not changed. The bridge reads them as they are and keeps
  the lossless record in the payload.
