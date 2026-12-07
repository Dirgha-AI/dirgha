//! ML-DSA (FIPS 204) signing and verification for the `alg` dispatch (T-291).
//!
//! # Crate decision — evaluated 2026-12-07, recorded here per T-291 step 1
//!
//! Chosen: **`fips204` 0.5.0** (IntegrityChain). Rejected: **`ml-dsa` 0.1.2** (RustCrypto).
//! Both crates implement the final FIPS 204, support ML-DSA-44/65/87 with signing and
//! verification, use the standard pkEncode/sigEncode byte formats, and derive keys from a
//! 32-byte seed via KeyGen_internal (FIPS 204 Algorithm 6), so a signature produced by either
//! verifies under any conforming implementation. `fips204` was chosen because:
//!
//! - It is `#![no_std]`, allocation-free, and `#![deny(unsafe_code)]`. `lokahi-gate` ships a
//!   `wasm32-unknown-unknown` cdylib; `ml-dsa`'s default features (`alloc`, `getrandom`,
//!   `pkcs8`) and its `hybrid-array` types in the public API are a poor fit for that target.
//! - Its test suite runs the NIST ACVP keyGen/sigGen/sigVer vectors (including seed-given
//!   private keys) plus Wycheproof ML-DSA vectors, maps every function to its FIPS 204
//!   algorithm/page, and carries dudect constant-time measurements for keygen/signing.
//! - Public keys and signatures are plain fixed-size byte arrays (ML-DSA-44: 1312-byte pk,
//!   2420-byte signature; ML-DSA-65: 1952 / 3309), which serialises directly into the hex
//!   fields receipts already carry.
//!
//! `ml-dsa` 0.1.2 is reputable RustCrypto work with a standard traits API, but it is
//! pre-1.0, its README states the implementation has never been independently audited, and
//! its default feature set is wrong for the wasm gate. Re-evaluate if either crate's
//! posture changes; the encodings are standard either way, so migration is a dependency
//! swap, not a format change.
//!
//! # Key material and signing
//!
//! An [`MlDsaSigningKey`] is built from a dedicated 32-byte ML-DSA seed (the FIPS 204
//! KeyGen_internal input `ξ`). Do not reuse an Ed25519 seed here: the same bytes must not
//! be key material for two algorithms. Signing is the randomised (hedged) FIPS 204
//! Algorithm 2 with an empty context string, drawing its `rnd` from this crate's OS CSPRNG
//! adapter ([`crate::fill_os_random_bytes`]) — the same randomness source the rest of
//! dirgha-core uses, so no second RNG dependency is introduced. Verification is the
//! matching Algorithm 3. Receipts sign the same bytes Ed25519 receipts sign (the hex
//! `entry_hash` string), so one verifier path covers both algorithms.

use crate::host::{HostError, SignatureAlg};
use fips204::traits::{KeyGen, SerDes, Signer, Verifier};
use std::fmt;

/// Encoded public-key length for ML-DSA-44 (FIPS 204 pkEncode output).
pub const ML_DSA_44_PUBLIC_KEY_LEN: usize = fips204::ml_dsa_44::PK_LEN;
/// Encoded signature length for ML-DSA-44 (FIPS 204 sigEncode output).
pub const ML_DSA_44_SIGNATURE_LEN: usize = fips204::ml_dsa_44::SIG_LEN;
/// Encoded public-key length for ML-DSA-65 (FIPS 204 pkEncode output).
pub const ML_DSA_65_PUBLIC_KEY_LEN: usize = fips204::ml_dsa_65::PK_LEN;
/// Encoded signature length for ML-DSA-65 (FIPS 204 sigEncode output).
pub const ML_DSA_65_SIGNATURE_LEN: usize = fips204::ml_dsa_65::SIG_LEN;

/// A dedicated ML-DSA signing key, held as its 32-byte seed plus the derived public key.
///
/// The expanded private key is re-derived from the seed on each signature (KeyGen_internal
/// is deterministic), so this type stays `Clone` without carrying expanded key material
/// longer than one signing operation.
#[derive(Clone)]
pub struct MlDsaSigningKey {
    alg: SignatureAlg,
    seed: [u8; 32],
    public_key: Vec<u8>,
}

