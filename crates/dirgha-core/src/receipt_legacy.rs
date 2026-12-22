//! Offline verification of the three legacy Dirgha receipt dialects.
//!
//! Rust mirror of the legacy branches of `verifyReceipt` in
//! `src/receipts/receipt.ts`: structural format detection (`detectFormat`),
//! embedded-key lab records (`labs`), evidence-map records (`contextdesk`) and
//! hash-chained core run records (`core` with `ed25519-v1`,
//! `hmac-sha256-dev` or `unsigned-dev`).
//!
//! Canonical `dirgha.receipt/v1` receipts are verified by
//! [`crate::receipt::verify_canonical_receipt`]; this module covers the
//! dialects that predate that envelope and deliberately does not duplicate it.
//!
//! # Same verdicts, same reasons
//!
//! Every failure carries the exact TS `reason` string (`untrusted_key`,
//! `labs_verification_failed`, `contextdesk_verification_failed`,
//! `malformed_core_receipt`, `core_signature_invalid`, `core_public_key_missing`,
//! `core_hmac_key_missing`, `unsigned_dev_not_trusted`, `hmac_not_allowed`,
//! `chain_only_not_allowed`, `unsupported_scheme`, `unknown_key_id`,
//! `key_revoked`, `key_not_yet_valid`, `invalid_key_timestamp`,
//! `invalid_clock`, `key_id_mismatch`, `trust_store_required`,
//! `unknown_format`, `unsupported_schema`), so one cross-language corpus can
//! assert identical verdicts:
//! `src/receipts/vectors/legacy-dialects-v1.json`, consumed by
//! `crates/dirgha-core/tests/receipt_legacy.rs` and
//! `src/receipts/__tests__/legacy-dialects-vectors.test.ts`.
//!
//! # Trust is a caller input
//!
//! `labs`/`contextdesk` embed their public key. That is never trusted by
//! default: the embedded key must resolve through a caller-supplied resolver
//! (`findByPublicKey`), a pinned key, or an explicit
//! [`LegacyVerifyOptions::trust_embedded_key`]. Without one the verdict is
//! `trust_store_required`, never a verified receipt.
//!
//! # Fail closed, never panic
//!
//! Malformed shapes, bad base64, wrong key/ signature lengths, malformed
//! timestamps and malformed clocks all become named failures. Nothing here
//! indexes a slice without checking it first.

use crate::jcs::{canonical_sha256_hex, canonicalize};
use crate::receipt::{
    decode_base64_strict, key_clock_error, parse_timestamp_micros, system_timestamp_micros,
    KeyClockError, ReceiptKeyRecord, ReceiptKeyStatus, RECEIPT_ALGORITHM_ED25519,
    RECEIPT_SCHEMA_V1,
};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Canonical envelope format name (verified by [`crate::receipt`], not here).
pub const FORMAT_CANONICAL: &str = "canonical";
/// Embedded-key lab record.
pub const FORMAT_LABS: &str = "labs";
/// Embedded-key evidence-map record.
pub const FORMAT_CONTEXTDESK: &str = "contextdesk";
/// Hash-chained core run record.
pub const FORMAT_CORE: &str = "core";
/// Ambiguous or unrecognised shape.
pub const FORMAT_UNKNOWN: &str = "unknown";

/// Core record schemes accepted by the TS verifier.
pub const SCHEME_ED25519: &str = "ed25519-v1";
pub const SCHEME_HMAC: &str = "hmac-sha256-dev";
pub const SCHEME_UNSIGNED: &str = "unsigned-dev";

/// Verification profile: `default` accepts every dialect; `ingest` accepts
/// only Ed25519 receipts resolved through a trust store.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VerifyProfile {
    #[default]
    Default,
    Ingest,
}

/// Structural format classification; ambiguous shapes are
/// [`ReceiptFormat::Unknown`]. Mirrors `detectFormat` in TS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptFormat {
    Canonical,
    Labs,
    ContextDesk,
    Core,
    Unknown,
}

impl ReceiptFormat {
    /// The stable format string the TS verifier reports.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Canonical => FORMAT_CANONICAL,
            Self::Labs => FORMAT_LABS,
            Self::ContextDesk => FORMAT_CONTEXTDESK,
            Self::Core => FORMAT_CORE,
            Self::Unknown => FORMAT_UNKNOWN,
        }
    }
}

