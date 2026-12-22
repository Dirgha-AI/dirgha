//! Dual-control S2 approval ticket verification in Rust.
//!
//! Mirrors two TypeScript verifiers:
//!
//! * `verifyS2ApprovalToken` / `computeActionHash` in
//!   `src/safety/lokahi-conformance.ts` (Lokahi Rule 14: 45s Ahimsa silence =
//!   refusal, optional nonce replay set, trusted approver PEM list);
//! * `verifyVoteTicket` / `s2ActionHash` in
//!   `packages/control-plane/src/approvals/ticket.ts` (the control-plane
//!   quorum ring with the stable `VoteTicketReason` vocabulary).
//!
//! Both verifiers operate on the raw JSON ticket ([`serde_json::Value`]), not a
//! typed struct, exactly like the TypeScript `{ ...ticket }` spread: unknown
//! fields (including the optional control-plane `approvalId`) stay in the
//! signed bytes and are covered by the Ed25519 signature. The signed payload is
//! RFC 8785 JCS of the ticket with `signature` removed, produced by
//! [`crate::jcs::canonicalize`]; the signature is
//! `ed25519:<base64>` and the key is identified by the SHA-256 hex of its
//! SPKI DER public key.
//!
//! # Clock and replay are caller inputs
//!
//! Verification is pure. Callers pass the clock explicitly (epoch
//! milliseconds, or `SystemTime` through the `_with_system_time` variants),
//! and for the conformance verifier an optional `used_nonces` set. A
//! successful [`verify_s2_approval_token`] inserts the ticket nonce into that
//! set; a failed one inserts nothing. `verifyVoteTicket` in TS deliberately
//! does not check replay (`ticket_replayed` is written by the control plane's
//! durable nonce ledger), so [`verify_vote_ticket`] is pure too;
//! [`VoteTicketReason::Replayed`] names the vocabulary entry honestly.
//!
//! # PEM support and strictness
//!
//! Node's `createPublicKey` accepts any PEM key type and is tolerant of
//! surrounding text. This module implements a minimal strict parser for the
//! standard Ed25519 `-----BEGIN PUBLIC KEY-----` / `-----END PUBLIC KEY-----`
//! SubjectPublicKeyInfo block, wrapped or unwrapped, with standard padded
//! base64. The DER must be the exact 44-byte Ed25519 SPKI structure
//! (`302a300506032b6570032100` followed by the 32-byte public key), and the
//! fingerprint is SHA-256 hex of those 44 DER bytes — identical to the TS
//! fingerprint for every PEM the TS issuer emits. PEMs Node would accept but
//! this parser rejects are treated as invalid (never as trusted).
//!
//! Ed25519 verification uses `verify_strict`, like [`crate::receipt`]: it
//! rejects small-order and non-canonically encoded points, so anything Rust
//! accepts the TS/OpenSSL verifier also accepts.
//!
//! # Signature decoding and timestamps
//!
//! The TS verifiers decode signatures with Node's permissive
//! `Buffer.from(text, "base64")`; [`decode_base64_node`] reproduces that
//! exactly (base64 and base64url alphabets accepted, whitespace and other
//! non-alphabet characters ignored, decoding stops at the first `=`). The TS
//! timestamp checks use `Date.parse` on ISO strings; [`parse_js_date_ms`]
//! implements the ECMAScript ISO date/date-time grammar (millisecond
//! precision, `Z` or numeric offsets, date-only forms in UTC). Non-ISO
//! `Date.parse` forms are not accepted, and offset-less date-times are treated
//! as UTC rather than host-local time. All tickets minted by the TS issuer
//! (`Date#toISOString`) use `Z` and round-trip identically.

use crate::host::{SIGNATURE_ALG_ED25519, SIGNATURE_ALG_ML_DSA_44, SIGNATURE_ALG_ML_DSA_65};
use crate::jcs::{JcsError, canonical_sha256_hex, canonicalize, format_number};
use crate::receipt::decode_base64_strict;
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::time::SystemTime;
use thiserror::Error;

/// Canonical S2 approval ticket version (`lokahi.s2.v1`).
pub const S2_TICKET_VERSION: &str = "lokahi.s2.v1";
/// Future-dated tickets tolerated for clock skew; matches the TS verifiers.
pub const TICKET_CLOCK_SKEW_MS: i64 = 5_000;
/// Clock skew used by the conformance verifier (same 5 seconds as the vote
/// ticket verifier).
pub const S2_APPROVAL_CLOCK_SKEW_MS: i64 = TICKET_CLOCK_SKEW_MS;

/// Ed25519 SubjectPublicKeyInfo DER prefix (12 bytes); the raw public key is
/// the remaining 32 bytes.
pub const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

/// Exact reason strings of `verifyS2ApprovalToken`.
pub mod s2_reason {
    pub const S2_APPROVAL_MISSING: &str = "s2_approval_missing";
    pub const SIGNATURE_ALG_UNIMPLEMENTED_PREFIX: &str = "signature_alg_unimplemented:";
    pub const UNSUPPORTED_SIGNATURE_ALG_PREFIX: &str = "unsupported_signature_alg:";
    pub const NO_TRUSTED_APPROVERS_CONFIGURED: &str = "no_trusted_approvers_configured";
    pub const S2_APPROVAL_EXPIRED_SILENCE_REFUSAL: &str = "s2_approval_expired_silence_refusal";
    pub const S2_APPROVAL_FUTURE_TIMESTAMP: &str = "s2_approval_future_timestamp";
    pub const S2_ACTION_HASH_MISMATCH: &str = "s2_action_hash_mismatch";
    pub const S2_SELF_APPROVAL_FORBIDDEN: &str = "s2_self_approval_forbidden";
    pub const S2_APPROVAL_REPLAY_DETECTED: &str = "s2_approval_replay_detected";
    pub const S2_SIGNATURE_FORMAT_INVALID: &str = "s2_signature_format_invalid";
    pub const S2_SIGNATURE_UNTRUSTED_OR_INVALID: &str = "s2_signature_untrusted_or_invalid";
}

