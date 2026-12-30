# Crypto-agility — algorithm identifiers, rotation, and the post-quantum timeline

For enterprise security reviewers. This page states what Dirgha's cryptography does
today, how a signer or verifier migrates between algorithms without breaking existing
evidence, and how the post-quantum transition schedule (NIST IR 8547 and the
December 2026 NIST/NSA statements) maps onto the product.

Evidence lives in the repository; every algorithm claim below names the file that
implements it. Where a capability is roadmap and not shipped, it is labelled as such.

## 1. Algorithm identifiers

Every signed Dirgha object that can be produced under more than one primitive carries
an explicit `alg` identifier **inside the signed/chain-hashed bytes**. A verifier
dispatches on that identifier and fails closed: an unknown identifier is refused, and
there is no silent fallback to a different algorithm. An object with no `alg` at all is
a legacy object that predates the field and verifies as Ed25519 under its original bytes.

| `alg` identifier | Primitive / standard | Where used | Status today |
|---|---|---|---|
| `ed25519` | Ed25519 signature (FIPS 186-5) | Host receipts, action envelopes, segment heads, canonical receipts, `did:key` (multicodec `0xed`), identity documents | Implemented. Default for identity keys and existing hosts; **accepted for verification indefinitely** |
| `ml-dsa-44` | ML-DSA-44 (FIPS 204) | Host receipts, action envelopes, segment heads | Implemented (`crates/dirgha-core/src/ml_dsa.rs`, `src/host.rs`). **Default for new receipt roots** (`DEFAULT_RECEIPT_ROOT_ALG`, `ReceiptRootKey::generate`) |
| `ml-dsa-65` | ML-DSA-65 (FIPS 204) | Same surfaces; higher security category | Implemented; selectable |
| `hybrid-ed25519-ml-dsa-44` / `-65` | Ed25519 **and** ML-DSA over the same `entry_hash` | Host receipts (`Receipt::seal_hybrid`, optional `pq_pubkey_hex` / `pq_sig_hex`) | Implemented. **Both** signatures must verify (`verify_hybrid_with_keys`); the single-algorithm verifier refuses a hybrid receipt |
| `0x1211` / `0x1212` (`did:key`) | ML-DSA-44 / ML-DSA-65 multicodecs | `src/identity/did-key.ts` | Opt-in behind `DIRGHA_IDENTITY_PQC=1`; off by default, fails closed with `pqc_disabled` |
| Noise `XXhfs` suite | `Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s` (hybrid X25519 + ML-KEM-768; ML-DSA-65 static-key authentication leg) | `dirgha-channel` host↔orchestrator transport | Implemented, single compiled-in suite, fail-closed (`crates/dirgha-channel/src/noise.rs`; `docs/PQC-HYBRID-KEM-PLAN.md` §7). Relay preamble `DIRGHA-RELAY/2`; no classical fallback |

Key and signature sizes (FIPS 204, hex-encoded in receipts):

| Parameter set | Public key | Signature |
|---|---|---|
| ML-DSA-44 | 1312 B | 2420 B |
| ML-DSA-65 | 1952 B | 3309 B |
| Ed25519 | 32 B | 64 B |

Offline verification: `tools/verify_ml_dsa_receipt.py <receipts.jsonl>
[--pubkey-hex <hex>] [--pq-pubkey-hex <hex>]` validates structure, the BLAKE3 chain
hash and the signature for `ed25519`, `ml-dsa-44`, `ml-dsa-65` and the hybrid
identifiers. With no ML-DSA backend installed it prints `unchecked` — never `verified`.

Trust anchors are always caller inputs: a receipt never embeds a key that decides
verification, and an Ed25519 anchor never verifies an ML-DSA receipt (or the reverse).

## 2. Rotation

Algorithm migration is a key-rotation operation, not a format break.

- **Trust store (`dirgha.trust-store/v1`, `docs/identity.md`)** — keys are addressed by
  `key_id` with `status` (`active` / `retired` / `revoked`), `not_before`, `not_after`,
  rotation and revocation history. `rotate(fromKeyId, newPublicKey)` retires the old key
  and links it to the new one; revoked keys stay listed so verification fails with the
  named `key_revoked` reason. Retired keys fail closed by default; historical
  verification can opt into `allowRetired: true`, which still enforces the validity
  window.
- **Receipt chains** — `alg` rides in the chain material and therefore in `entry_hash`.
  Old receipts stay verifiable under the key and algorithm they were issued with; new
  receipts are sealed under the new root (`ReceiptRootKey::generate()` → ML-DSA-44,
  `ReceiptRootKey::from_ed25519(key)` for existing Ed25519 roots). Chains remain
  single-algorithm because `verify_receipt_chain_with_key` requires every entry to
  match the anchor's algorithm; a rotation starts a new root.
- **Hybrid transition window** — sealing with `Receipt::seal_hybrid` lets a receipt carry
  both signatures while an enterprise migrates its verifiers and trust anchors. Because
  both signatures are mandatory, a hybrid receipt cannot downgrade to either one.
- **Channel static keys** — a channel key is now hybrid: X25519 for the Noise handshake
  plus an ML-DSA-65 key whose signature over the handshake transcript authenticates the
  peer. The fingerprint covers both public keys. This was a hard cutover
  (`DIRGHA-RELAY/2`): a classical-only key file is refused, so existing hosts issue a new
  channel key and re-pair out of band.

## 3. Post-quantum timeline

Sources (read 2026-12-30):

