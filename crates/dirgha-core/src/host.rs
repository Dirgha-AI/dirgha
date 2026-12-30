//! Host contract for Dirgha remote execution — slice 1: exactly one host.
//!
//! # Where the shape comes from
//!
//! The action/observation split is assimilated from a prior open-source agent-runtime contract
//! (`openhands/runtime/client/runtime.py` and
//! `openhands/runtime/impl/action_execution/action_execution_client.py`): a backend sends an
//! `Action` — `{"action": "run", "args": {"command": ...}}` — to an Action Execution Server
//! co-located with the target, and receives an `Observation` back over REST. Dirgha keeps that
//! shape verbatim (`ActionEnvelope` is the Action plus an identity, `Observation` is the
//! Observation) and adds the two guarantees that runtime leaves to the transport:
//!
//! 1. an Ed25519 signature over the envelope, checked against the key the host registered, and
//! 2. a hash-chained `Receipt` for every action that actually ran, verifiable offline by a
//!    third party holding nothing but the host's public key.
//!
//! Deliberately absent from this module: fleet scheduling, host discovery, key rotation, and
//! any transport (see `docs/host-exec.md`).

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use thiserror::Error;

/// Schema tag for a serialised [`Host`].
pub const HOST_SCHEMA: &str = "dirgha.host/v1";
/// Schema tag for a serialised [`HostManifest`].
pub const HOST_MANIFEST_SCHEMA: &str = "dirgha.host.manifest/v1";
/// The only containment tier this slice can honestly declare: the host runs the command as its
/// own user with no sandbox. An unstated tier is indistinguishable from an enforced one.
pub const CONTAINMENT_NONE: &str = "none";

/// The chain's parent hash for `seq == 0`.
pub const GENESIS_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// Signature algorithm identifier for Ed25519 receipts and approval envelopes.
pub const SIGNATURE_ALG_ED25519: &str = "ed25519";
/// ML-DSA-44 (FIPS 204) signature algorithm identifier. Implemented since T-291 via
/// [`crate::ml_dsa`]; verifiers dispatch on it explicitly and never fall back to Ed25519.
pub const SIGNATURE_ALG_ML_DSA_44: &str = "ml-dsa-44";
/// ML-DSA-65 (FIPS 204) signature algorithm identifier; see [`SIGNATURE_ALG_ML_DSA_44`].
pub const SIGNATURE_ALG_ML_DSA_65: &str = "ml-dsa-65";
/// Hybrid signature identifier: the receipt carries both an Ed25519 and an ML-DSA-44
/// signature over `entry_hash`, and **both** must verify.
pub const SIGNATURE_ALG_HYBRID_ED25519_ML_DSA_44: &str = "hybrid-ed25519-ml-dsa-44";
/// Hybrid signature identifier: Ed25519 and ML-DSA-65; both must verify.
pub const SIGNATURE_ALG_HYBRID_ED25519_ML_DSA_65: &str = "hybrid-ed25519-ml-dsa-65";

/// A recognised signature algorithm, parsed from the `alg` field of a signed envelope.
///
/// `alg` is part of the signed bytes for every envelope that carries it, so dispatching on
/// it cannot be used to downgrade a signature. Envelopes that predate the field carry no
/// `alg` at all; [`SignatureAlg::resolve`] maps that absence to Ed25519 (the only algorithm
/// that existed then), which keeps legacy receipts verifiable under their original bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignatureAlg {
    Ed25519,
    MlDsa44,
    MlDsa65,
}

impl SignatureAlg {
    pub fn as_str(&self) -> &'static str {
        match self {
            SignatureAlg::Ed25519 => SIGNATURE_ALG_ED25519,
            SignatureAlg::MlDsa44 => SIGNATURE_ALG_ML_DSA_44,
            SignatureAlg::MlDsa65 => SIGNATURE_ALG_ML_DSA_65,
        }
    }

    /// Parse a recognised `alg` identifier. ML-DSA identifiers dispatch to real
    /// verification (`crate::ml_dsa`) since T-291; anything else is refused fail-closed.
    pub fn parse(raw: &str) -> Result<Self, HostError> {
        match raw {
            SIGNATURE_ALG_ED25519 => Ok(SignatureAlg::Ed25519),
            SIGNATURE_ALG_ML_DSA_44 => Ok(SignatureAlg::MlDsa44),
            SIGNATURE_ALG_ML_DSA_65 => Ok(SignatureAlg::MlDsa65),
            other => Err(HostError::UnsupportedSignatureAlg { alg: other.to_string() }),
        }
    }

    /// Resolve the `alg` field of an envelope: absent means a legacy Ed25519 envelope.
    pub fn resolve(raw: Option<&str>) -> Result<Self, HostError> {
        match raw {
            None => Ok(SignatureAlg::Ed25519),
            Some(value) => Self::parse(value),
        }
    }

    pub fn is_implemented(&self) -> bool {
        // Every recognised identifier has a verifier since T-291 (Ed25519 and ML-DSA-44/65).
        // Keeping the predicate preserves the dispatch seam: a future recognised-but-unbuilt
        // algorithm parses here and is refused by `ensure_implemented`, never coerced.
        true
    }

    /// Fail closed on recognised-but-not-yet-implemented algorithms, with an explicit
    /// error rather than a silent Ed25519 fallback. Currently every recognised algorithm
    /// is implemented, so this only guards the seam against future identifiers.
    pub fn ensure_implemented(&self) -> Result<(), HostError> {
        if self.is_implemented() {
            Ok(())
        } else {
            Err(HostError::UnimplementedSignatureAlg { alg: self.as_str().to_string() })
        }
    }
}

/// A trust-anchor public key for receipt verification, tagged with its algorithm.
///
/// Receipt verification takes the expected key from the caller, never from the receipt
/// itself (the embedded key field is unauthenticated). The variant must match the
/// receipt's signed `alg`; a mismatch is a signature failure, not a fallback.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignaturePublicKey {
    Ed25519(VerifyingKey),
    /// ML-DSA-44 pkEncode bytes (1312 bytes); see [`SignaturePublicKey::ml_dsa_44`].
    MlDsa44(Vec<u8>),
    /// ML-DSA-65 pkEncode bytes (1952 bytes); see [`SignaturePublicKey::ml_dsa_65`].
    MlDsa65(Vec<u8>),
}

impl SignaturePublicKey {
    pub fn alg(&self) -> SignatureAlg {
        match self {
            SignaturePublicKey::Ed25519(_) => SignatureAlg::Ed25519,
            SignaturePublicKey::MlDsa44(_) => SignatureAlg::MlDsa44,
            SignaturePublicKey::MlDsa65(_) => SignatureAlg::MlDsa65,
        }
    }

    /// Build an ML-DSA-44 trust anchor from pkEncode bytes, length-checked.
    pub fn ml_dsa_44(public_key: &[u8]) -> Result<Self, HostError> {
        if public_key.len() != crate::ml_dsa::ML_DSA_44_PUBLIC_KEY_LEN {
            return Err(HostError::InvalidKey(format!(
                "ml-dsa-44 public key must be {} bytes, got {}",
                crate::ml_dsa::ML_DSA_44_PUBLIC_KEY_LEN,
                public_key.len()
            )));
        }
        Ok(SignaturePublicKey::MlDsa44(public_key.to_vec()))
    }

    /// Build an ML-DSA-65 trust anchor from pkEncode bytes, length-checked.
    pub fn ml_dsa_65(public_key: &[u8]) -> Result<Self, HostError> {
        if public_key.len() != crate::ml_dsa::ML_DSA_65_PUBLIC_KEY_LEN {
            return Err(HostError::InvalidKey(format!(
                "ml-dsa-65 public key must be {} bytes, got {}",
                crate::ml_dsa::ML_DSA_65_PUBLIC_KEY_LEN,
                public_key.len()
            )));
        }
        Ok(SignaturePublicKey::MlDsa65(public_key.to_vec()))
    }

    /// The raw public-key bytes this anchor holds, in the encoding its `alg` names.
    pub fn as_bytes(&self) -> Vec<u8> {
        match self {
            SignaturePublicKey::Ed25519(key) => key.to_bytes().to_vec(),
            SignaturePublicKey::MlDsa44(bytes) | SignaturePublicKey::MlDsa65(bytes) => bytes.clone(),
        }
    }
}

