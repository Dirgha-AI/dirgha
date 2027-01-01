//! Hash-chained receipt ledger entries, signed Merkle checkpoints and offline
//! tamper / truncation / reorder verification.
//!
//! Rust mirror of `src/receipts/chain.ts`. One ledger entry wraps one canonical
//! `dirgha.receipt/v1` receipt:
//!
//! ```text
//! entry_hash = SHA-256(JCS({schema, seq, prev_hash, receipt}))
//! prev_hash  = null at seq 0, the previous entry_hash afterwards
//! ```
//!
//! A `dirgha.receipt-checkpoint/v1` checkpoint signs an RFC 6962 Merkle root
//! over the canonical entry leaves plus the digest of the previous checkpoint,
//! so truncation, reordering and split views are detectable offline.
//!
//! # Fail-closed, TS-compatible reasons
//!
//! Verification never panics and never weakens a check to produce a verdict.
//! Error strings are byte-identical to the TS implementation
//! (`entry[1]: prev_hash mismatch`, `truncated: checkpoint covers 3 entries but
//! only 2 are present`, ...), and the shared corpus in
//! `src/receipts/vectors/receipt-chain-v1.json` asserts that equality from both
//! languages.
//!
//! # Scope
//!
//! This slice covers the canonical chain, Merkle roots/checkpoints,
//! inclusion/consistency proofs, duplicate-receipt rejection and the
//! fail-closed tail check against a smaller signed checkpoint. The opt-in
//! `expected` payload binding remains TS-only; it is a receipt-verification
//! option, not ledger semantics.

use crate::jcs::{canonicalize, canonical_sha256_hex, JcsError};
use crate::merkle::{
    consistency_proof as build_tree_consistency_proof, inclusion_proof as build_tree_inclusion_proof,
    merkle_root, proof_from_hex, proof_to_hex, verify_consistency, verify_inclusion, MerkleTree,
};
use crate::receipt::{
    decode_base64_strict, key_clock_error, parse_timestamp_micros, verify_canonical_receipt_at,
    KeyClockError, ReceiptKeyRecord, ReceiptKeyStatus,
};
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use thiserror::Error;

/// Ledger entry schema identifier.
pub const CHAIN_ENTRY_SCHEMA: &str = "dirgha.receipt-chain-entry/v1";
/// Signed checkpoint schema identifier.
pub const CHECKPOINT_SCHEMA: &str = "dirgha.receipt-checkpoint/v1";
/// The only checkpoint signature algorithm.
pub const CHECKPOINT_ALGORITHM_ED25519: &str = "Ed25519";

const CHECKPOINT_REQUIRED_FIELDS: [&str; 9] = [
    "schema",
    "epoch",
    "tree_size",
    "merkle_root",
    "issued_at",
    "previous_checkpoint_sha256",
    "key_id",
    "algorithm",
    "signature",
];

/// One hash-chained ledger entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChainEntry {
    pub schema: String,
    pub seq: u64,
    pub prev_hash: Option<String>,
    pub receipt: Value,
    pub entry_hash: String,
}

/// Optional Dirgha Witness anchor carried inside a checkpoint (and covered by
/// its signature).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptAnchor {
    pub scheme: String,
    pub reference: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchored_at: Option<String>,
}

/// A checkpoint body before signing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnsignedCheckpoint {
    pub schema: String,
    pub epoch: u64,
    pub tree_size: u64,
    pub merkle_root: String,
    pub issued_at: String,
    pub previous_checkpoint_sha256: Option<String>,
    pub key_id: String,
    pub algorithm: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor: Option<ReceiptAnchor>,
}

/// A signed epoch head.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReceiptCheckpoint {
    pub schema: String,
    pub epoch: u64,
    pub tree_size: u64,
    pub merkle_root: String,
    pub issued_at: String,
    pub previous_checkpoint_sha256: Option<String>,
    pub key_id: String,
    pub algorithm: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor: Option<ReceiptAnchor>,
    pub signature: String,
}

impl UnsignedCheckpoint {
    fn to_value(&self) -> Value {
        serde_json::to_value(self).expect("checkpoint structs always serialize")
    }
}

impl ReceiptCheckpoint {
    /// Canonical JSON value of the signed checkpoint, signature included.
    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).expect("checkpoint structs always serialize")
    }
}

/// Options for [`create_checkpoint`].
#[derive(Debug, Clone)]
pub struct CreateCheckpointOptions<'a> {
    pub epoch: u64,
    pub issued_at: &'a str,
    /// The previous signed checkpoint; its digest becomes the link.
    pub previous_checkpoint: Option<&'a Value>,
    /// Or a pre-computed previous-checkpoint digest (64 lowercase hex).
    pub previous_checkpoint_sha256: Option<&'a str>,
    pub anchor: Option<ReceiptAnchor>,
}