/// Verification clock. [`LegacyClock::Invalid`] is the TS `null` from
/// `clockMicros`, and fails closed as `invalid_clock` wherever a clock is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LegacyClock {
    /// Current wall clock (the TS default).
    #[default]
    System,
    /// Injected microsecond instant.
    Fixed(i64),
    /// Caller supplied an unparseable clock.
    Invalid,
}

impl LegacyClock {
    /// Parse an RFC 3339 clock; malformed input becomes [`LegacyClock::Invalid`].
    pub fn from_rfc3339(value: &str) -> Self {
        match parse_timestamp_micros(value) {
            Some(micros) => Self::Fixed(micros),
            None => Self::Invalid,
        }
    }

    fn micros(self) -> Option<i64> {
        match self {
            Self::System => Some(system_timestamp_micros()),
            Self::Fixed(micros) => Some(micros),
            Self::Invalid => None,
        }
    }
}

/// Resolver callback surface required by the legacy dialects (the TS
/// `ReceiptKeyResolver`).
///
/// `find_by_public_key` lets an embedded-key dialect resolve trusted key
/// material; `list` lets a key-id-less core record match an active, revoked or
/// not-yet-valid key. Returning `None` from `find_by_public_key` and `None`
/// from `list` are the TS "method absent" cases; both fail closed with the same
/// reason as an unsuccessful lookup.
pub trait LegacyKeyResolver {
    fn lookup(&self, key_id: &str) -> Option<ReceiptKeyRecord>;
    fn find_by_public_key(&self, public_key: &[u8; 32]) -> Option<ReceiptKeyRecord>;
    fn list(&self) -> Option<Vec<ReceiptKeyRecord>>;
}

impl LegacyKeyResolver for crate::trust_store::TrustStore {
    fn lookup(&self, key_id: &str) -> Option<ReceiptKeyRecord> {
        crate::trust_store::TrustStore::lookup(self, key_id).map(|key| key.record().clone())
    }

    fn find_by_public_key(&self, public_key: &[u8; 32]) -> Option<ReceiptKeyRecord> {
        crate::trust_store::TrustStore::find_by_public_key(self, public_key)
            .map(|key| key.record().clone())
    }

    fn list(&self) -> Option<Vec<ReceiptKeyRecord>> {
        Some(crate::trust_store::TrustStore::records(self))
    }
}

/// A plain key slice with the same resolver surface, for callers that do not
/// have a `dirgha.trust-store/v1` document.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KeySet {
    pub records: Vec<ReceiptKeyRecord>,
}

impl KeySet {
    pub fn new(records: Vec<ReceiptKeyRecord>) -> Self {
        Self { records }
    }
}

impl LegacyKeyResolver for KeySet {
    fn lookup(&self, key_id: &str) -> Option<ReceiptKeyRecord> {
        self.records
            .iter()
            .find(|record| record.key_id == key_id)
            .cloned()
    }

    fn find_by_public_key(&self, public_key: &[u8; 32]) -> Option<ReceiptKeyRecord> {
        self.records
            .iter()
            .find(|record| &record.public_key == public_key)
            .cloned()
    }

    fn list(&self) -> Option<Vec<ReceiptKeyRecord>> {
        Some(self.records.clone())
    }
}

/// Options shared with [`crate::receipt::ReceiptVerifyOptions`]'s legacy
/// branches. `signature_verifier` (a TS test seam) has no Rust equivalent.
#[derive(Clone, Copy, Default)]
pub struct LegacyVerifyOptions<'a> {
    /// Trust-store / resolver callback.
    pub resolver: Option<&'a dyn LegacyKeyResolver>,
    /// Pinned Ed25519 public key (raw 32 bytes).
    pub public_key: Option<[u8; 32]>,
    /// Expected key id, checked against resolved key material.
    pub key_id: Option<&'a str>,
    pub profile: VerifyProfile,
    /// Accept an `unsigned-dev` core record as `chain-only`.
    pub allow_unsigned: bool,
    /// HMAC-SHA256 key for `hmac-sha256-dev` core records.
    pub hmac_key: Option<&'a [u8]>,
    /// Trust the public key embedded in a labs/contextdesk record.
    pub trust_embedded_key: bool,
    /// Verification clock for key validity.
    pub clock: LegacyClock,
}

