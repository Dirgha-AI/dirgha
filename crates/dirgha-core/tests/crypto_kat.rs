//! Crypto-review known-answer tests.
//!
//! Run by `cargo test -p dirgha-core --test crypto_kat` and by
//! `scripts/crypto-review-harness.mjs`. Independent of the repo's own suites:
//! official BLAKE3 vectors, RFC 8032 Ed25519 vectors via ed25519-dalek, the
//! S + L malleability negative, and ML-DSA-44 sign/verify negatives.

use dirgha_core::{verify_ml_dsa_signature, MlDsaSigningKey, SignatureAlg};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier};

fn hex32(s: &str) -> [u8; 32] {
    let bytes = hex::decode(s).expect("valid hex");
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    out
}

fn add_group_order(s: &[u8; 32]) -> [u8; 32] {
    // L = 2^252 + 27742317777372353535851937790883648493, little-endian.
    const L: [u8; 32] = [
        0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
    ];
    let mut out = [0u8; 32];
    let mut carry = 0u16;
    for i in 0..32 {
        let v = s[i] as u16 + L[i] as u16 + carry;
        out[i] = (v & 0xff) as u8;
        carry = v >> 8;
    }
    out
}

#[test]
fn blake3_official_vectors() {
    assert_eq!(
        blake3::hash(b"").to_hex().as_str(),
        "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"
    );
    assert_eq!(
        blake3::hash(b"abc").to_hex().as_str(),
        "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85"
    );
    let v: Vec<u8> = (0..64u8).collect();
    assert_eq!(
        blake3::hash(&v).to_hex().as_str(),
        "4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98"
    );
    assert_eq!(blake3::hash(b"dirgha-audit"), blake3::hash(b"dirgha-audit"));
    let mut a = b"dirgha-audit".to_vec();
    let h1 = blake3::hash(&a);
    a[0] ^= 1;
    let h2 = blake3::hash(&a);
    assert_ne!(h1, h2);
    let diff_bits: u32 = h1
        .as_bytes()
        .iter()
        .zip(h2.as_bytes().iter())
        .map(|(x, y)| (x ^ y).count_ones())
        .sum();
    assert!(diff_bits > 100, "avalanche too small: {diff_bits}");
    println!("KAT blake3 ok");
}

#[test]
fn ed25519_rfc8032_vectors() {
    // RFC 8032 test vector 1: empty message.
    let sk = SigningKey::from_bytes(&hex32(
        "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    ));
    let pk = sk.verifying_key();
    assert_eq!(
        hex::encode(pk.to_bytes()),
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
    );
    let sig = sk.sign(b"");
    assert_eq!(
        hex::encode(sig.to_bytes()),
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
    );
    assert!(pk.verify(b"", &sig).is_ok());
    assert!(pk.verify(b"x", &sig).is_err());

    // Malleability: S + L must be rejected.
    let mut sig_bytes = sig.to_bytes();
    let mut s = [0u8; 32];
    s.copy_from_slice(&sig_bytes[32..]);
    let s2 = add_group_order(&s);
    sig_bytes[32..].copy_from_slice(&s2);
    let sig2 = Signature::from_bytes(&sig_bytes);
    assert!(pk.verify(b"", &sig2).is_err(), "S + L must be rejected");

    // RFC 8032 test vector 2: message 0x72.
    let sk2 = SigningKey::from_bytes(&hex32(
        "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
    ));
    let pk2 = sk2.verifying_key();
    assert_eq!(
        hex::encode(pk2.to_bytes()),
        "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"
    );
    let sig_v2 = sk2.sign(&[0x72]);
    assert_eq!(
        hex::encode(sig_v2.to_bytes()),
        "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
    );
    assert!(pk2.verify(&[0x72], &sig_v2).is_ok());
    assert!(pk2.verify(&[0x73], &sig_v2).is_err());
    println!("KAT ed25519 ok");
}

#[test]
fn ml_dsa_44_sign_verify_and_negatives() {
    let key = MlDsaSigningKey::from_seed(SignatureAlg::MlDsa44, &[31u8; 32]).expect("key");
    let msg = b"dirgha-audit-ml-dsa";
    let sig = key.sign(msg).expect("sign");
    assert!(verify_ml_dsa_signature(
        SignatureAlg::MlDsa44,
        key.public_key_bytes(),
        msg,
        &sig,
        b""
    ));
    // Tampered message.
    assert!(!verify_ml_dsa_signature(
        SignatureAlg::MlDsa44,
        key.public_key_bytes(),
        b"other",
        &sig,
        b""
    ));
    // Wrong key.
    let other = MlDsaSigningKey::from_seed(SignatureAlg::MlDsa44, &[32u8; 32]).expect("key2");
    assert!(!verify_ml_dsa_signature(
        SignatureAlg::MlDsa44,
        other.public_key_bytes(),
        msg,
        &sig,
        b""
    ));
    // Wrong algorithm dispatch: Ed25519 must not accept an ML-DSA signature.
    assert!(!verify_ml_dsa_signature(
        SignatureAlg::Ed25519,
        key.public_key_bytes(),
        msg,
        &sig,
        b""
    ));
    // Truncated signature.
    assert!(!verify_ml_dsa_signature(
        SignatureAlg::MlDsa44,
        key.public_key_bytes(),
        msg,
        &sig[..sig.len() - 1],
        b""
    ));
    // Hedged signing: two signatures over the same message differ but both verify.
    let sig2 = key.sign(msg).expect("sign2");
    assert_ne!(sig, sig2, "hedged ML-DSA signatures should differ");
    assert!(verify_ml_dsa_signature(
        SignatureAlg::MlDsa44,
        key.public_key_bytes(),
        msg,
        &sig2,
        b""
    ));
    println!("KAT ml-dsa ok");
}