/// Failure of an action-hash computation (currently only non-finite numbers,
/// which `serde_json::Value` cannot represent).
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ApprovalError {
    #[error("jcs canonicalization failed: {0}")]
    Jcs(#[from] JcsError),
}

/// The exact S2 action digest: SHA-256 hex over JCS of `{ tool, input }`.
///
/// A missing or `null` input is the empty object `{}`, matching the TS
/// `input ?? {}` expression. Field order is irrelevant by JCS; array order,
/// value types and every key are bound.
pub fn compute_action_hash(tool: &str, input: Option<&Value>) -> Result<String, ApprovalError> {
    let resolved_input = match input {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(value) => value.clone(),
    };
    let payload = Value::Object(Map::from_iter([
        ("tool".to_string(), Value::String(tool.to_string())),
        ("input".to_string(), resolved_input),
    ]));
    Ok(canonical_sha256_hex(&payload)?)
}

/// Alias of [`compute_action_hash`] using the control-plane name
/// (`s2ActionHash` in `packages/control-plane/src/approvals/ticket.ts`).
pub fn s2_action_hash(tool: &str, input: Option<&Value>) -> Result<String, ApprovalError> {
    compute_action_hash(tool, input)
}

/// Resolution of a signed envelope's `alg` field.
///
/// Absent `alg` is a legacy envelope and resolves to Ed25519. `ed25519` is
/// implemented. `ml-dsa-44` / `ml-dsa-65` are reserved and explicitly
/// unimplemented. Anything else is unsupported. The error is the exact TS
/// reason string (`signature_alg_unimplemented:<value>` or
/// `unsupported_signature_alg:<value>`).
pub fn resolve_signature_alg(value: Option<&Value>) -> Result<&'static str, String> {
    let Some(value) = value else {
        return Ok(SIGNATURE_ALG_ED25519);
    };
    if let Some(text) = value.as_str() {
        if text == SIGNATURE_ALG_ED25519 {
            return Ok(SIGNATURE_ALG_ED25519);
        }
        if text == SIGNATURE_ALG_ML_DSA_44 || text == SIGNATURE_ALG_ML_DSA_65 {
            return Err(format!(
                "{}{text}",
                s2_reason::SIGNATURE_ALG_UNIMPLEMENTED_PREFIX
            ));
        }
        return Err(format!(
            "{}{text}",
            s2_reason::UNSUPPORTED_SIGNATURE_ALG_PREFIX
        ));
    }
    // Only strings can equal a reserved identifier; non-strings are unsupported
    // after being rendered with JS `String(value)`.
    Err(format!(
        "{}{}",
        s2_reason::UNSUPPORTED_SIGNATURE_ALG_PREFIX,
        js_string(value)
    ))
}