/// Outcome of verifying one legacy receipt, shaped like the TS
/// `ReceiptVerification`. `reason` is the stable machine-readable string.
#[derive(Debug, Clone, PartialEq)]
pub struct LegacyVerdict {
    pub ok: bool,
    pub reason: String,
    pub format: ReceiptFormat,
    pub trust: &'static str,
    pub state: &'static str,
    pub key_id: Option<String>,
    pub algorithm: Option<String>,
    pub payload: Option<Value>,
    pub receipt_sha256: Option<String>,
    pub legacy_unchecked: bool,
}

impl LegacyVerdict {
    /// The TS-compatible failure reason (stable, machine-readable).
    pub fn reason(&self) -> &str {
        &self.reason
    }
}

fn fail(format: ReceiptFormat, reason: &'static str) -> LegacyVerdict {
    LegacyVerdict {
        ok: false,
        reason: reason.to_owned(),
        format,
        trust: "untrusted",
        state: "failed",
        key_id: None,
        algorithm: None,
        payload: None,
        receipt_sha256: None,
        legacy_unchecked: false,
    }
}

fn fail_with_key(
    format: ReceiptFormat,
    reason: &'static str,
    key_id: impl Into<String>,
) -> LegacyVerdict {
    LegacyVerdict {
        key_id: Some(key_id.into()),
        ..fail(format, reason)
    }
}

fn ok_result(
    format: ReceiptFormat,
    reason: Option<&'static str>,
    trust: &'static str,
    state: &'static str,
    payload: Value,
    receipt_sha256: Option<String>,
) -> LegacyVerdict {
    LegacyVerdict {
        ok: true,
        reason: reason.unwrap_or("ok").to_owned(),
        format,
        trust,
        state,
        key_id: None,
        algorithm: Some(RECEIPT_ALGORITHM_ED25519.to_owned()),
        payload: Some(payload),
        receipt_sha256,
        legacy_unchecked: state == "legacy-unchecked",
    }
}

/// Structural format classification. Mirrors `detectFormat` in
/// `src/receipts/receipt.ts`; ambiguous shapes are `Unknown`.
pub fn detect_format(receipt: &Value) -> ReceiptFormat {
    let Some(object) = receipt.as_object() else {
        return ReceiptFormat::Unknown;
    };
    if object.contains_key("schema") {
        if object.get("schema").and_then(Value::as_str) != Some(RECEIPT_SCHEMA_V1) {
            return ReceiptFormat::Unknown;
        }
        let legacy_overlap = ["scheme", "head_hash", "public_key"]
            .iter()
            .any(|field| object.contains_key(*field));
        return if legacy_overlap {
            ReceiptFormat::Unknown
        } else {
            ReceiptFormat::Canonical
        };
    }
    let is_labs = object.contains_key("payload")
        && object.contains_key("signature")
        && object.contains_key("public_key")
        && object.get("payload").is_some_and(Value::is_object);
    let is_core = object.contains_key("scheme")
        && object.contains_key("head_hash")
        && object.contains_key("signature");
    if is_labs && is_core {
        return ReceiptFormat::Unknown;
    }
    if is_labs {
        let payload = object["payload"].as_object().expect("checked above");
        if !payload.contains_key("payload_sha256") && payload.contains_key("evidence_map_sha256")
        {
            return ReceiptFormat::ContextDesk;
        }
        return ReceiptFormat::Labs;
    }
    if is_core {
        return ReceiptFormat::Core;
    }
    ReceiptFormat::Unknown
}

/// Verify one legacy receipt. Never panics and never throws: every failure is a
/// [`LegacyVerdict`] with a TS-compatible `reason`.
///
/// Canonical `dirgha.receipt/v1` receipts are out of scope here and report
/// `unsupported_format`; verify them with
/// [`crate::receipt::verify_canonical_receipt`].
pub fn verify_legacy_receipt(
    receipt: &Value,
    options: &LegacyVerifyOptions<'_>,
) -> LegacyVerdict {
    let format = detect_format(receipt);
    if options.profile == VerifyProfile::Ingest && options.resolver.is_none() {
        return fail(format, "trust_store_required");
    }
    match format {
        ReceiptFormat::Unknown => {
            let is_record = receipt.as_object();
            let schema_present = is_record.is_some_and(|object| object.contains_key("schema"));
            if schema_present && receipt["schema"].as_str() != Some(RECEIPT_SCHEMA_V1) {
                return fail(format, "unsupported_schema");
            }
            fail(format, "unknown_format")
        }
        ReceiptFormat::Canonical => fail(format, "unsupported_format"),
        ReceiptFormat::Labs => verify_labs_like(receipt, ReceiptFormat::Labs, options),
        ReceiptFormat::ContextDesk => {
            verify_labs_like(receipt, ReceiptFormat::ContextDesk, options)
        }
        ReceiptFormat::Core => verify_core(receipt, options),
    }
}

