//! Minimal `dirgha.trust-store/v1` document ingestion.
//!
//! Rust mirror of `TrustStore.fromDict` / `fromJSON` in
//! `src/receipts/trust-store.ts`, limited to what the offline verifier needs:
//! a list of [`ReceiptKeyRecord`]s. The parse is fail-closed and rejects the
//! same documents TS rejects:
//!
//! * the document must be an object with only `schema` and `keys`;
//! * `schema` must be `dirgha.trust-store/v1`;
//! * every key entry must carry exactly the known fields, a non-empty
//!   `key_id`, `algorithm: "Ed25519"`, a `status` of `active` or `revoked`, and
//!   a canonical base64 `public_key` decoding to exactly 32 bytes;
//! * optional `not_before` / `revoked_at` / `revocation_reason` must be a
//!   string or `null`;
//! * `key_id` and raw public-key material must be unique across the store.
//!
//! Not ported: the in-memory resolver surface (`lookup`, `findByPublicKey`,
//! `list`, `addKey`, `revoke`, rotation helpers). Callers get the verified key
//! slice and resolve ids themselves, which is the same caller-input model the
//! envelope verifier already uses. Trust *policy* (which store to trust, clock
//! checks against `not_before`/`revoked_at`) also remains a caller decision.

use crate::receipt::{ReceiptKeyRecord, ReceiptKeyStatus, decode_base64_strict};
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use thiserror::Error;

/// Canonical trust-store schema identifier.
pub const TRUST_STORE_SCHEMA: &str = "dirgha.trust-store/v1";

/// Trusted key fields accepted by `dirgha.trust-store/v1`.
const KEY_FIELDS: [&str; 7] = [
    "key_id",
    "algorithm",
    "public_key",
    "status",
    "not_before",
    "revoked_at",
    "revocation_reason",
];

/// Fail-closed trust-store parse errors. Messages name the offending field and
/// mirror the TS `TrustStoreError` wording where practical.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum TrustStoreError {
    #[error("trust store must be an object")]
    NotAnObject,
    #[error("unknown trust store fields: {0}")]
    UnknownDocumentFields(String),
    #[error("unsupported trust store schema: {0}")]
    UnsupportedSchema(String),
    #[error("trust store keys must be a list")]
    KeysNotAList,
    #[error("trusted key entry must be an object")]
    EntryNotAnObject,
    #[error("unknown trusted key fields: {0}")]
    UnknownKeyFields(String),
    #[error("missing trusted key field: {0}")]
    MissingKeyField(&'static str),
    #[error("key_id must be a non-empty string")]
    InvalidKeyId,
    #[error("unsupported key algorithm: {0}")]
    UnsupportedAlgorithm(String),
    #[error("public_key must be base64 text")]
    PublicKeyNotText,
    #[error("public_key is not valid base64")]
    PublicKeyNotBase64,
    #[error("Ed25519 public_key must decode to exactly 32 bytes")]
    PublicKeyWrongLength,
    #[error("unsupported key status: {0}")]
    UnsupportedStatus(String),
    #[error("{0} must be a string or null")]
    OptionalFieldNotString(&'static str),
    #[error("duplicate key_id: {0}")]
    DuplicateKeyId(String),
    #[error("duplicate public key material under {0} and {1}")]
    DuplicatePublicKey(String, String),
    #[error("cannot parse trust store: {0}")]
    InvalidJson(String),
}

/// Parse a `dirgha.trust-store/v1` document into the key slice the receipt
/// verifier consumes. Fails closed on any structural or encoding defect; never
/// panics on hostile input.
pub fn parse_trust_store_document(
    document: &Value,
) -> Result<Vec<ReceiptKeyRecord>, TrustStoreError> {
    let object = document.as_object().ok_or(TrustStoreError::NotAnObject)?;
    let unknown: Vec<&str> = object
        .keys()
        .filter(|field| field.as_str() != "schema" && field.as_str() != "keys")
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        return Err(TrustStoreError::UnknownDocumentFields(unknown.join(", ")));
    }
    match object.get("schema").and_then(Value::as_str) {
        Some(TRUST_STORE_SCHEMA) => {}
        other => {
            return Err(TrustStoreError::UnsupportedSchema(
                other.unwrap_or("<missing>").to_owned(),
            ));
        }
    }
    let entries = object
        .get("keys")
        .and_then(Value::as_array)
        .ok_or(TrustStoreError::KeysNotAList)?;

    let mut records = Vec::with_capacity(entries.len());
    let mut key_ids = BTreeSet::new();
    let mut public_keys: Vec<([u8; 32], String)> = Vec::with_capacity(entries.len());
    for entry in entries {
        let record = parse_trusted_key(entry)?;
        if !key_ids.insert(record.key_id.clone()) {
            return Err(TrustStoreError::DuplicateKeyId(record.key_id));
        }
        if let Some((_, existing_id)) = public_keys
            .iter()
            .find(|(material, _)| *material == record.public_key)
        {
            return Err(TrustStoreError::DuplicatePublicKey(
                existing_id.clone(),
                record.key_id,
            ));
        }
        public_keys.push((record.public_key, record.key_id.clone()));
        records.push(record);
    }
    Ok(records)
}

