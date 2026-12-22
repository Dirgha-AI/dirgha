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
//! [`TrustStore`] mirrors the TS class surface the verifier actually uses:
//! `lookup`, `findByPublicKey`, `list`, `activeKeys`, `revokedKeys`, `addKey`,
//! `revoke`, `toDict`, `fingerprint` and the resolver policy
//! (`unknown_key_id` / `key_revoked` / `key_not_yet_valid`, always Ed25519 by
//! construction).
//!
//! # Clock policy
//!
//! Both engines enforce the same explicit, deterministic key clock policy:
//! `not_before` / `revoked_at` are parsed as RFC 3339 instants (microsecond
//! precision) and compared against an injectable verification clock.
//! `status: "revoked"` stays authoritative; otherwise `revoked_at <= clock`
//! rejects as `key_revoked`, `not_before > clock` rejects as
//! `key_not_yet_valid`, and a malformed stamp rejects as
//! `invalid_key_timestamp`. Equality is a boundary: valid exactly at
//! `not_before`, revoked exactly at `revoked_at`. The default clock is the
//! system time; tests and the shared corpus always inject a fixed one. Receipt
//! age is a separate opt-in policy in [`crate::receipt`] and is never applied
//! here. Rotation *scheduling*, key discovery and network lookups are not
//! implemented in either engine.

use crate::receipt::{
    KeyClockError, ReceiptKeyRecord, ReceiptKeyStatus, decode_base64_strict,
    key_clock_error, parse_timestamp_micros, system_timestamp_micros,
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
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
    #[error("unknown key_id: {0}")]
    UnknownKeyId(String),
    #[error("cannot parse trust store: {0}")]
    InvalidJson(String),
}

/// Stable machine-readable code shared with the TS `TrustStoreError.code`, so
/// one vector corpus can assert the same rejection in both engines.
impl TrustStoreError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotAnObject => "not_an_object",
            Self::UnknownDocumentFields(_) => "unknown_document_fields",
            Self::UnsupportedSchema(_) => "unsupported_schema",
            Self::KeysNotAList => "keys_not_a_list",
            Self::EntryNotAnObject => "entry_not_an_object",
            Self::UnknownKeyFields(_) => "unknown_key_fields",
            Self::MissingKeyField(_) => "missing_key_field",
            Self::InvalidKeyId => "invalid_key_id",
            Self::UnsupportedAlgorithm(_) => "unsupported_algorithm",
            Self::PublicKeyNotText => "public_key_not_text",
            Self::PublicKeyNotBase64 => "public_key_not_base64",
            Self::PublicKeyWrongLength => "public_key_wrong_length",
            Self::UnsupportedStatus(_) => "unsupported_status",
            Self::OptionalFieldNotString(_) => "optional_field_not_string",
            Self::DuplicateKeyId(_) => "duplicate_key_id",
            Self::DuplicatePublicKey(_, _) => "duplicate_public_key",
            Self::UnknownKeyId(_) => "unknown_key_id",
            Self::InvalidJson(_) => "invalid_json",
        }
    }
}

/// One parsed trust-store entry: the verifier's [`ReceiptKeyRecord`] (which
/// carries `not_before` / `revoked_at`) plus `revocation_reason`. The clock
/// policy reads the record fields; see the module docs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedKey {
    record: ReceiptKeyRecord,
    revocation_reason: Option<String>,
}

impl TrustedKey {
    pub fn key_id(&self) -> &str {
        &self.record.key_id
    }

    pub fn public_key(&self) -> &[u8; 32] {
        &self.record.public_key
    }

    pub fn status(&self) -> ReceiptKeyStatus {
        self.record.status
    }

    pub fn not_before(&self) -> Option<&str> {
        self.record.not_before.as_deref()
    }

    pub fn revoked_at(&self) -> Option<&str> {
        self.record.revoked_at.as_deref()
    }