/// `^[0-9a-f]{64}$` (the TS `HEX64_RE`).
fn is_hex64_lower(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

/// The labs payload binds everything except its own digest and the reserved
/// `algorithm` field.
fn labs_hash_binding_ok(payload: &Map<String, Value>) -> bool {
    let stored = match payload.get("payload_sha256").and_then(Value::as_str) {
        Some(value) if is_hex64_lower(value) => value,
        _ => return false,
    };
    let mut body = Map::new();
    for (key, value) in payload {
        if key != "payload_sha256" && key != "algorithm" {
            body.insert(key.clone(), value.clone());
        }
    }
    canonical_sha256_hex(&Value::Object(body))
        .map(|digest| digest == stored)
        .unwrap_or(false)
}

fn object_of(receipt: &Value) -> Option<&Map<String, Value>> {
    receipt.as_object()
}

fn verify_labs_like(
    receipt: &Value,
    format: ReceiptFormat,
    options: &LegacyVerifyOptions<'_>,
) -> LegacyVerdict {
    let failed_reason: &'static str = if format == ReceiptFormat::Labs {
        "labs_verification_failed"
    } else {
        "contextdesk_verification_failed"
    };
    let Some(object) = object_of(receipt) else {
        return fail(format, failed_reason);
    };
    let Some(payload) = object.get("payload").and_then(Value::as_object) else {
        return fail(format, failed_reason);
    };
    if object.contains_key("algorithm")
        && object.get("algorithm").and_then(Value::as_str) != Some(RECEIPT_ALGORITHM_ED25519)
    {
        return fail(format, failed_reason);
    }
    if payload.contains_key("algorithm")
        && payload.get("algorithm").and_then(Value::as_str) != Some(RECEIPT_ALGORITHM_ED25519)
    {
        return fail(format, failed_reason);
    }
    if format == ReceiptFormat::Labs && !labs_hash_binding_ok(payload) {
        return fail(format, failed_reason);
    }
    let signature = object
        .get("signature")
        .and_then(Value::as_str)
        .and_then(decode_base64_strict);
    let embedded = object
        .get("public_key")
        .and_then(Value::as_str)
        .and_then(decode_base64_strict);
    let (Some(signature), Some(embedded)) = (signature, embedded) else {
        return fail(format, failed_reason);
    };
    if signature.len() != 64 || embedded.len() != 32 {
        return fail(format, failed_reason);
    }
    let embedded_key: [u8; 32] = match embedded.try_into() {
        Ok(key) => key,
        Err(_) => return fail(format, failed_reason),
    };
    let (resolved_key, key_id) = match resolve_embedded_key_trust(format, embedded_key, options) {
        Ok(resolved) => resolved,
        Err(verdict) => return verdict,
    };
    let Some(public_key) = resolved_key else {
        return fail(format, "trust_store_required");
    };
    let message = match canonicalize(&Value::Object(payload.clone())) {
        Ok(message) => message,
        Err(_) => return fail(format, "malformed_receipt"),
    };
    let signature_bytes: [u8; 64] = match signature.as_slice().try_into() {
        Ok(bytes) => bytes,
        Err(_) => return fail(format, failed_reason),
    };
    let valid = match VerifyingKey::from_bytes(&public_key) {
        Ok(verifying_key) => verifying_key
            .verify_strict(message.as_bytes(), &Signature::from_bytes(&signature_bytes))
            .is_ok(),
        Err(_) => false,
    };
    if !valid {
        return fail(format, failed_reason);
    }
    let mut body = Map::new();
    for (key, value) in payload {
        if key == "algorithm" {
            continue;
        }
        if format == ReceiptFormat::Labs && key == "payload_sha256" {
            continue;
        }
        body.insert(key.clone(), value.clone());
    }
    let mut verdict = ok_result(
        format,
        None,
        "ed25519-verified",
        "verified",
        Value::Object(body),
        canonical_sha256_hex(receipt).ok(),
    );
    verdict.key_id = key_id;
    verdict
}