/// Failures that must abort an action instead of degrading it.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum HostError {
    #[error("HOST_KEY_INVALID: {0}")]
    InvalidKey(String),
    #[error("HOST_MANIFEST_INVALID: {0}")]
    Manifest(String),
    #[error("HOST_ID_MISMATCH: envelope targets '{envelope}', host is '{host}'")]
    HostMismatch { envelope: String, host: String },
    #[error("SIGNATURE_MISMATCH: action envelope '{action_id}' did not verify against the registered host key")]
    SignatureMismatch { action_id: String },
    #[error("SIGNATURE_ALG_UNSUPPORTED: '{alg}' is not a recognised signature algorithm")]
    UnsupportedSignatureAlg { alg: String },
    #[error("SIGNATURE_ALG_UNIMPLEMENTED: '{alg}' is a recognised signature algorithm with no verifier implemented yet")]
    UnimplementedSignatureAlg { alg: String },
    #[error("VERB_NOT_SUPPORTED: host '{host}' does not advertise verb '{verb}'")]
    VerbNotSupported { host: String, verb: String },
    #[error("RECEIPT_CHAIN_BROKEN: {reason} (seq {seq})")]
    ChainBroken { seq: u64, reason: String },
    #[error("ANCHORED_SEGMENT_MISSING: anchor names host '{host_id}' segment {segment_seq}, but the evidence does not contain it")]
    AnchorSegmentMissing { host_id: String, segment_seq: u64 },
    #[error("ANCHOR_COUNT_MISMATCH: host '{host_id}' segment {segment_seq} is anchored with {anchored} entries but contains {present}")]
    AnchorCountMismatch { host_id: String, segment_seq: u64, anchored: u64, present: u64 },
    #[error("ANCHOR_HEAD_MISMATCH: host '{host_id}' segment {segment_seq} does not reproduce its anchored head hash")]
    AnchorHeadMismatch { host_id: String, segment_seq: u64 },
    #[error("ANCHORED_SEGMENT_UNANCHORED: evidence contains host '{host_id}' segment {segment_seq}, which the anchor does not name")]
    AnchorSegmentUnanchored { host_id: String, segment_seq: u64 },
}

/// A stable host id derived from the registered public key, so re-running `init` on the same
/// key yields the same identity, and any client can derive it from the published key alone.
pub fn host_id_for(key: &VerifyingKey) -> String {
    format!("host-{}", &blake3::hash(&key.to_bytes()).to_hex().to_string()[..16])
}

/// A host Dirgha can act on: its identity, the key it registered, what it will run, and where
/// its manifest lives. Serialised to JSON as the `tools/list`-visible target of `host_exec`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Host {
    pub schema: String,
    pub id: String,
    pub public_key_hex: String,
    pub capabilities: Vec<String>,
    pub manifest_path: String,
}

impl Host {
    pub fn new(
        id: impl Into<String>,
        verifying_key: &VerifyingKey,
        capabilities: &[&str],
        manifest_path: impl Into<String>,
    ) -> Self {
        Self {
            schema: HOST_SCHEMA.to_string(),
            id: id.into(),
            public_key_hex: hex::encode(verifying_key.to_bytes()),
            capabilities: capabilities.iter().map(|c| c.to_string()).collect(),
            manifest_path: manifest_path.into(),
        }
    }

    pub fn to_json(&self) -> Result<String, HostError> {
        serde_json::to_string_pretty(self).map_err(|e| HostError::Manifest(e.to_string()))
    }

    pub fn from_json(raw: &str) -> Result<Self, HostError> {
        let host: Self = serde_json::from_str(raw).map_err(|e| HostError::Manifest(e.to_string()))?;
        host.verifying_key()?;
        Ok(host)
    }

    pub fn verifying_key(&self) -> Result<VerifyingKey, HostError> {
        let bytes = hex::decode(&self.public_key_hex)
            .map_err(|e| HostError::InvalidKey(format!("public key is not hex: {e}")))?;
        let arr: [u8; 32] = bytes
            .try_into()
            .map_err(|_| HostError::InvalidKey("public key must be 32 bytes".to_string()))?;
        VerifyingKey::from_bytes(&arr).map_err(|e| HostError::InvalidKey(e.to_string()))
    }

    pub fn supports(&self, verb: &str) -> bool {
        self.capabilities.iter().any(|c| c == verb)
    }
}

/// What `hostd` publishes about itself: the [`Host`] (identity key K1), its loopback address,
/// where the ledger and keys live, and which operator keys (K2) may sign actions.
///
/// Two keys, deliberately: K1 is the host's identity, generated by the daemon, sealed with the
/// OS keystore and used only to sign receipts — it never leaves the host in the clear. K2 is the
/// operator credential the kernel signs envelopes with, and the manifest names the K2 keys this
/// host will accept. Slice 1 registers exactly one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostManifest {
    pub schema: String,
    pub host: Host,
    pub listen: String,
    pub ledger_path: String,
    /// The operator credential the caller signs envelopes with (hex seed).
    pub client_key_path: String,
    pub public_key_path: String,
    /// Public keys this host accepts envelope signatures from. Never empty.
    pub authorized_signer_public_keys: Vec<String>,
    /// How K1 is protected at rest: `dpapi-user` or `plaintext-file`.
    pub key_sealing: String,
}

impl HostManifest {
    pub fn load(path: impl AsRef<Path>) -> Result<Self, HostError> {
        let raw = fs::read_to_string(path).map_err(|e| HostError::Manifest(e.to_string()))?;
        let manifest: Self = serde_json::from_str(&raw).map_err(|e| HostError::Manifest(e.to_string()))?;
        if manifest.schema != HOST_MANIFEST_SCHEMA {
            return Err(HostError::Manifest(format!("unexpected schema '{}'", manifest.schema)));
        }
        if manifest.authorized_signer_public_keys.is_empty() {
            return Err(HostError::Manifest("no authorized signer keys registered".to_string()));
        }
        Ok(manifest)
    }

    pub fn to_json(&self) -> Result<String, HostError> {
        serde_json::to_string_pretty(self).map_err(|e| HostError::Manifest(e.to_string()))
    }

    /// Load the operator credential and refuse it unless the manifest registered its public key,
    /// so a swapped key file cannot sign for a host that never accepted it.
    pub fn client_signing_key(&self) -> Result<SigningKey, HostError> {
        let raw = fs::read_to_string(&self.client_key_path).map_err(|e| HostError::InvalidKey(e.to_string()))?;
        let bytes = hex::decode(raw.trim()).map_err(|e| HostError::InvalidKey(e.to_string()))?;
        let seed: [u8; 32] = bytes
            .try_into()
            .map_err(|_| HostError::InvalidKey("client key must be 32 bytes".to_string()))?;
        let key = SigningKey::from_bytes(&seed);
        let public_hex = hex::encode(key.verifying_key().to_bytes());
        if !self.authorized_signer_public_keys.iter().any(|k| k == &public_hex) {
            return Err(HostError::InvalidKey(format!(
                "client key is not registered with host '{}'",
                self.host.id
            )));
        }
        Ok(key)
    }
}

/// The Action half of the runtime contract, with an identity and a signature attached.
/// Built by the kernel, verified by `hostd` before anything runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionEnvelope {
    pub action_id: String,
    pub host_id: String,
    /// The single non-destructive verb of this slice: `run`.
    pub verb: String,
    pub command: String,
    pub timeout_ms: u64,
    pub issued_at_unix: u64,
    /// Signature algorithm identifier (`ed25519`, `ml-dsa-44`, or `ml-dsa-65`).
    /// Absent on legacy envelopes, which verify as Ed25519 under their original bytes.
    /// `signer_public_key_hex`/`signature_hex` carry the key and signature in the encoding
    /// the named algorithm uses (1312/2420-byte and 1952/3309-byte hex for ML-DSA-65).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alg: Option<String>,
    pub signer_public_key_hex: String,
    pub signature_hex: String,
}

impl ActionEnvelope {
    /// Build an unsigned envelope. `action_id` is 16 bytes of OS randomness, hex-encoded.
    pub fn unsigned(
        host: &Host,
        verb: impl Into<String>,
        command: impl Into<String>,
        timeout_ms: u64,
        issued_at_unix: u64,
    ) -> Result<Self, HostError> {
        let mut nonce = [0u8; 16];
        crate::fill_os_random_bytes(&mut nonce).map_err(|e| HostError::InvalidKey(e.to_string()))?;
        Ok(Self {
            action_id: hex::encode(nonce),
            host_id: host.id.clone(),
            verb: verb.into(),
            command: command.into(),
            timeout_ms,
            issued_at_unix,
            alg: None,
            signer_public_key_hex: String::new(),
            signature_hex: String::new(),
        })
    }