impl<'a> CreateCheckpointOptions<'a> {
    /// Epoch 0, no previous link, no anchor.
    pub fn new(issued_at: &'a str) -> Self {
        Self {
            epoch: 0,
            issued_at,
            previous_checkpoint: None,
            previous_checkpoint_sha256: None,
            anchor: None,
        }
    }
}

/// Construction failures. Verification itself returns a verdict, never `Err`.
#[derive(Debug, Error, PartialEq)]
pub enum ChainError {
    #[error("{0}")]
    Invalid(&'static str),
    #[error("canonicalization failed: {0}")]
    Canonicalization(#[from] JcsError),
}

/// Verdict for a chain or checkpoint chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainVerificationResult {
    pub ok: bool,
    pub errors: Vec<String>,
    pub verified: usize,
    pub state: &'static str,
}

/// Verdict for one checkpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointVerification {
    pub ok: bool,
    pub reason: String,
    pub key_id: Option<String>,
    pub algorithm: Option<&'static str>,
    pub trust: &'static str,
    pub state: &'static str,
    pub tree_size: Option<u64>,
    pub merkle_root: Option<String>,
}

/// Anchor presence and optional verification result on a ledger.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnchorStatus {
    pub present: bool,
    pub verified: Option<bool>,
}

/// Verdict for a whole ledger (chain + optional checkpoint + optional anchor).
#[derive(Debug, Clone, PartialEq)]
pub struct LedgerVerificationResult {
    pub ok: bool,
    pub errors: Vec<String>,
    pub verified: usize,
    pub total: usize,
    pub truncated: bool,
    pub truncation_unchecked: bool,
    pub state: &'static str,
    pub chain: ChainVerificationResult,
    pub checkpoint: Option<CheckpointVerification>,
    pub anchor: Option<AnchorStatus>,
}

fn fail_checkpoint(reason: impl Into<String>) -> CheckpointVerification {
    CheckpointVerification {
        ok: false,
        reason: reason.into(),
        key_id: None,
        algorithm: None,
        trust: "untrusted",
        state: "failed",
        tree_size: None,
        merkle_root: None,
    }
}

fn valid_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn js_safe_u64(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    if !number.is_finite() || number < 0.0 || number.fract() != 0.0 {
        return None;
    }
    // Number.isSafeInteger upper bound.
    if number > 9_007_199_254_740_991.0 {
        return None;
    }
    Some(number as u64)
}

fn non_empty(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

/// Canonical bytes of a chain entry (also the Merkle leaf preimage).
pub fn entry_leaf_bytes(entry: &Value) -> Result<Vec<u8>, JcsError> {
    Ok(canonicalize(entry)?.into_bytes())
}

fn chain_entry_hash_value(seq: &Value, prev: &Value, receipt: &Value) -> Result<String, JcsError> {
    let mut object = Map::new();
    object.insert("schema".to_string(), json!(CHAIN_ENTRY_SCHEMA));
    object.insert("seq".to_string(), seq.clone());
    object.insert("prev_hash".to_string(), prev.clone());
    object.insert("receipt".to_string(), receipt.clone());
    canonical_sha256_hex(&Value::Object(object))
}

/// `SHA-256(JCS({schema, seq, prev_hash, receipt}))`.
pub fn chain_entry_hash(
    seq: u64,
    prev_hash: Option<&str>,
    receipt: &Value,
) -> Result<String, JcsError> {
    chain_entry_hash_value(
        &json!(seq),
        &match prev_hash {
            Some(value) => json!(value),
            None => Value::Null,
        },
        receipt,
    )
}

/// Build one entry with its computed `entry_hash`.
pub fn create_chain_entry(
    receipt: &Value,
    seq: u64,
    prev_hash: Option<&str>,
) -> Result<ChainEntry, JcsError> {
    Ok(ChainEntry {
        schema: CHAIN_ENTRY_SCHEMA.to_string(),
        seq,
        prev_hash: prev_hash.map(str::to_owned),
        receipt: receipt.clone(),
        entry_hash: chain_entry_hash(seq, prev_hash, receipt)?,
    })
}

/// Build a chain over `receipts`; `prev_hash` starts as `null`.
pub fn create_receipt_chain(receipts: &[Value]) -> Result<Vec<ChainEntry>, JcsError> {
    let mut entries = Vec::with_capacity(receipts.len());
    let mut prev: Option<String> = None;
    for (index, receipt) in receipts.iter().enumerate() {
        let entry = create_chain_entry(receipt, index as u64, prev.as_deref())?;
        prev = Some(entry.entry_hash.clone());
        entries.push(entry);
    }
    Ok(entries)
}

/// Chain entries as JSON values, ready for the verifier or a corpus.
pub fn entries_to_values(entries: &[ChainEntry]) -> Value {
    Value::Array(
        entries
            .iter()
            .map(|entry| entry.to_value())
            .collect::<Vec<Value>>(),
    )
}

impl ChainEntry {
    /// This entry as a JSON value.
    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).expect("chain entries always serialize")
    }
}