/// Parse trust-store JSON text. Invalid JSON (including `NaN`/`Infinity`) fails
/// closed with [`TrustStoreError::InvalidJson`].
pub fn parse_trust_store_json(text: &str) -> Result<Vec<ReceiptKeyRecord>, TrustStoreError> {
    let document: Value = serde_json::from_str(text)
        .map_err(|error| TrustStoreError::InvalidJson(error.to_string()))?;
    parse_trust_store_document(&document)
}

fn parse_trusted_key(entry: &Value) -> Result<ReceiptKeyRecord, TrustStoreError> {
    let object = entry.as_object().ok_or(TrustStoreError::EntryNotAnObject)?;
    let unknown: Vec<&str> = object
        .keys()
        .filter(|field| !KEY_FIELDS.contains(&field.as_str()))
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        return Err(TrustStoreError::UnknownKeyFields(unknown.join(", ")));
    }
    for required in ["key_id", "algorithm", "public_key", "status"] {
        if !object.contains_key(required) {
            return Err(TrustStoreError::MissingKeyField(required));
        }
    }
    let key_id = object["key_id"]
        .as_str()
        .map(str::trim)
        .filter(|key_id| !key_id.is_empty())
        .ok_or(TrustStoreError::InvalidKeyId)?
        .to_owned();
    match object["algorithm"].as_str() {
        Some(crate::receipt::RECEIPT_ALGORITHM_ED25519) => {}
        other => {
            return Err(TrustStoreError::UnsupportedAlgorithm(
                other.unwrap_or("<missing>").to_owned(),
            ));
        }
    }
    let status = match object["status"].as_str() {
        Some("active") => ReceiptKeyStatus::Active,
        Some("revoked") => ReceiptKeyStatus::Revoked,
        other => {
            return Err(TrustStoreError::UnsupportedStatus(
                other.unwrap_or("<missing>").to_owned(),
            ));
        }
    };
    for optional in ["not_before", "revoked_at", "revocation_reason"] {
        match object.get(optional) {
            None | Some(Value::Null) | Some(Value::String(_)) => {}
            Some(_) => return Err(TrustStoreError::OptionalFieldNotString(optional)),
        }
    }
    let public_key_text = object["public_key"]
        .as_str()
        .ok_or(TrustStoreError::PublicKeyNotText)?;
    let raw = decode_base64_strict(public_key_text).ok_or(TrustStoreError::PublicKeyNotBase64)?;
    let public_key: [u8; 32] = raw
        .try_into()
        .map_err(|_| TrustStoreError::PublicKeyWrongLength)?;
    Ok(ReceiptKeyRecord {
        key_id,
        public_key,
        status,
    })
}