    /// Canonical bytes the signature covers: newline-joined fields, no JSON, so field order or
    /// whitespace in transit can never change the meaning of a signature. New envelopes carry
    /// `alg` as the final signed line; legacy envelopes (no `alg`) keep their original bytes.
    pub fn signing_message(&self) -> Vec<u8> {
        let base = format!(
            "dirgha.host.action/v1\n{}\n{}\n{}\n{}\n{}\n{}",
            self.action_id, self.host_id, self.verb, self.command, self.timeout_ms, self.issued_at_unix
        );
        match &self.alg {
            Some(alg) => format!("{base}\n{alg}").into_bytes(),
            None => base.into_bytes(),
        }
    }

    /// Sign with the operator credential (K2). Any key can sign here; whether the host accepts
    /// it is decided by the keys its manifest registered. New signatures always name their
    /// algorithm in `alg`, inside the signed bytes.
    pub fn sign(mut self, key: &SigningKey) -> Result<Self, HostError> {
        self.alg = Some(SIGNATURE_ALG_ED25519.to_string());
        self.signer_public_key_hex = hex::encode(key.verifying_key().to_bytes());
        self.signature_hex = hex::encode(key.sign(&self.signing_message()).to_bytes());
        Ok(self)
    }

    /// Sign with a dedicated ML-DSA key (T-291). Sets `alg` inside the signed bytes and
    /// carries the pkEncode public key, exactly as [`ActionEnvelope::sign`] does for Ed25519.
    pub fn sign_ml_dsa(mut self, key: &crate::ml_dsa::MlDsaSigningKey) -> Result<Self, HostError> {
        self.alg = Some(key.alg().as_str().to_string());
        self.signer_public_key_hex = hex::encode(key.public_key_bytes());
        self.signature_hex = hex::encode(key.sign(&self.signing_message())?);
        Ok(self)
    }

    /// Fail-closed signature check: the envelope must name this host and be signed by one of the
    /// operator keys the manifest registered — never by a key the envelope merely carries.
    pub fn verify(&self, host: &Host, authorized_signer_keys: &[String]) -> Result<(), HostError> {
        if self.host_id != host.id {
            return Err(HostError::HostMismatch {
                envelope: self.host_id.clone(),
                host: host.id.clone(),
            });
        }
        if !authorized_signer_keys.iter().any(|k| k == &self.signer_public_key_hex) {
            return Err(HostError::SignatureMismatch { action_id: self.action_id.clone() });
        }
        // Dispatch on the signed `alg` before any cryptographic check: unknown algorithms
        // fail closed, and ML-DSA identifiers verify as ML-DSA (never an Ed25519 fallback).
        // The authorised-key check above is the trust anchor for either primitive.
        let alg = SignatureAlg::resolve(self.alg.as_deref())?;
        alg.ensure_implemented()?;
        let mismatch = || HostError::SignatureMismatch { action_id: self.action_id.clone() };
        let sig_bytes = hex::decode(&self.signature_hex).map_err(|_| mismatch())?;
        match alg {
            SignatureAlg::Ed25519 => {
                let registered = verifying_key_from_hex(&self.signer_public_key_hex)?;
                let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| mismatch())?;
                registered
                    .verify(&self.signing_message(), &Signature::from_bytes(&sig_arr))
                    .map_err(|_| mismatch())
            }
            SignatureAlg::MlDsa44 | SignatureAlg::MlDsa65 => {
                let public_key = hex::decode(&self.signer_public_key_hex).map_err(|_| mismatch())?;
                if crate::ml_dsa::verify_ml_dsa_signature(alg, &public_key, &self.signing_message(), &sig_bytes, b"") {
                    Ok(())
                } else {
                    Err(mismatch())
                }
            }
        }
    }
}

/// One ledger entry: what ran, on which host, and what came back, chained by BLAKE3 and signed
/// with the host key so the chain is self-contained evidence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Receipt {
    pub schema: String,
    pub seq: u64,
    pub host_id: String,
    pub action_id: String,
    pub verb: String,
    /// Containment tier the action ran at. `none` today, stated rather than implied.
    pub containment: String,
    /// BLAKE3 of the exact command string. The command itself stays out of the ledger so a
    /// receipt can be handed to a third party without leaking arguments (tokens, paths).
    pub command_digest: String,
    pub exit_code: Option<i32>,
    pub stdout_digest: String,
    pub stderr_digest: String,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub completed_at_unix: u64,
    pub prev_hash: String,
    pub entry_hash: String,
    /// Signature algorithm identifier (`ed25519`, `ml-dsa-44`, or `ml-dsa-65`).
    /// Included in the hashed chain material for every receipt that carries it, so the
    /// signature covers it. Absent on legacy receipts, which verify as Ed25519 under the
    /// original (algorithm-free) chain material.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alg: Option<String>,
    /// Signer public key, hex-encoded in the encoding `alg` names: 32-byte Ed25519 key, or
    /// FIPS 204 pkEncode bytes (1312/1952 bytes) for ML-DSA. The field name is retained for
    /// wire compatibility with pre-`alg` receipts; `alg` is authoritative for interpretation.
    pub ed25519_pubkey_hex: String,
    /// Signature over `entry_hash`, hex-encoded in the encoding `alg` names: 64-byte
    /// Ed25519 signature, or FIPS 204 sigEncode bytes (2420/3309 bytes) for ML-DSA.
    ///
    /// On a hybrid receipt (`hybrid-ed25519-ml-dsa-44` / `-65`) this is the Ed25519 half;
    /// the ML-DSA half rides in `pq_pubkey_hex` / `pq_sig_hex`.
    pub ed25519_sig_hex: String,
    /// ML-DSA public key (pkEncode hex) carried by a hybrid receipt; absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pq_pubkey_hex: Option<String>,
    /// ML-DSA signature over `entry_hash` (sigEncode hex) carried by a hybrid receipt;
    /// absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pq_sig_hex: Option<String>,
}

/// Fields of a receipt the host computes before hashing; the hashes and signature are derived.
#[derive(Debug, Clone)]
pub struct ReceiptBody {
    pub seq: u64,
    pub host_id: String,
    pub action_id: String,
    pub verb: String,
    pub containment: String,
    pub command: String,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub completed_at_unix: u64,
    pub prev_hash: String,
}

impl Receipt {
    /// Hash and sign a [`ReceiptBody`] into a chain entry.
    pub fn seal(body: ReceiptBody, key: &SigningKey) -> Self {
        let mut receipt = Self {
            schema: "dirgha.host.receipt/v1".to_string(),
            seq: body.seq,
            host_id: body.host_id,
            action_id: body.action_id,
            verb: body.verb,
            containment: body.containment,
            command_digest: blake3::hash(body.command.as_bytes()).to_hex().to_string(),
            exit_code: body.exit_code,
            stdout_digest: blake3::hash(body.stdout.as_bytes()).to_hex().to_string(),
            stderr_digest: blake3::hash(body.stderr.as_bytes()).to_hex().to_string(),
            timed_out: body.timed_out,
            duration_ms: body.duration_ms,
            completed_at_unix: body.completed_at_unix,
            prev_hash: body.prev_hash,
            entry_hash: String::new(),
            alg: Some(SIGNATURE_ALG_ED25519.to_string()),
            ed25519_pubkey_hex: hex::encode(key.verifying_key().to_bytes()),
            ed25519_sig_hex: String::new(),
            pq_pubkey_hex: None,
            pq_sig_hex: None,
        };
        receipt.entry_hash = receipt.compute_hash();
        receipt.ed25519_sig_hex = hex::encode(key.sign(receipt.entry_hash.as_bytes()).to_bytes());
        receipt
    }

    /// Hash and sign a [`ReceiptBody`] with a dedicated ML-DSA key (T-291). The signature
    /// covers the same `entry_hash` bytes Ed25519 receipts sign; `alg` rides in the chain
    /// material, so the algorithm cannot be swapped without breaking the entry hash.
    pub fn seal_ml_dsa(body: ReceiptBody, key: &crate::ml_dsa::MlDsaSigningKey) -> Result<Self, HostError> {
        let mut receipt = Self {
            schema: "dirgha.host.receipt/v1".to_string(),
            seq: body.seq,
            host_id: body.host_id,
            action_id: body.action_id,
            verb: body.verb,
            containment: body.containment,
            command_digest: blake3::hash(body.command.as_bytes()).to_hex().to_string(),
            exit_code: body.exit_code,
            stdout_digest: blake3::hash(body.stdout.as_bytes()).to_hex().to_string(),
            stderr_digest: blake3::hash(body.stderr.as_bytes()).to_hex().to_string(),
            timed_out: body.timed_out,
            duration_ms: body.duration_ms,
            completed_at_unix: body.completed_at_unix,
            prev_hash: body.prev_hash,
            entry_hash: String::new(),
            alg: Some(key.alg().as_str().to_string()),
            ed25519_pubkey_hex: hex::encode(key.public_key_bytes()),
            ed25519_sig_hex: String::new(),
            pq_pubkey_hex: None,
            pq_sig_hex: None,
        };
        receipt.entry_hash = receipt.compute_hash();
        receipt.ed25519_sig_hex = hex::encode(key.sign(receipt.entry_hash.as_bytes())?);
        Ok(receipt)
    }

