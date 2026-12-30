#[cfg(not(feature = "std"))]
use alloc::boxed::Box;

// DH
#[cfg(feature = "use-curve25519")]
use curve25519_dalek::montgomery::MontgomeryPoint;

// Hashes
#[cfg(feature = "use-blake2")]
use blake2::{Blake2b, Blake2b512, Blake2s, Blake2s256, Digest as BlakeDigest};
#[cfg(feature = "use-sha2")]
#[allow(unused)]
// `blake2` and `sha2` both try to export `digest::Digest`.
// We will import those with different aliases to prevent name clashes.
use sha2::{Digest as ShaDigest, Sha256, Sha512};

// Ciphers
#[cfg(feature = "use-chacha20poly1305")]
use chacha20poly1305::ChaCha20Poly1305;
#[cfg(feature = "use-xchacha20poly1305")]
use chacha20poly1305::XChaCha20Poly1305;

#[cfg(all(
    not(feature = "use-aes-gcm"),
    any(feature = "use-chacha20poly1305", feature = "use-xchacha20poly1305")
))]
use chacha20poly1305::{KeyInit as _, aead::AeadInOut as _};

#[cfg(feature = "use-aes-gcm")]
use aes_gcm::{Aes256Gcm, KeyInit as _, aead::AeadInOut as _};

// PQ
#[cfg(any(feature = "use-pqcrypto-kyber1024", feature = "use-ml-kem768"))]
use crate::params::KemChoice;
#[cfg(any(feature = "use-pqcrypto-kyber1024", feature = "use-ml-kem768"))]
use crate::types::Kem;
#[cfg(feature = "p256")]
use p256::{self, Sec1Point, elliptic_curve::sec1::ToSec1Point};
#[cfg(feature = "use-pqcrypto-kyber1024")]
use pqcrypto_kyber::kyber1024;
#[cfg(feature = "use-pqcrypto-kyber1024")]
use pqcrypto_traits::kem::{Ciphertext, PublicKey, SecretKey, SharedSecret};
#[cfg(feature = "use-ml-kem768")]
use ml_kem::{
    Ciphertext as MlKemCiphertext, Encoded as MlKemEncoded, EncodedSizeUser as MlKemEncodedSizeUser,
    SharedKey as MlKemSharedKey,
    KemCore as MlKemCore, MlKem768 as MlKem768Kem,
    kem::{Decapsulate as MlKemDecapsulate, Encapsulate as MlKemEncapsulate},
};

use super::CryptoResolver;
#[cfg(any(
    feature = "use-aes-gcm",
    feature = "use-chacha20poly1305",
    feature = "use-xchacha20poly1305"
))]
use crate::constants::TAGLEN;
use crate::{
    Error,
    constants::CIPHERKEYLEN,
    params::{CipherChoice, DHChoice, HashChoice},
    types::{Cipher, Dh, Hash, Random},
};

// NB: Intentionally private so RNG details aren't leaked into
// the public API.
#[cfg(feature = "use-getrandom")]
struct OsRng;

#[cfg(feature = "use-getrandom")]
impl Random for OsRng {
    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Error> {
        getrandom::fill(dest).map_err(|_| Error::Rng)
    }
}

/// The default resolver provided by snow. This resolver is designed to
/// support as many of the Noise spec primitives as possible with
/// pure-Rust (or nearly pure-Rust) implementations.
#[allow(clippy::module_name_repetitions)]
#[derive(Default)]
pub struct DefaultResolver;

impl CryptoResolver for DefaultResolver {
    fn resolve_rng(&self) -> Option<Box<dyn Random>> {
        #[cfg(feature = "use-getrandom")]
        {
            Some(Box::new(OsRng))
        }
        #[cfg(not(feature = "use-getrandom"))]
        {
            None
        }
    }

    fn resolve_dh(&self, choice: &DHChoice) -> Option<Box<dyn Dh>> {
        match *choice {
            #[cfg(feature = "use-curve25519")]
            DHChoice::Curve25519 => Some(Box::<Dh25519>::default()),
            DHChoice::Curve448 => None,
            #[cfg(feature = "p256")]
            DHChoice::P256 => Some(Box::<P256>::default()),
        }
    }

    #[allow(unreachable_patterns)]
    fn resolve_hash(&self, choice: &HashChoice) -> Option<Box<dyn Hash>> {
        match *choice {
            #[cfg(feature = "use-sha2")]
            HashChoice::SHA256 => Some(Box::<HashSHA256>::default()),
            #[cfg(feature = "use-sha2")]
            HashChoice::SHA512 => Some(Box::<HashSHA512>::default()),
            #[cfg(feature = "use-blake2")]
            HashChoice::Blake2s => Some(Box::<HashBLAKE2s>::default()),
            #[cfg(feature = "use-blake2")]
            HashChoice::Blake2b => Some(Box::<HashBLAKE2b>::default()),
            #[cfg(feature = "use-blake3")]
            HashChoice::Blake3 => Some(Box::<HashBlake3>::default()),
            _ => None,
        }
    }

    #[allow(unreachable_patterns)]
    fn resolve_cipher(&self, choice: &CipherChoice) -> Option<Box<dyn Cipher>> {
        match *choice {
            #[cfg(feature = "use-chacha20poly1305")]
            CipherChoice::ChaChaPoly => Some(Box::<CipherChaChaPoly>::default()),
            #[cfg(feature = "use-xchacha20poly1305")]
            CipherChoice::XChaChaPoly => Some(Box::new(CipherXChaChaPoly::default())),
            #[cfg(feature = "use-aes-gcm")]
            CipherChoice::AESGCM => Some(Box::<CipherAesGcm>::default()),
            _ => None,
        }
    }

    #[cfg(any(feature = "use-pqcrypto-kyber1024", feature = "use-ml-kem768"))]
    fn resolve_kem(&self, choice: &KemChoice) -> Option<Box<dyn Kem>> {
        match *choice {
            #[cfg(feature = "use-ml-kem768")]
            KemChoice::MlKem768 => Some(Box::new(MlKem768::default())),
            #[cfg(feature = "use-pqcrypto-kyber1024")]
            KemChoice::Kyber1024 => Some(Box::new(Kyber1024::default())),
            #[allow(unreachable_patterns)]
            _ => None,
        }
    }
}

/// Wraps x25519-dalek.
#[cfg(feature = "use-curve25519")]
#[derive(Default)]
struct Dh25519 {
    privkey: [u8; 32],
    pubkey: [u8; 32],
}

/// Wraps p256
#[cfg(feature = "p256")]
#[derive(Default)]
struct P256 {
    privkey: [u8; 32],
    pubkey: Sec1Point,
}

/// Wraps `aes-gcm`'s AES256-GCM implementation.
#[cfg(feature = "use-aes-gcm")]
#[derive(Default)]
struct CipherAesGcm {
    key: [u8; CIPHERKEYLEN],
}

/// Wraps `chacha20_poly1305_aead`'s `ChaCha20Poly1305` implementation.
#[cfg(feature = "use-chacha20poly1305")]
#[derive(Default)]
struct CipherChaChaPoly {
    key: [u8; CIPHERKEYLEN],
}