    pub fn revocation_reason(&self) -> Option<&str> {
        self.revocation_reason.as_deref()
    }

    pub fn record(&self) -> &ReceiptKeyRecord {
        &self.record
    }
}

/// The resolver policy in one call: a known key that is valid at the clock, or
/// a named failure. Mirrors the resolver branch of TS
/// `verifyEd25519WithTrust` — lookup first, then status, then the clock
/// policy; the algorithm is Ed25519 by construction because the parser admits
/// nothing else.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum TrustResolveError {
    #[error("unknown_key_id: '{0}' is not in the trust store")]
    UnknownKeyId(String),
    #[error("key_revoked: '{0}' is revoked")]
    KeyRevoked(String),
    #[error("key_not_yet_valid: '{0}' is before its not_before")]
    KeyNotYetValid(String),
    #[error("invalid_key_timestamp: '{0}' has an unparseable not_before/revoked_at")]
    InvalidKeyTimestamp(String),
    #[error("invalid_clock: '{0}' is not an RFC 3339 timestamp")]
    InvalidClock(String),
}

impl TrustResolveError {
    /// The TS-compatible failure reason (stable, machine-readable).
    pub fn reason(&self) -> &'static str {
        match self {
            Self::UnknownKeyId(_) => "unknown_key_id",
            Self::KeyRevoked(_) => "key_revoked",
            Self::KeyNotYetValid(_) => "key_not_yet_valid",
            Self::InvalidKeyTimestamp(_) => "invalid_key_timestamp",
            Self::InvalidClock(_) => "invalid_clock",
        }
    }
}

/// In-memory `dirgha.trust-store/v1` store: the Rust mirror of the TS
/// `TrustStore` class minus wall-clock behaviour. Insertion keeps the store
/// self-consistent (unique ids, unique key material) so a resolver can never be
/// tricked by a shadowed id.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TrustStore {
    keys: Vec<TrustedKey>,
}

impl TrustStore {
    /// Parse a `dirgha.trust-store/v1` document. Fails closed on any structural
    /// or encoding defect; never panics on hostile input.
    pub fn from_document(document: &Value) -> Result<Self, TrustStoreError> {
        Ok(Self { keys: parse_trust_store_keys(document)? })
    }

    /// Parse trust-store JSON text (see [`parse_trust_store_json`]).
    pub fn from_json(text: &str) -> Result<Self, TrustStoreError> {
        let document: Value = serde_json::from_str(text)
            .map_err(|error| TrustStoreError::InvalidJson(error.to_string()))?;
        Self::from_document(&document)
    }