/// Resolve trust for an embedded-key record. `Err` carries the failing verdict.
fn resolve_embedded_key_trust(
    format: ReceiptFormat,
    embedded: [u8; 32],
    options: &LegacyVerifyOptions<'_>,
) -> Result<(Option<[u8; 32]>, Option<String>), LegacyVerdict> {
    if let Some(resolver) = options.resolver {
        let entry = resolver
            .find_by_public_key(&embedded)
            .ok_or_else(|| fail(format, "untrusted_key"))?;
        if entry.status == ReceiptKeyStatus::Revoked {
            return Err(fail_with_key(format, "key_revoked", entry.key_id));
        }
        let Some(now) = options.clock.micros() else {
            return Err(fail_with_key(format, "invalid_clock", entry.key_id));
        };
        if let Some(reason) = clock_failure_reason(&entry, now) {
            return Err(fail_with_key(format, reason, entry.key_id));
        }
        if let Some(expected) = options.key_id {
            if expected != entry.key_id {
                return Err(fail_with_key(format, "key_id_mismatch", entry.key_id));
            }
        }
        return Ok((Some(entry.public_key), Some(entry.key_id)));
    }
    if let Some(public_key) = options.public_key {
        return Ok((Some(public_key), options.key_id.map(str::to_owned)));
    }
    if options.trust_embedded_key {
        return Ok((Some(embedded), options.key_id.map(str::to_owned)));
    }
    Err(fail(format, "trust_store_required"))
}

/// First clock-policy failure for a resolved key, as the TS reason string.
fn clock_failure_reason(record: &ReceiptKeyRecord, now_micros: i64) -> Option<&'static str> {
    match key_clock_error(record, now_micros) {
        Some(KeyClockError::InvalidTimestamp) => Some("invalid_key_timestamp"),
        Some(KeyClockError::Revoked) => Some("key_revoked"),
        Some(KeyClockError::NotYetValid) => Some("key_not_yet_valid"),
        None => None,
    }
}

/// The core record's signed projection.
fn core_payload(object: &Map<String, Value>) -> Value {
    let mut out = Map::new();
    for field in [
        "task_id",
        "manifest_sha256",
        "head_hash",
        "last_seq",
        "scheme",
        "issued_at",
    ] {
        if let Some(value) = object.get(field) {
            out.insert(field.to_owned(), value.clone());
        }
    }
    Value::Object(out)
}

/// A signature is hex text of even length; `None` means "malformed record".
fn core_signature_hex(object: &Map<String, Value>) -> Option<String> {
    let head_hash = object.get("head_hash").and_then(Value::as_str)?;
    if head_hash.is_empty() {
        return None;
    }
    let signature = object.get("signature").and_then(Value::as_str)?;
    if signature.is_empty()
        || signature.len() % 2 != 0
        || !signature.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return None;
    }
    Some(signature.to_owned())
}

fn verify_core(receipt: &Value, options: &LegacyVerifyOptions<'_>) -> LegacyVerdict {
    let Some(object) = object_of(receipt) else {
        return fail(ReceiptFormat::Core, "malformed_core_receipt");
    };
    let scheme = object.get("scheme").and_then(Value::as_str);
    if options.profile == VerifyProfile::Ingest {
        return match scheme {
            Some(SCHEME_HMAC) => fail(ReceiptFormat::Core, "hmac_not_allowed"),
            Some(SCHEME_UNSIGNED) => fail(ReceiptFormat::Core, "chain_only_not_allowed"),
            Some(SCHEME_ED25519) => verify_core_ed25519(object, options, false),
            _ => fail(ReceiptFormat::Core, "unsupported_scheme"),
        };
    }
    match scheme {
        Some(SCHEME_UNSIGNED) => verify_core_unsigned(object, options),
        Some(SCHEME_ED25519) => verify_core_ed25519(object, options, true),
        Some(SCHEME_HMAC) => verify_core_hmac(object, options.hmac_key),
        _ => fail(ReceiptFormat::Core, "unsupported_scheme"),
    }
}