/// Mirror of `detectFormat(receipt) === "canonical"` for chain purposes: the
/// receipt must be an object with `schema: "dirgha.receipt/v1"` and no legacy
/// overlap field.
fn is_canonical_receipt(receipt: &Value) -> bool {
    match receipt.as_object() {
        Some(object) => {
            object.get("schema").and_then(Value::as_str) == Some("dirgha.receipt/v1")
                && !object.contains_key("scheme")
                && !object.contains_key("head_hash")
                && !object.contains_key("public_key")
        }
        None => false,
    }
}

/// Verify chain links and every embedded canonical receipt at an injected
/// clock. Never panics and never silently skips an entry.
pub fn verify_chain_at(
    entries: &[Value],
    keys: &[ReceiptKeyRecord],
    clock_micros: i64,
) -> ChainVerificationResult {
    let mut errors = Vec::new();
    let mut verified = 0usize;
    let mut prev_hash: Option<String> = None;
    let mut sequences: std::collections::HashMap<u64, usize> = std::collections::HashMap::new();
    let mut nonces: std::collections::HashMap<String, usize> = std::collections::HashMap::new();

    for (index, raw) in entries.iter().enumerate() {
        let Some(object) = raw.as_object() else {
            errors.push(format!("entry[{index}]: malformed entry"));
            prev_hash = None;
            continue;
        };
        if object.get("schema").and_then(Value::as_str) != Some(CHAIN_ENTRY_SCHEMA) {
            errors.push(format!("entry[{index}]: unsupported chain entry schema"));
        }
        let seq = object.get("seq");
        let seq_is_index = seq
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && value.fract() == 0.0)
            .map(|value| value == index as f64)
            .unwrap_or(false);
        if !seq_is_index {
            errors.push(format!("entry[{index}]: sequence mismatch (expected {index})"));
        }
        if let Some(sequence) = seq.and_then(js_safe_u64) {
            match sequences.get(&sequence) {
                Some(first) => errors.push(format!(
                    "entry[{index}]: duplicate_receipt (sequence {sequence} already used at entry[{first}])"
                )),
                None => {
                    sequences.insert(sequence, index);
                }
            }
        }
        let expected_prev = if index == 0 { None } else { prev_hash.clone() };
        let raw_prev = match object.get("prev_hash") {
            Some(Value::Null) => Some(None),
            Some(Value::String(value)) => Some(Some(value.clone())),
            _ => None,
        };
        if raw_prev.as_ref() != Some(&expected_prev) {
            errors.push(format!("entry[{index}]: prev_hash mismatch"));
        }
        let entry_hash = object.get("entry_hash").and_then(Value::as_str);
        if entry_hash.map(valid_hex64) != Some(true) {
            errors.push(format!("entry[{index}]: invalid entry_hash"));
        }
        let receipt = object.get("receipt").cloned().unwrap_or(Value::Null);
        if !is_canonical_receipt(&receipt) {
            errors.push(format!(
                "entry[{index}]: receipt is not canonical dirgha.receipt/v1"
            ));
        } else {
            let seq_for_hash = match seq {
                Some(value) if value.is_number() => value.clone(),
                _ => json!(index),
            };
            let prev_for_hash = match object.get("prev_hash") {
                Some(value @ (Value::Null | Value::String(_))) => value.clone(),
                _ => match &expected_prev {
                    Some(value) => json!(value),
                    None => Value::Null,
                },
            };
            match chain_entry_hash_value(&seq_for_hash, &prev_for_hash, &receipt) {
                Ok(expected_hash) => {
                    if entry_hash != Some(expected_hash.as_str()) {
                        errors.push(format!("entry[{index}]: entry_hash mismatch"));
                    }
                }
                Err(_) => errors.push(format!("entry[{index}]: entry_hash mismatch")),
            }
            match verify_canonical_receipt_at(&receipt, keys, clock_micros, None) {
                Ok(_) => verified += 1,
                Err(error) => errors.push(format!("entry[{index}]: receipt {}", error.reason())),
            }
            if let Some(nonce) = receipt
                .get("nonce")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                match nonces.get(nonce) {
                    Some(first) => errors.push(format!(
                        "entry[{index}]: duplicate_receipt (receipt nonce already used at entry[{first}])"
                    )),
                    None => {
                        nonces.insert(nonce.to_owned(), index);
                    }
                }
            }
        }
        prev_hash = entry_hash
            .filter(|value| valid_hex64(value))
            .map(str::to_owned);
    }

    let ok = errors.is_empty() && verified == entries.len();
    ChainVerificationResult {
        ok,
        errors,
        verified,
        state: if ok { "verified" } else { "failed" },
    }
}