    fn chain_material(&self) -> String {
        let base = format!(
            "dirgha.host.receipt/v1\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
            self.seq,
            self.host_id,
            self.action_id,
            self.verb,
            self.containment,
            self.command_digest,
            self.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "null".to_string()),
            self.stdout_digest,
            self.stderr_digest,
            self.timed_out,
            self.duration_ms,
            self.completed_at_unix,
            self.prev_hash
        );
        // `alg` rides in the chain material (and therefore in `entry_hash`, which is what
        // the signature covers) for every receipt that carries it. Legacy receipts without
        // the field reproduce their original hash exactly.
        match &self.alg {
            Some(alg) => format!("{base}\n{alg}"),
            None => base,
        }
    }

    pub fn compute_hash(&self) -> String {
        blake3::hash(self.chain_material().as_bytes()).to_hex().to_string()
    }

    /// Canonical receipt digest: SHA-256 hex over the RFC 8785 JCS form of the
    /// receipt's JSON with the signature field removed, mirroring the
    /// `dirgha.receipt/v1` convention (a signature covers the canonical bytes
    /// of every member except `signature`, and payload digests are
    /// `sha256(JCS(payload))`).
    ///
    /// Additive only: the chain's [`Receipt::compute_hash`] stays BLAKE3 over
    /// `chain_material`, so existing ledgers verify unchanged. This digest is
    /// the cross-language anchor the TS canonicalizer can reproduce.
    pub fn canonical_digest(&self) -> Result<String, crate::jcs::JcsError> {
        let mut value = serde_json::to_value(self)
            .map_err(|_| crate::jcs::JcsError::NonFiniteNumber("receipt"))?;
        if let Some(object) = value.as_object_mut() {
            object.remove("ed25519_sig_hex");
            object.remove("pq_sig_hex");
        }
        crate::jcs::canonical_sha256_hex(&value)
    }

    /// Verify under a trust-anchor key of either primitive. Dispatch is on the signed
    /// `alg`: unknown algorithms fail closed, the anchor's algorithm must match the
    /// receipt's (a legacy receipt with no field resolves to Ed25519), and ML-DSA
    /// receipts verify as ML-DSA — never as a fallback to Ed25519.
    pub fn verify_signature_with_key(&self, key: &SignaturePublicKey) -> Result<(), HostError> {
        let alg = SignatureAlg::resolve(self.alg.as_deref())?;
        alg.ensure_implemented()?;
        let mismatch = || HostError::SignatureMismatch { action_id: self.action_id.clone() };
        if alg != key.alg() {
            return Err(mismatch());
        }
        let sig_bytes = hex::decode(&self.ed25519_sig_hex).map_err(|_| mismatch())?;
        match key {
            SignaturePublicKey::Ed25519(verifying) => {
                let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| mismatch())?;
                verifying
                    .verify(self.entry_hash.as_bytes(), &Signature::from_bytes(&sig_arr))
                    .map_err(|_| mismatch())
            }
            SignaturePublicKey::MlDsa44(public_key) | SignaturePublicKey::MlDsa65(public_key) => {
                if crate::ml_dsa::verify_ml_dsa_signature(alg, public_key, self.entry_hash.as_bytes(), &sig_bytes, b"") {
                    Ok(())
                } else {
                    Err(mismatch())
                }
            }
        }
    }

    /// Ed25519-only verification, retained for existing callers. An ML-DSA receipt under
    /// this API fails as a signature mismatch (wrong primitive for the supplied key);
    /// use [`Receipt::verify_signature_with_key`] with an ML-DSA trust anchor instead.
    pub fn verify_signature(&self, key: &VerifyingKey) -> Result<(), HostError> {
        self.verify_signature_with_key(&SignaturePublicKey::Ed25519(key.clone()))
    }

    /// Hash and sign a [`ReceiptBody`] as a **hybrid** receipt: an Ed25519 signature and an
    /// ML-DSA signature over the same `entry_hash`. Both must verify (see
    /// [`Receipt::verify_hybrid_with_keys`]). `alg` names the pair, so the pair cannot be
    /// swapped without breaking the entry hash.
    pub fn seal_hybrid(
        body: ReceiptBody,
        ed_key: &SigningKey,
        ml_key: &crate::ml_dsa::MlDsaSigningKey,
    ) -> Result<Self, HostError> {
        let alg = match ml_key.alg() {
            SignatureAlg::MlDsa44 => SIGNATURE_ALG_HYBRID_ED25519_ML_DSA_44,
            SignatureAlg::MlDsa65 => SIGNATURE_ALG_HYBRID_ED25519_ML_DSA_65,
            SignatureAlg::Ed25519 => {
                return Err(HostError::InvalidKey(
                    "a hybrid receipt needs an ML-DSA key, not the ed25519 parameter set".to_string(),
                ));
            }
        };
        let mut receipt = Self {
            schema: "dirgha.host.receipt/v1".to_string(),
            seq: body.seq,
            host_id: body.host_id,
            action_id: body.action_id,
            verb: body.verb,
            containment: body.containment,
            command_digest: blake3::hash(body.command.as_bytes()).to_hex().to_string(),
            exit_code: body.exit_code,
            stdout_digest: blake3::hash(body.stdout.as_bytes()).to_hex().to_string(),
            stderr_digest: blake3::hash(body.stderr.as_bytes()).to_hex().to_string(),
            timed_out: body.timed_out,
            duration_ms: body.duration_ms,
            completed_at_unix: body.completed_at_unix,
            prev_hash: body.prev_hash,
            entry_hash: String::new(),
            alg: Some(alg.to_string()),
            ed25519_pubkey_hex: hex::encode(ed_key.verifying_key().to_bytes()),
            ed25519_sig_hex: String::new(),
            pq_pubkey_hex: Some(hex::encode(ml_key.public_key_bytes())),
            pq_sig_hex: None,
        };
        receipt.entry_hash = receipt.compute_hash();
        receipt.ed25519_sig_hex = hex::encode(ed_key.sign(receipt.entry_hash.as_bytes()).to_bytes());
        receipt.pq_sig_hex = Some(hex::encode(ml_key.sign(receipt.entry_hash.as_bytes())?));
        Ok(receipt)
    }

    /// Verify a hybrid receipt under both trust anchors: the Ed25519 key and the ML-DSA key
    /// named by the receipt's `alg`. **Both** signatures must verify; either failure is a
    /// signature mismatch. A non-hybrid receipt is refused here (the single-algorithm
    /// verifier is [`Receipt::verify_signature_with_key`]), and an ML-DSA anchor whose
    /// parameter set disagrees with `alg` fails closed.
    pub fn verify_hybrid_with_keys(
        &self,
        ed_key: &VerifyingKey,
        pq_key: &SignaturePublicKey,
    ) -> Result<(), HostError> {
        let mismatch = || HostError::SignatureMismatch { action_id: self.action_id.clone() };
        let Some(alg) = self.alg.as_deref() else {
            return Err(mismatch());
        };
        let pq_alg = match alg {
            SIGNATURE_ALG_HYBRID_ED25519_ML_DSA_44 => SignatureAlg::MlDsa44,
            SIGNATURE_ALG_HYBRID_ED25519_ML_DSA_65 => SignatureAlg::MlDsa65,
            other => return Err(HostError::UnsupportedSignatureAlg { alg: other.to_string() }),
        };
        if pq_key.alg() != pq_alg {
            return Err(mismatch());
        }
        let ed_sig = hex::decode(&self.ed25519_sig_hex).map_err(|_| mismatch())?;
        let ed_arr: [u8; 64] = ed_sig.try_into().map_err(|_| mismatch())?;
        ed_key
            .verify(self.entry_hash.as_bytes(), &Signature::from_bytes(&ed_arr))
            .map_err(|_| mismatch())?;
        let pq_sig_hex = self.pq_sig_hex.as_deref().ok_or_else(mismatch)?;
        let pq_sig = hex::decode(pq_sig_hex).map_err(|_| mismatch())?;
        let pq_pubkey = match pq_key {
            SignaturePublicKey::MlDsa44(bytes) | SignaturePublicKey::MlDsa65(bytes) => bytes,
            SignaturePublicKey::Ed25519(_) => return Err(mismatch()),
        };
        if crate::ml_dsa::verify_ml_dsa_signature(pq_alg, pq_pubkey, self.entry_hash.as_bytes(), &pq_sig, b"") {
            Ok(())
        } else {
            Err(mismatch())
        }
    }
}

