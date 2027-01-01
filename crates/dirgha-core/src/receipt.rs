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
//! # Receipt freshness is opt-in
//!
//! Key validity answers "was the key usable at verification time?". A separate
//! [`ReceiptFreshnessPolicy`] answers "is the receipt itself recent enough?".
//! Without a policy `issued_at` is only shape-checked, exactly like TS; with
//! one, an age greater than `max_age_micros` is [`ReceiptError::ReceiptExpired`]
//! and an `issued_at` more than `future_skew_micros` ahead of the clock is
//! [`ReceiptError::ReceiptNotYetValid`]. Equality is a boundary on both sides.
//! The TS `maxAgeSeconds` / `futureSkewSeconds` options are the same contract.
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

use crate::jcs::{canonicalize, canonicalize_without_field, canonical_sha256_hex, JcsError};
use crate::receipt_kind::{
    is_known_receipt_kind, receipt_kind_binding_error, KIND_PAYLOAD_MISMATCH,
};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{Map, Value};
use std::collections::HashSet;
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
/// verifier needs (id, raw Ed25519 public key, status) plus the optional
/// `not_before` / `revoked_at` metadata the clock policy reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceiptKeyRecord {
    pub key_id: String,
    pub public_key: [u8; 32],
    pub status: ReceiptKeyStatus,
    pub not_before: Option<String>,
    pub revoked_at: Option<String>,
}

impl ReceiptKeyRecord {
    pub fn active(key_id: impl Into<String>, public_key: [u8; 32]) -> Self {
        Self {
            key_id: key_id.into(),
            public_key,
            status: ReceiptKeyStatus::Active,
            not_before: None,
            revoked_at: None,
        }
    }

    pub fn revoked(key_id: impl Into<String>, public_key: [u8; 32]) -> Self {
        Self {
            key_id: key_id.into(),
            public_key,
            status: ReceiptKeyStatus::Revoked,
            not_before: None,
            revoked_at: None,
        }
    }

    /// Attach a `not_before` stamp (the clock policy then enforces it).
    pub fn with_not_before(mut self, value: impl Into<String>) -> Self {
        self.not_before = Some(value.into());
        self
    }

    /// Attach a `revoked_at` stamp (the clock policy then enforces it).
    pub fn with_revoked_at(mut self, value: impl Into<String>) -> Self {
        self.revoked_at = Some(value.into());
        self
    }
}

/// The first clock-policy failure for a resolved key, if any.
///
/// Precedence is fixed and shared with TS: malformed metadata, then
/// `revoked_at`, then `not_before`. Status (`revoked`) is checked by the caller
/// before this and stays authoritative.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyClockError {
    InvalidTimestamp,
    Revoked,
    NotYetValid,
}

/// Parse an RFC 3339 timestamp to integer microseconds since the Unix epoch.
///
/// Accepted form: `YYYY-MM-DDTHH:MM:SS[.frac](Z|+HH:MM|-HH:MM)`. The fraction
/// is truncated to six digits; leap seconds (`:60`) and out-of-range dates are
/// rejected. `None` means malformed, so callers fail closed instead of
/// guessing. Mirrors `parseTimestampMicros` in `src/receipts/trust-store.ts`.
pub fn parse_timestamp_micros(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    // Shortest accepted form: YYYY-MM-DDTHH:MM:SSZ (20 bytes).
    if bytes.len() < 20 {
        return None;
    }
    let year = parse_fixed_digits(bytes, 0, 4)?;
    if bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' {
        return None;
    }
    let month = parse_fixed_digits(bytes, 5, 2)?;
    let day = parse_fixed_digits(bytes, 8, 2)?;
    if bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let hour = parse_fixed_digits(bytes, 11, 2)?;
    let minute = parse_fixed_digits(bytes, 14, 2)?;
    let second = parse_fixed_digits(bytes, 17, 2)?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let mut index = 19;
    let mut fraction_micros = 0i64;
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        for (slot, digit) in bytes[start..index].iter().take(6).enumerate() {
            fraction_micros += i64::from(digit - b'0') * 10i64.pow(5 - slot as u32);
        }
    }
    let offset_seconds = match bytes.get(index) {
        Some(b'Z') => {
            index += 1;
            0
        }
        Some(sign @ (b'+' | b'-')) => {
            let sign = if *sign == b'-' { -1 } else { 1 };
            let offset_hours = parse_fixed_digits(bytes, index + 1, 2)?;
            if bytes.get(index + 3) != Some(&b':') {
                return None;
            }
            let offset_minutes = parse_fixed_digits(bytes, index + 4, 2)?;
            if offset_hours > 23 || offset_minutes > 59 {
                return None;
            }
            index += 6;
            sign * (offset_hours * 3600 + offset_minutes * 60)
        }
        _ => return None,
    };
    if index != bytes.len() {
        return None;
    }
    let seconds = days_from_civil(year, month, day) * 86_400
        + hour * 3600
        + minute * 60
        + second
        - offset_seconds;
    Some(seconds * 1_000_000 + fraction_micros)
}