/// JavaScript `String(value)` for a JSON value, used only in the dynamic
/// algorithm-refusal reason strings.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number
            .as_f64()
            .and_then(|value| format_number(value).ok())
            .unwrap_or_default(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// Node's permissive base64 decoding (`Buffer.from(text, "base64")`).
///
/// Accepts both the standard (`+`, `/`) and base64url (`-`, `_`) alphabets,
/// ignores every character outside the alphabet (including whitespace), stops
/// at the first `=`, drops a trailing lone sextet, and pads short final
/// groups with zero bits: `"YQ"` -> `0x61`, `"YQR"` -> `0x61 0x04`.
pub fn decode_base64_node(value: &str) -> Vec<u8> {
    let mut sextets = Vec::with_capacity(value.len());
    for byte in value.bytes() {
        if byte == b'=' {
            break;
        }
        if let Some(sextet) = node_base64_sextet(byte) {
            sextets.push(sextet);
        }
    }
    let mut out = Vec::with_capacity(sextets.len() / 4 * 3 + 2);
    let (chunks, remainder) = sextets.as_chunks::<4>();
    for chunk in chunks {
        out.push((chunk[0] << 2) | (chunk[1] >> 4));
        out.push((chunk[1] << 4) | (chunk[2] >> 2));
        out.push((chunk[2] << 6) | chunk[3]);
    }
    match remainder {
        [first, second] => out.push((first << 2) | (second >> 4)),
        [first, second, third] => {
            out.push((first << 2) | (second >> 4));
            out.push((second << 4) | (third >> 2));
        }
        _ => {}
    }
    out
}

fn node_base64_sextet(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

/// Parse the standard Ed25519 SPKI PEM block into its 44-byte DER encoding.
///
/// Strict: the first non-empty line must be `-----BEGIN PUBLIC KEY-----`, the
/// last non-empty line must be `-----END PUBLIC KEY-----`, the body must be
/// standard padded base64 (line wraps/whitespace allowed), and the decoded DER
/// must be the exact Ed25519 SubjectPublicKeyInfo prefix plus 32 key bytes.
pub fn parse_ed25519_spki_der(public_key_pem: &str) -> Option<[u8; 44]> {
    let pem = public_key_pem.trim();
    let lines: Vec<&str> = pem.lines().map(str::trim).collect();
    if lines.len() < 3 {
        return None;
    }
    if lines.first() != Some(&"-----BEGIN PUBLIC KEY-----") {
        return None;
    }
    if lines.last() != Some(&"-----END PUBLIC KEY-----") {
        return None;
    }
    let mut body = String::new();
    for line in &lines[1..lines.len() - 1] {
        if line.is_empty() || line.contains("-----") {
            return None;
        }
        for ch in line.chars() {
            if ch.is_whitespace() {
                continue;
            }
            if !(ch.is_ascii_alphanumeric() || ch == '+' || ch == '/' || ch == '=') {
                return None;
            }
            body.push(ch);
        }
    }
    if body.is_empty() {
        return None;
    }
    let decoded = decode_base64_strict(&body)?;
    let der: [u8; 44] = decoded.try_into().ok()?;
    if der[..ED25519_SPKI_PREFIX.len()] != ED25519_SPKI_PREFIX {
        return None;
    }
    Some(der)
}

/// Extract the raw 32-byte Ed25519 public key from a standard SPKI PEM.
pub fn parse_ed25519_spki_pem(public_key_pem: &str) -> Option<[u8; 32]> {
    let der = parse_ed25519_spki_der(public_key_pem)?;
    let mut key = [0u8; 32];
    key.copy_from_slice(&der[ED25519_SPKI_PREFIX.len()..]);
    Some(key)
}

/// SHA-256 hex of the parsed SPKI DER bytes — the `approverKeyFingerprint`
/// format shared with TS (`sha256Hex(createPublicKey(pem).export({type:"spki",
/// format:"der"}))`).
pub fn spki_fingerprint_sha256(public_key_pem: &str) -> Option<String> {
    let der = parse_ed25519_spki_der(public_key_pem)?;
    Some(hex::encode(Sha256::digest(der)))
}

/// Verify an Ed25519 signature over `message` with a raw 32-byte public key.
///
/// Uses `verify_strict` (like [`crate::receipt`]). Any malformed key or
/// signature length simply returns `false`.
pub fn verify_ed25519_raw(public_key: &[u8; 32], message: &[u8], signature: &[u8]) -> bool {
    let Ok(verifying_key) = VerifyingKey::from_bytes(public_key) else {
        return false;
    };
    let Ok(signature_bytes): Result<[u8; 64], _> = signature.try_into() else {
        return false;
    };
    let signature = Signature::from_bytes(&signature_bytes);
    verifying_key.verify_strict(message, &signature).is_ok()
}

/// Convert a [`SystemTime`] to Unix epoch milliseconds (negative before 1970).
pub fn system_time_to_epoch_ms(time: SystemTime) -> i64 {
    match time.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(elapsed) => elapsed.as_millis() as i64,
        Err(error) => -(error.duration().as_millis() as i64),
    }
}

/// Parse a JS-style ISO date/date-time string to Unix epoch milliseconds.
///
/// Accepted forms: `YYYY`, `YYYY-MM`, `YYYY-MM-DD`, and those date forms
/// followed by `T`, `t` or a space and `HH:mm[:ss[.fraction]]` with an
/// optional `Z`/`z` or `±HH:mm` / `±HHmm` offset. Fractional digits beyond
/// milliseconds are truncated (as JS does), date-only forms are UTC, and
/// offset-less date-times are treated as UTC. Returns `None` for anything
/// JS `Date.parse` would not treat as an ISO date.
pub fn parse_js_date_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 4 {
        return None;
    }
    let year = parse_digits(bytes, 0, 4)?;
    let mut index = 4;
    let mut month = 1i64;
    let mut day = 1i64;
    if index < bytes.len() {
        if bytes[index] != b'-' {
            return None;
        }
        month = parse_digits(bytes, index + 1, 2)?;
        index += 3;
        if index < bytes.len() {
            if bytes[index] != b'-' {
                return None;
            }
            day = parse_digits(bytes, index + 1, 2)?;
            index += 3;
        }
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    if index == bytes.len() {
        let days = days_from_civil(year, month, day);
        return Some(days * 86_400_000);
    }
    if !matches!(bytes[index], b'T' | b't' | b' ') {
        return None;
    }
    index += 1;
    let hour = parse_digits(bytes, index, 2)?;
    index += 2;
    if bytes.get(index) != Some(&b':') {
        return None;
    }
    index += 1;
    let minute = parse_digits(bytes, index, 2)?;
    index += 2;
    let mut second = 0i64;
    let mut millis = 0i64;
    if bytes.get(index) == Some(&b':') {
        index += 1;
        second = parse_digits(bytes, index, 2)?;
        index += 2;
        if bytes.get(index) == Some(&b'.') {
            index += 1;
            let start = index;
            while index < bytes.len() && bytes[index].is_ascii_digit() {
                index += 1;
            }
            if index == start {
                return None;
            }
            let fraction = &text[start..index];
            let mut padded = String::new();
            for ch in fraction.chars().take(3) {
                padded.push(ch);
            }
            while padded.len() < 3 {
                padded.push('0');
            }
            millis = padded.parse::<i64>().ok()?;
        }
    }
    let mut offset_minutes = 0i64;
    if index < bytes.len() {
        match bytes[index] {
            b'Z' | b'z' => {
                index += 1;
                if index != bytes.len() {
                    return None;
                }
            }
            sign @ (b'+' | b'-') => {
                let sign = if sign == b'-' { -1 } else { 1 };
                index += 1;
                let offset_hours = parse_digits(bytes, index, 2)?;
                index += 2;
                let offset_minutes_part;
                if bytes.get(index) == Some(&b':') {
                    index += 1;
                    offset_minutes_part = parse_digits(bytes, index, 2)?;
                    index += 2;
                } else {
                    offset_minutes_part = parse_digits(bytes, index, 2)?;
                    index += 2;
                }
                if index != bytes.len() || offset_hours > 23 || offset_minutes_part > 59 {
                    return None;
                }
                offset_minutes = sign * (offset_hours * 60 + offset_minutes_part);
            }
            _ => return None,
        }
    }
    if minute > 59 || second > 59 || hour > 24 {
        return None;
    }
    if hour == 24 && (minute != 0 || second != 0 || millis != 0) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1000 + millis)
}