/// Wraps `chachapoly1305`'s XChaCha20Poly1305 implementation.
#[cfg(feature = "use-xchacha20poly1305")]
#[derive(Default)]
struct CipherXChaChaPoly {
    key: [u8; CIPHERKEYLEN],
}

/// Wraps `RustCrypto`'s SHA-256 implementation.
#[cfg(feature = "use-sha2")]
#[derive(Default)]
struct HashSHA256 {
    hasher: Sha256,
}

/// Wraps `RustCrypto`'s SHA-512 implementation.
#[cfg(feature = "use-sha2")]
#[derive(Default)]
struct HashSHA512 {
    hasher: Sha512,
}

/// Wraps `blake2-rfc`'s implementation.
#[cfg(feature = "use-blake2")]
#[derive(Default)]
struct HashBLAKE2b {
    hasher: Blake2b512,
}

/// Wraps `blake2-rfc`'s implementation.
#[cfg(feature = "use-blake2")]
#[derive(Default)]
struct HashBLAKE2s {
    hasher: Blake2s256,
}

/// Wraps `blake3`'s implementation
#[cfg(feature = "use-blake3")]
#[derive(Default)]
struct HashBlake3 {
    hasher: blake3::Hasher,
}

/// Wraps `kyber1024`'s implementation
#[cfg(feature = "use-pqcrypto-kyber1024")]
struct Kyber1024 {
    privkey: kyber1024::SecretKey,
    pubkey: kyber1024::PublicKey,
}

#[cfg(feature = "use-curve25519")]
impl Dh25519 {
    fn derive_pubkey(&mut self) {
        let point = MontgomeryPoint::mul_base_clamped(self.privkey);
        self.pubkey = point.to_bytes();
    }
}

#[cfg(feature = "use-curve25519")]
impl Dh for Dh25519 {
    fn name(&self) -> &'static str {
        "25519"
    }

    fn pub_len(&self) -> usize {
        32
    }

    fn priv_len(&self) -> usize {
        32
    }

    fn set(&mut self, privkey: &[u8]) {
        let mut bytes = [0_u8; CIPHERKEYLEN];
        copy_slices!(privkey, bytes);
        self.privkey = bytes;
        self.derive_pubkey();
    }

    fn generate(&mut self, rng: &mut dyn Random) -> Result<(), Error> {
        let mut bytes = [0_u8; CIPHERKEYLEN];
        rng.try_fill_bytes(&mut bytes)?;
        self.privkey = bytes;
        self.derive_pubkey();
        Ok(())
    }

    fn pubkey(&self) -> &[u8] {
        &self.pubkey
    }

    fn privkey(&self) -> &[u8] {
        &self.privkey
    }

    fn dh(&self, pubkey: &[u8], out: &mut [u8]) -> Result<(), Error> {
        let mut pubkey_owned = [0_u8; CIPHERKEYLEN];
        assert!(pubkey.len() >= 32, "invalid public key length passed into dh function");
        copy_slices!(&pubkey[..32], pubkey_owned);
        let result = MontgomeryPoint(pubkey_owned).mul_clamped(self.privkey).to_bytes();
        copy_slices!(result, out);
        Ok(())
    }
}

#[cfg(feature = "p256")]
impl P256 {
    fn derive_pubkey(&mut self) {
        let secret_key = p256::SecretKey::from_bytes(&self.privkey.into()).unwrap();
        let public_key = secret_key.public_key();
        let encoded_pub = public_key.to_sec1_point(false);
        self.pubkey = encoded_pub;
    }
}

#[cfg(feature = "p256")]
impl Dh for P256 {
    fn name(&self) -> &'static str {
        "P256"
    }

    fn pub_len(&self) -> usize {
        65 // Uncompressed SEC-1 encoding
    }

    fn priv_len(&self) -> usize {
        32 // Scalar
    }

    fn dh_len(&self) -> usize {
        32
    }

    fn set(&mut self, privkey: &[u8]) {
        let mut bytes = [0_u8; 32];
        copy_slices!(privkey, bytes);
        self.privkey = bytes;
        self.derive_pubkey();
    }

    fn generate(&mut self, rng: &mut dyn Random) -> Result<(), Error> {
        let mut bytes = [0_u8; 32];
        rng.try_fill_bytes(&mut bytes)?;
        self.privkey = bytes;
        self.derive_pubkey();
        Ok(())
    }

    fn pubkey(&self) -> &[u8] {
        self.pubkey.as_bytes()
    }

    fn privkey(&self) -> &[u8] {
        &self.privkey
    }

    fn dh(&self, pubkey: &[u8], out: &mut [u8]) -> Result<(), Error> {
        let secret_key = p256::SecretKey::from_bytes(&self.privkey.into()).or(Err(Error::Dh))?;
        let secret_key_scalar = secret_key.to_nonzero_scalar();
        let public_key: p256::elliptic_curve::PublicKey<p256::NistP256> =
            p256::PublicKey::from_sec1_bytes(pubkey).or(Err(Error::Dh))?;
        let dh_output = p256::ecdh::diffie_hellman(secret_key_scalar, public_key.as_affine());
        copy_slices!(dh_output.raw_secret_bytes(), out);
        Ok(())
    }
}

#[cfg(feature = "use-aes-gcm")]
impl Cipher for CipherAesGcm {
    fn name(&self) -> &'static str {
        "AESGCM"
    }

    fn set(&mut self, key: &[u8; CIPHERKEYLEN]) {
        copy_slices!(key, &mut self.key);
    }

    fn encrypt(&self, nonce: u64, authtext: &[u8], plaintext: &[u8], out: &mut [u8]) -> usize {
        let aead = Aes256Gcm::new(&self.key.into());

        let mut nonce_bytes = [0_u8; 12];
        copy_slices!(nonce.to_be_bytes(), &mut nonce_bytes[4..]);

        copy_slices!(plaintext, out);

        let tag = aead
            .encrypt_inout_detached(
                &nonce_bytes.into(),
                authtext,
                (&mut out[0..plaintext.len()]).into(),
            )
            .expect("Encryption failed!");

        copy_slices!(tag, &mut out[plaintext.len()..]);

        plaintext.len() + TAGLEN
    }

    fn decrypt(
        &self,
        nonce: u64,
        authtext: &[u8],
        ciphertext: &[u8],
        out: &mut [u8],
    ) -> Result<usize, Error> {
        let aead = aes_gcm::Aes256Gcm::new(&self.key.into());

        let mut nonce_bytes = [0_u8; 12];
        copy_slices!(nonce.to_be_bytes(), &mut nonce_bytes[4..]);

        let (message, tag) = ciphertext.split_last_chunk::<TAGLEN>().ok_or(Error::Decrypt)?;
        let message_len = message.len();

        copy_slices!(message, out);

        aead.decrypt_inout_detached(
            &nonce_bytes.into(),
            authtext,
            (&mut out[..message_len]).into(),
            tag.into(),
        )
        .map(|()| message_len)
        .map_err(|_| Error::Decrypt)
    }
}