fn parse_fixed_digits(bytes: &[u8], start: usize, length: usize) -> Option<i64> {
    let mut value = 0i64;
    for byte in bytes.get(start..start + length)? {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value * 10 + i64::from(byte - b'0');
    }
    Some(value)
}

fn is_leap_year(year: i64) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    const LENGTHS: [i64; 12] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if month == 2 && is_leap_year(year) {
        29
    } else {
        LENGTHS[(month - 1) as usize]
    }
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = year - if month <= 2 { 1 } else { 0 };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era =
        year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// Explicit `issued_at` freshness policy, mirrored by the TS
/// `ReceiptFreshnessPolicy`.
///
/// `max_age_micros` is opt-in: without a policy the verifier never compares
/// `issued_at` to the clock (backward compatible). `future_skew_micros` bounds
/// how far `issued_at` may lead the clock; the default is zero, so any future
/// stamp fails closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReceiptFreshnessPolicy {
    pub max_age_micros: i64,
    pub future_skew_micros: i64,
}

impl ReceiptFreshnessPolicy {
    /// Build a policy from whole seconds, failing closed on overflow instead of
    /// silently wrapping (TS rejects any non-safe-integer microsecond value).
    pub fn new(max_age_seconds: u64, future_skew_seconds: u64) -> Result<Self, ReceiptError> {
        fn to_micros(seconds: u64) -> Option<i64> {
            seconds
                .checked_mul(1_000_000)
                .and_then(|value| i64::try_from(value).ok())
        }
        let max_age_micros = to_micros(max_age_seconds).ok_or(
            ReceiptError::InvalidFreshnessPolicy(
                "max_age_seconds exceeds the microsecond range",
            ),
        )?;
        let future_skew_micros = to_micros(future_skew_seconds).ok_or(
            ReceiptError::InvalidFreshnessPolicy(
                "future_skew_seconds exceeds the microsecond range",
            ),
        )?;
        Ok(Self {
            max_age_micros,
            future_skew_micros,
        })
    }
}

/// First freshness failure for a canonical receipt's `issued_at`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptFreshnessError {
    InvalidIssuedAt,
    NotYetValid,
    Expired,
}

/// First freshness failure for `issued_at` at `clock_micros`, or `None`.
///
/// A malformed stamp is [`ReceiptFreshnessError::InvalidIssuedAt`]. An instant
/// ahead of the clock by more than `future_skew_micros` is
/// [`ReceiptFreshnessError::NotYetValid`]; an age greater than
/// `max_age_micros` is [`ReceiptFreshnessError::Expired`]. Equality is a
/// boundary: exactly `max_age` old is fresh, exactly `future_skew` ahead is
/// valid. Mirrors `receiptFreshnessError` in `src/receipts/freshness.ts`.
pub fn receipt_freshness_error(
    issued_at: &str,
    clock_micros: i64,
    policy: &ReceiptFreshnessPolicy,
) -> Option<ReceiptFreshnessError> {
    let issued_micros = match parse_timestamp_micros(issued_at) {
        Some(value) => value,
        None => return Some(ReceiptFreshnessError::InvalidIssuedAt),
    };
    let age_micros = clock_micros - issued_micros;
    if age_micros < 0 {
        let ahead_micros = issued_micros.saturating_sub(clock_micros);
        return (ahead_micros > policy.future_skew_micros)
            .then_some(ReceiptFreshnessError::NotYetValid);
    }
    (age_micros > policy.max_age_micros).then_some(ReceiptFreshnessError::Expired)
}

/// Current wall clock in microseconds; only the default (non-injected) path
/// uses it, so tests and the vector corpus stay deterministic.
pub fn system_timestamp_micros() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(elapsed) => {
            elapsed.as_secs() as i64 * 1_000_000 + i64::from(elapsed.subsec_micros())
        }
        Err(error) => {
            let elapsed = error.duration();
            -(elapsed.as_secs() as i64 * 1_000_000 + i64::from(elapsed.subsec_micros()))
        }
    }
}