fn parse_digits(bytes: &[u8], start: usize, length: usize) -> Option<i64> {
    let slice = bytes.get(start..start + length)?;
    let mut value = 0i64;
    for byte in slice {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value * 10 + i64::from(byte - b'0');
    }
    Some(value)
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = year - if month <= 2 { 1 } else { 0 };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn date_parse_value(value: Option<&Value>) -> Option<i64> {
    let text = value?.as_str()?;
    parse_js_date_ms(text)
}

fn is_non_empty_string(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(text)) if !text.trim().is_empty())
}

/// Result of `verifyS2ApprovalToken`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct S2ApprovalVerifyResult {
    pub approved: bool,
    pub reason: Option<String>,
    pub approver_id: Option<String>,
}

impl S2ApprovalVerifyResult {
    pub fn reason(&self) -> Option<&str> {
        self.reason.as_deref()
    }

    fn refused(reason: impl Into<String>) -> Self {
        Self {
            approved: false,
            reason: Some(reason.into()),
            approver_id: None,
        }
    }

    fn approved(approver_id: Option<String>) -> Self {
        Self {
            approved: true,
            reason: None,
            approver_id,
        }
    }
}

/// Options for [`verify_s2_approval_token`], mirroring
/// `S2ApprovalVerifyOptions` minus the clock and nonce set (passed
/// separately so verification stays pure and deterministic).
#[derive(Debug, Clone)]
pub struct S2ApprovalVerifyOptions<'a> {
    pub tool: &'a str,
    /// Input payload; `None` and `Some(Value::Null)` both bind `{}`.
    pub input: Option<&'a Value>,
    /// Exact action digest recorded when the approval was requested. When set
    /// it is used instead of recomputing from `tool` + `input`; `ticket.tool`
    /// is still compared.
    pub action_hash: Option<&'a str>,
    pub trusted_approver_public_keys_pem: &'a [String],
    /// Optional fingerprint of the agent's own key for separation of duties.
    pub agent_key_fingerprint: Option<&'a str>,
}

/// Verify a `lokahi.s2.v1` approval ticket at `now_ms` (Unix epoch ms).
///
/// Check order is exactly the TS verifier's: ticket version, `alg`
/// resolution, trusted approver list, expiry, future timestamp, action hash,
/// self-approval, nonce replay, signature format, then signature verification
/// against every trusted key whose SPKI fingerprint matches the ticket.
/// On success the nonce is added to `used_nonces` when provided; on any
/// refusal it is not.
pub fn verify_s2_approval_token(
    ticket: Option<&Value>,
    opts: &S2ApprovalVerifyOptions<'_>,
    now_ms: i64,
    mut used_nonces: Option<&mut HashSet<String>>,
) -> S2ApprovalVerifyResult {
    let Some(obj) = ticket.and_then(Value::as_object) else {
        return S2ApprovalVerifyResult::refused(s2_reason::S2_APPROVAL_MISSING);
    };
    if obj.get("ticketVersion").and_then(Value::as_str) != Some(S2_TICKET_VERSION) {
        return S2ApprovalVerifyResult::refused(s2_reason::S2_APPROVAL_MISSING);
    }
    if let Err(reason) = resolve_signature_alg(obj.get("alg")) {
        return S2ApprovalVerifyResult::refused(reason);
    }
    if opts.trusted_approver_public_keys_pem.is_empty() {
        return S2ApprovalVerifyResult::refused(s2_reason::NO_TRUSTED_APPROVERS_CONFIGURED);
    }
    let expires_ms = date_parse_value(obj.get("expiresAt"));
    let issued_ms = date_parse_value(obj.get("issuedAt"));
    match (expires_ms, issued_ms) {
        (Some(expires_ms), Some(issued_ms)) => {
            if expires_ms <= now_ms {
                return S2ApprovalVerifyResult::refused(
                    s2_reason::S2_APPROVAL_EXPIRED_SILENCE_REFUSAL,
                );
            }
            if issued_ms > now_ms + S2_APPROVAL_CLOCK_SKEW_MS {
                return S2ApprovalVerifyResult::refused(s2_reason::S2_APPROVAL_FUTURE_TIMESTAMP);
            }
        }
        _ => {
            return S2ApprovalVerifyResult::refused(s2_reason::S2_APPROVAL_EXPIRED_SILENCE_REFUSAL);
        }
    }

    let expected_hash = match opts.action_hash {
        Some(hash) => Some(hash.to_string()),
        None => compute_action_hash(opts.tool, opts.input).ok(),
    };
    let action_matches = match (&expected_hash, obj.get("tool"), obj.get("actionHash")) {
        (Some(expected), Some(Value::String(tool)), Some(Value::String(action_hash))) => {
            tool == opts.tool && action_hash == expected
        }
        _ => false,
    };
    if !action_matches {
        return S2ApprovalVerifyResult::refused(s2_reason::S2_ACTION_HASH_MISMATCH);
    }

    if let Some(agent_fingerprint) = opts.agent_key_fingerprint.filter(|value| !value.is_empty())
        && obj.get("approverKeyFingerprint").and_then(Value::as_str) == Some(agent_fingerprint)
    {
        return S2ApprovalVerifyResult::refused(s2_reason::S2_SELF_APPROVAL_FORBIDDEN);
    }

    if let Some(used) = used_nonces.as_deref()
        && let Some(nonce) = obj.get("nonce").and_then(Value::as_str)
        && used.contains(nonce)
    {
        return S2ApprovalVerifyResult::refused(s2_reason::S2_APPROVAL_REPLAY_DETECTED);
    }

    let Some(signature) = obj.get("signature").and_then(Value::as_str) else {
        return S2ApprovalVerifyResult::refused(s2_reason::S2_SIGNATURE_FORMAT_INVALID);
    };
    let Some(signature_body) = signature.strip_prefix("ed25519:") else {
        return S2ApprovalVerifyResult::refused(s2_reason::S2_SIGNATURE_FORMAT_INVALID);
    };
    let signature_bytes = decode_base64_node(signature_body);

    let mut unsigned = obj.clone();
    unsigned.remove("signature");
    let Ok(payload) = canonicalize(&Value::Object(unsigned)) else {
        return S2ApprovalVerifyResult::refused(s2_reason::S2_SIGNATURE_UNTRUSTED_OR_INVALID);
    };

    let ticket_fingerprint = obj.get("approverKeyFingerprint").and_then(Value::as_str);
    for pub_pem in opts.trusted_approver_public_keys_pem {
        let Some(public_key) = parse_ed25519_spki_pem(pub_pem) else {
            continue;
        };
        let Some(fingerprint) = spki_fingerprint_sha256(pub_pem) else {
            continue;
        };
        if ticket_fingerprint != Some(fingerprint.as_str()) {
            continue;
        }
        if verify_ed25519_raw(&public_key, payload.as_bytes(), &signature_bytes) {
            if let Some(used) = used_nonces.as_deref_mut()
                && let Some(nonce) = obj.get("nonce").and_then(Value::as_str)
            {
                used.insert(nonce.to_string());
            }
            let approver_id = obj
                .get("approverId")
                .and_then(Value::as_str)
                .map(str::to_string);
            return S2ApprovalVerifyResult::approved(approver_id);
        }
    }
    S2ApprovalVerifyResult::refused(s2_reason::S2_SIGNATURE_UNTRUSTED_OR_INVALID)
}