fn verify_core_unsigned(
    object: &Map<String, Value>,
    options: &LegacyVerifyOptions<'_>,
) -> LegacyVerdict {
    if !options.allow_unsigned {
        return fail(ReceiptFormat::Core, "unsigned_dev_not_trusted");
    }
    let head_hash = object.get("head_hash").and_then(Value::as_str);
    let signature_blank = match object.get("signature") {
        None | Some(Value::Null) => true,
        Some(Value::String(value)) => value.is_empty(),
        Some(_) => false,
    };
    match head_hash {
        Some(value) if !value.is_empty() && signature_blank => {}
        _ => return fail(ReceiptFormat::Core, "malformed_core_receipt"),
    }
    ok_result(
        ReceiptFormat::Core,
        Some("unsigned_allowed"),
        "chain-only",
        "legacy-unchecked",
        core_payload(object),
        canonical_sha256_hex(&Value::Object(object.clone())).ok(),
    )
}

fn verify_core_ed25519(
    object: &Map<String, Value>,
    options: &LegacyVerifyOptions<'_>,
    allow_pinned_key: bool,
) -> LegacyVerdict {
    let Some(signature_hex) = core_signature_hex(object) else {
        return fail(ReceiptFormat::Core, "malformed_core_receipt");
    };
    let signature_bytes = match hex::decode(&signature_hex) {
        Ok(bytes) => bytes,
        Err(_) => return fail(ReceiptFormat::Core, "malformed_core_receipt"),
    };
    if signature_bytes.len() != 64 {
        return fail(ReceiptFormat::Core, "core_signature_invalid");
    }
    let signature_bytes: [u8; 64] = match signature_bytes.try_into() {
        Ok(bytes) => bytes,
        Err(_) => return fail(ReceiptFormat::Core, "core_signature_invalid"),
    };
    let signature = Signature::from_bytes(&signature_bytes);
    let head_hash = object["head_hash"].as_str().expect("checked by core_signature_hex");
    let message = head_hash.as_bytes();
    let verify_with = |record: &ReceiptKeyRecord| -> bool {
        match VerifyingKey::from_bytes(&record.public_key) {
            Ok(verifying_key) => verifying_key.verify_strict(message, &signature).is_ok(),
            Err(_) => false,
        }
    };

    if let Some(resolver) = options.resolver {
        let Some(now) = options.clock.micros() else {
            return fail(ReceiptFormat::Core, "invalid_clock");
        };
        if let Some(key_id) = options.key_id {
            let Some(entry) = resolver.lookup(key_id) else {
                return fail(ReceiptFormat::Core, "unknown_key_id");
            };
            if entry.status == ReceiptKeyStatus::Revoked {
                return fail_with_key(ReceiptFormat::Core, "key_revoked", entry.key_id);
            }
            if let Some(reason) = clock_failure_reason(&entry, now) {
                return fail_with_key(ReceiptFormat::Core, reason, entry.key_id);
            }
            if !verify_with(&entry) {
                return fail(ReceiptFormat::Core, "core_signature_invalid");
            }
            return core_ok(object, Some(entry.key_id));
        }
        let Some(entries) = resolver.list() else {
            return fail(ReceiptFormat::Core, "core_signature_invalid");
        };
        for entry in &entries {
            if clock_class(entry, now) == ClockClass::Active && verify_with(entry) {
                return core_ok(object, Some(entry.key_id.clone()));
            }
        }
        for entry in &entries {
            if clock_class(entry, now) == ClockClass::Revoked && verify_with(entry) {
                return fail_with_key(ReceiptFormat::Core, "key_revoked", entry.key_id.clone());
            }
        }
        for entry in &entries {
            let state = clock_class(entry, now);
            if matches!(state, ClockClass::NotYetValid | ClockClass::InvalidTimestamp)
                && verify_with(entry)
            {
                let reason = if state == ClockClass::NotYetValid {
                    "key_not_yet_valid"
                } else {
                    "invalid_key_timestamp"
                };
                return fail_with_key(ReceiptFormat::Core, reason, entry.key_id.clone());
            }
        }
        return fail(ReceiptFormat::Core, "core_signature_invalid");
    }

    if !allow_pinned_key {
        return fail(ReceiptFormat::Core, "core_public_key_missing");
    }
    let Some(public_key) = options.public_key else {
        return fail(ReceiptFormat::Core, "core_public_key_missing");
    };
    let valid = match VerifyingKey::from_bytes(&public_key) {
        Ok(verifying_key) => verifying_key.verify_strict(message, &signature).is_ok(),
        Err(_) => false,
    };
    if !valid {
        return fail(ReceiptFormat::Core, "core_signature_invalid");
    }
    core_ok(object, options.key_id.map(str::to_owned))
}

