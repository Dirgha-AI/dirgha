//! Offline verification of canonical `dirgha.receipt/v1` receipts.
//!
//! Rust mirror of `verifyCanonical` in `src/receipts/receipt.ts`: the receipt is
//! a JSON object with exactly the nine canonical fields, its `payload_sha256`
//! must equal `sha256(JCS(payload))`, and its Ed25519 `signature` must verify
//! over `JCS(receipt without "signature")` under the key named by `key_id`.
//!
//! # Trust is a caller input
//!
//! A receipt never embeds a public key. Callers resolve `key_id` through the
//! [`ReceiptKeyRecord`] slice they trust (a directory, a pinned key, or the
//! `dirgha.trust-store/v1` document). A revoked key fails closed with
//! [`ReceiptError::KeyRevoked`]; an unknown id fails with
//! [`ReceiptError::UnknownKeyId`] rather than falling back to any key carried
//! by the receipt.
//!
//! # Stricter than the TS verifier, never looser
//!
//! * `nonce` must be at least 16 characters, the documented schema minimum
//!   (the TS `verifyReceipt` path only checks non-empty; its
//!   `verifyCanonicalShape` checks the minimum).
//! * Ed25519 verification uses `verify_strict`, which rejects small-order and
//!   non-canonically encoded points. Anything Rust accepts, the TS/OpenSSL
//!   verifier also accepts.
//!
//! Object key order is irrelevant by construction: RFC 8785 sorts keys before
//! signing, so a reordered receipt is the same receipt. Array order inside the
//! payload is bound by the digest and signature.
//!
//! # Kind binding
//!
//! After the signature verifies, a registered kind's payload must carry that
//! kind's marker ([`crate::receipt_kind`]). A valid signature over the wrong
//! payload shape fails closed with [`ReceiptError::KindPayloadMismatch`]
//! (`kind_payload_mismatch`), never a verified receipt. Unregistered kinds keep
//! signature-only verification and report `kind_known: false`, matching TS.

use crate::jcs::{canonicalize, canonical_sha256_hex, JcsError};
use crate::receipt_kind::{
    is_known_receipt_kind, receipt_kind_binding_error, KIND_PAYLOAD_MISMATCH,
};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{Map, Value};
use thiserror::Error;

/// Canonical receipt schema identifier.
pub const RECEIPT_SCHEMA_V1: &str = "dirgha.receipt/v1";
/// The only signature algorithm `dirgha.receipt/v1` defines.
pub const RECEIPT_ALGORITHM_ED25519: &str = "Ed25519";

/// The exact field set of a canonical receipt, in the order the TS schema
/// declares them. Membership is enforced; order is not, because JCS sorts.
pub const CANONICAL_RECEIPT_FIELDS: [&str; 9] = [
    "schema",
    "kind",
    "key_id",
    "algorithm",
    "payload",
    "payload_sha256",
    "issued_at",
    "nonce",
    "signature",
];

/// Trust state of a receipt key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptKeyStatus {
    Active,
    Revoked,
}

/// One trusted receipt key: the `dirgha.trust-store/v1` record shape the
/// verifier needs (id, raw Ed25519 public key, status).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceiptKeyRecord {
    pub key_id: String,
    pub public_key: [u8; 32],
    pub status: ReceiptKeyStatus,
}

impl ReceiptKeyRecord {
    pub fn active(key_id: impl Into<String>, public_key: [u8; 32]) -> Self {
        Self { key_id: key_id.into(), public_key, status: ReceiptKeyStatus::Active }
    }

    pub fn revoked(key_id: impl Into<String>, public_key: [u8; 32]) -> Self {
        Self { key_id: key_id.into(), public_key, status: ReceiptKeyStatus::Revoked }
    }
}

/// What a successful verification proves about the receipt.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedReceipt {
    pub kind: String,
    /// True when [`crate::receipt_kind`] knows the kind. Unknown kinds still
    /// verify on the signature alone, exactly like TS (`kind_known: false`).
    pub kind_known: bool,
    pub key_id: String,
    pub algorithm: &'static str,
    pub payload: Value,
    /// `sha256(JCS(receipt))`, including the signature (the TS `receipt_sha256`).
    pub receipt_sha256: String,
}

