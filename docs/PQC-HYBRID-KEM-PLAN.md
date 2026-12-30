# Hybrid KEM plan: X25519 + ML-KEM-768 inside Noise `XXhfs` (T-292 follow-up)

**Status:** plan + runnable proof of concept. No channel transport code changed, no crate
added to the workspace, nothing merged into `dirgha-channel`. Decision gate G2 (wait for
upstream snow vs minimal snow fork) is recorded in §3 and still open.
**Builds on:** `docs/PQC-KEM-ASSESSMENT.md` (the assessment), T-290 (signed `alg`
dispatch) and T-291 (`fips204` ML-DSA).

## 1. What the PoC proves (and what it does not)

The PoC lives at `tools/pqc_hybrid_kem_poc/` — a standalone crate (`[workspace]` detached
from the main workspace, excluded from CI) that implements the exact Noise HFS message
shape with real X25519 and ML-KEM-768 (RustCrypto `ml-kem` 0.2.3, `x25519-dalek` 2.0.1):

| Fact | Measured value |
|---|---|
| ML-KEM-768 encapsulation key (`e1`) | 1184 B |
| ML-KEM-768 decapsulation key (ephemeral, never persisted) | 2400 B |
| ML-KEM-768 ciphertext (`ekem1`) | 1088 B |
| ML-KEM-768 shared secret | 32 B |
| msg1 (`x25519 pk` + `e1`) | 1216 B (was 32 B) |
| msg2 (`x25519 pk` + `ekem1`) | 1120 B (was 32 B + encrypted statics, per XX) |
| initiator keygen average | ~38 µs |
| responder derive (encapsulate + X25519) average | ~82 µs |
| initiator finish (decapsulate + X25519) average | ~90 µs |

Run it:

```bash
cargo test --release --manifest-path tools/pqc_hybrid_kem_poc/Cargo.toml
cargo run --release --manifest-path tools/pqc_hybrid_kem_poc/Cargo.toml
```

Tests: keygen/derive agreement across both sides; sizes match FIPS 203; a tampered
ML-KEM ciphertext changes the derived secret (implicit rejection); a crossed transcript
under the wrong X25519/ML-KEM inputs never reproduces the honest secret; the combiner
depends on both inputs.

**Not proved here:** integration with snow, the `DIRGHA-RELAY/2` cutover, the windows-gnu
build (no C toolchain), and any cryptographic review. The PoC combiner is HKDF-SHA-256
over the two raw secrets; the shipped construction must mix both secrets into the Noise
chaining key through snow's own HFS `mix_key` (BLAKE2s for
`Noise_XX_25519_ChaChaPoly_BLAKE2s`).

## 2. Threat model (unchanged from the assessment, restated so it is never overclaimed)

- **Closed:** harvest-now-decrypt-later for channel session confidentiality (breaking the
  session needs X25519 *and* ML-KEM-768).
- **Not closed:** post-quantum authentication. Static channel keys stay X25519; an active
  CRQC at handshake time could impersonate a host or orchestrator. The accurate claim is
  "post-quantum confidentiality (hybrid key exchange); authentication remains classical
  X25519 pending PQ channel authentication".
- **Downgrade:** no dual-suite window. One compiled-in suite name, fail-closed.

## 3. Decision gate: wait for upstream snow, or a minimal fork

| Option | What it is | Cost | Trigger |
|---|---|---|---|
| **A — wait for upstream** (default recommendation) | Re-check `snow` at a named date; adopt its ML-KEM `KemChoice` like any dependency bump. | 3–5 d once it lands; zero fork debt. | Review date **2027-03-31**; if no upstream ML-KEM HFS choice by then, switch to B. |
| **B — minimal snow fork** | Add `KemChoice::MlKem768`, parse `25519+MlKem768`, default resolver backed by RustCrypto `ml-kem`; carry as `[patch]`. | 5–10 d + ongoing rebase tax. | Approved only if A stalls past the date. |
| **C — PoC only** | This branch. Not shippable (the pattern name would lie). | Done. | Today. |