#[cfg(feature = "use-chacha20poly1305")]
impl Cipher for CipherChaChaPoly {
    fn name(&self) -> &'static str {
        "ChaChaPoly"
    }

    fn set(&mut self, key: &[u8; CIPHERKEYLEN]) {
        copy_slices!(key, &mut self.key);
    }

    fn encrypt(&self, nonce: u64, authtext: &[u8], plaintext: &[u8], out: &mut [u8]) -> usize {
        let mut nonce_bytes = [0_u8; 12];
        copy_slices!(nonce.to_le_bytes(), &mut nonce_bytes[4..]);

        copy_slices!(plaintext, out);

        let tag = ChaCha20Poly1305::new(&self.key.into())
            .encrypt_inout_detached(
                &nonce_bytes.into(),
                authtext,
                (&mut out[0..plaintext.len()]).into(),
            )
            .unwrap();

        copy_slices!(tag, &mut out[plaintext.len()..]);

        plaintext.len() + tag.len()
    }

    fn decrypt(
        &self,
        nonce: u64,
        authtext: &[u8],
        ciphertext: &[u8],
        out: &mut [u8],
    ) -> Result<usize, Error> {
        let mut nonce_bytes = [0_u8; 12];
        copy_slices!(nonce.to_le_bytes(), &mut nonce_bytes[4..]);

        let (message, tag) = ciphertext.split_last_chunk::<TAGLEN>().ok_or(Error::Decrypt)?;
        let message_len = message.len();

        copy_slices!(message, out);

        ChaCha20Poly1305::new(&self.key.into())
            .decrypt_inout_detached(
                &nonce_bytes.into(),
                authtext,
                (&mut out[..message_len]).into(),
                tag.into(),
            )
            .map_err(|_| Error::Decrypt)?;

        Ok(message_len)
    }
}

#[cfg(feature = "use-xchacha20poly1305")]
impl Cipher for CipherXChaChaPoly {
    fn name(&self) -> &'static str {
        "XChaChaPoly"
    }

    fn set(&mut self, key: &[u8; CIPHERKEYLEN]) {
        copy_slices!(key, &mut self.key);
    }

    fn encrypt(&self, nonce: u64, authtext: &[u8], plaintext: &[u8], out: &mut [u8]) -> usize {
        let mut nonce_bytes = [0_u8; 24];
        copy_slices!(&nonce.to_le_bytes(), &mut nonce_bytes[16..]);

        copy_slices!(plaintext, out);

        let tag = XChaCha20Poly1305::new(&self.key.into())
            .encrypt_inout_detached(
                &nonce_bytes.into(),
                authtext,
                (&mut out[0..plaintext.len()]).into(),
            )
            .unwrap();

        copy_slices!(tag, &mut out[plaintext.len()..]);

        plaintext.len() + tag.len()
    }

    fn decrypt(
        &self,
        nonce: u64,
        authtext: &[u8],
        ciphertext: &[u8],
        out: &mut [u8],
    ) -> Result<usize, Error> {
        let mut nonce_bytes = [0_u8; 24];
        copy_slices!(&nonce.to_le_bytes(), &mut nonce_bytes[16..]);

        let (message, tag) = ciphertext.split_last_chunk::<TAGLEN>().ok_or(Error::Decrypt)?;
        let message_len = message.len();

        copy_slices!(message, out);

        XChaCha20Poly1305::new(&self.key.into())
            .decrypt_inout_detached(
                &nonce_bytes.into(),
                authtext,
                (&mut out[..message_len]).into(),
                tag.into(),
            )
            .map_err(|_| Error::Decrypt)?;

        Ok(message_len)
    }
}

#[cfg(feature = "use-sha2")]
impl Hash for HashSHA256 {
    fn block_len(&self) -> usize {
        64
    }

    fn hash_len(&self) -> usize {
        32
    }

    fn name(&self) -> &'static str {
        "SHA256"
    }

    fn reset(&mut self) {
        self.hasher = Sha256::default();
    }

    fn input(&mut self, data: &[u8]) {
        self.hasher.update(data);
    }

    fn result(&mut self, out: &mut [u8]) {
        let hash = self.hasher.finalize_reset();
        copy_slices!(hash.as_slice(), out);
    }
}

#[cfg(feature = "use-sha2")]
impl Hash for HashSHA512 {
    fn name(&self) -> &'static str {
        "SHA512"
    }

    fn block_len(&self) -> usize {
        128
    }

    fn hash_len(&self) -> usize {
        64
    }

    fn reset(&mut self) {
        self.hasher = Sha512::default();
    }

    fn input(&mut self, data: &[u8]) {
        self.hasher.update(data);
    }

    fn result(&mut self, out: &mut [u8]) {
        let hash = self.hasher.finalize_reset();
        copy_slices!(hash.as_slice(), out);
    }
}

#[cfg(feature = "use-blake2")]
impl Hash for HashBLAKE2b {
    fn name(&self) -> &'static str {
        "BLAKE2b"
    }

    fn block_len(&self) -> usize {
        128
    }

    fn hash_len(&self) -> usize {
        64
    }

    fn reset(&mut self) {
        self.hasher = Blake2b::default();
    }

    fn input(&mut self, data: &[u8]) {
        self.hasher.update(data);
    }

    fn result(&mut self, out: &mut [u8]) {
        let hash = self.hasher.finalize_reset();
        out[..64].copy_from_slice(&hash);
    }
}

#[cfg(feature = "use-blake2")]
impl Hash for HashBLAKE2s {
    fn name(&self) -> &'static str {
        "BLAKE2s"
    }

    fn block_len(&self) -> usize {
        64
    }

    fn hash_len(&self) -> usize {
        32
    }

    fn reset(&mut self) {
        self.hasher = Blake2s::default();
    }

    fn input(&mut self, data: &[u8]) {
        self.hasher.update(data);
    }

    fn result(&mut self, out: &mut [u8]) {
        let hash = self.hasher.finalize_reset();
        out[..32].copy_from_slice(&hash);
    }
}

#[cfg(feature = "use-blake3")]
impl Hash for HashBlake3 {
    fn name(&self) -> &'static str {
        "BLAKE3"
    }

    fn block_len(&self) -> usize {
        blake3::BLOCK_LEN
    }

    fn hash_len(&self) -> usize {
        blake3::OUT_LEN
    }

    fn reset(&mut self) {
        self.hasher = blake3::Hasher::new();
    }

    fn input(&mut self, data: &[u8]) {
        self.hasher.update(data);
    }

    fn result(&mut self, out: &mut [u8]) {
        let hash = self.hasher.finalize();
        out[..blake3::OUT_LEN].copy_from_slice(hash.as_bytes());
    }
}

#[cfg(feature = "use-pqcrypto-kyber1024")]
impl Default for Kyber1024 {
    fn default() -> Self {
        Kyber1024 {
            pubkey: kyber1024::PublicKey::from_bytes(&[0; kyber1024::public_key_bytes()]).unwrap(),
            privkey: kyber1024::SecretKey::from_bytes(&[0; kyber1024::secret_key_bytes()]).unwrap(),
        }
    }
}

