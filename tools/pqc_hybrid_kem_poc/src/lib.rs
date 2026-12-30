//! Proof of concept: an ephemeral X25519 + ML-KEM-768 hybrid key agreement in the
//! shape of the Noise `XXhfs` handshake (see `docs/PQC-HYBRID-KEM-PLAN.md` and
//! `docs/PQC-KEM-ASSESSMENT.md`).
//!
//! This crate is a measurement and interoperability prototype. It does **not** replace
//! `dirgha-channel`'s Noise implementation, does not ship in any binary, and its
//! combiner is HKDF-SHA-256 applied to the two shared secrets — the real integration
//! must mix both secrets into the Noise chaining key with the suite's own `mix_key`
//! (BLAKE2s for `Noise_XX_25519_ChaChaPoly_BLAKE2s`). Every size asserted here is the
//! FIPS 203 ML-KEM-768 size the wire plan in `docs/PQC-HYBRID-KEM-PLAN.md` is built on.
//!
//! Message shape (initiator = host, responder = orchestrator):
//!
//! ```text
//! msg1  initiator -> responder:  x25519 ephemeral public key (32 B)
//!                               ML-KEM-768 encapsulation key (1184 B)      = 1216 B
//! msg2  responder -> initiator:  x25519 ephemeral public key (32 B)
//!                               ML-KEM-768 ciphertext (1088 B)             = 1120 B
//! ```
//!
//! Both sides then derive one shared secret from **both** raw secrets. Breaking that
//! secret requires breaking X25519 *and* ML-KEM-768.

use hmac::{Hmac, Mac};
use ml_kem::{
    kem::{Decapsulate, Encapsulate},
    Ciphertext, Encoded, EncodedSizeUser, KemCore, MlKem768,
};
use rand_core::CryptoRngCore;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};

/// ML-KEM-768 encapsulation key length (FIPS 203).
pub const MLKEM768_EK_LEN: usize = 1184;
/// ML-KEM-768 decapsulation key length (FIPS 203).
pub const MLKEM768_DK_LEN: usize = 2400;
/// ML-KEM-768 ciphertext length (FIPS 203).
pub const MLKEM768_CT_LEN: usize = 1088;
/// ML-KEM-768 shared secret length (FIPS 203).
pub const MLKEM768_SS_LEN: usize = 32;
/// X25519 public key / shared secret length.
pub const X25519_LEN: usize = 32;
/// Handshake message 1: X25519 public key + ML-KEM-768 encapsulation key.
pub const MSG1_LEN: usize = X25519_LEN + MLKEM768_EK_LEN;
/// Handshake message 2: X25519 public key + ML-KEM-768 ciphertext.
pub const MSG2_LEN: usize = X25519_LEN + MLKEM768_CT_LEN;

/// Domain separation label for the hybrid combiner.
pub const HYBRID_LABEL: &[u8] = b"dirgha.hybrid-kem/x25519+ml-kem-768/v1";
const HKDF_SALT: &[u8] = b"dirgha.hybrid-kem/combiner/v1";

#[derive(Debug, PartialEq, Eq)]
pub enum HybridError {
    /// A handshake message did not have the exact length the plan fixes.
    WrongLength { got: usize, expected: usize },
    /// ML-KEM decapsulation failed (only possible on malformed input).
    DecapsulationFailed,
    /// ML-KEM encapsulation or its RNG failed on the responder side.
    EncapsulationFailed,
}

/// HKDF-SHA-256 (`extract` + `expand`) with a fixed salt: the combiner that turns the
/// two raw secrets into one 32-byte key. Either secret being wrong changes the output.
pub fn combine(x25519_ss: &[u8; X25519_LEN], mlkem_ss: &[u8; MLKEM768_SS_LEN]) -> [u8; 32] {
    let mut extract = Hmac::<Sha256>::new_from_slice(HKDF_SALT).expect("HMAC accepts any key length");
    extract.update(x25519_ss);
    extract.update(mlkem_ss);
    let prk = extract.finalize().into_bytes();
    let mut expand = Hmac::<Sha256>::new_from_slice(&prk).expect("HMAC accepts any key length");
    expand.update(HYBRID_LABEL);
    expand.update(&[0x01]);
    expand.finalize().into_bytes().into()
}

/// Initiator (host) state for one handshake attempt. Ephemeral only; drop it after `finish`.
pub struct Initiator {
    x_sk: StaticSecret,
    ml_dk: <MlKem768 as KemCore>::DecapsulationKey,
}

/// Serialised first handshake message (`MSG1_LEN` bytes).
pub type Msg1 = [u8; MSG1_LEN];
/// Serialised second handshake message (`MSG2_LEN` bytes).
pub type Msg2 = [u8; MSG2_LEN];

impl Initiator {
    /// Generate a fresh X25519 ephemeral key and a fresh ML-KEM-768 keypair.
    pub fn new(rng: &mut impl CryptoRngCore) -> Self {
        let x_sk = StaticSecret::random_from_rng(&mut *rng);
        let (ml_dk, _ml_ek) = MlKem768::generate(rng);
        Self { x_sk, ml_dk }
    }

    /// Build message 1: `x25519_pk (32) || mlkem_ek (1184)`.
    pub fn message1(&self) -> Msg1 {
        let mut out = [0u8; MSG1_LEN];
        out[..X25519_LEN].copy_from_slice(PublicKey::from(&self.x_sk).as_bytes());
        let ek = self.ml_dk.encapsulation_key().as_bytes();
        out[X25519_LEN..].copy_from_slice(&ek);
        out
    }

