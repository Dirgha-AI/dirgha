# snow fork — ML-KEM-768 for Dirgha's channel HFS handshake

Upstream: `snow` 0.10.3 (crates.io), commit `5916408bb44b1039dcaeb40cea08fd56fc0265b7`
(<https://github.com/mcginty/snow>). Licence Apache-2.0 OR MIT, unchanged.

Dirgha carries this fork only to add one post-quantum KEM choice the upstream release does not
have. Everything else in `src/` is upstream 0.10.3 byte-for-byte. Upstream's `tests/`,
`examples/`, `docs/` and `tasks/` are not vendored (they are only needed by upstream's own
harness; the fork's KAT and unit tests live in `src/resolvers/default.rs`).

## What the fork changes (and nothing else)

| File | Change |
|---|---|
| `src/params/mod.rs` | `KemChoice::MlKem768`, parsed from the pattern token `MlKem768` (`Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s`) |
| `src/types.rs` | `Kem::encapsulate` takes `rng: &mut dyn Random` so encapsulation randomness comes through the caller's own entropy seam instead of a process-global OS RNG |
| `src/handshakestate.rs` | passes the handshake's `rng` into `Kem::encapsulate` |
| `src/resolvers/default.rs` | `MlKem768` implementation of `Kem` backed by RustCrypto `ml-kem = "=0.2.3"` (FIPS 203), resolved by `DefaultResolver` under feature `use-ml-kem768`; Kyber's `encapsulate` accepts the new `rng` argument; unit test for round trip and implicit rejection |
| `Cargo.toml` | feature `use-ml-kem768 = ["ml-kem", "rand_core", "hfs", "default-resolver"]`; optional `ml-kem` 0.2.3 (`default-features = false`, `features = ["deterministic"]` for the ACVP keyGen KAT) and `rand_core` 0.6.4 (`default-features = false`); upstream's unused dev-dependency `rand_core 0.10` removed (it conflicted in tests with the 0.6.4 dependency); the `[[example]]`/`[[test]]` stanzas for files not vendored removed; `[workspace]` appended so the crate also builds standalone |

Wire-compatible with the Noise HFS extension already in upstream `snow`: the KEM public key
(`e1`, 1184 B) is mixed into the first message, the KEM ciphertext (`ekem1`, 1088 B) into the
second, and both shared secrets go through `SymmetricState::mix_key` (BLAKE2s for this suite).

## How Dirgha consumes it

- `[patch.crates-io] snow = { path = "vendor/snow" }` in the workspace `Cargo.toml`.
- `crates/dirgha-channel/Cargo.toml` enables snow's `hfs` and `use-ml-kem768` features.
- Entropy still comes from `dirgha-core::fill_os_random_bytes` through the channel's
  `CryptoResolver`; the fork adds no RNG backend and no C toolchain dependency.

## Rebase policy

1. **Re-check upstream on the review date 2027-03-31** (`DIRGHA-HYBRID-KEM` plan §3) and whenever
   `snow` publishes a release: `cargo search snow` / check <https://github.com/mcginty/snow/releases>.
2. If upstream ships an ML-KEM-768 `KemChoice` (and passes encapsulation randomness through its
   resolver), drop this fork: delete `vendor/snow`, remove the `[patch.crates-io]` entry, bump the
   `snow` dependency, and rename the choice in `NOISE_PATTERN` to the upstream token. The wire
   format (FIPS 203 ML-KEM-768, Noise HFS mixing) does not change.
3. Otherwise rebase the five-file diff onto the new release, re-run the snow unit tests plus
   `cargo test -p dirgha-channel -p dirgha-hostd -p dirgha-relay`, and record the upstream commit
   in this file.
4. Never carry a change in this fork that is not in the table above; anything else belongs in
   `dirgha-channel`.
