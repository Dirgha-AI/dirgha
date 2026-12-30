# Dirgha ID

One identity module for Dirgha and its modules: Ed25519 keys addressed by
`did:key`, a trust store with rotation and revocation, a provider-agnostic
hardware attestation hook, and a canonical signed identity document that
verifies offline.

Source: `src/identity/`. CLI: `dirgha identity`. No new runtime dependencies;
everything uses Node.js built-ins (`node:crypto`).

## What it provides

| Concern | API | Notes |
|---|---|---|
| `did:key` codec | `encodeEd25519DidKey`, `decodeEd25519DidKey`, `resolveDidKeyDocument` | W3C did:key method: `did:key:z` + base58btc(varint(`0xed`) ‖ 32-byte public key). Ed25519 uses the `z` multibase header only; `u` and other multicodecs fail closed. |
| Keys | `generateIdentityKeypair`, `importIdentityKey`, `exportIdentityKey`, `signEd25519`, `verifyEd25519` | Raw 32-byte seeds/public keys (hex/base64/bytes), PKCS#8/SPKI PEM accepted on import. Deterministic seed input is available for vectors/tests. |
| Fingerprints | `keyFingerprint`, `deriveKeyId` | `keyFingerprint` = `sha256:<hex>` over the raw 32-byte public key. `deriveKeyId` = `ed25519-<first 16 hex>` matching the shared receipt trust-store key-id convention. |
| Trust store | `TrustStore` (`src/identity/trust-store.ts`) | `dirgha.trust-store/v1` base shape plus additive status/validity/rotation/revocation fields. |
| Hardware attestation | `createAttestationHook`, `HardwareAttestationProvider`, `defaultAttestationHook` | Provider-agnostic. With no provider configured it returns an honest `{available:false, reason:"no_provider"}`; it never fabricates hardware binding. |
| Signed document | `signIdentityDocument`, `verifyIdentityDocument` | Schema `dirgha.identity.document/v1`, RFC 8785 JCS + Ed25519 (`ed25519:<base64>`), offline verifier. |
| Module adapters | `IdentityAdapter<Native>`, `hostKeyAdapter`, `scienceTrustStoreAdapter` | See [Adapters and migration](#adapters-and-migration). |

## `did:key` encoding

`did:key:z6Mk...` is produced by prefixing the raw 32-byte Ed25519 public key
with the varint multicodec `0xed 0x01`, encoding with base58btc, and prepending
the multibase header `z`. Decoding validates the multicodec, key length,
base58btc alphabet, and canonical round-trip. `resolveDidKeyDocument` expands a
DID to the deterministic DID Document verification-method subset (`Multikey`,
`publicKeyMultibase`, authentication/assertion/delegation/invocation).

Conformance vectors live in `src/identity/vectors/identity-v1.json` and are
asserted by `src/identity/__tests__/identity.test.ts`:

- `did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK`
- `did:key:z6Mkf5rGMoatrSj1f4CyvuHBeXJELe9RPdzo2PKGNCKVtZxP`
- deterministic seed `0x11 * 32` → `did:key:z6MktULudTtAsAhRegYPiZ6631RV3viv12qd4GQF8z1xB22S`
  (the same key material as the shared receipt trust-store vector).

`did:key` is self-certifying but cannot rotate or deactivate on its own. The
trust store supplies those lifecycle operations by addressing keys with a
`key_id` and recording the rotation/revocation history.

### Post-quantum identity keys (opt-in)

<!-- evidence: src/identity/__tests__/identity.test.ts -->
ML-DSA (FIPS 204) `did:key` values are supported **behind a flag**, never by
default. Set `DIRGHA_IDENTITY_PQC=1` (or pass `{ allowPqc: true }` to the codec
functions) to enable them:

| Algorithm | Multicodec | Varint | Raw public key |
|---|---|---|---|
| Ed25519 (default) | `0xed` | `0xed 0x01` | 32 bytes |
| ML-DSA-44 | `0x1211` | `0x91 0x24` | 1312 bytes (FIPS 204 pkEncode) |
| ML-DSA-65 | `0x1212` | `0x92 0x24` | 1952 bytes (FIPS 204 pkEncode) |

- `encodeMlDsaDidKey(publicKey, "ML-DSA-44" | "ML-DSA-65", options?)` and
  `decodeDidKey(did, options?)` handle all three multicodecs; the Ed25519-only
  `decodeEd25519DidKey` keeps rejecting an ML-DSA DID with
  `unsupported_multicodec`.
- With the flag off, an ML-DSA DID fails closed with `pqc_disabled` — it is
  never coerced to Ed25519 or to an unknown algorithm. Unknown multicodecs
  (for example `0x1213`, ml-dsa-87) always fail with `unsupported_multicodec`.
- Signing and verification of ML-DSA identity documents are not wired in this
  module yet (Node's `node:crypto` has no ML-DSA backend here); the codec and
  DID Document resolution are the first step, and the Rust core is the ML-DSA
  signer/verifier today.

## Trust store

`dirgha.trust-store/v1` (JSON, mode 0600):

```json
{
  "schema": "dirgha.trust-store/v1",
  "keys": [
    {
      "key_id": "ed25519-10ba682c8ad13513",
      "algorithm": "Ed25519",
      "public_key": "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=",
      "status": "active",
      "not_before": "2026-12-19T00:00:00.000Z"
    }
  ],
  "rotations": [
    { "from_key_id": "old", "to_key_id": "new", "at": "2026-12-19T00:00:00Z", "reason": "scheduled" }
  ],
  "revocations": [
    { "key_id": "new", "at": "2026-12-19T01:00:00Z", "reason": "compromised" }
  ]
}
```

Optional fields are omitted when unset, so a store using only the base fields
round-trips exactly with the shared receipt trust-store shape (`keys[]` with
`key_id`, `algorithm`, `public_key` as base64 raw 32 bytes, `status`,
`not_before`, `revoked_at`, `revocation_reason`). Parsing is strict: unknown
fields, unknown statuses, non-Ed25519 algorithms, non-32-byte keys, duplicate
key ids, duplicate public keys, and dangling rotation/revocation references
fail closed.

### Status and validity

- `active`: usable for signing and verification.
- `retired`: superseded by rotation. Rotation sets `retired_at`, `rotated_to`,
  and closes the old key's window with `not_after = rotation time`.
- `revoked`: compromised or decommissioned. Revoked keys stay listed so
  verification fails with a named `key_revoked` reason instead of an ambiguous
  unknown-key error.

`resolveForVerification(keyId, { at, allowRetired })` returns named failures:
`unknown_key`, `key_revoked`, `key_retired`, `key_not_yet_valid`, `key_expired`,
`invalid_time`. Retired keys fail closed by default; historical verification
may opt into `allowRetired: true`, which still enforces the validity window.

`rotate(fromKeyId, newPublicKey)` appends a `rotation` record and links the
keys (`previous.rotated_to = next`, `next.rotated_from = previous`).
`revoke(keyId, { at, reason })` appends a `revocation` record; repeat
revocation is rejected.

### Compatibility with the shared receipt trust store

`toScienceCompatibleDict()` returns the strict base `dirgha.trust-store/v1`
subset and fails closed (`incompatible_with_v1`) if any key is retired or uses
`not_after`/rotation fields. Rotation/revocation record arrays may be omitted
only with `{ allowDroppingAuditRecords: true }`, which keeps key status,
`revoked_at`, and `revocation_reason` intact. This lets the same store serve
Dirgha ID and receipt verification without silently discarding lifecycle state.

## Hardware attestation hook

```ts
const hook = createAttestationHook([myProvider]); // omit providers -> honest unavailable
const outcome = await hook.attest(publicKey, { keyId, challenge });
```

A provider declares `id`, `availability()`, and `attest(request)`. The hook
checks the returned evidence is bound to the requested key fingerprint, key id
(when supplied), and challenge, and rejects malformed or mismatched evidence.
Default behaviour on hosts without a provider:

```json
{
  "available": false,
  "provider": null,
  "reason": "no_provider",
  "detail": "No hardware attestation provider is configured; this key is software-held and not hardware-bound."
}
```

A signed identity document may embed valid attestation evidence. The offline
verifier checks its shape and binding to the document key and reports
`attestation: { present: true, provider }`; it does not claim cryptographic
hardware verification unless a provider-specific verifier is run separately.

## Signed identity document

Schema `dirgha.identity.document/v1`:

```json
{
  "schema": "dirgha.identity.document/v1",
  "id": "did:key:z6MktULudTtAsAhRegYPiZ6631RV3viv12qd4GQF8z1xB22S",
  "key_id": "ed25519-10ba682c8ad13513",
  "controller": "did:key:z6MktULudTtAsAhRegYPiZ6631RV3viv12qd4GQF8z1xB22S",
  "algorithm": "Ed25519",
  "public_key": "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=",
  "created_at": "2026-12-19T00:00:00.000Z",
  "claims": { "module": "dirgha", "purpose": "identity-conformance" },
  "signature": {
    "alg": "Ed25519",
    "key_id": "ed25519-10ba682c8ad13513",
    "value": "ed25519:MKAbe96lNlbk8qKl6EpkplbKmxICCkguL03GJsOuTu+/pDcm82uQI5GCzDEgtGy3Sn4eLHNpl7bABsehQGqZCw=="
  }
}
```

Signing bytes are RFC 8785 JCS of the document without `signature`. The
verifier fails closed on unknown fields, schema/algorithm mismatches, DID/key
mismatch (`did_key_mismatch`), controller mismatch, invalid signature
(`signature_invalid`), invalid validity window, malformed embedded attestation,
and trust-store failures (`trust_store_key_revoked`, `trust_store_key_retired`,
`trust_store_key_mismatch`, …). Without a trust store a valid document reports
`trust: "self-certifying"`; with a matching active key in the trust store it
reports `trust: "trusted"`.

## CLI

State lives under `$DIRGHA_IDENTITY_DIR` or `~/.dirgha/identity/`:

- `trust-store.json` — trust store
- `private-keys.json` — local seeds (mode 0600; never printed by `show`/`list`)
- `documents.json` — signed identity documents

All commands support `--json` and emit the standard `{ok,data}` / `{ok,error}`
envelope. `verify` returns its result in `data` and exits 1 when verification
fails.

```text
dirgha identity show [--json]
dirgha identity list [--json]
dirgha identity create [--key-id <id>] [--json]
dirgha identity import --file <path|-> [--json]
dirgha identity export [--key-id <id|did>] [--private] [--out <path>] [--json]
dirgha identity verify [--file <path|->] [--json]
dirgha identity rotate [--reason <text>] [--json]
dirgha identity revoke <key-id|did> [--reason <text>] [--json]
dirgha identity revoke --all [--reason <text>] [--json]
dirgha identity attest [--key-id <id>] [--json]
```

Honest states: `show` on an empty store returns `{present:false, state:"absent"}`;
`attest` returns `{available:false, reason:"no_provider"}` when no hardware
provider exists; `export --private` prints a stderr warning and is the only
command that emits seed material.

## Adapters and migration

`IdentityAdapter<Native>` converts a module's native key material to/from
`IdentityKeyMaterial` (`keyId`, `did`, `algorithm`, base64 raw `publicKey`,
optional base64 raw `privateKey`, `createdAt`). Two concrete adapters ship in
`src/identity/adapters.ts`:

- `hostKeyAdapter` — existing Dirgha host-exec Ed25519 keys (32-byte hex seed
  and/or hex public key); round-trips the exact bytes and rejects mismatches.
- `scienceTrustStoreAdapter` — reads/writes the shared `dirgha.trust-store/v1`
  JSON shape (`parse`, `parseJson`, `serialize`, `readFile`, `writeFile`).

Migration notes for the remaining modules:

- **Dirgha Mail**: its current did:key encodings cover secp256k1 and P-256;
  keep those in the mail module until an Ed25519 identity key type is adopted.
  Do not coerce across algorithms. Once on Ed25519, map its DID/key record to
  `IdentityKeyMaterial` and use `TrustStore` for rotation/revocation.
- **Dirgha Science**: replace local trust-store read/write with
  `scienceTrustStoreAdapter` / `TrustStore`; base v1 files load unchanged.
- **Dirgha Guard (Lokahi) / Dirgha Witness (Hetu)**: wrap existing Ed25519 PEM
  or seed keys with an `IdentityAdapter`; keep offline verification and move
  key lifecycle/trust decisions to the shared `TrustStore`.
- **Dirgha host keys**: use `hostKeyAdapter` at the key-file boundary; the wire
  signing bytes in `crates/dirgha-core` do not change.

## Limits

<!-- evidence: src/identity/__tests__/identity.test.ts -->
- Ed25519 is the default and only algorithm with signing wired in this module. ML-DSA `did:key` encoding/decoding exists behind `DIRGHA_IDENTITY_PQC=1`; unknown multicodecs fail closed.
- `did:key` has no on-chain/registry update or deactivation; lifecycle is
  expressed in the trust store and identity documents.
- Hardware attestation is a hook plus evidence binding check; cryptographic
  verification of a provider's proof is provider-specific.
- The local trust store is a file; an attacker with control of the OS account
  can rewrite it. Independently provisioned trust anchors are required for
  stronger guarantees.