/// Verify a chain at the current wall clock.
pub fn verify_chain(entries: &[Value], keys: &[ReceiptKeyRecord]) -> ChainVerificationResult {
    verify_chain_at(entries, keys, crate::receipt::system_timestamp_micros())
}

/// Verify a chain at an injected RFC 3339 clock; a malformed clock fails every
/// receipt closed with `invalid_clock`.
pub fn verify_chain_with_clock(
    entries: &[Value],
    keys: &[ReceiptKeyRecord],
    clock: &str,
) -> ChainVerificationResult {
    let clock_micros = match parse_timestamp_micros(clock) {
        Some(value) => value,
        None => {
            let errors = if entries.is_empty() {
                Vec::new()
            } else {
                vec![format!("entry[0]: receipt invalid_clock")]
            };
            return ChainVerificationResult {
                ok: errors.is_empty(),
                errors,
                verified: 0,
                state: if entries.is_empty() { "verified" } else { "failed" },
            };
        }
    };
    verify_chain_at(entries, keys, clock_micros)
}

/// Digest of a signed checkpoint: `sha256(JCS(checkpoint))`, signature
/// included.
pub fn checkpoint_digest(checkpoint: &Value) -> Result<String, JcsError> {
    canonical_sha256_hex(checkpoint)
}

fn validate_anchor(anchor: &Value) -> bool {
    let Some(object) = anchor.as_object() else {
        return false;
    };
    if object
        .get("scheme")
        .and_then(Value::as_str)
        .map(str::is_empty)
        != Some(false)
    {
        return false;
    }
    if object
        .get("reference")
        .and_then(Value::as_str)
        .map(str::is_empty)
        != Some(false)
    {
        return false;
    }
    match object.get("anchored_at") {
        None => true,
        Some(value) => value.as_str().map(str::is_empty) == Some(false),
    }
}

/// Build the unsigned checkpoint over `entries`.
pub fn create_checkpoint(
    entries: &[Value],
    key_id: &str,
    options: &CreateCheckpointOptions<'_>,
) -> Result<UnsignedCheckpoint, ChainError> {
    if key_id.trim().is_empty() {
        return Err(ChainError::Invalid("keyId must be a non-empty string"));
    }
    if options.issued_at.is_empty() {
        return Err(ChainError::Invalid("issuedAt must be a non-empty string"));
    }
    let previous = if let Some(previous) = options.previous_checkpoint {
        Some(checkpoint_digest(previous)?)
    } else if let Some(previous) = options.previous_checkpoint_sha256 {
        if !valid_hex64(previous) {
            return Err(ChainError::Invalid(
                "previousCheckpointSha256 must be 64 lowercase hex characters",
            ));
        }
        Some(previous.to_owned())
    } else {
        None
    };
    let leaves = entries
        .iter()
        .map(entry_leaf_bytes)
        .collect::<Result<Vec<_>, _>>()?;
    let root = merkle_root(&leaves);
    Ok(UnsignedCheckpoint {
        schema: CHECKPOINT_SCHEMA.to_string(),
        epoch: options.epoch,
        tree_size: entries.len() as u64,
        merkle_root: hex::encode(root),
        issued_at: options.issued_at.to_string(),
        previous_checkpoint_sha256: previous,
        key_id: key_id.to_string(),
        algorithm: CHECKPOINT_ALGORITHM_ED25519.to_string(),
        anchor: options.anchor.clone(),
    })
}

fn encode_base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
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