fn core_ok(object: &Map<String, Value>, key_id: Option<String>) -> LegacyVerdict {
    let mut verdict = ok_result(
        ReceiptFormat::Core,
        None,
        "ed25519-verified",
        "verified",
        core_payload(object),
        canonical_sha256_hex(&Value::Object(object.clone())).ok(),
    );
    verdict.key_id = key_id;
    verdict
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClockClass {
    Active,
    Revoked,
    NotYetValid,
    InvalidTimestamp,
}

fn clock_class(record: &ReceiptKeyRecord, now_micros: i64) -> ClockClass {
    if record.status == ReceiptKeyStatus::Revoked {
        return ClockClass::Revoked;
    }
    match key_clock_error(record, now_micros) {
        Some(KeyClockError::Revoked) => ClockClass::Revoked,
        Some(KeyClockError::NotYetValid) => ClockClass::NotYetValid,
        Some(KeyClockError::InvalidTimestamp) => ClockClass::InvalidTimestamp,
        None => ClockClass::Active,
    }
}

fn verify_core_hmac(
    object: &Map<String, Value>,
    hmac_key: Option<&[u8]>,
) -> LegacyVerdict {
    let Some(key) = hmac_key else {
        return fail(ReceiptFormat::Core, "core_hmac_key_missing");
    };
    let Some(signature_hex) = core_signature_hex(object) else {
        return fail(ReceiptFormat::Core, "malformed_core_receipt");
    };
    let head_hash = object["head_hash"].as_str().expect("checked by core_signature_hex");
    let expected = hmac_sha256_hex(key, head_hash.as_bytes());
    let actual = signature_hex.to_ascii_lowercase();
    if !constant_time_eq(expected.as_bytes(), actual.as_bytes()) {
        return fail(ReceiptFormat::Core, "core_signature_invalid");
    }
    let mut verdict = LegacyVerdict {
        ok: true,
        reason: "ok".to_owned(),
        format: ReceiptFormat::Core,
        trust: "hmac-verified",
        state: "verified",
        key_id: None,
        algorithm: Some("HMAC-SHA256".to_owned()),
        payload: Some(core_payload(object)),
        receipt_sha256: canonical_sha256_hex(&Value::Object(object.clone())).ok(),
        legacy_unchecked: false,
    };
    verdict.ok = true;
    verdict
}

/// HMAC-SHA256 (RFC 2104) as lowercase hex, mirroring Node's
/// `createHmac("sha256", key).update(text).digest("hex")`.
fn hmac_sha256_hex(key: &[u8], message: &[u8]) -> String {
    const BLOCK: usize = 64;
    let mut block = [0u8; BLOCK];
    if key.len() > BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner_pad = [0x36u8; BLOCK];
    let mut outer_pad = [0x5cu8; BLOCK];
    for index in 0..BLOCK {
        inner_pad[index] ^= block[index];
        outer_pad[index] ^= block[index];
    }
    let mut inner = Sha256::new();
    inner.update(inner_pad);
    inner.update(message);
    let inner_digest = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(outer_pad);
    outer.update(inner_digest);
    hex::encode(outer.finalize())
}

/// Length-checked constant-time comparison (the TS `timingSafeEqual` guard).
fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn format_detection_prefers_unambiguous_shapes() {
        let labs = json!({
            "payload": {"run_id": "r"},
            "signature": "AA==",
            "public_key": "AA==",
        });
        assert_eq!(detect_format(&labs), ReceiptFormat::Labs);

        let contextdesk = json!({
            "payload": {"evidence_map_sha256": "a".repeat(64)},
            "signature": "AA==",
            "public_key": "AA==",
        });
        assert_eq!(detect_format(&contextdesk), ReceiptFormat::ContextDesk);

        let core = json!({"scheme": "ed25519-v1", "head_hash": "h", "signature": "00"});
        assert_eq!(detect_format(&core), ReceiptFormat::Core);

        // Both shapes at once is ambiguous, never a guess.
        let both = json!({
            "payload": {"run_id": "r"},
            "signature": "AA==",
            "public_key": "AA==",
            "scheme": "ed25519-v1",
            "head_hash": "h",
        });
        assert_eq!(detect_format(&both), ReceiptFormat::Unknown);

        // A canonical schema with legacy fields is ambiguous too.
        let overlap = json!({
            "schema": RECEIPT_SCHEMA_V1,
            "public_key": "AA==",
        });
        assert_eq!(detect_format(&overlap), ReceiptFormat::Unknown);

        assert_eq!(detect_format(&json!("not a receipt")), ReceiptFormat::Unknown);
        assert_eq!(detect_format(&json!({"schema": "dirgha.receipt/v2"})), ReceiptFormat::Unknown);
    }

    #[test]
    fn hmac_matches_the_rfc_4231_vector() {
        // RFC 4231 test case 1, truncated to the algorithm under test.
        let key = [0x0bu8; 20];
        let message = b"Hi There";
        assert_eq!(
            hmac_sha256_hex(&key, message),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn hmac_handles_keys_longer_than_the_block_size() {
        let key = [0xaau8; 100];
        let digest = hmac_sha256_hex(&key, b"message");
        assert_eq!(digest.len(), 64);
        assert!(digest.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }

    #[test]
    fn unsigned_and_malformed_core_records_fail_closed() {
        let unsigned = json!({
            "scheme": "unsigned-dev",
            "head_hash": "h",
            "signature": "",
        });
        assert_eq!(
            verify_legacy_receipt(&unsigned, &LegacyVerifyOptions::default()).reason,
            "unsigned_dev_not_trusted"
        );

        let options = LegacyVerifyOptions {
            allow_unsigned: true,
            ..LegacyVerifyOptions::default()
        };
        let verdict = verify_legacy_receipt(&unsigned, &options);
        assert!(verdict.ok);
        assert_eq!(verdict.reason, "unsigned_allowed");
        assert_eq!(verdict.trust, "chain-only");
        assert_eq!(verdict.state, "legacy-unchecked");
        assert!(verdict.legacy_unchecked);

        let with_signature = json!({
            "scheme": "unsigned-dev",
            "head_hash": "h",
            "signature": "0011",
        });
        assert_eq!(
            verify_legacy_receipt(&with_signature, &options).reason,
            "malformed_core_receipt"
        );
        let empty_head = json!({
            "scheme": "unsigned-dev",
            "head_hash": "",
            "signature": "",
        });
        assert_eq!(
            verify_legacy_receipt(&empty_head, &options).reason,
            "malformed_core_receipt"
        );
    }

    #[test]
    fn malformed_core_signatures_are_not_guessed() {
        let options = LegacyVerifyOptions {
            public_key: Some([7; 32]),
            ..LegacyVerifyOptions::default()
        };
        for (signature, reason) in [
            ("", "malformed_core_receipt"),
            ("zz", "malformed_core_receipt"),
            ("abc", "malformed_core_receipt"),
            ("0011", "core_signature_invalid"),
        ] {
            let receipt = json!({
                "scheme": "ed25519-v1",
                "head_hash": "h",
                "signature": signature,
            });
            assert_eq!(verify_legacy_receipt(&receipt, &options).reason, reason, "{signature:?}");
        }
    }

    #[test]
    fn canonical_and_ambiguous_inputs_are_not_verified_here() {
        let canonical_shape = json!({
            "schema": RECEIPT_SCHEMA_V1,
            "kind": "run-record",
            "key_id": "k",
            "algorithm": "Ed25519",
            "payload": {},
            "payload_sha256": "a".repeat(64),
            "issued_at": "2026-12-22T00:00:00Z",
            "nonce": "0011223344556677",
            "signature": "AA==",
        });
        assert_eq!(
            verify_legacy_receipt(&canonical_shape, &LegacyVerifyOptions::default()).reason,
            "unsupported_format"
        );
        assert_eq!(
            verify_legacy_receipt(&json!({"schema": "dirgha.receipt/v2"}), &LegacyVerifyOptions::default())
                .reason,
            "unsupported_schema"
        );
        assert_eq!(
            verify_legacy_receipt(&json!({"nothing": 1}), &LegacyVerifyOptions::default()).reason,
            "unknown_format"
        );
        assert_eq!(
            verify_legacy_receipt(&json!([]), &LegacyVerifyOptions::default()).reason,
            "unknown_format"
        );
    }
}