/// Fail-closed verification errors, named like the TS `reason` strings.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ReceiptError {
    #[error("malformed_receipt: {0}")]
    MalformedReceipt(&'static str),
    #[error("malformed_receipt: invalid JSON: {0}")]
    InvalidJson(String),
    #[error("unsupported_schema: '{0}' is not {RECEIPT_SCHEMA_V1}")]
    UnsupportedSchema(String),
    #[error("unsupported_algorithm: '{0}' is not {RECEIPT_ALGORITHM_ED25519}")]
    UnsupportedAlgorithm(String),
    #[error("payload_hash_mismatch: payload_sha256 does not match sha256(JCS(payload))")]
    PayloadHashMismatch,
    #[error("signature_invalid: the Ed25519 signature does not verify")]
    SignatureInvalid,
    #[error("unknown_key_id: '{0}' is not in the trusted key set")]
    UnknownKeyId(String),
    #[error("key_revoked: '{0}' is revoked")]
    KeyRevoked(String),
    #[error("kind_payload_mismatch: '{0}' payload does not carry this kind's marker")]
    KindPayloadMismatch(String),
    #[error("malformed_receipt: canonicalization failed: {0}")]
    Canonicalization(#[from] JcsError),
}

impl ReceiptError {
    /// The TS-compatible failure reason (stable, machine-readable).
    pub fn reason(&self) -> &'static str {
        match self {
            Self::MalformedReceipt(_) | Self::InvalidJson(_) | Self::Canonicalization(_) => {
                "malformed_receipt"
            }
            Self::UnsupportedSchema(_) => "unsupported_schema",
            Self::UnsupportedAlgorithm(_) => "unsupported_algorithm",
            Self::PayloadHashMismatch => "payload_hash_mismatch",
            Self::SignatureInvalid => "signature_invalid",
            Self::UnknownKeyId(_) => "unknown_key_id",
            Self::KeyRevoked(_) => "key_revoked",
            Self::KindPayloadMismatch(_) => KIND_PAYLOAD_MISMATCH,
        }
    }
}

/// `sha256(JCS(receipt))` as lowercase hex: the canonical receipt digest.
pub fn canonical_receipt_digest(receipt: &Value) -> Result<String, JcsError> {
    canonical_sha256_hex(receipt)
}

/// Strict standard base64 (padding required, canonical encoding), mirroring
/// `decodeBase64Strict` in `src/receipts/canonical.ts`. Returns `None` instead
/// of guessing on malformed or non-canonical input.
pub fn decode_base64_strict(value: &str) -> Option<Vec<u8>> {
    let bytes = value.as_bytes();
    if bytes.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let chunks = bytes.len() / 4;
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let last = index + 1 == chunks;
        let padding = chunk.iter().rev().take_while(|byte| **byte == b'=').count();
        if padding > 2 || (padding > 0 && !last) {
            return None;
        }
        let mut sextets = [0u8; 4];
        for (slot, byte) in chunk.iter().enumerate() {
            if slot < 4 - padding {
                sextets[slot] = base64_sextet(*byte)?;
            } else if *byte != b'=' {
                // `=` is only allowed in the trailing padding of the last chunk.
                return None;
            }
        }
        // Canonical encoding: the bits a shorter input would have left unused are zero.
        if padding == 2 && sextets[1] & 0x0f != 0 {
            return None;
        }
        if padding == 1 && sextets[2] & 0x03 != 0 {
            return None;
        }
        out.push((sextets[0] << 2) | (sextets[1] >> 4));
        if padding < 2 {
            out.push((sextets[1] << 4) | (sextets[2] >> 2));
        }
        if padding < 1 {
            out.push((sextets[2] << 6) | sextets[3]);
        }
    }
    Some(out)
}