/// Look up one key id in a parsed trust store.
pub fn lookup_trusted_key<'a>(
    keys: &'a [ReceiptKeyRecord],
    key_id: &str,
) -> Option<&'a ReceiptKeyRecord> {
    keys.iter().find(|record| record.key_id == key_id)
}

/// Render a store as the canonical envelope shape (used by tests and tools
/// that round-trip the document).
pub fn trust_store_document(keys: &[ReceiptKeyRecord]) -> Value {
    let entries: Vec<Value> = keys
        .iter()
        .map(|key| {
            let mut entry = Map::new();
            entry.insert(
                "algorithm".into(),
                Value::from(crate::receipt::RECEIPT_ALGORITHM_ED25519),
            );
            entry.insert("key_id".into(), Value::from(key.key_id.clone()));
            entry.insert(
                "public_key".into(),
                Value::from(base64_encode(&key.public_key)),
            );
            entry.insert(
                "status".into(),
                Value::from(match key.status {
                    ReceiptKeyStatus::Active => "active",
                    ReceiptKeyStatus::Revoked => "revoked",
                }),
            );
            Value::Object(entry)
        })
        .collect();
    let mut document = Map::new();
    document.insert("schema".into(), Value::from(TRUST_STORE_SCHEMA));
    document.insert("keys".into(), Value::Array(entries));
    Value::Object(document)
}

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[(triple >> 18) as usize & 0x3f] as char);
        out.push(ALPHABET[(triple >> 12) as usize & 0x3f] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[(triple >> 6) as usize & 0x3f] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[triple as usize & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const VALID_KEY: &str = "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=";

    fn valid_document() -> Value {
        json!({
            "schema": TRUST_STORE_SCHEMA,
            "keys": [{
                "algorithm": "Ed25519",
                "key_id": "canonical-2026-01",
                "public_key": VALID_KEY,
                "status": "active",
            }],
        })
    }

    #[test]
    fn valid_store_parses_to_key_records() {
        let keys = parse_trust_store_document(&valid_document()).unwrap();
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].key_id, "canonical-2026-01");
        assert_eq!(keys[0].status, ReceiptKeyStatus::Active);
        assert_eq!(decode_base64_strict(VALID_KEY).unwrap().len(), 32);
        assert_eq!(
            keys[0].public_key.to_vec(),
            decode_base64_strict(VALID_KEY).unwrap()
        );
    }

    #[test]
    fn optional_fields_may_be_strings_or_null() {
        let mut document = valid_document();
        document["keys"][0]["not_before"] = json!("2026-01-01T00:00:00Z");
        document["keys"][0]["revoked_at"] = Value::Null;
        document["keys"][0]["revocation_reason"] = json!("compromised");
        assert!(parse_trust_store_document(&document).is_ok());
    }

    #[test]
    fn structural_defects_fail_closed() {
        let cases: Vec<(Value, TrustStoreError)> = vec![
            (json!([]), TrustStoreError::NotAnObject),
            (
                json!({"schema": TRUST_STORE_SCHEMA, "keys": [], "extra": 1}),
                TrustStoreError::UnknownDocumentFields("extra".into()),
            ),
            (
                json!({"schema": "dirgha.trust-store/v2", "keys": []}),
                TrustStoreError::UnsupportedSchema("dirgha.trust-store/v2".into()),
            ),
            (
                json!({"schema": TRUST_STORE_SCHEMA}),
                TrustStoreError::KeysNotAList,
            ),
            (
                json!({"schema": TRUST_STORE_SCHEMA, "keys": ["x"]}),
                TrustStoreError::EntryNotAnObject,
            ),
        ];
        for (document, expected) in cases {
            assert_eq!(parse_trust_store_document(&document).unwrap_err(), expected);
        }
    }

    #[test]
    fn key_defects_fail_closed() {
        let base = valid_document();
        let mutate = |field: &str, value: Value| {
            let mut document = base.clone();
            if value.is_null() {
                document["keys"][0].as_object_mut().unwrap().remove(field);
            } else {
                document["keys"][0][field] = value;
            }
            document
        };
        for (field, expected) in [
            ("key_id", TrustStoreError::InvalidKeyId),
            (
                "algorithm",
                TrustStoreError::UnsupportedAlgorithm("ML-DSA-44".into()),
            ),
            ("public_key", TrustStoreError::PublicKeyNotText),
            (
                "status",
                TrustStoreError::UnsupportedStatus("pending".into()),
            ),
        ] {
            let value = match field {
                "key_id" => json!("   "),
                "algorithm" => json!("ML-DSA-44"),
                "public_key" => json!(7),
                _ => json!("pending"),
            };
            assert_eq!(
                parse_trust_store_document(&mutate(field, value)).unwrap_err(),
                expected
            );
        }
        assert_eq!(
            parse_trust_store_document(&mutate("algorithm", Value::Null)).unwrap_err(),
            TrustStoreError::MissingKeyField("algorithm")
        );
        assert_eq!(
            parse_trust_store_document(&mutate("public_key", json!("not base64!"))).unwrap_err(),
            TrustStoreError::PublicKeyNotBase64
        );
        assert_eq!(
            parse_trust_store_document(&mutate("public_key", json!("AAAA"))).unwrap_err(),
            TrustStoreError::PublicKeyWrongLength
        );
        assert_eq!(
            parse_trust_store_document(&mutate("revoked_at", json!(5))).unwrap_err(),
            TrustStoreError::OptionalFieldNotString("revoked_at")
        );
        assert_eq!(
            parse_trust_store_document(&mutate("unknown_field", json!(1))).unwrap_err(),
            TrustStoreError::UnknownKeyFields("unknown_field".into())
        );
    }

    #[test]
    fn duplicate_ids_and_key_material_are_rejected() {
        let mut document = valid_document();
        let mut second = document["keys"][0].clone();
        second["key_id"] = json!("canonical-2026-02");
        document["keys"] = json!([document["keys"][0].clone(), second.clone()]);
        assert_eq!(
            parse_trust_store_document(&document).unwrap_err(),
            TrustStoreError::DuplicatePublicKey(
                "canonical-2026-01".into(),
                "canonical-2026-02".into()
            )
        );

        let mut duplicate_id = valid_document();
        duplicate_id["keys"] = json!([valid_document()["keys"][0].clone(), second]);
        // Same id, different key material: the duplicate id is reported first.
        duplicate_id["keys"][1]["key_id"] = json!("canonical-2026-01");
        duplicate_id["keys"][1]["public_key"] =
            json!("11l5O7wTooGagnx2rbb7qKSa7gB/SfLQmS2ZuCWtLEg=");
        assert_eq!(
            parse_trust_store_document(&duplicate_id).unwrap_err(),
            TrustStoreError::DuplicateKeyId("canonical-2026-01".into())
        );
    }

    #[test]
    fn json_entry_point_and_round_trip() {
        let keys = parse_trust_store_document(&valid_document()).unwrap();
        let text = serde_json::to_string(&trust_store_document(&keys)).unwrap();
        assert_eq!(parse_trust_store_json(&text).unwrap(), keys);
        for bad in [
            r#"{"schema":"dirgha.trust-store/v1","keys":NaN}"#,
            "not json",
        ] {
            assert!(matches!(
                parse_trust_store_json(bad),
                Err(TrustStoreError::InvalidJson(_))
            ));
        }
        assert_eq!(
            lookup_trusted_key(&keys, "canonical-2026-01"),
            Some(&keys[0])
        );
        assert_eq!(lookup_trusted_key(&keys, "absent"), None);
    }

    #[test]
    fn base64_encoder_matches_strict_decoder() {
        for length in 0..40usize {
            let bytes: Vec<u8> = (0..length).map(|index| (index * 7 + 3) as u8).collect();
            let encoded = base64_encode(&bytes);
            assert_eq!(decode_base64_strict(&encoded), Some(bytes), "{length}");
        }
    }
}
