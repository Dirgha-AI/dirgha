# Dirgha Lab evidence

Offline campaign evidence construction and verification for the frozen
`@dirgha/lab-contracts` wire types. This package uses only `node:crypto`; it does
not fetch artifact URIs, contact hardware, or require network access.

## Usage

```ts
import {
  CampaignEvidence,
  verifyCampaignBundle,
} from "@dirgha/lab-evidence";

const evidence = new CampaignEvidence(manifest);
evidence.append("measurement", { value: 42, unit: "C" });
evidence.attachArtifact({
  sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  uri: "file:///offline/raw.bin",
  media_type: "application/octet-stream",
});
evidence.seal({ scheme: "ed25519-v1", key: process.env.LAB_ED25519_PRIVATE_KEY_PEM!, keyId: "2026-q4" });

const bundle = evidence.toBundle();
const result = verifyCampaignBundle(bundle, {
  publicKey: process.env.LAB_ED25519_PUBLIC_KEY_PEM!,
});
// { ok: true, trust: "ed25519-v1", errors: [] }
```

`append` and `attachArtifact` throw after sealing. `seal` is single-use, and
`toBundle` throws until sealing completes. Inputs are snapshotted, and exported
bundles are deeply immutable. Invalid JSON content is rejected rather than
silently coerced.

## Signature schemes

| Scheme | Signing key | Verification key |
|---|---|---|
| `ed25519-v1` (default) | private `CryptoKey`, PKCS#8 PEM or KeyObject | public `CryptoKey`, SPKI PEM or KeyObject; or `trustStore` |
| `hmac-sha256-dev` (legacy dev) | non-empty string or `Uint8Array` | same key type |
| `unsigned-dev` (explicit dev opt-in) | none | none; requires `allowUnsigned: true` |

`seal()` defaults to `ed25519-v1` and refuses to seal when no valid private key
is supplied. Passing `{ scheme: "unsigned-dev" }` is an explicit
development-only opt-in. HMAC signatures are lowercase hexadecimal SHA-256;
Ed25519 signatures are canonical base64 for exactly 64 bytes. Missing, empty,
wrong-role, wrong-type, and invalid keys fail closed. Unsigned opt-in never
substitutes for a signature on a signed scheme.

Verification accepts `publicKey` or a `trustStore` (`dirgha.lab.trust-store/1`)
with `key_id`, `status` (`active`/`retired`/`revoked`) and optional validity
windows for key rotation and revocation. See
`docs/lab/TRUST-AND-VERIFICATION.md`.

`verifyCampaignBundle(bundle, options)` returns
`{ ok, trust, errors }`. `trust` is the verified scheme on success and `null` on
failure; `unsigned-dev` is always reported as development-only trust.
Verification does not throw for malformed bundle input. `unsigned-dev` is
rejected by default and requires explicit `allowUnsigned: true`.

## Hashing and binding

Canonical JSON uses sorted object keys (UTF-16 code-unit order), preserves array
order, normalizes `-0` to `0`, and rejects undefined, bigint, symbols, functions,
non-finite numbers, sparse arrays, cycles, and non-plain objects.

- `manifest_sha256` is SHA-256 of the canonical manifest JSON.
- Each event hash is SHA-256 of the canonical event object with `hash` omitted.
- Genesis `prev_hash` is `manifest_sha256`; later links use the preceding event
  hash.
- `receipt.last_seq` is the non-negative append cursor: the event count (and next
  sequence number). An empty campaign has `last_seq: 0` and `head_hash` equal to
  `manifest_sha256`.
- The receipt binds campaign identity, manifest hash, head hash, append cursor,
  scheme, issue time, and artifacts. Its signature covers the canonical receipt
  without `signature`, the canonical artifact list, and the domain separator
  `dirgha.lab.campaign-evidence-receipt/1`.

Verification checks contract structure, every canonical hash and link, sequence
indices, chain head, append cursor, artifact metadata, and the signature. It
rejects unknown schemes, truncated or reordered events, malformed input, and
missing trust anchors.

Artifact bytes are **not** loaded or authenticated by this package: the contract
carries only a digest and optional URI/media type. The artifact digest and
metadata are bound into the signed receipt, but callers must separately verify
that retrieved bytes hash to the declared `sha256`. A valid bundle establishes
integrity and signer authenticity, not physical safety or scientific validity.
The development schemes are not a substitute for production key management.

## Acceptance

From the repository root:

```sh
npx tsc -p packages/lab-evidence/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-evidence/tests
```