impl MlDsaSigningKey {
    /// Build a signing key from a dedicated 32-byte ML-DSA seed (FIPS 204 `ξ`).
    ///
    /// `alg` must name an ML-DSA parameter set; the Ed25519 identifier is refused here
    /// rather than silently producing an Ed25519 key under an ML-DSA name.
    pub fn from_seed(alg: SignatureAlg, seed: &[u8; 32]) -> Result<Self, HostError> {
        let public_key = match alg {
            SignatureAlg::MlDsa44 => {
                let (pk, _sk) = fips204::ml_dsa_44::KG::keygen_from_seed(seed);
                pk.into_bytes().to_vec()
            }
            SignatureAlg::MlDsa65 => {
                let (pk, _sk) = fips204::ml_dsa_65::KG::keygen_from_seed(seed);
                pk.into_bytes().to_vec()
            }
            SignatureAlg::Ed25519 => {
                return Err(HostError::InvalidKey(
                    "ML-DSA signing key requested for the ed25519 parameter set".to_string(),
                ));
            }
        };
        Ok(Self { alg, seed: *seed, public_key })
    }

    /// The `alg` identifier this key signs under (`ml-dsa-44` or `ml-dsa-65`).
    pub fn alg(&self) -> SignatureAlg {
        self.alg
    }

    /// The FIPS 204 pkEncode bytes of the public key (1312 or 1952 bytes by parameter set).
    pub fn public_key_bytes(&self) -> &[u8] {
        &self.public_key
    }

    /// Sign `message` with an empty FIPS 204 context string (Algorithm 2, randomised).
    pub fn sign(&self, message: &[u8]) -> Result<Vec<u8>, HostError> {
        let sign_err = |e: &'static str| HostError::InvalidKey(format!("ML-DSA signing failed: {e}"));
        let mut rng = OsRng;
        let signature = match self.alg {
            SignatureAlg::MlDsa44 => {
                let (_pk, sk) = fips204::ml_dsa_44::KG::keygen_from_seed(&self.seed);
                sk.try_sign_with_rng(&mut rng, message, b"").map_err(sign_err)?.to_vec()
            }
            SignatureAlg::MlDsa65 => {
                let (_pk, sk) = fips204::ml_dsa_65::KG::keygen_from_seed(&self.seed);
                sk.try_sign_with_rng(&mut rng, message, b"").map_err(sign_err)?.to_vec()
            }
            SignatureAlg::Ed25519 => {
                return Err(HostError::InvalidKey(
                    "ML-DSA signing key holds the ed25519 parameter set".to_string(),
                ));
            }
        };
        Ok(signature)
    }
}

impl fmt::Debug for MlDsaSigningKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The seed is key material and must never reach a log line.
        f.debug_struct("MlDsaSigningKey")
            .field("alg", &self.alg.as_str())
            .field("public_key_len", &self.public_key.len())
            .finish_non_exhaustive()
    }
}

/// OS-CSPRNG adapter for fips204's `CryptoRngCore` bound, backed by
/// [`crate::fill_os_random_bytes`] so dirgha-core needs no direct `rand_core` dependency
/// (fips204 re-exports the traits; the `CryptoRngCore` blanket impl in rand_core supplies
/// the remaining API). Only `try_fill_bytes` is load-bearing for signing.
struct OsRng;

impl fips204::RngCore for OsRng {
    // The infallible `RngCore` methods cannot report an OS RNG failure, so they
    // fail STOP rather than return zero-filled bytes: a signature made from a
    // silent zero nonce would be catastrophically repeatable. Signing goes
    // through `try_fill_bytes` (which propagates the error), so this only
    // guards a caller that uses the infallible API.
    fn next_u32(&mut self) -> u32 {
        let mut bytes = [0u8; 4];
        self.fill_bytes(&mut bytes);
        u32::from_le_bytes(bytes)
    }

    fn next_u64(&mut self) -> u64 {
        let mut bytes = [0u8; 8];
        self.fill_bytes(&mut bytes);
        u64::from_le_bytes(bytes)
    }