    pub fn keys(&self) -> &[TrustedKey] {
        &self.keys
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    /// TS `lookup`: the entry for this id, whatever its status.
    pub fn lookup(&self, key_id: &str) -> Option<&TrustedKey> {
        self.keys.iter().find(|key| key.key_id() == key_id)
    }

    /// TS `findByPublicKey`: trusted material for a legacy embedded-key record.
    pub fn find_by_public_key(&self, public_key: &[u8; 32]) -> Option<&TrustedKey> {
        self.keys.iter().find(|key| key.public_key() == public_key)
    }

    /// TS `activeKeys`.
    pub fn active_keys(&self) -> impl Iterator<Item = &TrustedKey> {
        self.keys.iter().filter(|key| key.status() == ReceiptKeyStatus::Active)
    }

    /// TS `revokedKeys`.
    pub fn revoked_keys(&self) -> impl Iterator<Item = &TrustedKey> {
        self.keys.iter().filter(|key| key.status() == ReceiptKeyStatus::Revoked)
    }

    /// Resolve an id for verification at the current wall clock: unknown ids,
    /// revoked keys and time-invalid keys are named failures, never a fallback
    /// to other trusted material. Use [`TrustStore::resolve_at`] for a
    /// deterministic clock.
    pub fn resolve(&self, key_id: &str) -> Result<&ReceiptKeyRecord, TrustResolveError> {
        self.resolve_at_micros(key_id, system_timestamp_micros())
    }

    /// Resolve at an injected RFC 3339 clock (see the module clock policy).
    pub fn resolve_at(&self, key_id: &str, clock: &str) -> Result<&ReceiptKeyRecord, TrustResolveError> {
        let clock_micros = parse_timestamp_micros(clock)
            .ok_or_else(|| TrustResolveError::InvalidClock(clock.to_owned()))?;
        self.resolve_at_micros(key_id, clock_micros)
    }

    fn resolve_at_micros(
        &self,
        key_id: &str,
        clock_micros: i64,
    ) -> Result<&ReceiptKeyRecord, TrustResolveError> {
        let key = self
            .lookup(key_id)
            .ok_or_else(|| TrustResolveError::UnknownKeyId(key_id.to_owned()))?;
        if key.status() == ReceiptKeyStatus::Revoked {
            return Err(TrustResolveError::KeyRevoked(key.key_id().to_owned()));
        }
        match key_clock_error(key.record(), clock_micros) {
            Some(KeyClockError::InvalidTimestamp) => {
                Err(TrustResolveError::InvalidKeyTimestamp(key.key_id().to_owned()))
            }
            Some(KeyClockError::Revoked) => {
                Err(TrustResolveError::KeyRevoked(key.key_id().to_owned()))
            }
            Some(KeyClockError::NotYetValid) => {
                Err(TrustResolveError::KeyNotYetValid(key.key_id().to_owned()))
            }
            None => Ok(key.record()),
        }
    }

    /// TS `addKey`: insert a new active key, optionally with a `not_before`
    /// stamp (enforced by the clock policy). Duplicate ids and duplicate
    /// material are rejected, exactly like the constructor.
    pub fn add_key(
        &mut self,
        key_id: &str,
        public_key: [u8; 32],
        not_before: Option<&str>,
    ) -> Result<&TrustedKey, TrustStoreError> {
        if key_id.trim().is_empty() {
            return Err(TrustStoreError::InvalidKeyId);
        }
        let mut record = ReceiptKeyRecord::active(key_id, public_key);
        record.not_before = not_before.map(str::to_owned);
        let key = TrustedKey { record, revocation_reason: None };
        self.insert(key)?;
        Ok(self.keys.last().expect("insert pushed the key"))
    }

    /// TS `revoke`: mark a key revoked. TS defaults `at` to the wall clock;
    /// this stays pure and takes the timestamp, so callers that want a clock
    /// policy own it.
    pub fn revoke(
        &mut self,
        key_id: &str,
        at: Option<&str>,
        reason: Option<&str>,
    ) -> Result<&TrustedKey, TrustStoreError> {
        let index = self
            .keys
            .iter()
            .position(|key| key.key_id() == key_id)
            .ok_or_else(|| TrustStoreError::UnknownKeyId(key_id.to_owned()))?;
        let key = &mut self.keys[index];
        key.record.status = ReceiptKeyStatus::Revoked;
        if let Some(at) = at {
            key.record.revoked_at = Some(at.to_owned());
        }
        key.revocation_reason = reason.map(str::to_owned);
        Ok(&self.keys[index])
    }

    /// TS `toDict`: the canonical document, omitting absent metadata.
    pub fn to_document(&self) -> Value {
        let entries: Vec<Value> = self
            .keys
            .iter()
            .map(|key| {
                let mut entry = Map::new();
                entry.insert("algorithm".into(), Value::from(crate::receipt::RECEIPT_ALGORITHM_ED25519));
                entry.insert("key_id".into(), Value::from(key.key_id().to_owned()));
                entry.insert("public_key".into(), Value::from(base64_encode(key.public_key())));
                entry.insert(
                    "status".into(),
                    Value::from(match key.status() {
                        ReceiptKeyStatus::Active => "active",
                        ReceiptKeyStatus::Revoked => "revoked",
                    }),
                );
                for (field, value) in [
                    ("not_before", key.not_before()),
                    ("revoked_at", key.revoked_at()),
                    ("revocation_reason", key.revocation_reason()),
                ] {
                    if let Some(value) = value {
                        entry.insert(field.into(), Value::from(value.to_owned()));
                    }
                }
                Value::Object(entry)
            })
            .collect();
        let mut document = Map::new();
        document.insert("schema".into(), Value::from(TRUST_STORE_SCHEMA));
        document.insert("keys".into(), Value::Array(entries));
        Value::Object(document)
    }

    /// TS `fingerprint`: `key:sha256:<hex of the raw 32 bytes>`.
    pub fn fingerprint(&self, key_id: &str) -> Option<String> {
        let key = self.lookup(key_id)?;
        let digest = Sha256::digest(key.public_key());
        Some(format!("key:sha256:{}", hex::encode(digest)))
    }

    /// The key slice [`crate::receipt::verify_canonical_receipt`] consumes.
    pub fn records(&self) -> Vec<ReceiptKeyRecord> {
        self.keys.iter().map(|key| key.record.clone()).collect()
    }

    fn insert(&mut self, key: TrustedKey) -> Result<(), TrustStoreError> {
        if self.lookup(key.key_id()).is_some() {
            return Err(TrustStoreError::DuplicateKeyId(key.key_id().to_owned()));
        }
        if let Some(existing) = self.find_by_public_key(key.public_key()) {
            return Err(TrustStoreError::DuplicatePublicKey(
                existing.key_id().to_owned(),
                key.key_id().to_owned(),
            ));
        }
        self.keys.push(key);
        Ok(())
    }
}

/// Parse a `dirgha.trust-store/v1` document into the key slice the receipt
/// verifier consumes. Thin wrapper over [`TrustStore::from_document`] for
/// callers that only need records; never panics on hostile input.
pub fn parse_trust_store_document(
    document: &Value,
) -> Result<Vec<ReceiptKeyRecord>, TrustStoreError> {
    Ok(TrustStore::from_document(document)?.records())
}

fn parse_trust_store_keys(document: &Value) -> Result<Vec<TrustedKey>, TrustStoreError> {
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

    let mut store = TrustStore::default();
    for entry in entries {
        store.insert(parse_trusted_key(entry)?)?;
    }
    Ok(store.keys)
}

/// Parse trust-store JSON text. Invalid JSON (including `NaN`/`Infinity`) fails
/// closed with [`TrustStoreError::InvalidJson`].
pub fn parse_trust_store_json(text: &str) -> Result<Vec<ReceiptKeyRecord>, TrustStoreError> {
    let document: Value = serde_json::from_str(text)
        .map_err(|error| TrustStoreError::InvalidJson(error.to_string()))?;
    parse_trust_store_document(&document)
}

fn optional_string(object: &Map<String, Value>, field: &str) -> Option<String> {
    object.get(field).and_then(Value::as_str).map(str::to_owned)
}

fn parse_trusted_key(entry: &Value) -> Result<TrustedKey, TrustStoreError> {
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
    // Validated on the trimmed value but stored verbatim, exactly like TS: a
    // padded id stays padded, so it can never shadow the unpadded one.
    let key_id = object["key_id"]
        .as_str()
        .filter(|key_id| !key_id.trim().is_empty())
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
    Ok(TrustedKey {
        record: ReceiptKeyRecord {
            key_id,
            public_key,
            status,
            not_before: optional_string(object, "not_before"),
            revoked_at: optional_string(object, "revoked_at"),
        },
        revocation_reason: optional_string(object, "revocation_reason"),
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
            for (field, value) in [
                ("not_before", key.not_before.as_deref()),
                ("revoked_at", key.revoked_at.as_deref()),
            ] {
                if let Some(value) = value {
                    entry.insert(field.into(), Value::from(value.to_owned()));
                }
            }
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