/// [`verify_s2_approval_token`] taking a [`SystemTime`] clock instead of epoch
/// milliseconds.
pub fn verify_s2_approval_token_with_system_time(
    ticket: Option<&Value>,
    opts: &S2ApprovalVerifyOptions<'_>,
    now: SystemTime,
    used_nonces: Option<&mut HashSet<String>>,
) -> S2ApprovalVerifyResult {
    verify_s2_approval_token(ticket, opts, system_time_to_epoch_ms(now), used_nonces)
}

/// The complete `VoteTicketReason` vocabulary from
/// `packages/control-plane/src/approvals/ticket.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoteTicketReason {
    ApproverRingNotConfigured,
    ApproverRingInvalid,
    TicketMissing,
    TicketMalformed,
    TicketAlgorithmUnsupported,
    TicketAlgorithmUnimplemented,
    TicketExpired,
    TicketFutureTimestamp,
    TicketActionMismatch,
    TicketApprovalMismatch,
    TicketApproverMismatch,
    TicketApproverNotRegistered,
    TicketSignatureMissing,
    TicketSignatureMalformed,
    TicketKeyNotInRing,
    TicketSignatureInvalid,
    TicketReplayed,
}

impl VoteTicketReason {
    /// Every variant in the TS union's order.
    pub const ALL: [VoteTicketReason; 17] = [
        VoteTicketReason::ApproverRingNotConfigured,
        VoteTicketReason::ApproverRingInvalid,
        VoteTicketReason::TicketMissing,
        VoteTicketReason::TicketMalformed,
        VoteTicketReason::TicketAlgorithmUnsupported,
        VoteTicketReason::TicketAlgorithmUnimplemented,
        VoteTicketReason::TicketExpired,
        VoteTicketReason::TicketFutureTimestamp,
        VoteTicketReason::TicketActionMismatch,
        VoteTicketReason::TicketApprovalMismatch,
        VoteTicketReason::TicketApproverMismatch,
        VoteTicketReason::TicketApproverNotRegistered,
        VoteTicketReason::TicketSignatureMissing,
        VoteTicketReason::TicketSignatureMalformed,
        VoteTicketReason::TicketKeyNotInRing,
        VoteTicketReason::TicketSignatureInvalid,
        VoteTicketReason::TicketReplayed,
    ];

    /// The exact TS reason string.
    pub const fn as_str(self) -> &'static str {
        match self {
            VoteTicketReason::ApproverRingNotConfigured => "approver_ring_not_configured",
            VoteTicketReason::ApproverRingInvalid => "approver_ring_invalid",
            VoteTicketReason::TicketMissing => "ticket_missing",
            VoteTicketReason::TicketMalformed => "ticket_malformed",
            VoteTicketReason::TicketAlgorithmUnsupported => "ticket_algorithm_unsupported",
            VoteTicketReason::TicketAlgorithmUnimplemented => "ticket_algorithm_unimplemented",
            VoteTicketReason::TicketExpired => "ticket_expired",
            VoteTicketReason::TicketFutureTimestamp => "ticket_future_timestamp",
            VoteTicketReason::TicketActionMismatch => "ticket_action_mismatch",
            VoteTicketReason::TicketApprovalMismatch => "ticket_approval_mismatch",
            VoteTicketReason::TicketApproverMismatch => "ticket_approver_mismatch",
            VoteTicketReason::TicketApproverNotRegistered => "ticket_approver_not_registered",
            VoteTicketReason::TicketSignatureMissing => "ticket_signature_missing",
            VoteTicketReason::TicketSignatureMalformed => "ticket_signature_malformed",
            VoteTicketReason::TicketKeyNotInRing => "ticket_key_not_in_ring",
            VoteTicketReason::TicketSignatureInvalid => "ticket_signature_invalid",
            VoteTicketReason::TicketReplayed => "ticket_replayed",
        }
    }
}