/// Signature algorithm used for every newly created receipt root: ML-DSA-44 (FIPS 204).
///
/// Existing Ed25519 roots and their receipts keep verifying exactly as before (dispatch is
/// on the signed `alg` field); only *new* receipt roots default to ML-DSA.
pub const DEFAULT_RECEIPT_ROOT_ALG: SignatureAlg = SignatureAlg::MlDsa44;

/// The signing identity at the root of a receipt chain.
///
/// A receipt root seals the first receipt of a chain (and every later one made under the same
/// key). [`ReceiptRootKey::generate`] creates a new root under
/// [`DEFAULT_RECEIPT_ROOT_ALG`] (ML-DSA-44). [`ReceiptRootKey::from_ed25519`] wraps an
/// existing Ed25519 root so legacy chains keep sealing and verifying under their original
/// primitive; verification of either kind goes through [`Receipt::verify_signature_with_key`]
/// and never falls back across algorithms.
#[derive(Clone)]
pub enum ReceiptRootKey {
    Ed25519(SigningKey),
    MlDsa(crate::ml_dsa::MlDsaSigningKey),
}

impl ReceiptRootKey {
    /// Generate a fresh receipt root under the default post-quantum algorithm (ML-DSA-44).
    ///
    /// The 32-byte FIPS 204 seed comes from the same OS CSPRNG every other dirgha-core key
    /// uses; a failure to read it is an error, never a zero-filled seed.
    pub fn generate() -> Result<Self, HostError> {
        let mut seed = [0u8; 32];
        crate::fill_os_random_bytes(&mut seed)
            .map_err(|e| HostError::InvalidKey(format!("OS CSPRNG unavailable for a receipt root: {e}")))?;
        Ok(ReceiptRootKey::MlDsa(crate::ml_dsa::MlDsaSigningKey::from_seed(DEFAULT_RECEIPT_ROOT_ALG, &seed)?))
    }

    /// Wrap an existing Ed25519 receipt-root key (legacy chains, and callers that still
    /// choose Ed25519 explicitly).
    pub fn from_ed25519(key: SigningKey) -> Self {
        ReceiptRootKey::Ed25519(key)
    }

    /// The algorithm this root seals and verifies receipts under.
    pub fn alg(&self) -> SignatureAlg {
        match self {
            ReceiptRootKey::Ed25519(_) => SignatureAlg::Ed25519,
            ReceiptRootKey::MlDsa(key) => key.alg(),
        }
    }

    /// The trust-anchor public key a verifier needs for receipts this root seals.
    pub fn public_key(&self) -> SignaturePublicKey {
        match self {
            ReceiptRootKey::Ed25519(key) => SignaturePublicKey::Ed25519(key.verifying_key()),
            ReceiptRootKey::MlDsa(key) => {
                let anchor = match key.alg() {
                    SignatureAlg::MlDsa44 => SignaturePublicKey::ml_dsa_44(key.public_key_bytes()),
                    SignatureAlg::MlDsa65 => SignaturePublicKey::ml_dsa_65(key.public_key_bytes()),
                    SignatureAlg::Ed25519 => {
                        unreachable!("an ML-DSA signing key never carries the ed25519 identifier")
                    }
                };
                anchor.expect("an ML-DSA signing key's public key always has its parameter-set length")
            }
        }
    }

    /// Seal a receipt under this root, dispatching on the root's algorithm.
    pub fn seal(&self, body: ReceiptBody) -> Result<Receipt, HostError> {
        match self {
            ReceiptRootKey::Ed25519(key) => Ok(Receipt::seal(body, key)),
            ReceiptRootKey::MlDsa(key) => Receipt::seal_ml_dsa(body, key),
        }
    }
}

/// The Observation half of the runtime contract: what the host saw when it ran the Action,
/// carrying the receipt that proves it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Observation {
    pub action_id: String,
    pub host_id: String,
    pub verb: String,
    pub containment: String,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub receipt: Receipt,
}

impl Observation {
    /// Check the observation names the host that ran it, that its receipt belongs to this
    /// action on this host, and that the receipt's signature is the host's.
    pub fn verify(&self, host: &Host) -> Result<(), HostError> {
        if self.host_id != host.id {
            return Err(HostError::HostMismatch { envelope: self.host_id.clone(), host: host.id.clone() });
        }
        let broken = |reason: &str| HostError::ChainBroken { seq: self.receipt.seq, reason: reason.to_string() };
        if self.receipt.host_id != host.id {
            return Err(broken("receipt names a different host"));
        }
        if self.receipt.action_id != self.action_id {
            return Err(broken("receipt names a different action"));
        }
        if self.receipt.compute_hash() != self.receipt.entry_hash {
            return Err(broken("receipt hash does not match its contents"));
        }
        self.receipt.verify_signature(&host.verifying_key()?)
    }

    /// As [`Observation::verify`], but the receipt signature is checked under a caller-supplied
    /// trust anchor of either primitive (for ML-DSA-sealed receipts). The host argument still
    /// fixes identity; an ML-DSA anchor whose `alg` does not match the receipt fails closed.
    pub fn verify_with_signature_key(&self, host: &Host, key: &SignaturePublicKey) -> Result<(), HostError> {
        if self.host_id != host.id {
            return Err(HostError::HostMismatch { envelope: self.host_id.clone(), host: host.id.clone() });
        }
        let broken = |reason: &str| HostError::ChainBroken { seq: self.receipt.seq, reason: reason.to_string() };
        if self.receipt.host_id != host.id {
            return Err(broken("receipt names a different host"));
        }
        if self.receipt.action_id != self.action_id {
            return Err(broken("receipt names a different action"));
        }
        if self.receipt.compute_hash() != self.receipt.entry_hash {
            return Err(broken("receipt hash does not match its contents"));
        }
        self.receipt.verify_signature_with_key(key)
    }
}

/// Read a JSONL receipt ledger from disk for offline verification. A malformed line fails the
/// whole read: an entry that cannot be parsed is a break, not a line to skip.
pub fn read_receipts(path: impl AsRef<Path>) -> Result<Vec<Receipt>, HostError> {
    let raw = fs::read_to_string(path).map_err(|e| HostError::ChainBroken {
        seq: 0,
        reason: format!("cannot read ledger: {e}"),
    })?;
    let mut receipts = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let receipt: Receipt = serde_json::from_str(line).map_err(|e| HostError::ChainBroken {
            seq: idx as u64,
            reason: format!("unparsable entry: {e}"),
        })?;
        receipts.push(receipt);
    }
    Ok(receipts)
}

pub fn verifying_key_from_hex(hex_str: &str) -> Result<VerifyingKey, HostError> {
    let bytes = hex::decode(hex_str.trim()).map_err(|e| HostError::InvalidKey(e.to_string()))?;
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|_| HostError::InvalidKey("public key must be 32 bytes".to_string()))?;
    VerifyingKey::from_bytes(&arr).map_err(|e| HostError::InvalidKey(e.to_string()))
}

/// Verify a whole receipt chain offline: sequence unbroken, every `prev_hash` the previous
/// `entry_hash`, every recomputed hash equal, every signature made by `key`. Any break fails.
pub fn verify_receipt_chain(receipts: &[Receipt], key: &VerifyingKey) -> Result<(), HostError> {
    verify_receipt_chain_with_key(receipts, &SignaturePublicKey::Ed25519(key.clone()))
}

