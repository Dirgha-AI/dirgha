# Trust, signing and offline verification

<!-- evidence: packages/lab-evidence/tests/evidence.test.ts -->

This page documents the LB4 trust hardening for the Dirgha Lab suite. It covers
the default signing schemes, the explicit development-only unsigned path, the
offline trust store and the offline verifier CLI. It does not claim production
key custody, hardware safety or regulatory compliance.

## Defaults

| Artifact | Default | Explicit development-only opt-in |
| --- | --- | --- |
| Campaign evidence (`lab-evidence`) | `ed25519-v1` | `seal({ scheme: "unsigned-dev" })` and `verifyCampaignBundle(..., { allowUnsigned: true })` |
| Fleet release (`lab-fleet`) | `ed25519-v1` | legacy `hmac-sha256-dev` only with `allowLegacyHmac: true` |
| Audit export (`lab-ops`) | `ed25519-v1` | `exportAuditLog(..., { allowUnsigned: true })` and `verifyAuditExport(..., { allowUnsigned: true })` |
| SDK verification | rejects `unsigned-dev` | `verifyEvidenceFile(..., { allowUnsigned: true })` or CLI `--allow-unsigned` |
| Console verification | rejects `unsigned-dev` | `createConsoleServer({ allowUnsigned: true })` or CLI `--allow-unsigned` |
| Lab module evidence verifier | rejects `unsigned-dev` | `createLabModule({ allowUnsigned: true })` |

`unsigned-dev` is always reported as trust `"unsigned-dev"` and is labelled
development-only in the console UI. Unsigned opt-in never substitutes for a
missing or invalid signature on a signed artifact.

Campaign, shadow and supervised runs now default to `ed25519-v1` and require a
private key (`seal.key` or `seal.privateKey` depending on the package). A run
with no seal option fails closed rather than silently producing unsigned
evidence. Use `{ scheme: "unsigned-dev" }` only for local development.

## Ed25519 keys

- Private keys: PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`), Web Crypto
  `CryptoKey`, or Node `KeyObject`.
- Public keys: SPKI PEM (`-----BEGIN PUBLIC KEY-----`), Web Crypto `CryptoKey`,
  or Node `KeyObject`.
- Signatures: canonical base64 for exactly 64 bytes.
- Receipts/envelopes may carry an optional `key_id` bound into the signature.

## Offline trust store and key rotation

`@dirgha/lab-evidence` exports `validateTrustStore` and
`resolveTrustedEd25519Keys`:

```json
{
  "schema": "dirgha.lab.trust-store/1",
  "keys": [
    {
      "key_id": "2026-q4",
      "public_key": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
      "status": "active",
      "valid_from": "2026-10-01T00:00:00.000Z",
      "valid_until": "2027-10-01T00:00:00.000Z"
    },
    {
      "key_id": "2026-q3",
      "public_key": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
      "status": "retired",
      "valid_until": "2027-01-01T00:00:00.000Z"
    }
  ]
}
```

- `active` keys sign new artifacts and verify old ones.
- `retired` keys verify existing artifacts but are not used for new signing.
- `revoked` keys are always refused.
- Optional validity windows are checked against the caller-supplied `now`; pass
  a fixed timestamp for deterministic verification.
- When an artifact carries `key_id`, the trust store selects that key. Without
  `key_id`, all usable active/retired keys are tried (rotation support).

The same trust store format verifies campaign evidence, fleet releases and
signed audit exports.

## Signed audit exports and anchor hook

`exportAuditLog(entries, { signingKey, keyId, anchorHook })` produces canonical
JSONL plus an Ed25519-signed manifest. The manifest binds the chain head, entry
count, per-entry chain links, optional metadata, optional anchor and key id.

`anchorHook` receives the core manifest digest (`manifest_sha256`) and returns
an anchor record:

```ts
{
  type: "rfc3161-or-other-anchor",
  ref: "external-anchor-id",
  anchored_sha256: input.manifest_sha256,
  anchored_at?: string
}
```

The anchor record is validated, bound to the manifest digest and covered by the
signature. No network call is made by the package; callers supply the hook.
Offline verification checks the anchor binding and signature.

## Offline verifier CLI

Build the SDK, then use the `dirgha-lab-verify` binary or the SDK CLI:

```sh
dirgha-lab-verify auto ./evidence.json --trust-store ./trust-store.json --key-id 2026-q4
dirgha-lab-verify evidence ./evidence.json --public-key ./public.pem
dirgha-lab-verify fleet ./sealed-release.json --trust-store ./trust-store.json
dirgha-lab-verify audit ./audit-export.json --public-key ./public.pem
dirgha-lab-verify audit ./export.jsonl --manifest ./manifest.json --public-key ./public.pem
```

Development-only opt-ins:

```sh
dirgha-lab-verify evidence ./unsigned.json --allow-unsigned
dirgha-lab-verify audit ./unsigned-audit.json --allow-unsigned
dirgha-lab-verify fleet ./legacy-hmac.json --allow-legacy-hmac --hmac-key "$DIRGHA_FLEET_HMAC_KEY"
```

Every command prints one JSON object and exits `0` on success, `1` on
verification failure and `2` on usage/file errors. The verifier is offline and
never contacts hardware or the network.

The `dirgha lab verify <evidence.json>` command supports `--public-key`,
`--trust-store`, `--key-id`, `--hmac-key` and `--allow-unsigned`. Unsigned
evidence is rejected unless `--allow-unsigned` is explicitly supplied.

## Fleet releases

Fleet releases are sealed with Ed25519 by default:

```ts
const sealed = sealFleetRelease(manifest, { privateKey, keyId: "2026-q4" });
const result = verifyFleetRelease(sealed, { publicKey });
```

`verifyFleetRelease` also accepts `{ trustStore, keyId }`. The CLI reads
`DIRGHA_FLEET_PRIVATE_KEY` / `DIRGHA_FLEET_PRIVATE_KEY_FILE` for sealing and
`DIRGHA_FLEET_PUBLIC_KEY` / `DIRGHA_FLEET_PUBLIC_KEY_FILE` /
`DIRGHA_FLEET_TRUST_STORE` for verification, or explicit flags. Legacy
`hmac-sha256-dev` releases remain verifiable only with explicit
`allowLegacyHmac: true` (CLI `--allow-legacy-hmac`) and are not the default.

## Deterministic vectors

`packages/lab-evidence/tests/evidence.test.ts` pins a deterministic Ed25519
vector (fixed fixture key, fixed timestamps and inputs) including the exact
receipt signature and manifest/event hashes. The same suite runs the
tamper/reorder/truncate matrix and trust-store rotation/revocation checks.
Fleet and SDK tests cross-verify evidence, fleet releases and audit exports
with the same key material and check domain separation between artifact types.

## Boundaries

- Ed25519 signatures establish integrity and possession of the signing key,
  not physical safety, scientific validity or regulatory compliance.
- Artifact bytes are still not loaded by the evidence verifier; callers must
  hash retrieved bytes to the declared digest separately.
- The trust store is a local file. Protect it and the private keys with your
  own access control, backup and rotation procedure.
- The legacy HMAC schemes are development-grade only. Do not use them for
  publisher identity.