/// First clock-policy failure for a resolved key at `clock_micros`, or `None`.
///
/// A key is valid exactly at its `not_before` and already revoked exactly at
/// its `revoked_at`; a malformed stamp fails closed before either comparison.
pub fn key_clock_error(
    record: &ReceiptKeyRecord,
    clock_micros: i64,
) -> Option<KeyClockError> {
    let not_before = match record.not_before.as_deref() {
        Some(value) => Some(parse_timestamp_micros(value)),
        None => None,
    };
    let revoked_at = match record.revoked_at.as_deref() {
        Some(value) => Some(parse_timestamp_micros(value)),
        None => None,
    };
    if matches!(not_before, Some(None)) || matches!(revoked_at, Some(None)) {
        return Some(KeyClockError::InvalidTimestamp);
    }
    if let Some(Some(at)) = revoked_at {
        if clock_micros >= at {
            return Some(KeyClockError::Revoked);
        }
    }
    if let Some(Some(from)) = not_before {
        if clock_micros < from {
            return Some(KeyClockError::NotYetValid);
        }
    }
    None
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

/// In-memory replay guard keyed by receipt token: the Rust mirror of the TS
/// `ReplayGuard` in `src/receipts/receipt.ts`.
///
/// A token is recorded only after a receipt has passed every other check, so a
/// failed verification never consumes a token. For `dirgha.receipt/v1` the
/// token is exactly `nonce:<nonce>` (see [`canonical_replay_token`]).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReceiptReplayGuard {
    seen: HashSet<String>,
}

impl ReceiptReplayGuard {
    /// An empty guard.
    pub fn new() -> Self {
        Self::default()
    }

    /// A guard preloaded with tokens (the TS constructor takes an iterable).
    pub fn from_tokens<I, S>(tokens: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            seen: tokens.into_iter().map(Into::into).collect(),
        }
    }

    /// Whether the token was already recorded.
    pub fn has_seen(&self, token: &str) -> bool {
        self.seen.contains(token)
    }

    /// Record a token; returns `false` when it was already seen.
    pub fn record(&mut self, token: &str) -> bool {
        self.seen.insert(token.to_owned())
    }

    /// Number of recorded tokens (the TS `size` getter).
    pub fn len(&self) -> usize {
        self.seen.len()
    }

    /// Whether no token has been recorded.
    pub fn is_empty(&self) -> bool {
        self.seen.is_empty()
    }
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
    #[error("key_not_yet_valid: '{0}' is before its not_before")]
    KeyNotYetValid(String),
    #[error("invalid_key_timestamp: '{0}' has an unparseable not_before/revoked_at")]
    InvalidKeyTimestamp(String),
    #[error("invalid_clock: '{0}' is not an RFC 3339 timestamp")]
    InvalidClock(String),
    #[error("receipt_expired: issued_at is older than the configured maximum age")]
    ReceiptExpired,
    #[error("receipt_not_yet_valid: issued_at is ahead of the verification clock")]
    ReceiptNotYetValid,
    #[error("invalid_issued_at: '{0}' is not an RFC 3339 timestamp")]
    InvalidIssuedAt(String),
    #[error("invalid_freshness_policy: {0}")]
    InvalidFreshnessPolicy(&'static str),
    #[error("kind_payload_mismatch: '{0}' payload does not carry this kind's marker")]
    KindPayloadMismatch(String),
    #[error("malformed_expected: expected payload binding must be a JSON object")]
    MalformedExpected,
    #[error("expected_mismatch: payload does not carry every expected field with an equal JCS value")]
    ExpectedMismatch,
    #[error("replay_detected: the receipt token was already recorded by the replay guard")]
    ReplayDetected,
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
            Self::KeyNotYetValid(_) => "key_not_yet_valid",
            Self::InvalidKeyTimestamp(_) => "invalid_key_timestamp",
            Self::InvalidClock(_) => "invalid_clock",
            Self::ReceiptExpired => "receipt_expired",
            Self::ReceiptNotYetValid => "receipt_not_yet_valid",
            Self::InvalidIssuedAt(_) => "invalid_issued_at",
            Self::InvalidFreshnessPolicy(_) => "invalid_freshness_policy",
            Self::KindPayloadMismatch(_) => KIND_PAYLOAD_MISMATCH,
            Self::MalformedExpected => "malformed_expected",
            Self::ExpectedMismatch => "expected_mismatch",
            Self::ReplayDetected => "replay_detected",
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
    non_empty_str(object, field).map(str::to_owned)
}