#[cfg(feature = "use-pqcrypto-kyber1024")]
impl Kem for Kyber1024 {
    fn name(&self) -> &'static str {
        "Kyber1024"
    }

    fn pub_len(&self) -> usize {
        kyber1024::public_key_bytes()
    }

    fn ciphertext_len(&self) -> usize {
        kyber1024::ciphertext_bytes()
    }

    fn shared_secret_len(&self) -> usize {
        kyber1024::shared_secret_bytes()
    }

    fn generate(&mut self, _rng: &mut dyn Random) {
        // PQClean uses their own random generator
        let (pk, sk) = kyber1024::keypair();
        self.pubkey = pk;
        self.privkey = sk;
    }

    fn pubkey(&self) -> &[u8] {
        self.pubkey.as_bytes()
    }

    fn encapsulate(
        &self,
        _rng: &mut dyn Random,
        pubkey: &[u8],
        shared_secret_out: &mut [u8],
        ciphertext_out: &mut [u8],
    ) -> Result<(usize, usize), Error> {
        let public_key = kyber1024::PublicKey::from_bytes(pubkey).map_err(|_| Error::Kem)?;
        let (shared_secret, ciphertext) = kyber1024::encapsulate(&public_key);
        shared_secret_out.copy_from_slice(shared_secret.as_bytes());
        ciphertext_out.copy_from_slice(ciphertext.as_bytes());
        Ok((shared_secret.as_bytes().len(), ciphertext.as_bytes().len()))
    }

    fn decapsulate(&self, ciphertext: &[u8], shared_secret_out: &mut [u8]) -> Result<usize, Error> {
        let kyber_ciphertext =
            kyber1024::Ciphertext::from_bytes(ciphertext).map_err(|_| Error::Kem)?;
        let shared_secret = kyber1024::decapsulate(&kyber_ciphertext, &self.privkey);
        shared_secret_out.copy_from_slice(shared_secret.as_bytes());
        Ok(shared_secret.as_bytes().len())
    }
}

/// Wraps RustCrypto `ml-kem`'s ML-KEM-768 (FIPS 203) implementation.
///
/// Fork addition: randomness for keygen and encapsulation is drawn through snow's own
/// [`Random`] seam (the caller's resolver), never a global OS RNG.
#[cfg(feature = "use-ml-kem768")]
struct MlKem768 {
    dk: Option<<MlKem768Kem as MlKemCore>::DecapsulationKey>,
    pubkey: [u8; 1184],
}

#[cfg(feature = "use-ml-kem768")]
struct SnowMlKemRng<'a>(&'a mut dyn Random);

#[cfg(feature = "use-ml-kem768")]
impl rand_core::RngCore for SnowMlKemRng<'_> {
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
        self.try_fill_bytes(dest).expect("snow ml-kem: rng failed");
    }

    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
        self.0
            .try_fill_bytes(dest)
            .map_err(|_| rand_core::Error::from(core::num::NonZeroU32::new(1).expect("non-zero")))
    }
}

#[cfg(feature = "use-ml-kem768")]
impl rand_core::CryptoRng for SnowMlKemRng<'_> {}

#[cfg(feature = "use-ml-kem768")]
impl Default for MlKem768 {
    fn default() -> Self {
        Self { dk: None, pubkey: [0u8; 1184] }
    }
}

#[cfg(feature = "use-ml-kem768")]
impl Kem for MlKem768 {
    fn name(&self) -> &'static str {
        "MlKem768"
    }

    fn pub_len(&self) -> usize {
        1184
    }

    fn ciphertext_len(&self) -> usize {
        1088
    }

    fn shared_secret_len(&self) -> usize {
        32
    }

    fn generate(&mut self, rng: &mut dyn Random) {
        let mut adapter = SnowMlKemRng(rng);
        let (dk, ek) = MlKem768Kem::generate(&mut adapter);
        self.pubkey.copy_from_slice(ek.as_bytes().as_slice());
        self.dk = Some(dk);
    }

    fn pubkey(&self) -> &[u8] {
        &self.pubkey
    }

    fn encapsulate(
        &self,
        rng: &mut dyn Random,
        pubkey: &[u8],
        shared_secret_out: &mut [u8],
        ciphertext_out: &mut [u8],
    ) -> Result<(usize, usize), Error> {
        let encoded: MlKemEncoded<<MlKem768Kem as MlKemCore>::EncapsulationKey> =
            pubkey.try_into().map_err(|_| Error::Kem)?;
        let ek = <<MlKem768Kem as MlKemCore>::EncapsulationKey as MlKemEncodedSizeUser>::from_bytes(
            &encoded,
        );
        let mut adapter = SnowMlKemRng(rng);
        let (ct, ss): (MlKemCiphertext<MlKem768Kem>, MlKemSharedKey<MlKem768Kem>) =
            ek.encapsulate(&mut adapter).map_err(|_| Error::Kem)?;
        let ss_bytes: &[u8] = ss.as_ref();
        let ct_bytes: &[u8] = ct.as_ref();
        shared_secret_out[..ss_bytes.len()].copy_from_slice(ss_bytes);
        ciphertext_out[..ct_bytes.len()].copy_from_slice(ct_bytes);
        Ok((ss_bytes.len(), ct_bytes.len()))
    }

    fn decapsulate(&self, ciphertext: &[u8], shared_secret_out: &mut [u8]) -> Result<usize, Error> {
        let dk = self.dk.as_ref().ok_or(Error::Kem)?;
        let ct: MlKemCiphertext<MlKem768Kem> = ciphertext.try_into().map_err(|_| Error::Kem)?;
        let ss: MlKemSharedKey<MlKem768Kem> =
            dk.decapsulate(&ct).map_err(|_| Error::Kem)?;
        let ss_bytes: &[u8] = ss.as_ref();
        shared_secret_out[..ss_bytes.len()].copy_from_slice(ss_bytes);
        Ok(ss_bytes.len())
    }
}

#[cfg(test)]
#[allow(unused)]
mod tests {
    use super::*;
    use hex::FromHex;

    #[cfg(not(feature = "std"))]
    use alloc::{vec, vec::Vec};