/// One approver registration in the control-plane ring.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApproverKey {
    pub approver_id: String,
    pub public_key_pem: String,
}

/// Input for [`verify_vote_ticket`], mirroring
/// `VerifyVoteTicketInput` (clock passed separately).
#[derive(Debug, Clone)]
pub struct VerifyVoteTicketInput<'a> {
    pub ticket: Option<&'a Value>,
    pub ring: Option<&'a [ApproverKey]>,
    pub approval_id: &'a str,
    pub tool: &'a str,
    /// The approval's action input; `None` / `null` binds `{}`.
    pub input: Option<&'a Value>,
    /// Identity casting the vote; the ticket must belong to it.
    pub approver_id: &'a str,
}

/// Result of [`verify_vote_ticket`]. On success the four TS fields are set;
/// on refusal only `reason` is set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoteTicketVerification {
    pub ok: bool,
    pub reason: Option<VoteTicketReason>,
    pub approver_id: Option<String>,
    pub approver_key_fingerprint: Option<String>,
    pub nonce: Option<String>,
    pub ticket_version: Option<String>,
}

impl VoteTicketVerification {
    /// The exact TS reason string on refusal, `None` on success.
    pub fn reason_str(&self) -> Option<&'static str> {
        self.reason.map(VoteTicketReason::as_str)
    }

    fn refuse(reason: VoteTicketReason) -> Self {
        Self {
            ok: false,
            reason: Some(reason),
            approver_id: None,
            approver_key_fingerprint: None,
            nonce: None,
            ticket_version: None,
        }
    }
}

/// Verify one quorum vote ticket against the approver ring at `now_ms` (Unix
/// epoch milliseconds).
///
/// Mirrors `verifyVoteTicket` exactly, including check order: ring shape and
/// keys, ticket presence, version, `alg` dispatch, required field shapes,
/// timestamp parsing, expiry, future skew, action binding, optional signed
/// `approvalId`, voting approver identity, ring registration, ring fingerprint
/// match, signature presence/shape/decoding, then Ed25519 verification
/// against the registered key only.
pub fn verify_vote_ticket(
    input: &VerifyVoteTicketInput<'_>,
    now_ms: i64,
) -> VoteTicketVerification {
    let ring = input.ring.unwrap_or(&[]);
    if ring.is_empty() {
        return VoteTicketVerification::refuse(VoteTicketReason::ApproverRingNotConfigured);
    }

    let mut registry: HashMap<&str, &str> = HashMap::with_capacity(ring.len());
    for entry in ring {
        if entry.approver_id.trim().is_empty() || entry.public_key_pem.trim().is_empty() {
            return VoteTicketVerification::refuse(VoteTicketReason::ApproverRingInvalid);
        }
        if registry.contains_key(entry.approver_id.as_str()) {
            return VoteTicketVerification::refuse(VoteTicketReason::ApproverRingInvalid);
        }
        if parse_ed25519_spki_pem(&entry.public_key_pem).is_none() {
            return VoteTicketVerification::refuse(VoteTicketReason::ApproverRingInvalid);
        }
        registry.insert(entry.approver_id.as_str(), entry.public_key_pem.as_str());
    }

    let Some(ticket) = input.ticket else {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketMissing);
    };
    let obj = match ticket {
        Value::Object(obj) => obj,
        // `typeof ticket !== "object"` (including null) is ticket_missing.
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            return VoteTicketVerification::refuse(VoteTicketReason::TicketMissing);
        }
        // An array is an object in JS, then its missing ticketVersion is
        // ticket_malformed.
        Value::Array(_) => {
            return VoteTicketVerification::refuse(VoteTicketReason::TicketMalformed);
        }
    };
    if obj.get("ticketVersion").and_then(Value::as_str) != Some(S2_TICKET_VERSION) {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketMalformed);
    }

    if let Err(reason) = resolve_signature_alg(obj.get("alg")) {
        return VoteTicketVerification::refuse(
            if reason.starts_with(s2_reason::SIGNATURE_ALG_UNIMPLEMENTED_PREFIX) {
                VoteTicketReason::TicketAlgorithmUnimplemented
            } else {
                VoteTicketReason::TicketAlgorithmUnsupported
            },
        );
    }

    for field in [
        "nonce",
        "tool",
        "actionHash",
        "approverId",
        "approverKeyFingerprint",
        "issuedAt",
        "expiresAt",
    ] {
        if !is_non_empty_string(obj.get(field)) {
            return VoteTicketVerification::refuse(VoteTicketReason::TicketMalformed);
        }
    }
    if !matches!(obj.get("signature"), Some(Value::String(_))) {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketMalformed);
    }

    let Some(issued_ms) = date_parse_value(obj.get("issuedAt")) else {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketMalformed);
    };
    let Some(expires_ms) = date_parse_value(obj.get("expiresAt")) else {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketMalformed);
    };
    if expires_ms <= now_ms {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketExpired);
    }
    if issued_ms > now_ms + TICKET_CLOCK_SKEW_MS {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketFutureTimestamp);
    }

    let expected_hash = match s2_action_hash(input.tool, input.input) {
        Ok(hash) => hash,
        Err(_) => {
            return VoteTicketVerification::refuse(VoteTicketReason::TicketActionMismatch);
        }
    };
    let ticket_tool = obj.get("tool").and_then(Value::as_str);
    let ticket_action_hash = obj.get("actionHash").and_then(Value::as_str);
    if ticket_tool != Some(input.tool) || ticket_action_hash != Some(expected_hash.as_str()) {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketActionMismatch);
    }

    // Optional control-plane extension: when present (including explicit
    // null) it is signed and must equal this approval record's id.
    if let Some(approval_id) = obj.get("approvalId")
        && approval_id.as_str() != Some(input.approval_id)
    {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketApprovalMismatch);
    }

    let ticket_approver_id = obj.get("approverId").and_then(Value::as_str);
    if ticket_approver_id != Some(input.approver_id) {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketApproverMismatch);
    }
    let Some(ticket_approver_id) = ticket_approver_id else {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketApproverMismatch);
    };

    let Some(registered_pem) = registry.get(ticket_approver_id).copied() else {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketApproverNotRegistered);
    };
    let Some(registered_fingerprint) = spki_fingerprint_sha256(registered_pem) else {
        return VoteTicketVerification::refuse(VoteTicketReason::ApproverRingInvalid);
    };
    let ticket_fingerprint = obj.get("approverKeyFingerprint").and_then(Value::as_str);
    if ticket_fingerprint != Some(registered_fingerprint.as_str()) {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketKeyNotInRing);
    }

    let Some(signature) = obj.get("signature").and_then(Value::as_str) else {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketMalformed);
    };
    if signature.is_empty() {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketSignatureMissing);
    }
    let Some(signature_body) = signature.strip_prefix("ed25519:") else {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketSignatureMalformed);
    };
    let signature_bytes = decode_base64_node(signature_body);
    if signature_bytes.is_empty() {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketSignatureMalformed);
    }

    let mut unsigned = obj.clone();
    unsigned.remove("signature");
    let valid = match (
        canonicalize(&Value::Object(unsigned)),
        parse_ed25519_spki_pem(registered_pem),
    ) {
        (Ok(payload), Some(public_key)) => {
            verify_ed25519_raw(&public_key, payload.as_bytes(), &signature_bytes)
        }
        _ => false,
    };
    if !valid {
        return VoteTicketVerification::refuse(VoteTicketReason::TicketSignatureInvalid);
    }

    VoteTicketVerification {
        ok: true,
        reason: None,
        approver_id: Some(ticket_approver_id.to_string()),
        approver_key_fingerprint: ticket_fingerprint.map(str::to_string),
        nonce: obj.get("nonce").and_then(Value::as_str).map(str::to_string),
        ticket_version: obj
            .get("ticketVersion")
            .and_then(Value::as_str)
            .map(str::to_string),
    }
}