/// As [`verify_receipt_chain`], under a trust-anchor key of either primitive. Every receipt
/// in the chain must name the anchor's algorithm (legacy receipts resolve to Ed25519).
pub fn verify_receipt_chain_with_key(receipts: &[Receipt], key: &SignaturePublicKey) -> Result<(), HostError> {
    if receipts.is_empty() {
        return Err(HostError::ChainBroken { seq: 0, reason: "no receipts".to_string() });
    }
    let mut expected_prev = GENESIS_HASH.to_string();
    let host_id = receipts[0].host_id.clone();
    for (idx, receipt) in receipts.iter().enumerate() {
        let seq = idx as u64;
        if receipt.seq != seq {
            return Err(HostError::ChainBroken { seq, reason: format!("out-of-order seq {}", receipt.seq) });
        }
        if receipt.prev_hash != expected_prev {
            return Err(HostError::ChainBroken { seq, reason: "prev_hash does not match the previous entry".to_string() });
        }
        if receipt.host_id != host_id {
            return Err(HostError::ChainBroken { seq, reason: format!("host_id '{}' mixed into a chain for '{host_id}'", receipt.host_id) });
        }
        if receipt.compute_hash() != receipt.entry_hash {
            return Err(HostError::ChainBroken { seq, reason: "entry_hash does not match its contents".to_string() });
        }
        receipt.verify_signature_with_key(key)?;
        expected_prev = receipt.entry_hash.clone();
    }
    Ok(())
}

