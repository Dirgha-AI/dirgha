//! Out-of-band approval tokens: the model proposes, the host approves.
//!
//! Parity port of `src/savvy/approval.py`. The host process holds a secret the
//! model cannot read and reveals a per-action token only after a human
//! approves. Each token binds the exact action (canonical hash), an expiry and
//! a single-use nonce, so a model can neither mint, replay nor retarget an
//! approval. Fail closed: no secret or no ttl means no authority at all.
//!
//! Approvals come from the host. There is deliberately no `mint_by_model`
//! path and none should ever be added: the core has no RNG, so the host also
//! supplies the nonce.

use crate::sha256::sha256;
use std::collections::HashSet;

const HMAC_BLOCK: usize = 64;

/// HMAC-SHA256 (RFC 2104) over the crate's own SHA-256.
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k = [0u8; HMAC_BLOCK];
    if key.len() > HMAC_BLOCK {
        k[..32].copy_from_slice(&sha256(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Vec::with_capacity(HMAC_BLOCK + msg.len());
    inner.extend(k.iter().map(|b| b ^ 0x36));
    inner.extend_from_slice(msg);
    let inner_hash = sha256(&inner);
    let mut outer = Vec::with_capacity(HMAC_BLOCK + 32);
    outer.extend(k.iter().map(|b| b ^ 0x5c));
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// JSON string escaping byte-identical to Python
/// `json.dumps(..., ensure_ascii=False)`.
fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// Canonical SHA-256 over kind/text/target: sorted keys, tight separators,
/// UTF-8 JSON exactly as Python
/// `json.dumps({...}, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
pub fn action_hash(kind: &str, text: &str, target: &str) -> String {
    let canonical = format!(
        "{{\"kind\":\"{}\",\"target\":\"{}\",\"text\":\"{}\"}}",
        json_escape(kind),
        json_escape(target),
        json_escape(text)
    );
    hex(&sha256(canonical.as_bytes()))
}

#[derive(Debug, Clone, PartialEq)]
pub struct Approval {
    pub action_hash: String,
    pub expires_at: f64,
    pub nonce: String,
    pub signature: String,
}

/// Python's `repr(float)` for the values a host clock produces: shortest
/// round-trip digits, keeping `.0` on integral values.
fn float_repr(v: f64) -> String {
    if v.is_nan() {
        return "nan".into();
    }
    if v.is_infinite() {
        return if v < 0.0 { "-inf" } else { "inf" }.into();
    }
    let s = format!("{v}");
    if s.contains('.') || s.contains('e') || s.contains('E') {
        s
    } else {
        s + ".0"
    }
}

fn sign(secret: &[u8], action_digest: &str, expires_at: f64, nonce: &str) -> String {
    let message = format!("{action_digest}|{}|{nonce}", float_repr(expires_at));
    hex(&hmac_sha256(secret, message.as_bytes()))
}

/// Constant-time string equality: fold XOR over every byte, length included.
fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= usize::from(x ^ y);
    }
    diff == 0
}

/// Host-side issuer/verifier for per-action approval tokens.
///
/// The secret lives in the host process only. Consumed nonces are remembered
/// so a token is single-use, and `verify` also rejects them so a caller cannot
/// replay by mistake.
pub struct ApprovalAuthority {
    secret: Vec<u8>,
    ttl_s: u64,
    used: HashSet<String>,
}

impl ApprovalAuthority {
    pub fn new(secret: &[u8], ttl_s: u64) -> Result<Self, String> {
        if secret.is_empty() {
            return Err("approval secret must be non-empty".into());
        }
        if ttl_s == 0 {
            return Err("approval ttl must be positive".into());
        }
        Ok(Self { secret: secret.to_vec(), ttl_s, used: HashSet::new() })
    }

    /// Issue a token for one exact action. Approvals come from the host; the
    /// nonce is supplied by the host (the core has no RNG) and must be at
    /// least 16 hex characters.
    pub fn issue(
        &mut self,
        kind: &str,
        text: &str,
        target: &str,
        now: f64,
        nonce: &str,
    ) -> Result<Approval, String> {
        if nonce.len() < 16 || !nonce.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("approval nonce must be >= 16 hex characters".into());
        }
        let digest = action_hash(kind, text, target);
        let expires_at = now + self.ttl_s as f64;
        let signature = sign(&self.secret, &digest, expires_at, nonce);
        Ok(Approval { action_hash: digest, expires_at, nonce: nonce.to_string(), signature })
    }

    /// Ok only for an unexpired, unused token bound to this exact action.
    pub fn verify(
        &self,
        kind: &str,
        text: &str,
        target: &str,
        approval: &Approval,
        now: f64,
    ) -> Result<(), String> {
        if now > approval.expires_at {
            return Err("expired".into());
        }
        if !ct_eq(&approval.action_hash, &action_hash(kind, text, target)) {
            return Err("action mismatch".into());
        }
        let expected =
            sign(&self.secret, &approval.action_hash, approval.expires_at, &approval.nonce);
        if !ct_eq(&approval.signature, &expected) {
            return Err("bad signature".into());
        }
        if self.used.contains(&approval.nonce) {
            return Err("already used".into());
        }
        Ok(())
    }

    /// Verify, then burn the nonce so the token can never be reused.
    pub fn consume(
        &mut self,
        kind: &str,
        text: &str,
        target: &str,
        approval: &Approval,
        now: f64,
    ) -> Result<(), String> {
        self.verify(kind, text, target, approval, now)?;
        self.used.insert(approval.nonce.clone());
        Ok(())
    }
}