/// [`verify_vote_ticket`] taking a [`SystemTime`] clock instead of epoch
/// milliseconds.
pub fn verify_vote_ticket_with_system_time(
    input: &VerifyVoteTicketInput<'_>,
    now: SystemTime,
) -> VoteTicketVerification {
    verify_vote_ticket(input, system_time_to_epoch_ms(now))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Test-only seed 0x61; no real key material.
    const TEST_PUBLIC_PEM: &str = "-----BEGIN PUBLIC KEY-----\n\
MCowBQYDK2VwAyEArwaj4ykXFOTzVsGcmxXNGVHsbmZiqne+B1R/KJODNB0=\n\
-----END PUBLIC KEY-----\n";
    const TEST_PUBLIC_DER_PREFIX: &str = "302a300506032b6570032100";

    #[test]
    fn node_base64_matches_recorded_node_outputs() {
        let cases: &[(&str, &[u8])] = &[
            ("", &[]),
            ("!!!!", &[]),
            ("Y", &[]),
            ("YQ", &[0x61]),
            ("YQR", &[0x61, 0x04]),
            ("YQRS", &[0x61, 0x04, 0x52]),
            ("YQRST", &[0x61, 0x04, 0x52]),
            ("not-base64!", &[0x9e, 0x8b, 0x7e, 0x6d, 0xab, 0x1e, 0xeb]),
            ("AB=C", &[0x00]),
            ("AB CD", &[0x00, 0x10, 0x83]),
            ("AB\nCD", &[0x00, 0x10, 0x83]),
            ("-/+/", &[0xfb, 0xff, 0xbf]),
            ("-_-_", &[0xfb, 0xff, 0xbf]),
            ("YWJj====", &[0x61, 0x62, 0x63]),
            ("A===", &[]),
            ("AB!CD", &[0x00, 0x10, 0x83]),
        ];
        for (text, expected) in cases {
            assert_eq!(decode_base64_node(text), *expected, "{text:?}");
        }
    }

    #[test]
    fn pem_parser_accepts_the_standard_ed25519_spki_block() {
        let der = parse_ed25519_spki_der(TEST_PUBLIC_PEM).expect("standard PEM parses");
        assert_eq!(hex::encode(&der[..12]), TEST_PUBLIC_DER_PREFIX);
        let key = parse_ed25519_spki_pem(TEST_PUBLIC_PEM).expect("raw key");
        assert_eq!(key.len(), 32);
        assert_eq!(hex::encode(&der[12..]), hex::encode(key.as_slice()));
        // CRLF, no trailing newline and wrapped lines are accepted.
        let crlf = TEST_PUBLIC_PEM.replace('\n', "\r\n");
        assert_eq!(parse_ed25519_spki_pem(crlf.trim_end()), Some(key));
        let body = TEST_PUBLIC_PEM.lines().nth(1).unwrap();
        let wrapped = format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n{}\n-----END PUBLIC KEY-----",
            &body[..10],
            &body[10..]
        );
        assert_eq!(parse_ed25519_spki_pem(&wrapped), Some(key));
    }

    #[test]
    fn pem_parser_rejects_malformed_blocks() {
        let malformed = [
            "",
            "not a pem",
            "-----BEGIN PRIVATE KEY-----\nMCowBQYDK2VwAyEA\n-----END PRIVATE KEY-----",
            "-----BEGIN PUBLIC KEY-----\n!!!!\n-----END PUBLIC KEY-----",
            "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----",
            "-----BEGIN PUBLIC KEY-----\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END PUBLIC KEY-----",
            "-----BEGIN PUBLIC KEY-----MCowBQYDK2VwAyEArwaj4ykXFOTzVsGcmxXNGVHsbmZiqne+B1R/KJODNB0=-----END PUBLIC KEY-----",
            "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEArwaj4ykXFOTzVsGcmxXNGVHsbmZiqne+B1R/KJODNB0=\n-----END PUBLIC KEY-----\nextra",
        ];
        for pem in malformed {
            assert_eq!(parse_ed25519_spki_pem(pem), None, "{pem:?}");
            assert_eq!(spki_fingerprint_sha256(pem), None, "{pem:?}");
        }
    }

    #[test]
    fn fingerprint_is_sha256_of_the_spki_der() {
        let der = parse_ed25519_spki_der(TEST_PUBLIC_PEM).unwrap();
        let expected = hex::encode(Sha256::digest(der));
        assert_eq!(
            spki_fingerprint_sha256(TEST_PUBLIC_PEM),
            Some(expected.clone())
        );
        assert_eq!(expected.len(), 64);
    }

    #[test]
    fn action_hash_binds_tool_input_and_jcs_key_order() {
        let input = json!({"b": [2, 1], "a": {"z": true, "y": null}});
        let reordered = json!({"a": {"y": null, "z": true}, "b": [2, 1]});
        let hash = compute_action_hash("shell", Some(&input)).unwrap();
        assert_eq!(
            hash,
            compute_action_hash("shell", Some(&reordered)).unwrap()
        );
        assert_eq!(hash, s2_action_hash("shell", Some(&input)).unwrap());
        assert_eq!(hash.len(), 64);
        // Missing and null input both bind {}.
        let empty = json!({});
        assert_eq!(
            compute_action_hash("shell", None).unwrap(),
            compute_action_hash("shell", Some(&Value::Null)).unwrap()
        );
        assert_eq!(
            compute_action_hash("shell", None).unwrap(),
            compute_action_hash("shell", Some(&empty)).unwrap()
        );
        // Tool and input both change the digest.
        assert_ne!(hash, compute_action_hash("shell", None).unwrap());
        assert_ne!(hash, compute_action_hash("other", Some(&input)).unwrap());
    }

    #[test]
    fn resolve_alg_mirrors_reason_strings() {
        assert_eq!(resolve_signature_alg(None), Ok("ed25519"));
        assert_eq!(
            resolve_signature_alg(Some(&json!("ed25519"))),
            Ok("ed25519")
        );
        assert_eq!(
            resolve_signature_alg(Some(&json!("ml-dsa-44"))),
            Err("signature_alg_unimplemented:ml-dsa-44".to_string())
        );
        assert_eq!(
            resolve_signature_alg(Some(&json!("ml-dsa-65"))),
            Err("signature_alg_unimplemented:ml-dsa-65".to_string())
        );
        assert_eq!(
            resolve_signature_alg(Some(&json!("rsa-2048"))),
            Err("unsupported_signature_alg:rsa-2048".to_string())
        );
        assert_eq!(
            resolve_signature_alg(Some(&json!(""))),
            Err("unsupported_signature_alg:".to_string())
        );
        assert_eq!(
            resolve_signature_alg(Some(&Value::Null)),
            Err("unsupported_signature_alg:null".to_string())
        );
        assert_eq!(
            resolve_signature_alg(Some(&json!(7))),
            Err("unsupported_signature_alg:7".to_string())
        );
        assert_eq!(
            resolve_signature_alg(Some(&json!({"a": 1}))),
            Err("unsupported_signature_alg:[object Object]".to_string())
        );
    }

    #[test]
    fn date_parser_matches_js_iso_parsing() {
        assert_eq!(
            parse_js_date_ms("2026-06-01T12:00:00Z"),
            Some(1_780_315_200_000)
        );
        assert_eq!(
            parse_js_date_ms("2026-06-01T12:00:00.123Z"),
            Some(1_780_315_200_123)
        );
        assert_eq!(
            parse_js_date_ms("2026-06-01T12:00:00+05:30"),
            Some(1_780_295_400_000)
        );
        assert_eq!(
            parse_js_date_ms("2026-06-01T12:00:00.123456Z"),
            Some(1_780_315_200_123)
        );
        assert_eq!(parse_js_date_ms("2026-06-01"), Some(1_780_272_000_000));
        assert_eq!(parse_js_date_ms("not-a-date"), None);
        assert_eq!(parse_js_date_ms("2026-06-01T12:00:60Z"), None);
        assert_eq!(
            parse_js_date_ms("2026-02-30T00:00:00Z"),
            Some(1_772_409_600_000)
        );
    }

    #[test]
    fn vote_reason_vocabulary_is_exact_and_complete() {
        let rendered: Vec<&str> = VoteTicketReason::ALL
            .iter()
            .map(|reason| reason.as_str())
            .collect();
        assert_eq!(
            rendered,
            vec![
                "approver_ring_not_configured",
                "approver_ring_invalid",
                "ticket_missing",
                "ticket_malformed",
                "ticket_algorithm_unsupported",
                "ticket_algorithm_unimplemented",
                "ticket_expired",
                "ticket_future_timestamp",
                "ticket_action_mismatch",
                "ticket_approval_mismatch",
                "ticket_approver_mismatch",
                "ticket_approver_not_registered",
                "ticket_signature_missing",
                "ticket_signature_malformed",
                "ticket_key_not_in_ring",
                "ticket_signature_invalid",
                "ticket_replayed",
            ]
        );
        assert_eq!(rendered.len(), 17);
    }
}