fn non_empty_str<'a>(object: &'a Map<String, Value>, field: &str) -> Result<&'a str, ReceiptError> {
    match object.get(field).and_then(Value::as_str) {
        Some(value) if !value.is_empty() => Ok(value),
        _ => Err(ReceiptError::MalformedReceipt("canonical string fields must be non-empty strings")),
    }
}

/// Subset payload binding, mirroring TS `payloadMatches`.
///
/// Every key in `expected` must exist in `payload` and its value must be
/// JCS-equal (`canonicalize`); extra payload keys are allowed and an empty
/// expected object matches anything. Canonicalization failures count as a
/// mismatch, never a panic.
pub fn payload_matches_expected(payload: &Value, expected: &Value) -> bool {
    let Some(expected_object) = expected.as_object() else {
        return false;
    };
    let payload_object = payload.as_object();
    for (name, expected_value) in expected_object {
        let Some(payload_value) = payload_object.and_then(|object| object.get(name)) else {
            return false;
        };
        match (canonicalize(payload_value), canonicalize(expected_value)) {
            (Ok(left), Ok(right)) if left == right => {}
            _ => return false,
        }
    }
    true
}

/// Replay token for a `dirgha.receipt/v1` receipt: exactly `nonce:<nonce>`.
///
/// Mirrors the canonical branch of the TS `replayToken`; the legacy dialects
/// use different token shapes and stay TS-only.
pub fn canonical_replay_token(receipt: &Value) -> Result<String, ReceiptError> {
    receipt
        .get("nonce")
        .and_then(Value::as_str)
        .map(|nonce| format!("nonce:{nonce}"))
        .ok_or(ReceiptError::MalformedReceipt("nonce must be a string"))
}

/// Verify a parsed `dirgha.receipt/v1` document against a trusted key set at
/// the current wall clock.
///
/// Checks the exact field set, the documented field shapes, the
/// `payload_sha256` binding, the key clock policy and the Ed25519 signature
/// over the JCS bytes of every member except `signature`. Fails closed with a
/// named [`ReceiptError`]; never panics on malformed input.
pub fn verify_canonical_receipt(
    receipt: &Value,
    keys: &[ReceiptKeyRecord],
) -> Result<VerifiedReceipt, ReceiptError> {
    verify_canonical_receipt_at(receipt, keys, system_timestamp_micros(), None)
}

/// Verify at the current wall clock under an explicit freshness policy.
///
/// The policy is opt-in; [`verify_canonical_receipt`] never checks
/// `issued_at` against the clock.
pub fn verify_canonical_receipt_with_policy(
    receipt: &Value,
    keys: &[ReceiptKeyRecord],
    policy: &ReceiptFreshnessPolicy,
) -> Result<VerifiedReceipt, ReceiptError> {
    verify_canonical_receipt_at(receipt, keys, system_timestamp_micros(), Some(policy))
}

/// Verify at an injected RFC 3339 clock. The clock is parsed by
/// [`parse_timestamp_micros`]; a malformed clock fails closed as
/// [`ReceiptError::InvalidClock`] instead of falling back to wall time.
pub fn verify_canonical_receipt_with_clock(
    receipt: &Value,
    keys: &[ReceiptKeyRecord],
    clock: &str,
) -> Result<VerifiedReceipt, ReceiptError> {
    let clock_micros = parse_timestamp_micros(clock)
        .ok_or_else(|| ReceiptError::InvalidClock(clock.to_owned()))?;
    verify_canonical_receipt_at(receipt, keys, clock_micros, None)
}

/// Verify at an injected RFC 3339 clock under an explicit freshness policy.
/// A malformed clock fails closed before any comparison.
pub fn verify_canonical_receipt_with_clock_and_policy(
    receipt: &Value,
    keys: &[ReceiptKeyRecord],
    clock: &str,
    policy: &ReceiptFreshnessPolicy,
) -> Result<VerifiedReceipt, ReceiptError> {
    let clock_micros = parse_timestamp_micros(clock)
        .ok_or_else(|| ReceiptError::InvalidClock(clock.to_owned()))?;
    verify_canonical_receipt_at(receipt, keys, clock_micros, Some(policy))
}

