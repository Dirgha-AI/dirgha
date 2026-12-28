//! Signed inference receipts.
//!
//! An inference receipt is a canonical `dirgha.receipt/v1` envelope with
//! `kind: "inference.generation"` whose payload carries `schema:
//! "dirgha.inference/v1"`. Signing and verification reuse `dirgha-core`'s JCS
//! canonicalization and offline verifier; this module adds the payload shape,
//! the Ed25519 signer and the kind/schema binding check.

use dirgha_core::{
    canonical_sha256_hex, canonicalize_jcs, fill_os_random_bytes, harden_private_paths,
    verify_canonical_receipt, ReceiptError, ReceiptKeyRecord, VerifiedReceipt,
    RECEIPT_ALGORITHM_ED25519, RECEIPT_SCHEMA_V1,
};
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use thiserror::Error;

pub const INFERENCE_RECEIPT_KIND: &str = "inference.generation";
pub const INFERENCE_RECEIPT_SCHEMA: &str = "dirgha.inference/v1";
pub const KEY_FILE_SCHEMA: &str = "dirgha.run.key/v1";

#[derive(Debug, Error)]
pub enum RunReceiptError {
    #[error("receipt: {0}")]
    Receipt(#[from] ReceiptError),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("key: {0}")]
    Key(String),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("jcs: {0}")]
    Jcs(#[from] dirgha_core::JcsError),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReceiptKeyFile {
    pub schema: String,
    pub key_id: String,
    pub public_key_hex: String,
    pub private_key_hex: String,
}

#[derive(Debug, Clone)]
pub struct VerifiedInference {
    pub kind_known: bool,
    pub key_id: String,
    pub payload: Value,
    pub receipt_sha256: String,
}

pub fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month as u32, day as u32)
}

/// Format microseconds since the Unix epoch as an RFC 3339 UTC timestamp.
pub fn rfc3339_from_micros(micros: i64) -> String {
    let seconds = micros.div_euclid(1_000_000);
    let days = seconds.div_euclid(86_400);
    let rem = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub fn now_rfc3339() -> String {
    rfc3339_from_micros(dirgha_core::system_timestamp_micros())
}

pub fn random_nonce() -> Result<String, RunReceiptError> {
    let mut bytes = [0u8; 16];
    fill_os_random_bytes(&mut bytes)?;
    Ok(hex::encode(bytes))
}

pub fn generate_key_file(key_id: Option<&str>) -> Result<ReceiptKeyFile, RunReceiptError> {
    let mut seed = [0u8; 32];
    fill_os_random_bytes(&mut seed)?;
    let signing_key = SigningKey::from_bytes(&seed);
    let public_key_hex = hex::encode(signing_key.verifying_key().to_bytes());
    let key_id = match key_id {
        Some(id) if !id.trim().is_empty() => id.trim().to_string(),
        _ => format!("dirgha-run-{}", &hex::encode(signing_key.verifying_key().to_bytes())[..16]),
    };
    Ok(ReceiptKeyFile {
        schema: KEY_FILE_SCHEMA.to_string(),
        key_id,
        public_key_hex,
        private_key_hex: hex::encode(seed),
    })
}

pub fn save_key_file(path: &Path, key: &ReceiptKeyFile) -> Result<(), RunReceiptError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    std::fs::write(path, serde_json::to_vec_pretty(key)?)?;
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).map(Path::to_path_buf);
    let dirs: Vec<std::path::PathBuf> = parent.into_iter().collect();
    harden_private_paths(&[path.to_path_buf()], &dirs)?;
    Ok(())
}

pub fn load_key_file(path: &Path) -> Result<ReceiptKeyFile, RunReceiptError> {
    let text = std::fs::read_to_string(path)?;
    let key: ReceiptKeyFile = serde_json::from_str(&text)?;
    if key.schema != KEY_FILE_SCHEMA {
        return Err(RunReceiptError::Key(format!("unsupported key schema '{}'", key.schema)));
    }
    Ok(key)
}

pub fn signing_key(key: &ReceiptKeyFile) -> Result<SigningKey, RunReceiptError> {
    let bytes = hex::decode(&key.private_key_hex).map_err(|error| RunReceiptError::Key(error.to_string()))?;
    let seed: [u8; 32] = bytes
        .try_into()
        .map_err(|_| RunReceiptError::Key("private key must be 32 bytes".to_string()))?;
    Ok(SigningKey::from_bytes(&seed))
}

pub fn key_record(key: &ReceiptKeyFile) -> Result<ReceiptKeyRecord, RunReceiptError> {
    let bytes = hex::decode(&key.public_key_hex).map_err(|error| RunReceiptError::Key(error.to_string()))?;
    let public: [u8; 32] = bytes
        .try_into()
        .map_err(|_| RunReceiptError::Key("public key must be 32 bytes".to_string()))?;
    Ok(ReceiptKeyRecord::active(key.key_id.clone(), public))
}

