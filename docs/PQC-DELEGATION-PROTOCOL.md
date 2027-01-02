# Post-Quantum Delegation and Sealed Handoff Protocol

Dirgha's multi-agent runtime lets a parent agent hand a narrowed slice of its
privileges to a child, and lets agents exchange sensitive approval payloads.
Both operations must stay safe against a "harvest-now, decrypt-later" attacker
who records today's tokens and envelopes and later runs a cryptographically
relevant quantum computer.

This document describes the two building blocks in
[`src/security/pq-delegation.ts`](../src/security/pq-delegation.ts) and their
tests in
[`src/security/__tests__/pq-delegation.test.ts`](../src/security/__tests__/pq-delegation.test.ts).
The module is self-contained: it imports only `node:crypto` and the MIT-licensed
`@noble/post-quantum` package, so there is no hand-rolled lattice arithmetic.

## 1. Hybrid Attenuated Capability Tokens

A capability token is issued by an agent (the issuer) to a downstream agent
(the subject). It carries a scope (`allowedTools`, `maxBudgetUsd`, `expiresAt`)
plus the delegation metadata `depth`, `parentTokenHash` and `requirePq`.

### Signature: Ed25519 + ML-DSA-44 (FIPS 204)

Every token is signed by BOTH an Ed25519 key and an ML-DSA-44 key, and the
verifier requires both signatures to verify:

- `alg` is the literal `"Ed25519+ML-DSA-44"`; any other value fails with
  `pq_downgrade`.
- `signature` carries a 64-byte `ed25519` value and a 2,420-byte `mlDsa44`
  value; a missing ML-DSA-44 value fails with `pq_downgrade`, and a malformed
  signature fails with `signature_invalid`.
- Keys are encoded as canonical unpadded base64url: Ed25519 public key 32
  bytes, ML-DSA-44 public key 1,312 bytes, ML-DSA-44 secret key 2,560 bytes.
- The signed payload is `"DIRGHA-PQ-CAPABILITY-V1\n"` followed by a
  deterministic (sorted-key) JSON serialization of `{ schema, claims }`. The
  token hash used to link a chain is the base64url SHA-256 digest of that same
  payload, so a token's identity depends on every claim.

The hybrid construction means an attacker must break both the classical and
the post-quantum signature to forge a token; a classical-only token cannot
pass verification even if the Ed25519 half is intact.

### Monotonic attenuation

`attenuateCapabilityToken(parentToken, parentSecretKey, request)` first
verifies the parent token (signature, time window, `requirePq` policy) and
checks that `parentSecretKey` matches the parent token's `subjectPublicKey`.
It then issues a child token whose `issuer` is the parent's `subject`, whose
`issuerPublicKey` is the parent's `subjectPublicKey`, whose `depth` is
`parent.depth + 1` and whose `parentTokenHash` is the parent's token hash.

A child MUST strictly narrow the parent scope:

- `allowedTools` must be a subset of the parent's tools (no new tool);
- `maxBudgetUsd` must not exceed the parent's budget;
- `expiresAt` must not be later than the parent's expiry;
- at least one of those three must be strictly narrower, otherwise issuance
  fails with `attenuation_required`;
- `requirePq` cannot be relaxed: a parent with `requirePq: true` yields only
  children with `requirePq: true` (attempts fail with `pq_downgrade`).

Any widening attempt fails with `scope_escalation`, so a child can never
recover a permission its parent gave away.

### Chain verification

`verifyDelegationChain(tokens, { rootPublicKey, now, requirePq })` verifies
the whole root-to-leaf path, not just the leaf:

1. the list must be non-empty (`chain_broken`);
2. each token's hybrid signature and time window must verify;
3. the first token must have `depth: 0` and its `issuerPublicKey` must equal
   the pinned `rootPublicKey` (`key_mismatch`);
4. each following token must have `depth === previous.depth + 1`
   (`depth_invalid`), `issuer === previous.subject` (`chain_broken`),
   `issuerPublicKey === previous.subjectPublicKey` (`key_mismatch`) and
   `parentTokenHash === previous token hash` (`parent_hash_mismatch`);
5. each following token must satisfy the same monotonic attenuation rules
   against its actual parent (`scope_escalation` / `attenuation_required` /
   `pq_downgrade`).

Callers that demand post-quantum delegation pass `requirePq: true`, which
refuses any token that opted out (`requirePq: false`) with `pq_downgrade`.

### Quick use

```ts
import {
  generateHybridSigner,
  issueRootCapabilityToken,
  attenuateCapabilityToken,
  verifyDelegationChain,
} from "./src/security/pq-delegation.js";

const orchestrator = generateHybridSigner();
const worker = generateHybridSigner();
const subWorker = generateHybridSigner();

const root = issueRootCapabilityToken(orchestrator, {
  tokenId: "tok-1",
  issuer: "orchestrator",
  subject: "worker-a",
  subjectPublicKey: worker.publicKey,
  allowedTools: ["read_file", "grep", "write_file"],
  maxBudgetUsd: 5,
  expiresAt: "2027-01-02T01:00:00Z",
});

const child = attenuateCapabilityToken(root, worker.secretKey, {
  tokenId: "tok-2",
  subject: "sub-worker-b",
  subjectPublicKey: subWorker.publicKey,
  allowedTools: ["read_file"],
  maxBudgetUsd: 2,
  expiresAt: "2027-01-02T00:30:00Z",
});

if (child.ok) {
  const chain = verifyDelegationChain([root, child.token], {
    rootPublicKey: orchestrator.publicKey,
    requirePq: true,
  });
}
```