pub(crate) fn verify_canonical_receipt_at(
    receipt: &Value,
    keys: &[ReceiptKeyRecord],
    clock_micros: i64,
    freshness: Option<&ReceiptFreshnessPolicy>,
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
    let issued_at = non_empty_str(object, "issued_at")?;
    let nonce = non_empty_str(object, "nonce")?;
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
    let signature_text = non_empty_str(object, "signature")?;
    let signature_bytes = decode_base64_strict(signature_text)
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
    match key_clock_error(record, clock_micros) {
        Some(KeyClockError::InvalidTimestamp) => {
            return Err(ReceiptError::InvalidKeyTimestamp(record.key_id.clone()));
        }
        Some(KeyClockError::Revoked) => {
            return Err(ReceiptError::KeyRevoked(record.key_id.clone()));
        }
        Some(KeyClockError::NotYetValid) => {
            return Err(ReceiptError::KeyNotYetValid(record.key_id.clone()));
        }
        None => {}
    }
    let verifying_key = VerifyingKey::from_bytes(&record.public_key)
        .map_err(|_| ReceiptError::SignatureInvalid)?;

    // 4. The signature must verify over JCS(every member except signature).
    let message = canonicalize_without_field(receipt, "signature")?;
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

    // 6. Freshness runs only after the receipt is authentic and well-formed, so
    //    a time-based reason is never reported for an unverified receipt.
    if let Some(policy) = freshness {
        match receipt_freshness_error(issued_at, clock_micros, policy) {
            Some(ReceiptFreshnessError::InvalidIssuedAt) => {
                return Err(ReceiptError::InvalidIssuedAt(issued_at.to_owned()));
            }
            Some(ReceiptFreshnessError::NotYetValid) => {
                return Err(ReceiptError::ReceiptNotYetValid);
            }
            Some(ReceiptFreshnessError::Expired) => return Err(ReceiptError::ReceiptExpired),
            None => {}
        }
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

/// Additive verification options for [`verify_canonical_receipt_with_options`]:
/// the canonical-receipt subset of the TS `ReceiptVerifyOptions`.
///
/// The existing `verify_canonical_receipt*` functions are unchanged and apply
/// none of these options. Ordering matches TS `verifyReceipt`: the receipt is
/// fully verified first, then `expected` is bound, then the replay token is
/// recorded.
#[derive(Default)]
pub struct ReceiptVerifyOptions<'a> {
    /// Injected verification clock in microseconds; the wall clock by default.
    pub clock_micros: Option<i64>,
    /// Opt-in `issued_at` freshness policy (see [`ReceiptFreshnessPolicy`]).
    pub freshness: Option<&'a ReceiptFreshnessPolicy>,
    /// Expected payload fields; a non-object value is `malformed_expected`.
    pub expected: Option<&'a Value>,
    /// Replay guard; a token is recorded only after every other check passes.
    pub replay_guard: Option<&'a mut ReceiptReplayGuard>,
}

/// Verify a canonical receipt with the additive options TS exposes: an injected
/// clock, freshness policy, `expected` payload binding and a replay guard.
///
/// Ordering is the TS contract: full verification first (including freshness),
/// then `expected` (`malformed_expected` for a non-object, `expected_mismatch`
/// when a field is missing or differs), then the replay token
/// (`replay_detected` on a second sighting). A failure at any step returns
/// before the token is recorded, so a rejected receipt never consumes its
/// nonce. The existing `verify_canonical_receipt*` functions keep their
/// behaviour.
pub fn verify_canonical_receipt_with_options(
    receipt: &Value,
    keys: &[ReceiptKeyRecord],
    options: ReceiptVerifyOptions<'_>,
) -> Result<VerifiedReceipt, ReceiptError> {
    let clock_micros = options.clock_micros.unwrap_or_else(system_timestamp_micros);
    let verified = verify_canonical_receipt_at(receipt, keys, clock_micros, options.freshness)?;
    if let Some(expected) = options.expected {
        if !expected.is_object() {
            return Err(ReceiptError::MalformedExpected);
        }
        if !payload_matches_expected(&verified.payload, expected) {
            return Err(ReceiptError::ExpectedMismatch);
        }
    }
    if let Some(guard) = options.replay_guard {
        let token = canonical_replay_token(receipt)?;
        if !guard.record(&token) {
            return Err(ReceiptError::ReplayDetected);
        }
    }
    Ok(verified)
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

/// Parse and verify at an injected RFC 3339 clock (see
/// [`verify_canonical_receipt_with_clock`]).
pub fn verify_canonical_receipt_json_with_clock(
    text: &str,
    keys: &[ReceiptKeyRecord],
    clock: &str,
) -> Result<VerifiedReceipt, ReceiptError> {
    let receipt: Value = serde_json::from_str(text)
        .map_err(|error| ReceiptError::InvalidJson(error.to_string()))?;
    verify_canonical_receipt_with_clock(&receipt, keys, clock)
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
    fn key_clock_policy_is_ordered_and_boundary_exact() {
        let clock = parse_timestamp_micros("2026-12-22T00:00:00Z").unwrap();
        let active = ReceiptKeyRecord::active("k", [7; 32]);
        assert_eq!(key_clock_error(&active, clock), None);
        let equal = active.clone().with_not_before("2026-12-22T00:00:00Z");
        assert_eq!(key_clock_error(&equal, clock), None);
        let future = active.clone().with_not_before("2026-12-22T00:00:01Z");
        assert_eq!(key_clock_error(&future, clock), Some(KeyClockError::NotYetValid));
        let revoked_at = active.clone().with_revoked_at("2026-12-22T00:00:00Z");
        assert_eq!(key_clock_error(&revoked_at, clock), Some(KeyClockError::Revoked));
        let not_yet_revoked = active.clone().with_revoked_at("2026-12-22T00:00:01Z");
        assert_eq!(key_clock_error(&not_yet_revoked, clock), None);
        // Revocation wins over a future not_before; a malformed stamp wins over both.
        let both = active
            .clone()
            .with_not_before("2026-12-23T00:00:00Z")
            .with_revoked_at("2026-12-21T00:00:00Z");
        assert_eq!(key_clock_error(&both, clock), Some(KeyClockError::Revoked));
        let malformed = active.clone().with_not_before("nope");
        assert_eq!(key_clock_error(&malformed, clock), Some(KeyClockError::InvalidTimestamp));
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

    #[test]
    fn replay_guard_records_each_token_once() {
        let mut guard = ReceiptReplayGuard::new();
        assert!(guard.is_empty());
        assert!(!guard.has_seen("nonce:abc"));
        assert!(guard.record("nonce:abc"));
        assert!(guard.has_seen("nonce:abc"));
        assert!(!guard.record("nonce:abc"));
        assert_eq!(guard.len(), 1);
        let preloaded = ReceiptReplayGuard::from_tokens(["nonce:abc", "nonce:def"]);
        assert!(preloaded.has_seen("nonce:abc"));
        assert_eq!(preloaded.len(), 2);
    }

    #[test]
    fn expected_binding_is_subset_and_jcs_equal() {
        let payload = json!({
            "count": 3,
            "nested": {"b": 2, "a": "line\nbreak\u{1}end"},
            "ctrl\u{1}key": "quote\"backslash\\",
        });
        // Exact and subset matches.
        assert!(payload_matches_expected(&payload, &json!({"count": 3})));
        assert!(payload_matches_expected(&payload, &json!({})));
        // Nested object: key order is irrelevant, control chars are escaped the same way.
        assert!(payload_matches_expected(
            &payload,
            &json!({"nested": {"a": "line\nbreak\u{1}end", "b": 2}})
        ));
        assert!(payload_matches_expected(
            &payload,
            &json!({"ctrl\u{1}key": "quote\"backslash\\"})
        ));
        // Value mismatch, missing key, non-object expected.
        assert!(!payload_matches_expected(&payload, &json!({"count": 4})));
        assert!(!payload_matches_expected(&payload, &json!({"absent": true})));
        assert!(!payload_matches_expected(&payload, &json!(42)));
        // Extra payload keys are allowed, but every expected key must exist.
        assert!(payload_matches_expected(&payload, &json!({"count": 3})));
        assert!(!payload_matches_expected(&payload, &json!({"count": 3, "extra": null})));
    }

    #[test]
    fn canonical_replay_token_is_the_nonce() {
        assert_eq!(
            canonical_replay_token(&json!({"nonce": "0011223344556677"})).unwrap(),
            "nonce:0011223344556677"
        );
        assert!(canonical_replay_token(&json!({"nonce": 7})).is_err());
        assert!(canonical_replay_token(&json!({})).is_err());
    }

    #[test]
    fn replay_and_expected_errors_keep_their_ts_reason_strings() {
        assert_eq!(ReceiptError::MalformedExpected.reason(), "malformed_expected");
        assert_eq!(ReceiptError::ExpectedMismatch.reason(), "expected_mismatch");
        assert_eq!(ReceiptError::ReplayDetected.reason(), "replay_detected");
    }
}