pub fn key_record_from_hex(key_id: &str, public_key_hex: &str) -> Result<ReceiptKeyRecord, RunReceiptError> {
    let bytes = hex::decode(public_key_hex).map_err(|error| RunReceiptError::Key(error.to_string()))?;
    let public: [u8; 32] = bytes
        .try_into()
        .map_err(|_| RunReceiptError::Key("public key must be 32 bytes".to_string()))?;
    Ok(ReceiptKeyRecord::active(key_id, public))
}

/// Sign a `dirgha.inference/v1` payload into a canonical `dirgha.receipt/v1`
/// envelope with `kind: "inference.generation"`.
pub fn sign_inference_receipt(
    payload: &Value,
    key: &ReceiptKeyFile,
    issued_at: &str,
    nonce: &str,
) -> Result<Value, RunReceiptError> {
    if !payload.is_object() {
        return Err(RunReceiptError::Key("payload must be a JSON object".to_string()));
    }
    if nonce.chars().count() < 16 {
        return Err(RunReceiptError::Key("nonce must be at least 16 characters".to_string()));
    }
    let payload_sha256 = canonical_sha256_hex(payload)?;
    let unsigned = json!({
        "schema": RECEIPT_SCHEMA_V1,
        "kind": INFERENCE_RECEIPT_KIND,
        "key_id": key.key_id,
        "algorithm": RECEIPT_ALGORITHM_ED25519,
        "payload": payload,
        "payload_sha256": payload_sha256,
        "issued_at": issued_at,
        "nonce": nonce,
    });
    let message = canonicalize_jcs(&unsigned)?;
    let signature = signing_key(key)?.sign(message.as_bytes());
    let mut receipt = unsigned;
    receipt["signature"] = Value::String(base64_encode(&signature.to_bytes()));
    Ok(receipt)
}

/// Verify a signed inference receipt offline against caller-supplied keys.
/// Fails closed when the kind or payload schema is not an inference receipt.
pub fn verify_inference_receipt(
    receipt: &Value,
    keys: &[ReceiptKeyRecord],
) -> Result<VerifiedInference, ReceiptError> {
    let kind = receipt.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind != INFERENCE_RECEIPT_KIND {
        return Err(ReceiptError::KindPayloadMismatch(kind.to_string()));
    }
    let schema = receipt
        .get("payload")
        .and_then(|payload| payload.get("schema"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if schema != INFERENCE_RECEIPT_SCHEMA {
        return Err(ReceiptError::KindPayloadMismatch(kind.to_string()));
    }
    let verified: VerifiedReceipt = verify_canonical_receipt(receipt, keys)?;
    Ok(VerifiedInference {
        kind_known: verified.kind_known,
        key_id: verified.key_id,
        payload: verified.payload,
        receipt_sha256: verified.receipt_sha256,
    })
}

pub fn verify_inference_receipt_json(
    text: &str,
    keys: &[ReceiptKeyRecord],
) -> Result<VerifiedInference, ReceiptError> {
    let receipt: Value = serde_json::from_str(text).map_err(|error| ReceiptError::InvalidJson(error.to_string()))?;
    verify_inference_receipt(&receipt, keys)
}

/// `sha256(JCS(receipt))` — the receipt's canonical digest, including the signature.
pub fn receipt_digest(receipt: &Value) -> Result<String, ReceiptError> {
    Ok(canonical_sha256_hex(receipt)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use dirgha_core::decode_base64_strict;

    #[test]
    fn base64_roundtrips_through_strict_decoder() {
        for len in 0..40usize {
            let bytes: Vec<u8> = (0..len).map(|i| (i * 37 + 11) as u8).collect();
            let encoded = base64_encode(&bytes);
            assert_eq!(decode_base64_strict(&encoded).unwrap(), bytes, "len {len}");
        }
    }

    #[test]
    fn rfc3339_formats_known_instants() {
        assert_eq!(rfc3339_from_micros(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339_from_micros(1_798_761_600_000_000), "2027-01-01T00:00:00Z");
        let now = now_rfc3339();
        assert!(dirgha_core::parse_timestamp_micros(&now).is_some(), "{now}");
    }

    #[test]
    fn key_file_roundtrips_and_signs() {
        let key = generate_key_file(Some("test-key")).unwrap();
        let record = key_record(&key).unwrap();
        let payload = json!({"schema": INFERENCE_RECEIPT_SCHEMA, "request_id": "r1"});
        let receipt = sign_inference_receipt(&payload, &key, "2026-12-27T17:00:00Z", "00112233445566778899aabbccddeeff").unwrap();
        let verified = verify_inference_receipt(&receipt, &[record]).unwrap();
        assert_eq!(verified.key_id, "test-key");
        assert_eq!(verified.payload["request_id"], "r1");
    }
}