/// Verify a chain of hybrid receipts under both trust anchors (Ed25519 and ML-DSA). Every
/// receipt must be a hybrid receipt whose two signatures both verify, and the chain links
/// must reproduce exactly as for [`verify_receipt_chain_with_key`].
pub fn verify_hybrid_receipt_chain(
    receipts: &[Receipt],
    ed_key: &VerifyingKey,
    pq_key: &SignaturePublicKey,
) -> Result<(), HostError> {
    if receipts.is_empty() {
        return Err(HostError::ChainBroken { seq: 0, reason: "no receipts".to_string() });
    }
    let mut expected_prev = GENESIS_HASH.to_string();
    let host_id = receipts[0].host_id.clone();
    for (idx, receipt) in receipts.iter().enumerate() {
        let seq = idx as u64;
        if receipt.seq != seq {
            return Err(HostError::ChainBroken { seq, reason: format!("out-of-order seq {}", receipt.seq) });
        }
        if receipt.prev_hash != expected_prev {
            return Err(HostError::ChainBroken { seq, reason: "prev_hash does not match the previous entry".to_string() });
        }
        if receipt.host_id != host_id {
            return Err(HostError::ChainBroken { seq, reason: format!("host_id '{}' mixed into a chain for '{host_id}'", receipt.host_id) });
        }
        if receipt.compute_hash() != receipt.entry_hash {
            return Err(HostError::ChainBroken { seq, reason: "entry_hash does not match its contents".to_string() });
        }
        receipt.verify_hybrid_with_keys(ed_key, pq_key)?;
        expected_prev = receipt.entry_hash.clone();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host_and_key() -> (Host, SigningKey) {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let host = Host::new("loopback-1", &key.verifying_key(), &["run"], "/tmp/host.json");
        (host, key)
    }

    fn sealed(receipt: &Receipt, command: &str, stdout: &str, seq: u64) -> Receipt {
        Receipt::seal(
            ReceiptBody {
                seq,
                host_id: receipt.host_id.clone(),
                action_id: format!("action-{seq}"),
                verb: "run".into(),
                containment: CONTAINMENT_NONE.to_string(),
                command: command.into(),
                exit_code: Some(0),
                stdout: stdout.into(),
                stderr: String::new(),
                timed_out: false,
                duration_ms: 4,
                completed_at_unix: 1_700_000_000 + seq,
                prev_hash: if seq == 0 { GENESIS_HASH.to_string() } else { receipt.entry_hash.clone() },
            },
            &SigningKey::from_bytes(&[7u8; 32]),
        )
    }

    #[test]
    fn host_round_trips_through_json() {
        let (host, _) = host_and_key();
        let parsed = Host::from_json(&host.to_json().unwrap()).unwrap();
        assert_eq!(parsed, host);
        assert_eq!(parsed.id, "loopback-1");
        assert!(parsed.supports("run"));
    }

    #[test]
    fn signed_envelope_verifies_only_against_a_registered_operator_key() {
        let (host, _identity) = host_and_key();
        let operator = SigningKey::from_bytes(&[5u8; 32]);
        let authorized = vec![hex::encode(operator.verifying_key().to_bytes())];

        let envelope = ActionEnvelope::unsigned(&host, "run", "echo hi", 1_000, 1).unwrap().sign(&operator).unwrap();
        assert!(envelope.verify(&host, &authorized).is_ok());

        let mut tampered = envelope.clone();
        tampered.command = "echo bye".into();
        assert!(matches!(tampered.verify(&host, &authorized), Err(HostError::SignatureMismatch { .. })));

        // A valid signature by a key the host never registered is refused.
        let unregistered = SigningKey::from_bytes(&[9u8; 32]);
        let forged = ActionEnvelope::unsigned(&host, "run", "echo hi", 1_000, 1).unwrap().sign(&unregistered).unwrap();
        assert!(matches!(forged.verify(&host, &authorized), Err(HostError::SignatureMismatch { .. })));

        // A well-signed envelope aimed at another host is refused before its signature matters.
        let mut wrong_host = envelope.clone();
        wrong_host.host_id = "host-elsewhere".into();
        assert!(matches!(wrong_host.verify(&host, &authorized), Err(HostError::HostMismatch { .. })));
    }

    #[test]
    fn receipts_record_the_containment_tier() {
        let (host, key) = host_and_key();
        let receipt = Receipt::seal(ReceiptBody {
            seq: 0,
            host_id: host.id.clone(),
            action_id: "a0".into(),
            verb: "run".into(),
            containment: CONTAINMENT_NONE.to_string(),
            command: "echo one".into(),
            exit_code: Some(0),
            stdout: "one".into(),
            stderr: String::new(),
            timed_out: false,
            duration_ms: 1,
            completed_at_unix: 10,
            prev_hash: GENESIS_HASH.to_string(),
        }, &key);
        assert_eq!(receipt.containment, "none");
        assert!(verify_receipt_chain(&[receipt.clone()], &key.verifying_key()).is_ok());
        let mut edited = receipt;
        edited.containment = "sandboxed".into();
        assert!(verify_receipt_chain(&[edited], &key.verifying_key()).is_err(), "the tier cannot be edited after the fact");
    }

    #[test]
    fn receipt_alg_is_signed_dispatched_and_legacy_compatible() {
        let (host, key) = host_and_key();
        let receipt = Receipt::seal(ReceiptBody {
            seq: 0,
            host_id: host.id.clone(),
            action_id: "a0".into(),
            verb: "run".into(),
            containment: CONTAINMENT_NONE.to_string(),
            command: "echo one".into(),
            exit_code: Some(0),
            stdout: "one".into(),
            stderr: String::new(),
            timed_out: false,
            duration_ms: 1,
            completed_at_unix: 10,
            prev_hash: GENESIS_HASH.to_string(),
        }, &key);

        // Round-trip: new receipts always name their algorithm, and it survives JSON.
        assert_eq!(receipt.alg.as_deref(), Some(SIGNATURE_ALG_ED25519));
        let json = serde_json::to_string(&receipt).unwrap();
        assert!(json.contains(r#""alg":"ed25519""#), "new receipts carry alg: {json}");
        let parsed: Receipt = serde_json::from_str(&json).unwrap();
        assert!(verify_receipt_chain(&[parsed], &key.verifying_key()).is_ok());

        // Legacy: a receipt sealed before `alg` existed (signed over the original
        // algorithm-free chain material, no field on the wire) still verifies.
        let mut legacy = receipt.clone();
        legacy.alg = None;
        legacy.entry_hash = legacy.compute_hash();
        legacy.ed25519_sig_hex = hex::encode(key.sign(legacy.entry_hash.as_bytes()).to_bytes());
        let legacy_json = serde_json::to_string(&legacy).unwrap();
        assert!(!legacy_json.contains("\"alg\""), "legacy receipts carry no alg field: {legacy_json}");
        let parsed_legacy: Receipt = serde_json::from_str(&legacy_json).unwrap();
        assert_eq!(parsed_legacy.alg, None);
        assert!(
            verify_receipt_chain(&[parsed_legacy], &key.verifying_key()).is_ok(),
            "a legacy receipt without alg verifies as ed25519"
        );

        // `alg` is covered by the signature: changing it (or stripping it) breaks the
        // recomputed chain hash, and dispatch selects the primitive `alg` names — an
        // Ed25519 signature under an ML-DSA identifier (or an Ed25519 trust anchor) fails.
        let mut tampered = receipt.clone();
        tampered.alg = Some(SIGNATURE_ALG_ML_DSA_44.to_string());
        assert!(matches!(
            tampered.verify_signature(&key.verifying_key()),
            Err(HostError::SignatureMismatch { .. })
        ));
        assert!(
            verify_receipt_chain(&[tampered], &key.verifying_key()).is_err(),
            "tampering alg must fail verification"
        );
        let mut stripped = receipt.clone();
        stripped.alg = None;
        assert!(
            verify_receipt_chain(&[stripped], &key.verifying_key()).is_err(),
            "stripping alg from a new receipt must fail verification"
        );

        // Unknown algorithms are rejected fail-closed with their own error, and the
        // other ML-DSA identifier likewise never falls back to Ed25519.
        let mut unknown = receipt.clone();
        unknown.alg = Some("rsa-2048".to_string());
        assert!(matches!(
            unknown.verify_signature(&key.verifying_key()),
            Err(HostError::UnsupportedSignatureAlg { alg }) if alg == "rsa-2048"
        ));
        assert!(verify_receipt_chain(&[unknown], &key.verifying_key()).is_err());
        let mut future = receipt.clone();
        future.alg = Some(SIGNATURE_ALG_ML_DSA_65.to_string());
        assert!(matches!(
            future.verify_signature(&key.verifying_key()),
            Err(HostError::SignatureMismatch { .. })
        ));

        // The approval envelope follows the same rules.
        let operator = SigningKey::from_bytes(&[5u8; 32]);
        let authorized = vec![hex::encode(operator.verifying_key().to_bytes())];
        let envelope = ActionEnvelope::unsigned(&host, "run", "echo hi", 1_000, 1).unwrap().sign(&operator).unwrap();
        assert_eq!(envelope.alg.as_deref(), Some(SIGNATURE_ALG_ED25519));
        assert!(envelope.verify(&host, &authorized).is_ok());
        let mut alg_tampered = envelope.clone();
        alg_tampered.alg = Some(SIGNATURE_ALG_ML_DSA_44.to_string());
        assert!(matches!(
            alg_tampered.verify(&host, &authorized),
            Err(HostError::SignatureMismatch { .. })
        ));
        let mut unknown_env = envelope.clone();
        unknown_env.alg = Some("nope".to_string());
        assert!(matches!(
            unknown_env.verify(&host, &authorized),
            Err(HostError::UnsupportedSignatureAlg { .. })
        ));
        // A legacy envelope signed over the algorithm-free bytes still verifies.
        let mut legacy_env = ActionEnvelope::unsigned(&host, "run", "echo hi", 1_000, 1).unwrap();
        legacy_env.signer_public_key_hex = hex::encode(operator.verifying_key().to_bytes());
        legacy_env.signature_hex = hex::encode(operator.sign(&legacy_env.signing_message()).to_bytes());
        assert!(legacy_env.verify(&host, &authorized).is_ok(), "a legacy envelope without alg verifies as ed25519");
    }

    fn receipt_body(host_id: &str, action_id: &str, seq: u64, prev_hash: &str) -> ReceiptBody {
        ReceiptBody {
            seq,
            host_id: host_id.to_string(),
            action_id: action_id.to_string(),
            verb: "run".into(),
            containment: CONTAINMENT_NONE.to_string(),
            command: "echo one".into(),
            exit_code: Some(0),
            stdout: "one".into(),
            stderr: String::new(),
            timed_out: false,
            duration_ms: 1,
            completed_at_unix: 10,
            prev_hash: prev_hash.to_string(),
        }
    }

    #[test]
    fn ml_dsa_receipts_sign_dispatch_verify_and_tamper_fails() {
        let (host, ed_key) = host_and_key();
        for alg in [SignatureAlg::MlDsa44, SignatureAlg::MlDsa65] {
            let anchor = |bytes: &[u8]| match alg {
                SignatureAlg::MlDsa44 => SignaturePublicKey::ml_dsa_44(bytes),
                SignatureAlg::MlDsa65 => SignaturePublicKey::ml_dsa_65(bytes),
                SignatureAlg::Ed25519 => unreachable!("loop covers ML-DSA sets only"),
            };
            let key = crate::ml_dsa::MlDsaSigningKey::from_seed(alg, &[21u8; 32]).unwrap();
            let receipt = Receipt::seal_ml_dsa(receipt_body(&host.id, "a0", 0, GENESIS_HASH), &key).unwrap();

            // Wire shape: alg named inside the signed material, FIPS 204 lengths on the wire.
            assert_eq!(receipt.alg.as_deref(), Some(alg.as_str()));
            assert_eq!(receipt.ed25519_pubkey_hex.len(), crate::ml_dsa::ml_dsa_public_key_len(alg).unwrap() * 2);
            assert_eq!(receipt.ed25519_sig_hex.len(), crate::ml_dsa::ml_dsa_signature_len(alg).unwrap() * 2);
            let json = serde_json::to_string(&receipt).unwrap();
            assert!(json.contains(&format!(r#""alg":"{}""#, alg.as_str())), "receipt carries alg: {json}");
            let parsed: Receipt = serde_json::from_str(&json).unwrap();

            let trusted = anchor(key.public_key_bytes()).unwrap();
            assert!(parsed.verify_signature_with_key(&trusted).is_ok(), "ml-dsa receipt verifies under {alg:?}");
            assert!(verify_receipt_chain_with_key(&[parsed.clone()], &trusted).is_ok());

            // Wrong key (same parameter set) and wrong primitive (Ed25519 anchor) both fail.
            let wrong = crate::ml_dsa::MlDsaSigningKey::from_seed(alg, &[22u8; 32]).unwrap();
            assert!(matches!(
                parsed.verify_signature_with_key(&anchor(wrong.public_key_bytes()).unwrap()),
                Err(HostError::SignatureMismatch { .. })
            ));
            assert!(matches!(
                parsed.verify_signature(&ed_key.verifying_key()),
                Err(HostError::SignatureMismatch { .. })
            ));

            // One flipped signature byte fails; swapping alg fails (covered by the hash).
            let mut tampered = parsed.clone();
            let first = tampered.ed25519_sig_hex.remove(0);
            tampered.ed25519_sig_hex.insert(0, if first == '0' { '1' } else { '0' });
            assert!(matches!(tampered.verify_signature_with_key(&trusted), Err(HostError::SignatureMismatch { .. })));
            let other_alg = if alg == SignatureAlg::MlDsa44 { SIGNATURE_ALG_ML_DSA_65 } else { SIGNATURE_ALG_ML_DSA_44 };
            let mut swapped = parsed.clone();
            swapped.alg = Some(other_alg.to_string());
            assert!(verify_receipt_chain_with_key(&[swapped], &trusted).is_err());

            // A two-entry ML-DSA chain verifies end to end under the ML-DSA anchor.
            let second = Receipt::seal_ml_dsa(
                receipt_body(&host.id, "a1", 1, &parsed.entry_hash),
                &key,
            )
            .unwrap();
            assert!(verify_receipt_chain_with_key(&[parsed, second], &trusted).is_ok());

            // The approval envelope follows the same dispatch under its authorised-key list.
            let authorized = vec![hex::encode(key.public_key_bytes())];
            let envelope =
                ActionEnvelope::unsigned(&host, "run", "echo hi", 1_000, 1).unwrap().sign_ml_dsa(&key).unwrap();
            assert_eq!(envelope.alg.as_deref(), Some(alg.as_str()));
            assert!(envelope.verify(&host, &authorized).is_ok(), "ml-dsa envelope verifies under {alg:?}");
            let mut forged = envelope.clone();
            forged.command = "echo bye".into();
            assert!(matches!(forged.verify(&host, &authorized), Err(HostError::SignatureMismatch { .. })));
            assert!(matches!(
                envelope.verify(&host, &[hex::encode(wrong.public_key_bytes())]),
                Err(HostError::SignatureMismatch { .. })
            ));
        }
    }

    #[test]
    fn chain_of_two_verifies_and_one_byte_breaks_it() {
        let (host, key) = host_and_key();
        let first = sealed(&Receipt::seal(ReceiptBody {
            seq: 0,
            host_id: host.id.clone(),
            action_id: "a0".into(),
            verb: "run".into(),
            containment: CONTAINMENT_NONE.to_string(),
            command: "echo one".into(),
            exit_code: Some(0),
            stdout: "one".into(),
            stderr: String::new(),
            timed_out: false,
            duration_ms: 1,
            completed_at_unix: 10,
            prev_hash: GENESIS_HASH.to_string(),
        }, &key), "echo one", "one", 0);
        let second = sealed(&first, "echo two", "two", 1);
        let chain = vec![first, second];
        assert!(verify_receipt_chain(&chain, &key.verifying_key()).is_ok());

        let mut tampered = chain.clone();
        tampered[1].stdout_digest = blake3::hash(b"three").to_hex().to_string();
        assert!(verify_receipt_chain(&tampered, &key.verifying_key()).is_err());

        assert!(verify_receipt_chain(&chain, &SigningKey::from_bytes(&[3u8; 32]).verifying_key()).is_err());
    }

    #[test]
    fn canonical_digest_is_jcs_sha256_without_the_signature() {
        use sha2::Digest;

        let (host, key) = host_and_key();
        let receipt = Receipt::seal(receipt_body(&host.id, "a0", 0, GENESIS_HASH), &key);
        let digest = receipt.canonical_digest().unwrap();
        assert_eq!(digest.len(), 64);

        // Reproduce independently from the JSON form minus the signature.
        let mut value = serde_json::to_value(&receipt).unwrap();
        value.as_object_mut().unwrap().remove("ed25519_sig_hex");
        let canonical = crate::jcs::canonicalize(&value).unwrap();
        assert_eq!(digest, hex::encode(sha2::Sha256::digest(canonical.as_bytes())));

        // Field order in transit cannot change it: parse and re-digest.
        let parsed: Receipt = serde_json::from_str(&serde_json::to_string(&receipt).unwrap()).unwrap();
        assert_eq!(parsed.canonical_digest().unwrap(), digest);

        // Any signed field moves the digest; the signature itself is excluded.
        let mut edited = receipt.clone();
        edited.containment = "sandboxed".into();
        assert_ne!(edited.canonical_digest().unwrap(), digest);
        let mut resigned = receipt.clone();
        resigned.ed25519_sig_hex = hex::encode([0u8; 64]);
        assert_eq!(resigned.canonical_digest().unwrap(), digest, "signature is excluded");

        // The existing chain hash is untouched by this additive helper.
        assert_eq!(receipt.compute_hash(), receipt.entry_hash);
    }

    #[test]
    fn hybrid_receipt_requires_both_signatures_to_verify() {
        let (host, ed_key) = host_and_key();
        let ml_key = crate::ml_dsa::MlDsaSigningKey::from_seed(SignatureAlg::MlDsa44, &[21u8; 32]).unwrap();
        let pq_anchor = SignaturePublicKey::ml_dsa_44(ml_key.public_key_bytes()).unwrap();
        let receipt =
            Receipt::seal_hybrid(receipt_body(&host.id, "a0", 0, GENESIS_HASH), &ed_key, &ml_key).unwrap();

        // The receipt names the pair and carries both public keys and both signatures.
        assert_eq!(receipt.alg.as_deref(), Some(SIGNATURE_ALG_HYBRID_ED25519_ML_DSA_44));
        assert!(receipt.pq_pubkey_hex.is_some() && receipt.pq_sig_hex.is_some());
        assert_eq!(receipt.ed25519_pubkey_hex, hex::encode(ed_key.verifying_key().to_bytes()));

        // Both signatures verify under their anchors, directly and through JSON, in a chain.
        receipt.verify_hybrid_with_keys(&ed_key.verifying_key(), &pq_anchor).unwrap();
        let parsed: Receipt = serde_json::from_str(&serde_json::to_string(&receipt).unwrap()).unwrap();
        assert_eq!(parsed, receipt);
        assert!(verify_hybrid_receipt_chain(std::slice::from_ref(&parsed), &ed_key.verifying_key(), &pq_anchor).is_ok());

        // The single-algorithm verifier refuses a hybrid receipt: no half-verified receipt exists.
        assert!(matches!(
            receipt.verify_signature(&ed_key.verifying_key()),
            Err(HostError::UnsupportedSignatureAlg { .. })
        ));
        assert!(receipt.verify_signature_with_key(&pq_anchor).is_err());

        // Breaking either half fails closed.
        let flip = |s: &str| format!("{}{}", if s.starts_with('0') { "1" } else { "0" }, &s[1..]);
        let mut bad_ed = receipt.clone();
        bad_ed.ed25519_sig_hex = flip(&bad_ed.ed25519_sig_hex);
        assert!(bad_ed.verify_hybrid_with_keys(&ed_key.verifying_key(), &pq_anchor).is_err());
        let mut bad_pq = receipt.clone();
        bad_pq.pq_sig_hex = Some(flip(bad_pq.pq_sig_hex.as_deref().unwrap()));
        assert!(bad_pq.verify_hybrid_with_keys(&ed_key.verifying_key(), &pq_anchor).is_err());

        // A wrong key of either primitive fails; a wrong ML-DSA parameter set fails too.
        let other_ed = SigningKey::from_bytes(&[99u8; 32]);
        assert!(receipt.verify_hybrid_with_keys(&other_ed.verifying_key(), &pq_anchor).is_err());
        let other_ml = crate::ml_dsa::MlDsaSigningKey::from_seed(SignatureAlg::MlDsa44, &[22u8; 32]).unwrap();
        let other_anchor = SignaturePublicKey::ml_dsa_44(other_ml.public_key_bytes()).unwrap();
        assert!(receipt.verify_hybrid_with_keys(&ed_key.verifying_key(), &other_anchor).is_err());
        let wrong_set = crate::ml_dsa::MlDsaSigningKey::from_seed(SignatureAlg::MlDsa65, &[21u8; 32]).unwrap();
        let wrong_anchor = SignaturePublicKey::ml_dsa_65(wrong_set.public_key_bytes()).unwrap();
        assert!(receipt.verify_hybrid_with_keys(&ed_key.verifying_key(), &wrong_anchor).is_err());

        // A non-hybrid receipt is refused by the hybrid verifier.
        let plain = Receipt::seal(receipt_body(&host.id, "a1", 0, GENESIS_HASH), &ed_key);
        assert!(matches!(
            plain.verify_hybrid_with_keys(&ed_key.verifying_key(), &pq_anchor),
            Err(HostError::UnsupportedSignatureAlg { .. })
        ));
    }

    #[test]
    fn new_receipt_roots_default_to_ml_dsa_44() {
        let (host, _ed_key) = host_and_key();
        let root = ReceiptRootKey::generate().expect("OS CSPRNG must yield an ML-DSA-44 root");
        assert_eq!(root.alg(), DEFAULT_RECEIPT_ROOT_ALG);
        assert_eq!(root.alg(), SignatureAlg::MlDsa44);

        let receipt = root
            .seal(receipt_body(&host.id, "a0", 0, GENESIS_HASH))
            .expect("a freshly generated root seals receipts");
        assert_eq!(receipt.alg.as_deref(), Some(SIGNATURE_ALG_ML_DSA_44));
        assert_eq!(receipt.ed25519_sig_hex.len(), crate::ml_dsa::ML_DSA_44_SIGNATURE_LEN * 2);

        // The root's public key is the trust anchor a verifier needs; the receipt verifies
        // under it and refuses any other primitive's anchor (no cross-algorithm fallback).
        let anchor = root.public_key();
        assert_eq!(anchor.alg(), SignatureAlg::MlDsa44);
        receipt.verify_signature_with_key(&anchor).unwrap();
        assert!(verify_receipt_chain_with_key(&[receipt.clone()], &anchor).is_ok());
        assert!(receipt.verify_signature(&_ed_key.verifying_key()).is_err());

        // Two generated roots are distinct keys.
        let other = ReceiptRootKey::generate().unwrap();
        assert_ne!(other.public_key().as_bytes(), anchor.as_bytes());
    }

    #[test]
    fn ed25519_receipt_roots_still_seal_and_verify() {
        let (host, key) = host_and_key();
        let root = ReceiptRootKey::from_ed25519(key.clone());
        assert_eq!(root.alg(), SignatureAlg::Ed25519);

        let receipt = root.seal(receipt_body(&host.id, "a0", 0, GENESIS_HASH)).unwrap();
        assert_eq!(receipt.alg.as_deref(), Some(SIGNATURE_ALG_ED25519));
        assert!(receipt.verify_signature(&key.verifying_key()).is_ok());
        assert!(verify_receipt_chain(&[receipt.clone()], &key.verifying_key()).is_ok());

        // A legacy Ed25519 receipt (sealed before roots had an algorithm choice) still verifies.
        let legacy = Receipt::seal(receipt_body(&host.id, "a1", 1, &receipt.entry_hash), &key);
        receipt.verify_signature_with_key(&root.public_key()).unwrap();
        assert!(verify_receipt_chain(&[receipt, legacy], &key.verifying_key()).is_ok());
    }
}