## 2. Hybrid X25519 + ML-KEM-768 Sealed Handoff Envelopes

Handoff and approval payloads travel in a `dirgha.pq-sealed-handoff.v1`
envelope whose algorithm tag is `X25519+ML-KEM-768+AES-256-GCM`.

### Sealing

`sealHandoffEnvelope(recipientPublicKey, payload, context)` performs:

1. a fresh ephemeral X25519 key agreement with the recipient's X25519 key;
2. an ML-KEM-768 (FIPS 203) encapsulation to the recipient's ML-KEM-768 key
   (1,184-byte encapsulation key; 1,088-byte ciphertext);
3. concatenation of the X25519 shared secret and the ML-KEM shared secret into
   HKDF-SHA-256 (salt = SHA-256 of the header AAD, info =
   `"dirgha.pq-handoff.kdf.v1"`) to derive a 256-bit AES key;
4. AES-256-GCM encryption with a fresh 96-bit nonce and additional
   authenticated data (AAD) equal to `"DIRGHA-PQ-SEALED-HANDOFF-V1\n"` followed
   by the sorted-key JSON of `{ schema, alg, traceId, senderId, recipientId,
   ephemeralX25519, mlKemCiphertext }`.

The envelope carries `ephemeralX25519` (32 bytes), `mlKemCiphertext` (1,088
bytes), `nonce` (12 bytes) and `ciphertext` (ciphertext || 16-byte GCM tag),
all base64url. The intermediate shared secrets and derived key are zeroed
after use.

### Opening

`openHandoffEnvelope(envelope, recipientSecretKey, expected)`:

- requires the schema and hybrid algorithm tag (`invalid_envelope` /
  `pq_downgrade`);
- requires the envelope's `traceId`, `senderId` and `recipientId` to equal the
  caller's `expected` context (`aad_mismatch`), and rejects malformed field
  sizes or a ciphertext shorter than the GCM tag (`invalid_envelope`);
- recomputes the header AAD from the received header, re-derives the AES key
  from X25519 decryption AND ML-KEM-768 decapsulation, and authenticates the
  ciphertext (`decrypt_failed`);
- returns the parsed JSON payload and the bound context.

Because the AAD covers the context fields, the ephemeral key and the ML-KEM
ciphertext, any tampering (flipping a bit in the ciphertext, nonce, KEM
ciphertext or ephemeral key, swapping a context field, or decrypting with the
wrong recipient key) fails closed with `decrypt_failed` or `aad_mismatch`.

### Why hybrid KEM

Both shared secrets feed the same HKDF input keying material. A future quantum
attacker who breaks X25519 still faces ML-KEM-768; a classical attacker who
searches the ML-KEM lattice still faces X25519 and AES-256-GCM. Because the
envelope contains only ephemeral and encapsulated material along with
ciphertext, a recorded envelope cannot be decrypted later without breaking both
primitives.

## 3. Failure Codes

| Code | Meaning |
| --- | --- |
| `ok` | Verification, issuance or opening succeeded. |
| `invalid_token` | Token schema or claim structure is malformed. |
| `invalid_envelope` | Envelope schema or field encoding is malformed. |
| `signature_invalid` | The hybrid Ed25519+ML-DSA-44 signature did not verify. |
| `scope_escalation` | Child widens `allowedTools`, `maxBudgetUsd` or `expiresAt`. |
| `attenuation_required` | Child scope equals the parent scope (no narrowing). |
| `expired_token` / `not_yet_valid` | Time window violated at the given `now`. |
| `chain_broken` | Chain empty or child issuer does not match parent subject. |
| `depth_invalid` | Depth is not `0, 1, 2, ...` in order. |
| `parent_hash_mismatch` | `parentTokenHash` names a different parent token. |
| `key_mismatch` | Key shape mismatch, wrong root pin, or wrong signing key. |
| `pq_downgrade` | Classical-only token/envelope or relaxed `requirePq`. |
| `aad_mismatch` | Envelope context differs from the caller's expected context. |
| `decrypt_failed` | GCM authentication or key derivation failed on open. |

Issuance helpers throw `PqDelegationError` (carrying the same `code`) when the
caller supplies invalid inputs; verify, attenuate, chain and open functions
return a discriminated result `{ ok: true, ... } | { ok: false, code, reason }`
instead of throwing, so callers can log and fail closed.

## 4. Tests and Measured Timings

The test file
[`pq-delegation.test.ts`](../src/security/__tests__/pq-delegation.test.ts) uses
real keys and real primitives only (no mocks). It covers FIPS sizes, root →
worker → sub-worker attenuation, escalation rejection, downgrade rejection,
every failure code above, sealed handoff round-trip and tamper rejection, and
records measured microsecond-per-operation timings for key generation,
issuance, attenuation, verification, sealing and opening via
`process.hrtime.bigint()`.

## 5. Limits

- The module performs no key storage or transport; callers remain responsible
  for pinning `rootPublicKey`, protecting hybrid secret keys and binding
  `traceId` values to real runs.
- Signatures and KEM use the audited `@noble/post-quantum` implementation of
  FIPS 204 ML-DSA-44 and FIPS 203 ML-KEM-768; it is not a FIPS-validated
  hardware module.
- ML-DSA-44 is the NIST security category 2 parameter set; higher categories
  can be added by changing the parameter set constant.