- **NIST IR 8547 final**, *Transition to Post-Quantum Cryptography Standards*,
  published 2026-10-27 — <https://csrc.nist.gov/pubs/ir/8547/final>
  (PDF: <https://nvlpubs.nist.gov/nistpubs/ir/2026/NIST.IR.8547.pdf>)
- **NIST statement**, *Implications of Recent Research on Cryptographic Security*,
  2026-12-03 — <https://www.nist.gov/pqc/nist-statement-implications-recent-research-cryptographic-security>
- **NSA press release**, *NSA advises immediate transition to post-quantum cryptography*,
  2026-12-02 (accompanying the November 2026 CSA *Immediate Actions to Push Toward PQC*) — <https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/>
- Cited by IR 8547: **Executive Order 14412** and **OMB Memorandum M-26-15** for US
  federal deadlines; **SP 800-227** for key-combiner guidance.

| Date | What it says | Who it binds |
|---|---|---|
| After **2030** | NIST **deprecates** quantum-vulnerable public-key algorithms: RSA, ECDSA and EdDSA signatures; finite-field and elliptic-curve Diffie-Hellman / MQV and RSA key establishment — at **every** security strength (IR 8547 Tables 2 and 4) | NIST standards status; IR 8547 itself is informative |
| **2030-12-31** | US federal high-value assets and high-impact systems adopt post-quantum **key establishment** (EO 14412 / M-26-15) | US federal agencies |
| **2031-12-31** | Same systems adopt post-quantum **signatures** | US federal agencies |
| **2030-01-02** | Federal agencies support TLS 1.3 | US federal agencies |
| After **2035** | NIST **disallows** those quantum-vulnerable algorithms under its standards and guidelines | NIST standards status |
| **2026-12-02** | NSA (November 2026 CSA, released with a 2 Dec press release) advises National Security Systems owners, operators and vendors to immediately accelerate the PQC transition | NSS operators/vendors (advice) |
| **2026-12-03** | NIST reiterates confidence in the PQC standards (FIPS 203/204/205) after recent research reports, and says it is assessing quantum-vulnerable standards and **will release a revised, more aggressive deprecation timeline** | Watch item; dates above may tighten |

NIST's position on hybrids (IR 8547 §§ on hybrids, SP 800-227): hybrid schemes are
typically transitional and lead to a later second transition to post-quantum-only;
composite key establishment is allowed even when one input comes from an algorithm that
is later disallowed. Enterprises should plan for the hybrid step and the endpoint,
not treat hybrid as the endpoint.

Harvest-now-decrypt-later makes **key establishment** urgent for long-lived data now,
while **signatures** are urgent because the transition is longer and needs more parties
to coordinate.

## 4. Where Dirgha is on that schedule

**Today (shipped):**

- Receipts and envelopes verify under Ed25519, ML-DSA-44 and ML-DSA-65 with explicit
  fail-closed dispatch.
- New receipt roots default to ML-DSA-44; existing Ed25519 roots and legacy receipts
  keep verifying.
- Hybrid Ed25519 + ML-DSA receipts are available (both signatures required) with an
  offline verifier.
- ML-DSA `did:key` encoding/decoding behind `DIRGHA_IDENTITY_PQC=1`.
- Ed25519 identity keys remain the default; signing via `node:crypto` has no ML-DSA
  backend in the Node version this repository targets (22.x) yet.
- The host↔orchestrator channel runs the hybrid suite `Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s`
  (X25519 + ML-KEM-768 key exchange) with ML-DSA-65 authentication on the static channel
  keys, behind one compiled-in suite name and the `DIRGHA-RELAY/2` preamble
  (`docs/PQC-HYBRID-KEM-PLAN.md` §7). The minimal `snow` fork that carries the ML-KEM-768
  choice is re-checked against upstream on 2027-03-31 (`vendor/snow/FORK.md`).

**Next:**

- Replace the vendored `snow` fork with an upstream ML-KEM `KemChoice` when it lands.
- Wire ML-DSA signing for identity documents once a vetted ML-DSA backend is available
  to Node (or delegate to the Rust core) and promote it to the default for new keys.
- Encrypted cluster transport, then hybrid KEM on it (`docs/PQC-KEM-ASSESSMENT.md` §6).

**Target:**

- All new keys post-quantum or hybrid; Ed25519 and X25519 become verification-only legacy.
- Hybrid or post-quantum-only suite on every transport, with no classical downgrade.

## 5. What this page does not claim

- The channel claim is "hybrid post-quantum key exchange (X25519 + ML-KEM-768) and
  hybrid authentication (X25519 + ML-DSA-65)", not "post-quantum-only": an attacker
  must break both halves of each hybrid, and there is no classical fallback.
- No algorithm here has had a third-party cryptographic audit, including the `ml-kem`
  and `fips204` paths the channel uses.
- The industry-level timeline dates are NIST/NSA/US federal statements, recorded for
  planning; they are not a certification that Dirgha meets any given agency deadline.
- SLH-DSA (FIPS 205) is not implemented; only ML-DSA and Ed25519 are.

## 6. Enterprise checklist

1. Pin the signer trust anchor(s) out of band; never accept the key a receipt carries.
2. For new deployments, generate receipt roots with ML-DSA-44 (the default) and keep
   the Ed25519 verifier path for historical receipts.
3. Use hybrid receipts while verifiers and anchors are mid-migration; expect both
   signatures to be checked.
4. Re-verify archived receipts offline with `tools/verify_ml_dsa_receipt.py`; treat
   exit code `2` (`unchecked`) as "not cryptographically verified".
5. Track the NIST revised deprecation timeline (announced 2026-12-03) and set an
   internal migration deadline no later than the 2030/2031 federal dates for
   high-value systems.