    fn fill_bytes(&mut self, dest: &mut [u8]) {
        self.try_fill_bytes(dest)
            .expect("OS CSPRNG failed: refusing to continue with predictable bytes");
    }

    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), fips204::RngError> {
        crate::fill_os_random_bytes(dest)
            .map_err(|_| fips204::RngError::from(core::num::NonZeroU32::new(1).expect("1 is non-zero")))
    }
}

impl fips204::CryptoRng for OsRng {}

/// Verify an ML-DSA signature (FIPS 204 Algorithm 3) under explicit public-key bytes.
///
/// Lengths are checked by parameter set before any cryptography: a public key or signature
/// of the wrong size for `alg` is simply not a valid input and returns `false`. The Ed25519
/// identifier (and any non-ML-DSA `alg`) also returns `false` — this function never falls
/// back to another primitive.
pub fn verify_ml_dsa_signature(
    alg: SignatureAlg,
    public_key: &[u8],
    message: &[u8],
    signature: &[u8],
    context: &[u8],
) -> bool {
    match alg {
        SignatureAlg::MlDsa44 => {
            let Ok(pk): Result<[u8; ML_DSA_44_PUBLIC_KEY_LEN], _> = public_key.try_into() else {
                return false;
            };
            let Ok(sig): Result<[u8; ML_DSA_44_SIGNATURE_LEN], _> = signature.try_into() else {
                return false;
            };
            let Ok(pk) = fips204::ml_dsa_44::PublicKey::try_from_bytes(pk) else { return false };
            pk.verify(message, &sig, context)
        }
        SignatureAlg::MlDsa65 => {
            let Ok(pk): Result<[u8; ML_DSA_65_PUBLIC_KEY_LEN], _> = public_key.try_into() else {
                return false;
            };
            let Ok(sig): Result<[u8; ML_DSA_65_SIGNATURE_LEN], _> = signature.try_into() else {
                return false;
            };
            let Ok(pk) = fips204::ml_dsa_65::PublicKey::try_from_bytes(pk) else { return false };
            pk.verify(message, &sig, context)
        }
        SignatureAlg::Ed25519 => false,
    }
}

/// Encoded public-key length for an `alg`, or `None` if it is not an ML-DSA parameter set.
pub fn ml_dsa_public_key_len(alg: SignatureAlg) -> Option<usize> {
    match alg {
        SignatureAlg::MlDsa44 => Some(ML_DSA_44_PUBLIC_KEY_LEN),
        SignatureAlg::MlDsa65 => Some(ML_DSA_65_PUBLIC_KEY_LEN),
        SignatureAlg::Ed25519 => None,
    }
}