/// Sign a checkpoint over `JCS(checkpoint without signature)`.
pub fn sign_checkpoint(
    checkpoint: &UnsignedCheckpoint,
    signing_key: &SigningKey,
) -> Result<ReceiptCheckpoint, ChainError> {
    if checkpoint.schema != CHECKPOINT_SCHEMA {
        return Err(ChainError::Invalid("unsupported checkpoint schema"));
    }
    let message = canonicalize(&checkpoint.to_value())?;
    let signature = signing_key.sign(message.as_bytes());
    Ok(ReceiptCheckpoint {
        schema: checkpoint.schema.clone(),
        epoch: checkpoint.epoch,
        tree_size: checkpoint.tree_size,
        merkle_root: checkpoint.merkle_root.clone(),
        issued_at: checkpoint.issued_at.clone(),
        previous_checkpoint_sha256: checkpoint.previous_checkpoint_sha256.clone(),
        key_id: checkpoint.key_id.clone(),
        algorithm: checkpoint.algorithm.clone(),
        anchor: checkpoint.anchor.clone(),
        signature: encode_base64(&signature.to_bytes()),
    })
}

fn checkpoint_fail(reason: &str, key_id: Option<String>) -> CheckpointVerification {
    CheckpointVerification {
        key_id,
        ..fail_checkpoint(reason)
    }
}

/// Verify a signed checkpoint's shape, signature and key trust at an injected
/// clock. Order and reason names match `verifyCheckpoint` in TS.
pub fn verify_checkpoint_at(
    checkpoint: &Value,
    keys: &[ReceiptKeyRecord],
    clock_micros: i64,
    expected_key_id: Option<&str>,
) -> CheckpointVerification {
    let Some(object) = checkpoint.as_object() else {
        return fail_checkpoint("malformed_checkpoint");
    };
    let has_required = CHECKPOINT_REQUIRED_FIELDS
        .iter()
        .all(|field| object.contains_key(*field));
    let only_allowed = object
        .keys()
        .all(|key| CHECKPOINT_REQUIRED_FIELDS.contains(&key.as_str()) || key == "anchor");
    if !has_required || !only_allowed {
        return fail_checkpoint("malformed_checkpoint");
    }
    if object.get("schema").and_then(Value::as_str) != Some(CHECKPOINT_SCHEMA) {
        return fail_checkpoint("unsupported_schema");
    }
    if object.get("algorithm").and_then(Value::as_str) != Some(CHECKPOINT_ALGORITHM_ED25519) {
        return fail_checkpoint("unsupported_algorithm");
    }
    let (Some(_epoch), Some(tree_size)) = (
        js_safe_u64(&object["epoch"]),
        js_safe_u64(&object["tree_size"]),
    ) else {
        return fail_checkpoint("malformed_checkpoint");
    };
    let merkle_root = match object.get("merkle_root").and_then(Value::as_str) {
        Some(value) if valid_hex64(value) => value.to_owned(),
        _ => return fail_checkpoint("malformed_checkpoint"),
    };
    if non_empty(&object["issued_at"]).is_none() {
        return fail_checkpoint("malformed_checkpoint");
    }
    match &object["previous_checkpoint_sha256"] {
        Value::Null => {}
        Value::String(value) if valid_hex64(value) => {}
        _ => return fail_checkpoint("malformed_checkpoint"),
    }
    let key_id = match object.get("key_id").and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() => value.to_owned(),
        _ => return fail_checkpoint("malformed_checkpoint"),
    };
    if let Some(anchor) = object.get("anchor") {
        if !validate_anchor(anchor) {
            return fail_checkpoint("malformed_checkpoint");
        }
    }
    let signature_text = match object.get("signature").and_then(Value::as_str) {
        Some(value) if is_base64_signature(value) => value,
        _ => return checkpoint_fail("signature_invalid", Some(key_id)),
    };
    let signature_bytes = match decode_base64_strict(signature_text) {
        Some(bytes) if bytes.len() == 64 => bytes,
        _ => return checkpoint_fail("signature_invalid", Some(key_id)),
    };
    if let Some(expected) = expected_key_id {
        if expected != key_id {
            return checkpoint_fail("key_id_mismatch", Some(key_id));
        }
    }
    let record = match keys.iter().find(|record| record.key_id == key_id) {
        Some(record) => record,
        None => return checkpoint_fail("unknown_key_id", Some(key_id)),
    };
    if record.status == ReceiptKeyStatus::Revoked {
        return checkpoint_fail("key_revoked", Some(record.key_id.clone()));
    }
    match key_clock_error(record, clock_micros) {
        Some(KeyClockError::InvalidTimestamp) => {
            return checkpoint_fail("invalid_key_timestamp", Some(record.key_id.clone()))
        }
        Some(KeyClockError::Revoked) => {
            return checkpoint_fail("key_revoked", Some(record.key_id.clone()))
        }
        Some(KeyClockError::NotYetValid) => {
            return checkpoint_fail("key_not_yet_valid", Some(record.key_id.clone()))
        }
        None => {}
    }
    let mut unsigned = object.clone();
    unsigned.remove("signature");
    let message = match canonicalize(&Value::Object(unsigned)) {
        Ok(message) => message,
        Err(_) => return checkpoint_fail("signature_invalid", Some(key_id)),
    };
    let verifying_key = match ed25519_dalek::VerifyingKey::from_bytes(&record.public_key) {
        Ok(key) => key,
        Err(_) => return checkpoint_fail("signature_invalid", Some(key_id)),
    };
    let signature_array: [u8; 64] = match signature_bytes.try_into() {
        Ok(bytes) => bytes,
        Err(_) => return checkpoint_fail("signature_invalid", Some(key_id)),
    };
    if verifying_key
        .verify_strict(
            message.as_bytes(),
            &ed25519_dalek::Signature::from_bytes(&signature_array),
        )
        .is_err()
    {
        return checkpoint_fail("signature_invalid", Some(key_id));
    }
    CheckpointVerification {
        ok: true,
        reason: "ok".to_string(),
        key_id: Some(record.key_id.clone()),
        algorithm: Some(CHECKPOINT_ALGORITHM_ED25519),
        trust: "ed25519-verified",
        state: "verified",
        tree_size: Some(tree_size),
        merkle_root: Some(merkle_root),
    }
}