    /// Consume message 2 and derive the hybrid shared secret. Both secrets must be right.
    pub fn finish(self, msg2: &Msg2) -> Result<[u8; 32], HybridError> {
        let peer_x = PublicKey::from(<[u8; X25519_LEN]>::try_from(&msg2[..X25519_LEN]).expect("32-byte slice"));
        let x_ss = self.x_sk.diffie_hellman(&peer_x);
        let ct_bytes = &msg2[X25519_LEN..];
        let ct: Ciphertext<MlKem768> = ct_bytes
            .try_into()
            .map_err(|_| HybridError::WrongLength { got: ct_bytes.len(), expected: MLKEM768_CT_LEN })?;
        let ml_ss = self.ml_dk.decapsulate(&ct).map_err(|_| HybridError::DecapsulationFailed)?;
        let mut ml_arr = [0u8; MLKEM768_SS_LEN];
        ml_arr.copy_from_slice(ml_ss.as_ref());
        Ok(combine(x_ss.as_bytes(), &ml_arr))
    }
}

/// Process message 1 and produce message 2 plus the responder's copy of the shared secret.
pub fn respond(msg1: &Msg1, rng: &mut impl CryptoRngCore) -> Result<(Msg2, [u8; 32]), HybridError> {
    let peer_x = PublicKey::from(<[u8; X25519_LEN]>::try_from(&msg1[..X25519_LEN]).expect("32-byte slice"));
    let ek_bytes = &msg1[X25519_LEN..];
    let ek_encoded: Encoded<<MlKem768 as KemCore>::EncapsulationKey> = ek_bytes
        .try_into()
        .map_err(|_| HybridError::WrongLength { got: ek_bytes.len(), expected: MLKEM768_EK_LEN })?;
    let ek = <<MlKem768 as KemCore>::EncapsulationKey as EncodedSizeUser>::from_bytes(&ek_encoded);

    let x_sk = StaticSecret::random_from_rng(&mut *rng);
    let x_ss = x_sk.diffie_hellman(&peer_x);
    let (ct, ml_ss) = ek.encapsulate(rng).map_err(|_| HybridError::EncapsulationFailed)?;

    let mut msg2 = [0u8; MSG2_LEN];
    msg2[..X25519_LEN].copy_from_slice(PublicKey::from(&x_sk).as_bytes());
    msg2[X25519_LEN..].copy_from_slice(ct.as_ref());
    let mut ml_arr = [0u8; MLKEM768_SS_LEN];
    ml_arr.copy_from_slice(ml_ss.as_ref());
    Ok((msg2, combine(x_ss.as_bytes(), &ml_arr)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_core::OsRng;

    #[test]
    fn sizes_match_the_plan_and_fips_203() {
        assert_eq!(MLKEM768_EK_LEN, 1184);
        assert_eq!(MLKEM768_DK_LEN, 2400);
        assert_eq!(MLKEM768_CT_LEN, 1088);
        assert_eq!(MLKEM768_SS_LEN, 32);
        assert_eq!(MSG1_LEN, 1216);
        assert_eq!(MSG2_LEN, 1120);
    }

    #[test]
    fn both_sides_derive_the_same_hybrid_secret() {
        let mut rng = OsRng;
        let initiator = Initiator::new(&mut rng);
        let msg1 = initiator.message1();
        assert_eq!(msg1.len(), MSG1_LEN);
        let (msg2, responder_secret) = respond(&msg1, &mut rng).unwrap();
        assert_eq!(msg2.len(), MSG2_LEN);
        let initiator_secret = initiator.finish(&msg2).unwrap();
        assert_eq!(initiator_secret, responder_secret);
        assert_ne!(initiator_secret, [0u8; 32]);
    }

    #[test]
    fn tampering_the_mlkem_ciphertext_changes_the_secret() {
        let mut rng = OsRng;
        let initiator = Initiator::new(&mut rng);
        let msg1 = initiator.message1();
        let (mut msg2, responder_secret) = respond(&msg1, &mut rng).unwrap();

        // Flip one ciphertext byte: ML-KEM decapsulation either returns its implicit-
        // rejection secret (FIPS 203) or fails — either way not the honest secret.
        msg2[X25519_LEN + 10] ^= 0x01;
        let tampered = match initiator.finish(&msg2) {
            Ok(secret) => secret,
            Err(HybridError::DecapsulationFailed) => [0xffu8; 32],
            Err(other) => panic!("unexpected error: {other:?}"),
        };
        assert_ne!(tampered, responder_secret);
    }

    #[test]
    fn wrong_x25519_or_mlkem_input_yields_a_different_secret() {
        let mut rng = OsRng;
        let initiator = Initiator::new(&mut rng);
        let msg1 = initiator.message1();
        let (_msg2, honest_secret) = respond(&msg1, &mut rng).unwrap();

        // Another responder transcript (fresh X25519 key and ciphertext) cannot produce the
        // honest secret under the first initiator's decapsulation key.
        let other = Initiator::new(&mut rng);
        let other_msg1 = other.message1();
        let (other_msg2, _) = respond(&other_msg1, &mut rng).unwrap();
        let cross = match initiator.finish(&other_msg2) {
            Ok(secret) => secret,
            Err(HybridError::DecapsulationFailed) => [0xeeu8; 32],
            Err(other) => panic!("unexpected error: {other:?}"),
        };
        assert_ne!(cross, honest_secret);
    }

    #[test]
    fn combiner_depends_on_both_inputs() {
        let x = [1u8; 32];
        let k = [2u8; 32];
        let base = combine(&x, &k);
        assert_ne!(base, combine(&[3u8; 32], &k), "X25519 secret must change the output");
        assert_ne!(base, combine(&x, &[4u8; 32]), "ML-KEM secret must change the output");
        assert_eq!(base, combine(&x, &k), "combiner is deterministic");
    }
}