/// Encoded signature length for an `alg`, or `None` if it is not an ML-DSA parameter set.
pub fn ml_dsa_signature_len(alg: SignatureAlg) -> Option<usize> {
    match alg {
        SignatureAlg::MlDsa44 => Some(ML_DSA_44_SIGNATURE_LEN),
        SignatureAlg::MlDsa65 => Some(ML_DSA_65_SIGNATURE_LEN),
        SignatureAlg::Ed25519 => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_bytes(field: &str) -> Vec<u8> {
        hex::decode(field).expect("fixture hex must decode")
    }

    #[test]
    fn parameter_set_sizes_match_fips_204() {
        // FIPS 204 Table 2: ML-DSA-44 pk 1312 / sig 2420; ML-DSA-65 pk 1952 / sig 3309.
        assert_eq!(ML_DSA_44_PUBLIC_KEY_LEN, 1312);
        assert_eq!(ML_DSA_44_SIGNATURE_LEN, 2420);
        assert_eq!(ML_DSA_65_PUBLIC_KEY_LEN, 1952);
        assert_eq!(ML_DSA_65_SIGNATURE_LEN, 3309);
        assert_eq!(ml_dsa_public_key_len(SignatureAlg::Ed25519), None);
        assert_eq!(ml_dsa_signature_len(SignatureAlg::Ed25519), None);
    }

    #[test]
    fn seed_derives_a_deterministic_public_key_per_parameter_set() {
        for alg in [SignatureAlg::MlDsa44, SignatureAlg::MlDsa65] {
            let a = MlDsaSigningKey::from_seed(alg, &[7u8; 32]).unwrap();
            let b = MlDsaSigningKey::from_seed(alg, &[7u8; 32]).unwrap();
            let c = MlDsaSigningKey::from_seed(alg, &[8u8; 32]).unwrap();
            assert_eq!(a.public_key_bytes(), b.public_key_bytes(), "same seed, same key");
            assert_ne!(a.public_key_bytes(), c.public_key_bytes(), "different seed, different key");
            assert_eq!(a.public_key_bytes().len(), ml_dsa_public_key_len(alg).unwrap());
            assert_eq!(a.alg(), alg);
        }
        assert!(MlDsaSigningKey::from_seed(SignatureAlg::Ed25519, &[7u8; 32]).is_err());
    }

    #[test]
    fn sign_verify_round_trip_and_failures() {
        for alg in [SignatureAlg::MlDsa44, SignatureAlg::MlDsa65] {
            let key = MlDsaSigningKey::from_seed(alg, &[42u8; 32]).unwrap();
            let other = MlDsaSigningKey::from_seed(alg, &[43u8; 32]).unwrap();
            let message = b"dirgha receipt entry hash";
            let signature = key.sign(message).unwrap();
            assert_eq!(signature.len(), ml_dsa_signature_len(alg).unwrap());
            assert!(verify_ml_dsa_signature(alg, key.public_key_bytes(), message, &signature, b""));

            // Tampered signature and tampered message both fail.
            let mut tampered = signature.clone();
            tampered[0] ^= 0x01;
            assert!(!verify_ml_dsa_signature(alg, key.public_key_bytes(), message, &tampered, b""));
            assert!(!verify_ml_dsa_signature(alg, key.public_key_bytes(), b"forged message", &signature, b""));

            // Wrong key (same parameter set, same length) fails.
            assert!(!verify_ml_dsa_signature(alg, other.public_key_bytes(), message, &signature, b""));

            // The other parameter set's key/signature shape is refused, never coerced.
            let other_alg = match alg {
                SignatureAlg::MlDsa44 => SignatureAlg::MlDsa65,
                _ => SignatureAlg::MlDsa44,
            };
            assert!(!verify_ml_dsa_signature(other_alg, key.public_key_bytes(), message, &signature, b""));
            assert!(!verify_ml_dsa_signature(SignatureAlg::Ed25519, key.public_key_bytes(), message, &signature, b""));
        }
    }

    /// Known-answer test: NIST ACVP ML-DSA-sigVer-FIPS204, testGroup 1 (ML-DSA-44,
    /// external/pure), tcId 1 — a signature produced independently of this crate must
    /// verify under our dispatch, pinning the standard pkEncode/sigEncode formats.
    /// Fixture: crates/dirgha-core/tests/data/ml-dsa-44-acvp-sigver-tc1.json
    #[test]
    fn acvp_sigver_tc1_ml_dsa_44_verifies() {
        let raw = include_str!("../tests/data/ml-dsa-44-acvp-sigver-tc1.json");
        let vector: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert_eq!(vector["parameterSet"], "ML-DSA-44");
        let pk = hex_bytes(vector["pk"].as_str().unwrap());
        let message = hex_bytes(vector["message"].as_str().unwrap());
        let context = hex_bytes(vector["context"].as_str().unwrap());
        let signature = hex_bytes(vector["signature"].as_str().unwrap());
        assert!(verify_ml_dsa_signature(SignatureAlg::MlDsa44, &pk, &message, &signature, &context));

        let mut bad_context = context.clone();
        bad_context[0] ^= 0x01;
        assert!(!verify_ml_dsa_signature(SignatureAlg::MlDsa44, &pk, &message, &signature, &bad_context));
        let mut bad_signature = signature.clone();
        bad_signature[10] ^= 0x01;
        assert!(!verify_ml_dsa_signature(SignatureAlg::MlDsa44, &pk, &message, &bad_signature, &context));
    }
}