/// Verify a checkpoint at the current wall clock.
pub fn verify_checkpoint(
    checkpoint: &Value,
    keys: &[ReceiptKeyRecord],
) -> CheckpointVerification {
    verify_checkpoint_at(
        checkpoint,
        keys,
        crate::receipt::system_timestamp_micros(),
        None,
    )
}

fn is_base64_signature(value: &str) -> bool {
    value.len() == 88
        && value.ends_with("==")
        && value
            .bytes()
            .take(86)
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
}

/// Verify a sequence of checkpoints and their previous-digest links at an
/// injected clock.
pub fn verify_checkpoint_chain_at(
    checkpoints: &[Value],
    keys: &[ReceiptKeyRecord],
    clock_micros: i64,
    expected_key_id: Option<&str>,
) -> ChainVerificationResult {
    let mut errors = Vec::new();
    let mut verified = 0usize;
    let mut previous: Option<Value> = None;

    for (index, raw) in checkpoints.iter().enumerate() {
        let result = verify_checkpoint_at(raw, keys, clock_micros, expected_key_id);
        if !result.ok {
            errors.push(format!("checkpoint[{index}]: {}", result.reason));
            previous = None;
            continue;
        }
        if let Some(previous) = &previous {
            let digest = checkpoint_digest(previous).ok();
            let stored = raw.get("previous_checkpoint_sha256").cloned().unwrap_or(Value::Null);
            let link_ok = match (&digest, &stored) {
                (Some(digest), Value::String(stored)) => digest == stored,
                _ => false,
            };
            if !link_ok {
                errors.push(format!(
                    "checkpoint[{index}]: previous_checkpoint_sha256 mismatch"
                ));
            }
            let previous_epoch = js_safe_u64(&previous["epoch"]).unwrap_or(0);
            let epoch = js_safe_u64(&raw["epoch"]).unwrap_or(0);
            if epoch <= previous_epoch {
                errors.push(format!("checkpoint[{index}]: epoch is not increasing"));
            }
            let previous_size = js_safe_u64(&previous["tree_size"]).unwrap_or(0);
            let size = js_safe_u64(&raw["tree_size"]).unwrap_or(0);
            if size < previous_size {
                errors.push(format!("checkpoint[{index}]: tree_size shrank"));
            }
        }
        verified += 1;
        previous = Some(raw.clone());
    }

    let ok = errors.is_empty() && verified == checkpoints.len();
    ChainVerificationResult {
        ok,
        errors,
        verified,
        state: if ok { "verified" } else { "failed" },
    }
}

/// Verify a checkpoint chain at the current wall clock.
pub fn verify_checkpoint_chain(
    checkpoints: &[Value],
    keys: &[ReceiptKeyRecord],
) -> ChainVerificationResult {
    verify_checkpoint_chain_at(
        checkpoints,
        keys,
        crate::receipt::system_timestamp_micros(),
        None,
    )
}