The gate needs one ruling from Salik: **A-or-B (and the 2027-03-31 review date), plus
accepting that hybrid KEM gives PQ confidentiality only (G1) and the hard cutover (G3).**
Default if unanswered: stay on A, keep this plan and PoC as the appraisal record.

## 4. Exact implementation plan (option B shape; A is the same minus the fork diff)

Identity, pairing, fingerprints, pins and trust files are untouched. The only wire change
is the Noise handshake suite and the relay preamble version.

1. **Dependency pin** — add RustCrypto `ml-kem = "=0.2.3"` (the version the PoC compiled
   and timed) to the workspace with default features off except `alloc`; no `getrandom`
   feature — randomness must come through snow's `Kem::generate(rng)` seam into Dirgha's
   existing `CryptoResolver`/`fill_os_random_bytes` adapter
   (`crates/dirgha-channel/src/noise.rs:355-389`). Run `cargo deny check`; confirm the
   windows-gnu build needs no C toolchain.
2. **snow seam** — enable snow's `hfs` feature in `crates/dirgha-channel/Cargo.toml`
   (off today), set `NOISE_PATTERN` to
   `Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s` (`crates/dirgha-channel/src/noise.rs:10`),
   parsed at `noise.rs:391-395`; the custom `CryptoResolver` returns the ML-KEM-768 `Kem`
   for the new choice. KEM ephemeral keypair is generated per handshake and dropped with
   the handshake state (never persisted).
3. **Preamble cutover** — bump `DIRGHA-RELAY/1` → `DIRGHA-RELAY/2` in lockstep in the
   two `RELAY_PREAMBLE` constants (`crates/dirgha-channel/src/lib.rs:37`,
   `crates/dirgha-relay/src/lib.rs:32`; `dirgha-hostd` imports the channel constant) and in
   the two hardcoded `DIRGHA-RELAY/1` literals inside `crates/dirgha-relay/src/lib.rs`
   (lines ~144 and ~227), with one test pinning the constants to the same string. Mixed
   deployments then refuse at the preamble instead of mid-handshake, and there is no
   classical fallback.
4. **Buffer / cap check** — handshake messages grow from 32 B to 1216 B / 1120 B, well
   inside snow's 4096 B HFS buffers and the relay's 8 KiB pump; grep for any logging or
   MTU assumption that expected tiny handshake frames.
5. **Tests**
   - FIPS 203 ML-KEM-768 known-answer vectors through the pinned crate;
   - full `XXhfs` handshake over loopback TCP between host and orchestrator, both sides
     agree on transport keys;
   - tampered `e1` / `ekem1` fails the handshake (implicit rejection);
   - a classical-only peer and a `DIRGHA-RELAY/1` peer both fail closed;
   - existing `cargo test -p dirgha-channel -p dirgha-hostd` green on Linux and
     windows-gnu;
   - handshake wall-time and binary-size measurement recorded next to the PoC numbers.
6. **Docs** — update `docs/host-transport.md` and `docs/PQC-KEM-ASSESSMENT.md` with the
   shipped state, and add the hybrid suite to the crypto-agility page
   (`docs/security/CRYPTO-AGILITY.md`).
7. **Rollback** — one revert of the commit restores the classical suite; state files are
   unchanged, so a downgrade loses no keys or pairings.

## 5. Out of scope

- Cluster transport (`crates/dirgha-cluster`): still plaintext, no key exchange to
  hybridize; "encrypted cluster transport" is its own task first (assessment §6).
- PQ channel authentication (signatures over the handshake): separate phase.
- Static ML-KEM keys per peer: rejected in the assessment §3.3 (fingerprint/pairing churn
  and no forward secrecy).

## 6. Acceptance criteria for the shipping PR

- `cargo test -p dirgha-channel -p dirgha-hostd` green on the exact head, Linux + windows-gnu.
- `cargo deny check` clean with the pinned `ml-kem` dependency.
- The three preamble constants pinned to `DIRGHA-RELAY/2` by one test.
- PoC numbers reproduced or superseded by in-tree measurements.
- Docs state the hybrid-confidentiality / classical-authentication limit verbatim.