fn base64_sextet(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// `^[a-z][a-z0-9._-]*$` without a regex dependency.
fn valid_kind(kind: &str) -> bool {
    let mut chars = kind.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn valid_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn non_empty_string(object: &Map<String, Value>, field: &str) -> Result<String, ReceiptError> {
    match object.get(field).and_then(Value::as_str) {
        Some(value) if !value.is_empty() => Ok(value.to_owned()),
        _ => Err(ReceiptError::MalformedReceipt("canonical string fields must be non-empty strings")),
    }
}

/// Verify a parsed `dirgha.receipt/v1` document against a trusted key set.
///
/// Checks the exact field set, the documented field shapes, the
/// `payload_sha256` binding and the Ed25519 signature over the JCS bytes of
/// every member except `signature`. Fails closed with a named
/// [`ReceiptError`]; never panics on malformed input.
pub fn verify_canonical_receipt(
    receipt: &Value,
    keys: &[ReceiptKeyRecord],
) -> Result<VerifiedReceipt, ReceiptError> {
    let object = receipt
        .as_object()
        .ok_or(ReceiptError::MalformedReceipt("receipt must be a JSON object"))?;
    if object.len() != CANONICAL_RECEIPT_FIELDS.len()
        || CANONICAL_RECEIPT_FIELDS.iter().any(|field| !object.contains_key(*field))
    {
        return Err(ReceiptError::MalformedReceipt(
            "receipt must contain exactly the canonical fields (no extras, no omissions)",
        ));
    }

    match object["schema"].as_str() {
        Some(RECEIPT_SCHEMA_V1) => {}
        Some(other) => return Err(ReceiptError::UnsupportedSchema(other.to_owned())),
        None => return Err(ReceiptError::MalformedReceipt("schema must be a string")),
    }
    match object["algorithm"].as_str() {
        Some(RECEIPT_ALGORITHM_ED25519) => {}
        Some(other) => return Err(ReceiptError::UnsupportedAlgorithm(other.to_owned())),
        None => return Err(ReceiptError::MalformedReceipt("algorithm must be a string")),
    }
    let kind = non_empty_string(object, "kind")?;
    if !valid_kind(&kind) {
        return Err(ReceiptError::MalformedReceipt("kind must match ^[a-z][a-z0-9._-]*$"));
    }
    let key_id = non_empty_string(object, "key_id")?;
    let _issued_at = non_empty_string(object, "issued_at")?;
    let nonce = non_empty_string(object, "nonce")?;
    if nonce.chars().count() < 16 {
        return Err(ReceiptError::MalformedReceipt("nonce must be at least 16 characters"));
    }
    let payload = object
        .get("payload")
        .filter(|value| value.is_object())
        .ok_or(ReceiptError::MalformedReceipt("payload must be a JSON object"))?;
    let stored_hash = object["payload_sha256"]
        .as_str()
        .filter(|value| valid_hex64(value))
        .ok_or(ReceiptError::MalformedReceipt("payload_sha256 must be 64 lowercase hex chars"))?;

    // 1. The payload digest binds `payload` to the receipt.
    let computed_hash = canonical_sha256_hex(payload)?;
    if computed_hash != stored_hash {
        return Err(ReceiptError::PayloadHashMismatch);
    }

    // 2. The signature is strict base64 over exactly 64 bytes.
    let signature_text = non_empty_string(object, "signature")?;
    let signature_bytes = decode_base64_strict(&signature_text)
        .ok_or(ReceiptError::SignatureInvalid)?;
    let signature_bytes: [u8; 64] =
        signature_bytes.try_into().map_err(|_| ReceiptError::SignatureInvalid)?;
    let signature = Signature::from_bytes(&signature_bytes);

    // 3. Resolve the key id in caller-supplied trust, never in the receipt.
    let record = keys
        .iter()
        .find(|record| record.key_id == key_id)
        .ok_or_else(|| ReceiptError::UnknownKeyId(key_id.clone()))?;
    if record.status == ReceiptKeyStatus::Revoked {
        return Err(ReceiptError::KeyRevoked(record.key_id.clone()));
    }
    let verifying_key = VerifyingKey::from_bytes(&record.public_key)
        .map_err(|_| ReceiptError::SignatureInvalid)?;

    // 4. The signature must verify over JCS(every member except signature).
    let mut unsigned = object.clone();
    unsigned.remove("signature");
    let message = canonicalize(&Value::Object(unsigned))?;
    verifying_key
        .verify_strict(message.as_bytes(), &signature)
        .map_err(|_| ReceiptError::SignatureInvalid)?;

    // 5. A registered kind must commit to its payload marker. This runs after
    //    the signature exactly like TS, so a mismatch is never reported for an
    //    unauthenticated receipt.
    if let Some(reason) = receipt_kind_binding_error(&kind, payload) {
        debug_assert_eq!(reason, KIND_PAYLOAD_MISMATCH);
        return Err(ReceiptError::KindPayloadMismatch(kind));
    }

    Ok(VerifiedReceipt {
        kind_known: is_known_receipt_kind(&kind),
        kind,
        key_id: record.key_id.clone(),
        algorithm: RECEIPT_ALGORITHM_ED25519,
        payload: payload.clone(),
        receipt_sha256: canonical_sha256_hex(receipt)?,
    })
}

/// Parse and verify one JSON document. Invalid JSON fails closed as
/// [`ReceiptError::InvalidJson`]; `NaN`/`Infinity` are not JSON and never reach
/// the verifier.
pub fn verify_canonical_receipt_json(
    text: &str,
    keys: &[ReceiptKeyRecord],
) -> Result<VerifiedReceipt, ReceiptError> {
    let receipt: Value = serde_json::from_str(text)
        .map_err(|error| ReceiptError::InvalidJson(error.to_string()))?;
    verify_canonical_receipt(&receipt, keys)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strict_base64_accepts_only_canonical_padded_encodings() {
        assert_eq!(decode_base64_strict(""), Some(vec![]));
        assert_eq!(decode_base64_strict("AA=="), Some(vec![0]));
        assert_eq!(decode_base64_strict("AAA="), Some(vec![0, 0]));
        assert_eq!(decode_base64_strict("AQID"), Some(vec![1, 2, 3]));
        // Non-canonical unused bits.
        assert_eq!(decode_base64_strict("AR=="), None);
        assert_eq!(decode_base64_strict("AQJ="), None);
        // Bad alphabet, length or padding placement.
        for bad in ["A", "AQI", "A===", "====", "AQ=A", "A*==", "AQ==AQ=="] {
            assert_eq!(decode_base64_strict(bad), None, "{bad}");
        }
        // 64-byte signatures encode to 88 chars ending in `==`.
        let signature = decode_base64_strict(&format!("{}==", "A".repeat(86))).unwrap();
        assert_eq!(signature.len(), 64);
    }

    #[test]
    fn kind_pattern_is_anchored() {
        assert!(valid_kind("run-record"));
        assert!(valid_kind("a"));
        assert!(valid_kind("decision.v1_x-y"));
        for bad in ["", "Run", "1run", "run record", "run/record", "run\n"] {
            assert!(!valid_kind(bad), "{bad:?}");
        }
    }

    #[test]
    fn hex64_is_lowercase_only() {
        assert!(valid_hex64(&"a".repeat(64)));
        assert!(!valid_hex64(&"A".repeat(64)));
        assert!(!valid_hex64(&"a".repeat(63)));
        assert!(!valid_hex64(&"g".repeat(64)));
    }

    #[test]
    fn malformed_envelopes_fail_closed_before_crypto() {
        let keys = [ReceiptKeyRecord::active("k", [7; 32])];
        let base = json!({
            "schema": "dirgha.receipt/v1",
            "kind": "run-record",
            "key_id": "k",
            "algorithm": "Ed25519",
            "payload": {"a": 1},
            "payload_sha256": crate::jcs::canonical_sha256_hex(&json!({"a": 1})).unwrap(),
            "issued_at": "2026-12-19T00:00:00Z",
            "nonce": "0011223344556677",
            "signature": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
        });
        assert!(matches!(
            verify_canonical_receipt(&base, &keys),
            Err(ReceiptError::SignatureInvalid)
        ));

        let mut extra = base.clone();
        extra["public_key"] = json!("AAAA");
        assert!(matches!(
            verify_canonical_receipt(&extra, &keys),
            Err(ReceiptError::MalformedReceipt(_))
        ));

        let mut missing = base.clone();
        missing.as_object_mut().unwrap().remove("nonce");
        assert!(matches!(
            verify_canonical_receipt(&missing, &keys),
            Err(ReceiptError::MalformedReceipt(_))
        ));

        let mut wrong_schema = base.clone();
        wrong_schema["schema"] = json!("dirgha.receipt/v2");
        assert!(matches!(
            verify_canonical_receipt(&wrong_schema, &keys),
            Err(ReceiptError::UnsupportedSchema(_))
        ));

        let mut wrong_algorithm = base.clone();
        wrong_algorithm["algorithm"] = json!("ML-DSA-44");
        assert!(matches!(
            verify_canonical_receipt(&wrong_algorithm, &keys),
            Err(ReceiptError::UnsupportedAlgorithm(_))
        ));

        let mut short_nonce = base.clone();
        short_nonce["nonce"] = json!("short");
        assert!(matches!(
            verify_canonical_receipt(&short_nonce, &keys),
            Err(ReceiptError::MalformedReceipt(_))
        ));

        let mut bad_hash = base.clone();
        bad_hash["payload_sha256"] = json!("not-a-digest");
        assert!(matches!(
            verify_canonical_receipt(&bad_hash, &keys),
            Err(ReceiptError::MalformedReceipt(_))
        ));

        let mut payload_tampered = base.clone();
        payload_tampered["payload"] = json!({"a": 2});
        assert_eq!(
            verify_canonical_receipt(&payload_tampered, &keys).unwrap_err(),
            ReceiptError::PayloadHashMismatch
        );

        let unknown = [ReceiptKeyRecord::active("other", [7; 32])];
        assert_eq!(
            verify_canonical_receipt(&base, &unknown).unwrap_err(),
            ReceiptError::UnknownKeyId("k".to_string())
        );
        let revoked = [ReceiptKeyRecord::revoked("k", [7; 32])];
        assert_eq!(
            verify_canonical_receipt(&base, &revoked).unwrap_err(),
            ReceiptError::KeyRevoked("k".to_string())
        );
    }

    #[test]
    fn non_json_numbers_are_rejected_at_parse() {
        for text in [
            r#"{"n": NaN}"#,
            r#"{"n": Infinity}"#,
            r#"{"n": -Infinity}"#,
        ] {
            assert!(
                matches!(
                    verify_canonical_receipt_json(text, &[]),
                    Err(ReceiptError::InvalidJson(_))
                ),
                "{text}"
            );
        }
    }
}