/// Verify a ledger: hash chain, every receipt, an optional signed checkpoint
/// (Merkle root / truncation) and an optional anchor verifier.
pub fn verify_ledger_with_anchor(
    entries: &[Value],
    keys: &[ReceiptKeyRecord],
    clock_micros: i64,
    checkpoint: Option<&Value>,
    expected_key_id: Option<&str>,
    anchor_verifier: Option<&dyn Fn(&Value, &Value) -> bool>,
) -> LedgerVerificationResult {
    let chain = verify_chain_at(entries, keys, clock_micros);
    let mut errors = chain.errors.clone();
    let total = entries.len();
    let mut truncated = false;
    let mut checkpoint_result: Option<CheckpointVerification> = None;
    let mut anchor: Option<AnchorStatus> = None;

    if let Some(checkpoint) = checkpoint {
        let result = verify_checkpoint_at(checkpoint, keys, clock_micros, expected_key_id);
        if !result.ok {
            errors.push(format!("checkpoint: {}", result.reason));
        } else {
            let tree_size = result.tree_size.unwrap_or(0) as usize;
            if total < tree_size {
                truncated = true;
                errors.push(format!(
                    "truncated: checkpoint covers {tree_size} entries but only {total} are present"
                ));
            } else {
                if total > tree_size {
                    errors.push(format!(
                        "total_exceeds_tree_size: checkpoint covers {tree_size} entries but {total} are present"
                    ));
                }
                let leaves = entries[..tree_size]
                    .iter()
                    .map(entry_leaf_bytes)
                    .collect::<Result<Vec<_>, _>>();
                match leaves {
                    Ok(leaves) => {
                        let tree = MerkleTree::new(&leaves);
                        if Some(tree.root_hex()) != result.merkle_root {
                            errors.push("checkpoint merkle_root mismatch".to_string());
                        }
                    }
                    Err(_) => errors.push("checkpoint merkle_root mismatch".to_string()),
                }
            }
            match checkpoint.get("anchor") {
                Some(value) if validate_anchor(value) => {
                    let mut status = AnchorStatus {
                        present: true,
                        verified: None,
                    };
                    if let Some(verifier) = anchor_verifier {
                        let valid = verifier(checkpoint, value);
                        status.verified = Some(valid);
                        if !valid {
                            errors.push("checkpoint anchor verification failed".to_string());
                        }
                    }
                    anchor = Some(status);
                }
                _ => {
                    anchor = Some(AnchorStatus {
                        present: false,
                        verified: None,
                    });
                }
            }
        }
        checkpoint_result = Some(result);
    }

    let ok = chain.ok && errors.is_empty();
    LedgerVerificationResult {
        ok,
        errors,
        verified: chain.verified,
        total,
        truncated,
        truncation_unchecked: checkpoint.is_none(),
        state: if ok { "verified" } else { "failed" },
        chain,
        checkpoint: checkpoint_result,
        anchor,
    }
}

/// [`verify_ledger_with_anchor`] without anchor verification.
pub fn verify_ledger(
    entries: &[Value],
    keys: &[ReceiptKeyRecord],
    checkpoint: Option<&Value>,
) -> LedgerVerificationResult {
    verify_ledger_with_anchor(
        entries,
        keys,
        crate::receipt::system_timestamp_micros(),
        checkpoint,
        None,
        None,
    )
}

/// Inclusion proof bundle, mirroring the TS shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InclusionProofBundle {
    pub kind: String,
    pub tree_size: usize,
    pub index: usize,
    pub leaf_hex: String,
    pub root_hex: String,
    pub proof: Vec<String>,
}

/// Consistency proof bundle, mirroring the TS shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConsistencyProofBundle {
    pub kind: String,
    pub first_size: usize,
    pub second_size: usize,
    pub first_root_hex: String,
    pub second_root_hex: String,
    pub proof: Vec<String>,
}

/// Build an inclusion proof for `index` over canonical entry leaves.
pub fn build_inclusion_proof(
    entries: &[Value],
    index: usize,
) -> Result<InclusionProofBundle, ChainError> {
    if index >= entries.len() {
        return Err(ChainError::Invalid("leaf index out of range for tree size"));
    }
    let leaves = entries
        .iter()
        .map(entry_leaf_bytes)
        .collect::<Result<Vec<_>, _>>()?;
    let tree = MerkleTree::new(&leaves);
    let proof = build_tree_inclusion_proof(&leaves, index)
        .ok_or(ChainError::Invalid("leaf index out of range for tree size"))?;
    Ok(InclusionProofBundle {
        kind: "inclusion".to_string(),
        tree_size: entries.len(),
        index,
        leaf_hex: hex::encode(&leaves[index]),
        root_hex: tree.root_hex(),
        proof: proof_to_hex(&proof),
    })
}