    #[test]
    #[cfg(feature = "use-sha2")]
    fn test_sha256() {
        let mut output = [0_u8; 32];
        let mut hasher = HashSHA256::default();
        hasher.input(b"abc");
        hasher.result(&mut output);
        assert_eq!(
            hex::encode(output),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    #[cfg(feature = "use-sha2")]
    fn test_hmac_sha256_sha512() {
        let key = Vec::<u8>::from_hex("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        let data = Vec::<u8>::from_hex(
            "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        )
        .unwrap();
        let mut output1 = [0_u8; 32];
        let mut hasher = HashSHA256::default();
        hasher.hmac(&key, &data, &mut output1);
        assert_eq!(
            hex::encode(output1),
            "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"
        );

        let mut output2 = [0_u8; 64];
        let mut hasher = HashSHA512::default();
        hasher.hmac(&key, &data, &mut output2);
        assert_eq!(
            hex::encode(output2),
            "fa73b0089d56a284efb0f0756c890be9\
                                     b1b5dbdd8ee81a3655f83e33b2279d39\
                                     bf3e848279a722c806b485a47e67c807\
                                     b946a337bee8942674278859e13292fb"
        );
    }

    #[test]
    #[cfg(feature = "use-blake2")]
    fn test_blake2b() {
        // BLAKE2b test - draft-saarinen-blake2-06
        let mut output = [0_u8; 64];
        let mut hasher = HashBLAKE2b::default();
        hasher.input(b"abc");
        hasher.result(&mut output);
        assert_eq!(
            hex::encode(output),
            "ba80a53f981c4d0d6a2797b69f12f6e9\
                                    4c212f14685ac4b74b12bb6fdbffa2d1\
                                    7d87c5392aab792dc252d5de4533cc95\
                                    18d38aa8dbf1925ab92386edd4009923"
        );
    }

    #[test]
    #[cfg(feature = "use-blake2")]
    fn test_blake2s() {
        // BLAKE2s test - draft-saarinen-blake2-06
        let mut output = [0_u8; 32];
        let mut hasher = HashBLAKE2s::default();
        hasher.input(b"abc");
        hasher.result(&mut output);
        assert_eq!(
            hex::encode(output),
            "508c5e8c327c14e2e1a72ba34eeb452f\
                    37458b209ed63a294d999b4c86675982"
        );
    }

    #[test]
    #[cfg(feature = "use-blake3")]
    fn test_blake3() {
        let mut output = [0_u8; 32];
        let mut hasher = HashBlake3::default();
        hasher.result(&mut output);
        assert_eq!(
            hex::encode(output),
            "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"
        );

        hasher.reset();
        hasher.input(b"abc");
        hasher.result(&mut output);
        assert_eq!(
            hex::encode(output),
            "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85"
        );
    }

    #[test]
    #[cfg(feature = "use-curve25519")]
    fn test_curve25519() {
        // Curve25519 test - draft-curves-10
        let mut keypair = Dh25519::default();
        let scalar =
            Vec::<u8>::from_hex("a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4")
                .unwrap();
        keypair.set(&scalar);
        let public =
            Vec::<u8>::from_hex("e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c")
                .unwrap();
        let mut output = [0_u8; 32];
        keypair.dh(&public, &mut output).unwrap();
        assert_eq!(
            hex::encode(output),
            "c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552"
        );
    }

    #[test]
    #[cfg(feature = "p256")]
    fn test_p256() {
        // Test vector from RFC 5903, section 8.1
        let mut keypair = P256::default();
        let scalar =
            Vec::<u8>::from_hex("C88F01F510D9AC3F70A292DAA2316DE544E9AAB8AFE84049C62A9C57862D1433")
                .unwrap();
        keypair.set(&scalar);
        // Public key is prefixed with 0x04, to indicate uncompressed form, as per SEC1 encoding
        let public = Vec::<u8>::from_hex(
            "04\
                D12DFB5289C8D4F81208B70270398C342296970A0BCCB74C736FC7554494BF63\
                56FBF3CA366CC23E8157854C13C58D6AAC23F046ADA30F8353E74F33039872AB",
        )
        .unwrap();
        let mut output = [0_u8; 32];
        keypair.dh(&public, &mut output).unwrap();
        assert_eq!(
            hex::encode(output),
            "D6840F6B42F6EDAFD13116E0E12565202FEF8E9ECE7DCE03812464D04B9442DE".to_lowercase()
        );
    }

    #[test]
    #[cfg(feature = "use-aes-gcm")]
    fn test_aesgcm() {
        // AES256-GCM tests - gcm-spec.pdf
        // Test Case 13
        let key = [0_u8; 32];
        let nonce = 0_u64;
        let plaintext = [0_u8; 0];
        let authtext = [0_u8; 0];
        let mut ciphertext = [0_u8; 16];
        let mut cipher1 = CipherAesGcm::default();
        cipher1.set(&key);
        cipher1.encrypt(nonce, &authtext, &plaintext, &mut ciphertext);
        assert_eq!(hex::encode(ciphertext), "530f8afbc74536b9a963b4f1c4cb738b");

        let mut resulttext = [0_u8; 1];
        let mut cipher2 = CipherAesGcm::default();
        cipher2.set(&key);
        cipher2.decrypt(nonce, &authtext, &ciphertext, &mut resulttext).unwrap();
        assert_eq!(resulttext[0], 0);
        ciphertext[0] ^= 1;
        assert!(cipher2.decrypt(nonce, &authtext, &ciphertext, &mut resulttext).is_err());

        // Test Case 14
        let plaintext2 = [0_u8; 16];
        let mut ciphertext2 = [0_u8; 32];
        let mut cipher3 = CipherAesGcm::default();
        cipher3.set(&key);
        cipher3.encrypt(nonce, &authtext, &plaintext2, &mut ciphertext2);
        assert_eq!(
            hex::encode(ciphertext2),
            "cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919"
        );

        let mut resulttext2 = [1_u8; 16];
        let mut cipher4 = CipherAesGcm::default();
        cipher4.set(&key);
        cipher4.decrypt(nonce, &authtext, &ciphertext2, &mut resulttext2).unwrap();
        assert_eq!(plaintext2, resulttext2);
        ciphertext2[0] ^= 1;
        assert!(cipher4.decrypt(nonce, &authtext, &ciphertext2, &mut resulttext2).is_err());
    }

    #[test]
    #[cfg(feature = "use-chacha20poly1305")]
    fn test_chachapoly_empty() {
        //ChaChaPoly round-trip test, empty plaintext
        let key = [0_u8; 32];
        let nonce = 0_u64;
        let plaintext = [0_u8; 0];
        let authtext = [0_u8; 0];
        let mut ciphertext = [0_u8; 16];
        let mut cipher1 = CipherChaChaPoly::default();
        cipher1.set(&key);
        cipher1.encrypt(nonce, &authtext, &plaintext, &mut ciphertext);

        let mut resulttext = [0_u8; 1];
        let mut cipher2 = CipherChaChaPoly::default();
        cipher2.set(&key);
        cipher2.decrypt(nonce, &authtext, &ciphertext, &mut resulttext).unwrap();
        assert_eq!(resulttext[0], 0);
        ciphertext[0] ^= 1;
        assert!(cipher2.decrypt(nonce, &authtext, &ciphertext, &mut resulttext).is_err());
    }

    #[test]
    #[cfg(feature = "use-chacha20poly1305")]
    fn test_chachapoly_nonempty() {
        //ChaChaPoly round-trip test, non-empty plaintext
        let key = [0_u8; 32];
        let nonce = 0_u64;
        let plaintext = [0x34_u8; 117];
        let authtext = [0_u8; 0];
        let mut ciphertext = [0_u8; 133];
        let mut cipher1 = CipherChaChaPoly::default();
        cipher1.set(&key);
        cipher1.encrypt(nonce, &authtext, &plaintext, &mut ciphertext);

        let mut resulttext = [0_u8; 117];
        let mut cipher2 = CipherChaChaPoly::default();
        cipher2.set(&key);
        cipher2.decrypt(nonce, &authtext, &ciphertext, &mut resulttext).unwrap();
        assert_eq!(hex::encode(resulttext), hex::encode(plaintext));
    }

    #[test]
    #[cfg(feature = "use-xchacha20poly1305")]
    fn test_xchachapoly_nonempty() {
        //XChaChaPoly round-trip test, non-empty plaintext
        let key = [0_u8; 32];
        let nonce = 0_u64;
        let plaintext = [0x34_u8; 117];
        let authtext = [0_u8; 0];
        let mut ciphertext = [0_u8; 133];
        let mut cipher1 = CipherXChaChaPoly::default();
        cipher1.set(&key);
        cipher1.encrypt(nonce, &authtext, &plaintext, &mut ciphertext);

        let mut resulttext = [0_u8; 117];
        let mut cipher2 = CipherXChaChaPoly::default();
        cipher2.set(&key);
        cipher2.decrypt(nonce, &authtext, &ciphertext, &mut resulttext).unwrap();
        assert_eq!(hex::encode(resulttext), hex::encode(plaintext));
    }

    #[test]
    #[cfg(feature = "use-chacha20poly1305")]
    fn test_chachapoly_known_answer() {
        //ChaChaPoly known-answer test - RFC 7539
        let key = <[u8; 32]>::from_hex(
            "1c9240a5eb55d38af333888604f6b5f0\
                  473917c1402b80099dca5cbc207075c0",
        )
        .unwrap();
        let nonce = 0x0807_0605_0403_0201_u64;
        let ciphertext = Vec::<u8>::from_hex(
            "64a0861575861af460f062c79be643bd\
                         5e805cfd345cf389f108670ac76c8cb2\
                         4c6cfc18755d43eea09ee94e382d26b0\
                         bdb7b73c321b0100d4f03b7f355894cf\
                         332f830e710b97ce98c8a84abd0b9481\
                         14ad176e008d33bd60f982b1ff37c855\
                         9797a06ef4f0ef61c186324e2b350638\
                         3606907b6a7c02b0f9f6157b53c867e4\
                         b9166c767b804d46a59b5216cde7a4e9\
                         9040c5a40433225ee282a1b0a06c523e\
                         af4534d7f83fa1155b0047718cbc546a\
                         0d072b04b3564eea1b422273f548271a\
                         0bb2316053fa76991955ebd63159434e\
                         cebb4e466dae5a1073a6727627097a10\
                         49e617d91d361094fa68f0ff77987130\
                         305beaba2eda04df997b714d6c6f2c29\
                         a6ad5cb4022b02709b",
        )
        .unwrap();
        let tag = Vec::<u8>::from_hex("eead9d67890cbb22392336fea1851f38").unwrap();
        let authtext = Vec::<u8>::from_hex("f33388860000000000004e91").unwrap();
        let mut combined_text = [0_u8; 1024];
        let mut out = [0_u8; 1024];
        copy_slices!(&ciphertext, &mut combined_text);
        copy_slices!(&tag[0..TAGLEN], &mut combined_text[ciphertext.len()..]);

        let mut cipher = CipherChaChaPoly::default();
        cipher.set(&key);
        cipher
            .decrypt(
                nonce,
                &authtext,
                &combined_text[..ciphertext.len() + TAGLEN],
                &mut out[..ciphertext.len()],
            )
            .unwrap();
        let desired_plaintext = "496e7465726e65742d44726166747320\
                                 61726520647261667420646f63756d65\
                                 6e74732076616c696420666f72206120\
                                 6d6178696d756d206f6620736978206d\
                                 6f6e74687320616e64206d6179206265\
                                 20757064617465642c207265706c6163\
                                 65642c206f72206f62736f6c65746564\
                                 206279206f7468657220646f63756d65\
                                 6e747320617420616e792074696d652e\
                                 20497420697320696e617070726f7072\
                                 6961746520746f2075736520496e7465\
                                 726e65742d4472616674732061732072\
                                 65666572656e6365206d617465726961\
                                 6c206f7220746f206369746520746865\
                                 6d206f74686572207468616e20617320\
                                 2fe2809c776f726b20696e2070726f67\
                                 726573732e2fe2809d";
        assert_eq!(hex::encode(&out[..ciphertext.len()]), desired_plaintext);
    }

    #[cfg(feature = "use-ml-kem768")]
    struct CountingRng(u64);

    #[cfg(feature = "use-ml-kem768")]
    impl Random for CountingRng {
        fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Error> {
            for byte in dest.iter_mut() {
                self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                *byte = (self.0 >> 33) as u8;
            }
            Ok(())
        }
    }

    #[cfg(feature = "use-ml-kem768")]
    struct FixedRng {
        bytes: Vec<u8>,
        pos: usize,
    }

    #[cfg(feature = "use-ml-kem768")]
    impl Random for FixedRng {
        fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Error> {
            if self.pos + dest.len() > self.bytes.len() {
                return Err(Error::Rng);
            }
            dest.copy_from_slice(&self.bytes[self.pos..self.pos + dest.len()]);
            self.pos += dest.len();
            Ok(())
        }
    }

    /// NIST ACVP ML-KEM-keyGen-FIPS203, ML-KEM-768 tcId 26: (d, z) -> (ek, dk). Pins the
    /// FIPS 203 key generation and the standard pkEncode/dkEncode formats through the fork.
    #[test]
    #[cfg(feature = "use-ml-kem768")]
    fn test_ml_kem768_fips203_keygen_kat() {
        let d = hex::decode("662F991D44C84D2580DD89393968EC2DDD33B905195C3596EC5293CD714F78CB").unwrap();
        let z = hex::decode("C843F5583D31B7593C28859DA3A127764D124352B6A7CC5B87D74FFC22894E05").unwrap();
        let expected_ek = "7CA3A46E7B9AC463825E3C21A1D15A8044536999C8150218A945C7E9E3B8FE5BA8C55946BE5B3AA071B80B362907738258436ECF311139A4906AF6A1BD304B9CC34C45191D877642DF538DC1048D0909A7A7006C48684881B255FA5C3345288E1D2B66E2432D4BEC25732222B4944B5C0270B5009476366C3390A920300104C6BB6C19BCB8893EDBE90958FB8390EB7831007936C0378B619DC057BB8D8A69C0C6340B2101EDF26EEF0987106CB5F0B68341780C6BF605A6922CF5116283E838E4121CCF01CFB6E89E9F1C72B43CC193E89CD715C06D34CD9E0135835132D064A09D016D9D18BAE629CC66CA8F7452A62DD52DE78960499A3D49F1B202A529C2C731041996AF9882679955DDA014733A05D294B26350348FD622C6174EC576630E37403D068C77542870D8777B247811D99FF9B16C34AA1506DB88CE25CDE10561ABA87C74649157173441D565E097157CBB8C87174DC8979DF99A4092D6A8A32C86FB0C53806330DDB719D590C7B62380F992027728A691597C093B423A601F077040B94626BB362FDB0319E77A2086638487273BC733AE81AA87F7961D7485181C08A8E24C1F3180BD2C0A14CBA47EA31B728C23887847BB8B0A2015D1B93DAC436CA925FFD49EBEBBC9F8C18CDA35784A37A018F68FE4B51479B51EB5A1A9EB030BFA1124972746193B27BF3A9A937C3D9BD8727333C4BE70B5FF9838F9AB5FB23ABA54B3AC3A6A3965CC8208614A57116E61439F25265AD0023E38F8C8568C5D24C372F649506351AAB814028A82016A2C8FBC8C018DFB0CC8703A18D8238A43A58D68A82B5489A5031A84C5AAD81BB6386435C8255041DB2DF1C891133434C7D09BD276B773A436AA548D4815665F388D65F15426D76FDAA454D675B634D253CB7BC18292717A4720E0FB221231A65AE01B6D311E9332C1DF98A6B96C85191753374721135B04D9A65B5F3C35F432235C25CC4F59502DEB322378B5AB6733BC581478D00B3FC06FE3E47AAE48CE12F02495D82A9C115B0E1291354A074B9232D72B2AA886C082B08C93955559AC28354470B71251F74644F36683A0384ABD317FC95A4412D52C56613E3125B7A5A89CEECAB59CD480E2D7A15C1273B259156D461BBA1A17B2AC30C6A7A97ABAA7F0C51908559A10430766712185683541B769E6739BA0B56606266E64A31A94995A02B75A39B0AB8A5A51E718978EF28989A85F49C2AAE3877389E34346E1220E463437A62E2DF879C529315E31AFA85C788928109A13A30FFB7BD29C5D89F67B878946EF39AC4191550A52B75013150E5349229805273A85D404246CC7397194516BB13362029D422A522E237C6776ACA512B489408EA9D8B71BA00903A08EB4B548F75B1524CB4D6219799533AF29A6ADBBA33EC07C7056539D3B135695C51AF7182F80CA6B6DE922D2B2C5FFB34C2DA5AADAAAB6A4DCB34125AF5F186828D35F5CCAB6D793A6AA355F9F3351074771BE70BFCB07371E2316BA411170344F8C9BB861D754FD61B5FA198F35ECB33DA58B3D231D602BC6D3A50E0DB380F134513E2CB66655616914870A6C7B7A357F6F6B73DC8C208BAB99057B1EB7EB6F00D57813C34ACC88B4A353B8308CC2790C4FC6C1338D98A84C6295B0E93DFF4E20E74771130BD4BE793164992E1B51E46C07";
        let expected_dk = "7C0546F5AA7D1560B597377C9311227EB49C00754AFBFA4C46327698D4AF1C284D56AB3AE93895A23343D5799F7DB269104A9A56084EC72267E224650D1B33F0E710D347C9F27209828B5CFFF9852D6B8283DA605FE85491915590E65E58D064C17B642651BD7EEB0F91580CD2AAA0B5B502D56C355331026801AB4344A9C7C758E573CD0C00D00860B81510688470B9E5C4597F2BC1E1177D498595CD0C38EFD324CDC08AC590633F990DAC25C18A3170FA47AF159C289F35CCC9B6B1BE7B8208A220077B6224702F148727104B5DB913CA65C3574B5BA03E8914EAA28BC22C502407189B72703DCBBA8FD7369D1216FCAA94E869C23A81689AD907707A4F0759BDECA4B30E9AB4B54A315ED54BC35AB0738B4862065933DB8BA1B13851B769801CA412874EA95750BB4039F897733FE1A9B815646631126484746B4C11E679726E349685F840DBBB1C0E0176B1188086DA7D14ACA32F615A12A3609DB6181FB2B6A08C88B542836D623602382847EC235BCB3E9D612DD60B3E8E19390DD5A33CE7105B714618E3CB2EEC8FD33809B1B0B48C7CBD2EBA771E254D49D16236EC8ACCB630D1FB45277A5BF1B3A2B020C3F50421EEB95E6D988750A58722E01A8705454B486EF9A42B53B49979C75E852475BF34B3C090B6DF15C87B10976A5B4821118944C29D07194F8CC96588EA568B3401BBBB9DB2C39E45774EFAFB70265A3A6F5A4EDA962A9AD7AE1D328E3939C8E928189711A26EE7403028A4CD231FC11A12ADA5569487762E753DEA0C89F9C8683C00D05C3971D1954341C1698308ADC1261A6E0820E7688946135F95BB1A6F101917F500CF7970A8CC5AE8925EA3FB1F6698621B593AF50C3E473C645FD5A98186896069A4D4F575CC0A25CFD61EA4C5C5C61699EF7283FBDAAC303568DEFCB418E29ABBD50A646CC9CA387C751CA905BC0134FABAB9B46254A90F01D4A1793387A4636D846B35B4ECCB139934C74B8EAF9458DC7036E925C26AC58D816C9D9689AC601C33361324881A6D97D340501B94C6A93913BB910300C00E178CC1C63CDFE0A3B61310E843BB477B12AB196197F9A3E614435C18024BD763A935C2B21BA67A791422C1CA14E65D88EB0FF19CC70CA3BDB6251CC316B1739474024B051498C920083593100EA0C2A86FE504582208B8CA5B1466583954419018B62DA47F31056122271953D693C7657643E8C1BAB153F6455B266B2C2774BC3D42A56DC274B4E466B3D52D60F170D02034C378C1D0A66676AB80DDF972692A38E170CD02A4938FA152328A82584830DF28309D7833F6D25513C1A94BE687A103A9BCA8BD9DEC781C8494DDFC8A90EC710298000489729A3CBF8F1337BFF2352C3191EA3C1C173CB809A0BC2F779607953AD9C20433C339119ACB4D755D4E3161F7069AD43A917A97733262BF8DF9AD3B06C84A14583782B6322BA19C7A6C5218AFF361416BDA5D4AE69CF821606ECABE111595EDB57732B81FAB620C88C2B71E6A34E163779313CC29E27F0C276991C27796AA4A2253A466D72AAAAA02D3479AC3FA1E0EEA8F428626808A69918505104A0666C3196EA87BB22A419C0B74EE1C8FB2B073B16C3F8A862A1CD83CA0C922E16A6A7CA3A46E7B9AC463825E3C21A1D15A8044536999C8150218A945C7E9E3B8FE5BA8C55946BE5B3AA071B80B362907738258436ECF311139A4906AF6A1BD304B9CC34C45191D877642DF538DC1048D0909A7A7006C48684881B255FA5C3345288E1D2B66E2432D4BEC25732222B4944B5C0270B5009476366C3390A920300104C6BB6C19BCB8893EDBE90958FB8390EB7831007936C0378B619DC057BB8D8A69C0C6340B2101EDF26EEF0987106CB5F0B68341780C6BF605A6922CF5116283E838E4121CCF01CFB6E89E9F1C72B43CC193E89CD715C06D34CD9E0135835132D064A09D016D9D18BAE629CC66CA8F7452A62DD52DE78960499A3D49F1B202A529C2C731041996AF9882679955DDA014733A05D294B26350348FD622C6174EC576630E37403D068C77542870D8777B247811D99FF9B16C34AA1506DB88CE25CDE10561ABA87C74649157173441D565E097157CBB8C87174DC8979DF99A4092D6A8A32C86FB0C53806330DDB719D590C7B62380F992027728A691597C093B423A601F077040B94626BB362FDB0319E77A2086638487273BC733AE81AA87F7961D7485181C08A8E24C1F3180BD2C0A14CBA47EA31B728C23887847BB8B0A2015D1B93DAC436CA925FFD49EBEBBC9F8C18CDA35784A37A018F68FE4B51479B51EB5A1A9EB030BFA1124972746193B27BF3A9A937C3D9BD8727333C4BE70B5FF9838F9AB5FB23ABA54B3AC3A6A3965CC8208614A57116E61439F25265AD0023E38F8C8568C5D24C372F649506351AAB814028A82016A2C8FBC8C018DFB0CC8703A18D8238A43A58D68A82B5489A5031A84C5AAD81BB6386435C8255041DB2DF1C891133434C7D09BD276B773A436AA548D4815665F388D65F15426D76FDAA454D675B634D253CB7BC18292717A4720E0FB221231A65AE01B6D311E9332C1DF98A6B96C85191753374721135B04D9A65B5F3C35F432235C25CC4F59502DEB322378B5AB6733BC581478D00B3FC06FE3E47AAE48CE12F02495D82A9C115B0E1291354A074B9232D72B2AA886C082B08C93955559AC28354470B71251F74644F36683A0384ABD317FC95A4412D52C56613E3125B7A5A89CEECAB59CD480E2D7A15C1273B259156D461BBA1A17B2AC30C6A7A97ABAA7F0C51908559A10430766712185683541B769E6739BA0B56606266E64A31A94995A02B75A39B0AB8A5A51E718978EF28989A85F49C2AAE3877389E34346E1220E463437A62E2DF879C529315E31AFA85C788928109A13A30FFB7BD29C5D89F67B878946EF39AC4191550A52B75013150E5349229805273A85D404246CC7397194516BB13362029D422A522E237C6776ACA512B489408EA9D8B71BA00903A08EB4B548F75B1524CB4D6219799533AF29A6ADBBA33EC07C7056539D3B135695C51AF7182F80CA6B6DE922D2B2C5FFB34C2DA5AADAAAB6A4DCB34125AF5F186828D35F5CCAB6D793A6AA355F9F3351074771BE70BFCB07371E2316BA411170344F8C9BB861D754FD61B5FA198F35ECB33DA58B3D231D602BC6D3A50E0DB380F134513E2CB66655616914870A6C7B7A357F6F6B73DC8C208BAB99057B1EB7EB6F00D57813C34ACC88B4A353B8308CC2790C4FC6C1338D98A84C6295B0E93DFF4E20E74771130BD4BE793164992E1B51E46C07FC9CB40F71A8C3D42287012FA224BBA234CE4CA619B72A9A5641E610EBB871E5C843F5583D31B7593C28859DA3A127764D124352B6A7CC5B87D74FFC22894E05";

        let d_arr: ml_kem::B32 = d.as_slice().try_into().unwrap();
        let z_arr: ml_kem::B32 = z.as_slice().try_into().unwrap();
        let expected_ek = expected_ek.to_ascii_lowercase();
        let expected_dk = expected_dk.to_ascii_lowercase();
        let (dk, ek) = MlKem768Kem::generate_deterministic(&d_arr, &z_arr);
        assert_eq!(hex::encode(ek.as_bytes()), expected_ek);
        assert_eq!(hex::encode(dk.as_bytes()), expected_dk);

        // The snow Kem wrapper draws the same (d || z) through its own Random seam.
        let mut rng = FixedRng { bytes: [d, z].concat(), pos: 0 };
        let mut kem = MlKem768::default();
        kem.generate(&mut rng);
        assert_eq!(hex::encode(kem.pubkey()), expected_ek);
    }

    #[test]
    #[cfg(feature = "use-ml-kem768")]
    fn test_ml_kem768() {
        let mut rng = CountingRng(7);
        let mut kem_1 = MlKem768::default();
        let kem_2 = MlKem768::default();

        assert_eq!(kem_1.pub_len(), 1184);
        assert_eq!(kem_1.ciphertext_len(), 1088);
        assert_eq!(kem_1.shared_secret_len(), 32);

        let mut shared_secret_1 = vec![0; kem_1.shared_secret_len()];
        let mut shared_secret_2 = vec![0; kem_2.shared_secret_len()];
        let mut ciphertext = vec![0; kem_1.ciphertext_len()];

        kem_1.generate(&mut rng);
        let (ss1_len, ct_len) =
            kem_2.encapsulate(&mut rng, kem_1.pubkey(), &mut shared_secret_1, &mut ciphertext).unwrap();
        let ss2_len = kem_1.decapsulate(&ciphertext, &mut shared_secret_2).unwrap();

        assert_eq!(shared_secret_1, shared_secret_2);
        assert_eq!(ss1_len, 32);
        assert_eq!(ss2_len, 32);
        assert_eq!(ct_len, 1088);

        // Implicit rejection: a tampered ciphertext decapsulates to a different secret.
        let mut bad = ciphertext.clone();
        bad[0] ^= 0x01;
        let mut bad_secret = vec![0; kem_1.shared_secret_len()];
        assert_eq!(kem_1.decapsulate(&bad, &mut bad_secret).unwrap(), 32);
        assert_ne!(shared_secret_1, bad_secret);
    }

    #[test]
    #[cfg(feature = "use-pqcrypto-kyber1024")]
    fn test_kyber1024() {
        let mut rng = OsRng;
        let mut kem_1 = Kyber1024::default();
        let kem_2 = Kyber1024::default();

        let mut shared_secret_1 = vec![0; kem_1.shared_secret_len()];
        let mut shared_secret_2 = vec![0; kem_2.shared_secret_len()];
        let mut ciphertext = vec![0; kem_1.ciphertext_len()];

        kem_1.generate(&mut rng);
        let (ss1_len, ct_len) =
            kem_2.encapsulate(&mut rng, kem_1.pubkey(), &mut shared_secret_1, &mut ciphertext).unwrap();
        let ss2_len = kem_1.decapsulate(&ciphertext, &mut shared_secret_2).unwrap();

        assert_eq!(shared_secret_1, shared_secret_2);
        assert_eq!(ss1_len, shared_secret_1.len());
        assert_eq!(ss2_len, shared_secret_2.len());
        assert_eq!(ss1_len, ss2_len);
        assert_eq!(ct_len, ciphertext.len());
    }

    #[test]
    #[cfg(feature = "use-pqcrypto-kyber1024")]
    fn test_kyber1024_fail() {
        let mut rng = OsRng;
        let mut kem_1 = Kyber1024::default();
        let kem_2 = Kyber1024::default();

        let mut shared_secret_1 = vec![0; kem_1.shared_secret_len()];
        let mut shared_secret_2 = vec![0; kem_2.shared_secret_len()];
        let mut ciphertext = vec![0; kem_1.ciphertext_len()];
        let mut bad_ciphertext = vec![0; kem_1.ciphertext_len()];

        kem_1.generate(&mut rng);
        let (ss1_len, ct_len) =
            kem_2.encapsulate(&mut rng, kem_1.pubkey(), &mut shared_secret_1, &mut ciphertext).unwrap();
        let ss2_len = kem_1.decapsulate(&bad_ciphertext, &mut shared_secret_2).unwrap();

        assert_ne!(shared_secret_1, shared_secret_2);
        assert_eq!(ss1_len, shared_secret_1.len());
        assert_eq!(ss2_len, shared_secret_2.len());
        assert_eq!(ss1_len, ss2_len);
        assert_eq!(ct_len, ciphertext.len());
    }

    #[test]
    fn test_rng_resolver() {
        let rng = DefaultResolver.resolve_rng();

        if cfg!(feature = "use-getrandom") {
            assert!(rng.is_some());
        } else {
            assert!(rng.is_none());
        }
    }
}