/// Verify an inclusion proof bundle; malformed input is `false`, never a panic.
pub fn verify_inclusion_proof_bundle(bundle: &Value, expected_root_hex: Option<&str>) -> bool {
    let Some(object) = bundle.as_object() else {
        return false;
    };
    if object.get("kind").and_then(Value::as_str) != Some("inclusion") {
        return false;
    }
    let Some(leaf_hex) = object.get("leaf_hex").and_then(Value::as_str) else {
        return false;
    };
    if leaf_hex.len() % 2 != 0
        || !leaf_hex
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return false;
    }
    let (Some(tree_size), Some(index)) = (
        object.get("tree_size").and_then(js_safe_u64),
        object.get("index").and_then(js_safe_u64),
    ) else {
        return false;
    };
    let Some(root_hex) = object.get("root_hex").and_then(Value::as_str) else {
        return false;
    };
    if !valid_hex64(root_hex) {
        return false;
    }
    if let Some(expected) = expected_root_hex {
        if root_hex != expected {
            return false;
        }
    }
    let Some(proof_value) = object.get("proof").and_then(Value::as_array) else {
        return false;
    };
    let Some(proof_hex) = proof_value
        .iter()
        .map(|item| item.as_str().map(str::to_owned))
        .collect::<Option<Vec<_>>>()
    else {
        return false;
    };
    let Some(proof) = proof_from_hex(&proof_hex) else {
        return false;
    };
    let Ok(leaf) = hex::decode(leaf_hex) else {
        return false;
    };
    verify_inclusion(&leaf, index as usize, tree_size as usize, &proof, root_hex)
}

/// Build a consistency proof between `first_size` and the ledger size.
pub fn build_consistency_proof(
    entries: &[Value],
    first_size: usize,
) -> Result<ConsistencyProofBundle, ChainError> {
    if first_size < 1 || first_size > entries.len() {
        return Err(ChainError::Invalid(
            "consistency target outside 1..tree size",
        ));
    }
    let leaves = entries
        .iter()
        .map(entry_leaf_bytes)
        .collect::<Result<Vec<_>, _>>()?;
    let first_root = merkle_root(&leaves[..first_size]);
    let second_root = merkle_root(&leaves);
    let proof = build_tree_consistency_proof(&leaves, first_size)
        .ok_or(ChainError::Invalid("consistency target outside 1..tree size"))?;
    Ok(ConsistencyProofBundle {
        kind: "consistency".to_string(),
        first_size,
        second_size: entries.len(),
        first_root_hex: hex::encode(first_root),
        second_root_hex: hex::encode(second_root),
        proof: proof_to_hex(&proof),
    })
}

/// Verify a consistency proof bundle, optionally against expected roots.
pub fn verify_consistency_proof_bundle(
    bundle: &Value,
    expected_first_root_hex: Option<&str>,
    expected_second_root_hex: Option<&str>,
) -> bool {
    let Some(object) = bundle.as_object() else {
        return false;
    };
    if object.get("kind").and_then(Value::as_str) != Some("consistency") {
        return false;
    }
    let (Some(first_size), Some(second_size)) = (
        object.get("first_size").and_then(js_safe_u64),
        object.get("second_size").and_then(js_safe_u64),
    ) else {
        return false;
    };
    let (Some(first_root), Some(second_root)) = (
        object.get("first_root_hex").and_then(Value::as_str),
        object.get("second_root_hex").and_then(Value::as_str),
    ) else {
        return false;
    };
    if !valid_hex64(first_root) || !valid_hex64(second_root) {
        return false;
    }
    if let Some(expected) = expected_first_root_hex {
        if first_root != expected {
            return false;
        }
    }
    if let Some(expected) = expected_second_root_hex {
        if second_root != expected {
            return false;
        }
    }
    let Some(proof_value) = object.get("proof").and_then(Value::as_array) else {
        return false;
    };
    let Some(proof_hex) = proof_value
        .iter()
        .map(|item| item.as_str().map(str::to_owned))
        .collect::<Option<Vec<_>>>()
    else {
        return false;
    };
    let Some(proof) = proof_from_hex(&proof_hex) else {
        return false;
    };
    verify_consistency(
        first_size as usize,
        second_size as usize,
        &proof,
        first_root,
        second_root,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_chain_link_compares_digest_to_null_correctly() {
        // A `null` previous link is not equal to any digest.
        let checkpoint = json!({"previous_checkpoint_sha256": null});
        let stored = checkpoint
            .get("previous_checkpoint_sha256")
            .cloned()
            .unwrap_or(Value::Null);
        assert_eq!(stored.as_str(), None);
        assert!(!stored.is_string());
    }

    #[test]
    fn base64_encoding_matches_strict_decoder() {
        for bytes in [vec![], vec![0u8], vec![0u8, 0], vec![1u8, 2, 3]] {
            assert_eq!(decode_base64_strict(&encode_base64(&bytes)), Some(bytes));
        }
    }
}
