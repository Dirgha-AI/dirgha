//! Per-step robot episode gate and signed `dirgha.robot_episode/v1` receipt.
//!
//! Each step's action is checked against the `dirgha.robot_policy/v1` contract
//! from `dirgha_policy_load` and classified `allow`, `hold` or `refuse`. The
//! step verdicts are sealed into an Ed25519-signed receipt that reuses the SAT
//! dossier key (`sat_dossier_ed25519.key` in the external dossier key
//! directory), and verifies offline without any network access.
//!
//! Canonical signing material is a length-prefixed byte stream, never re-parsed
//! JSON, so Rust and the Node CLI (`dirgha robot verify-receipt`) reproduce the
//! same digest byte for byte.

use dirgha_core::{
    harden_private_paths, load_or_create_persistent_key, load_trusted_verifying_key,
};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::Path;

pub const ROBOT_EPISODE_SCHEMA: &str = "dirgha.robot_episode/v1";
pub const ROBOT_POLICY_SCHEMA: &str = "dirgha.robot_policy/v1";
pub const SAT_DOSSIER_KEY_FILE: &str = "sat_dossier_ed25519.key";
const SAT_DOSSIER_ANCHOR_FILE: &str = "sat_dossier_ed25519.pub";
const EPISODE_MATERIAL_MAGIC: &[u8] = b"DIRGHA-ROBOT-EPISODE-V1\0";
pub const MAX_EPISODE_STEPS: usize = 10_000;

/// The `policy.json` contract written by the R-03 policy pack.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RobotPolicyContract {
    pub schema: String,
    pub id: String,
    pub dof: u32,
    pub action: RobotPolicyAction,
    pub chunk_horizon: u32,
    pub control_hz: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RobotPolicyAction {
    pub kind: String,
    pub shape: Vec<u32>,
    pub min: f64,
    pub max: f64,
}

impl RobotPolicyContract {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.schema != ROBOT_POLICY_SCHEMA {
            return Err("policy_contract_invalid");
        }
        if self.id.is_empty()
            || self.id.len() > 64
            || !self.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("policy_contract_invalid");
        }
        if self.dof == 0 || self.dof > 32 || self.action.shape != [self.dof] {
            return Err("policy_contract_invalid");
        }
        if self.action.kind.is_empty()
            || !self.action.min.is_finite()
            || !self.action.max.is_finite()
            || self.action.min > self.action.max
        {
            return Err("policy_contract_invalid");
        }
        if self.chunk_horizon == 0 || self.chunk_horizon > 128 {
            return Err("policy_contract_invalid");
        }
        if !self.control_hz.is_finite() || self.control_hz <= 0.0 || self.control_hz > 1000.0 {
            return Err("policy_contract_invalid");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RobotEpisodeStep {
    pub index: u32,
    pub action: Vec<f64>,
    pub verdict: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RobotEpisodeSummary {
    pub steps: u32,
    pub allowed: u32,
    pub held: u32,
    pub refused: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RobotEpisodeReceipt {
    pub schema: String,
    pub episode_id: String,
    pub policy_id: String,
    pub policy_sha256: String,
    pub contract_sha256: String,
    pub dof: u32,
    pub action_kind: String,
    pub action_min: f64,
    pub action_max: f64,
    pub chunk_horizon: u32,
    pub control_hz: f64,
    pub steps: Vec<RobotEpisodeStep>,
    pub summary: RobotEpisodeSummary,
    pub receipt_sha256: String,
    pub ed25519_pubkey_hex: String,
    pub ed25519_sig_hex: String,
}

/// Classify one step's action against the policy contract.
///
/// `refuse` when the action violates the contract (wrong DOF, non-finite, or
/// outside `action.min`/`action.max`), `hold` for a zero-command (hold
/// position), `allow` for any other contract-valid action.
pub fn evaluate_episode_action(dof: u32, min: f64, max: f64, action: &[f64]) -> (&'static str, Option<&'static str>) {
    if action.len() != dof as usize {
        return ("refuse", Some("action_dof_mismatch"));
    }
    if action.iter().any(|value| !value.is_finite()) {
        return ("refuse", Some("action_non_finite"));
    }
    if action.iter().any(|value| *value < min || *value > max) {
        return ("refuse", Some("action_out_of_range"));
    }
    if action.iter().all(|value| *value == 0.0) {
        return ("hold", Some("zero_action"));
    }
    ("allow", None)
}

fn push_field(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

fn push_str(out: &mut Vec<u8>, value: &str) {
    push_field(out, value.as_bytes());
}

fn push_f64(out: &mut Vec<u8>, value: f64) {
    push_field(out, &value.to_le_bytes());
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn valid_episode_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl RobotEpisodeReceipt {
    pub fn signing_material(&self) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(EPISODE_MATERIAL_MAGIC);
        push_str(&mut out, &self.schema);
        push_str(&mut out, &self.episode_id);
        push_str(&mut out, &self.policy_id);
        push_str(&mut out, &self.policy_sha256);
        push_str(&mut out, &self.contract_sha256);
        push_str(&mut out, &self.dof.to_string());
        push_str(&mut out, &self.action_kind);
        push_f64(&mut out, self.action_min);
        push_f64(&mut out, self.action_max);
        push_str(&mut out, &self.chunk_horizon.to_string());
        push_f64(&mut out, self.control_hz);
        push_str(&mut out, &self.steps.len().to_string());
        for step in &self.steps {
            push_str(&mut out, &step.index.to_string());
            push_str(&mut out, &step.verdict);
            push_str(&mut out, step.reason.as_deref().unwrap_or(""));
            push_str(&mut out, &step.action.len().to_string());
            for value in &step.action {
                push_f64(&mut out, *value);
            }
        }
        out
    }

    /// Gate every action against the contract and sign the receipt with the
    /// persistent SAT dossier Ed25519 key in `key_directory`.
    #[allow(clippy::too_many_arguments)]
    pub fn gate_and_sign(
        episode_id: &str,
        contract: &RobotPolicyContract,
        policy_sha256: &str,
        contract_sha256: &str,
        actions: &[Vec<f64>],
        key_directory: &Path,
    ) -> io::Result<Self> {
        if !valid_episode_id(episode_id) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "episode_id must be 1..=64 characters of [A-Za-z0-9_-]"));
        }
        contract.validate().map_err(|reason| io::Error::new(io::ErrorKind::InvalidInput, reason))?;
        if !is_sha256_hex(policy_sha256) || !is_sha256_hex(contract_sha256) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "policy_sha256 and contract_sha256 must be 64 lowercase hex characters"));
        }
        if actions.is_empty() || actions.len() > MAX_EPISODE_STEPS {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "episode must contain between 1 and 10000 steps"));
        }
        let mut steps = Vec::with_capacity(actions.len());
        let mut allowed = 0u32;
        let mut held = 0u32;
        let mut refused = 0u32;
        for (index, action) in actions.iter().enumerate() {
            let (verdict, reason) = evaluate_episode_action(contract.dof, contract.action.min, contract.action.max, action);
            match verdict {
                "allow" => allowed += 1,
                "hold" => held += 1,
                _ => refused += 1,
            }
            steps.push(RobotEpisodeStep {
                index: index as u32,
                action: action.clone(),
                verdict: verdict.to_string(),
                reason: reason.map(str::to_string),
            });
        }
        fs::create_dir_all(key_directory)?;
        let key_bytes = load_or_create_persistent_key(&key_directory.join(SAT_DOSSIER_KEY_FILE))?;
        let signing_key = SigningKey::from_bytes(&key_bytes);
        let verifying_key = signing_key.verifying_key();
        let public_key_hex = hex::encode(verifying_key.to_bytes());
        let anchor_path = key_directory.join(SAT_DOSSIER_ANCHOR_FILE);
        match fs::read_to_string(&anchor_path) {
            Ok(existing) if existing.trim() == public_key_hex => {}
            Ok(_) => {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "SAT dossier public anchor does not match the signing key"))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                fs::create_dir_all(key_directory)?;
                harden_private_paths(&[], &[key_directory.to_path_buf()])?;
                fs::write(&anchor_path, public_key_hex.as_bytes())?;
                harden_private_paths(&[anchor_path.clone()], &[])?;
            }
            Err(error) => return Err(error),
        }
        let mut receipt = Self {
            schema: ROBOT_EPISODE_SCHEMA.to_string(),
            episode_id: episode_id.to_string(),
            policy_id: contract.id.clone(),
            policy_sha256: policy_sha256.to_string(),
            contract_sha256: contract_sha256.to_string(),
            dof: contract.dof,
            action_kind: contract.action.kind.clone(),
            action_min: contract.action.min,
            action_max: contract.action.max,
            chunk_horizon: contract.chunk_horizon,
            control_hz: contract.control_hz,
            steps,
            summary: RobotEpisodeSummary {
                steps: actions.len() as u32,
                allowed,
                held,
                refused,
            },
            receipt_sha256: String::new(),
            ed25519_pubkey_hex: public_key_hex,
            ed25519_sig_hex: String::new(),
        };
        receipt.receipt_sha256 = sha256_hex(&receipt.signing_material());
        let signature = signing_key.sign(receipt.receipt_sha256.as_bytes());
        receipt.ed25519_sig_hex = hex::encode(signature.to_bytes());
        Ok(receipt)
    }

    /// Verify the receipt offline, optionally pinning the embedded key to a
    /// trusted verifying key. Returns a named failure reason.
    pub fn verify(&self, trusted_key: Option<&VerifyingKey>) -> Result<(), &'static str> {
        if self.schema != ROBOT_EPISODE_SCHEMA {
            return Err("schema_unsupported");
        }
        if !valid_episode_id(&self.episode_id)
            || self.policy_id.is_empty()
            || !is_sha256_hex(&self.policy_sha256)
            || !is_sha256_hex(&self.contract_sha256)
            || self.dof == 0
            || self.dof > 32
            || self.action_kind.is_empty()
            || !self.action_min.is_finite()
            || !self.action_max.is_finite()
            || self.action_min > self.action_max
            || self.chunk_horizon == 0
            || self.chunk_horizon > 128
            || !self.control_hz.is_finite()
            || self.control_hz <= 0.0
            || self.control_hz > 1000.0
            || self.steps.is_empty()
            || self.steps.len() > MAX_EPISODE_STEPS
        {
            return Err("receipt_malformed");
        }
        let (mut allowed, mut held, mut refused) = (0u32, 0u32, 0u32);
        for (position, step) in self.steps.iter().enumerate() {
            if step.index as usize != position {
                return Err("step_verdict_invalid");
            }
            let (verdict, reason) = evaluate_episode_action(self.dof, self.action_min, self.action_max, &step.action);
            if step.verdict != verdict || step.reason.as_deref() != reason {
                return Err("step_verdict_invalid");
            }
            match verdict {
                "allow" => allowed += 1,
                "hold" => held += 1,
                _ => refused += 1,
            }
        }
        let expected = RobotEpisodeSummary {
            steps: self.steps.len() as u32,
            allowed,
            held,
            refused,
        };
        if self.summary != expected {
            return Err("summary_mismatch");
        }
        if sha256_hex(&self.signing_material()) != self.receipt_sha256 {
            return Err("digest_mismatch");
        }
        let public_key_bytes: [u8; 32] = hex::decode(&self.ed25519_pubkey_hex)
            .ok()
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or("pubkey_invalid")?;
        let verifying_key = VerifyingKey::from_bytes(&public_key_bytes).map_err(|_| "pubkey_invalid")?;
        let signature_bytes: [u8; 64] = hex::decode(&self.ed25519_sig_hex)
            .ok()
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or("signature_invalid")?;
        let signature = Signature::from_bytes(&signature_bytes);
        if let Some(trusted) = trusted_key {
            if trusted.to_bytes() != public_key_bytes {
                return Err("trusted_key_mismatch");
            }
            if trusted.verify(self.receipt_sha256.as_bytes(), &signature).is_err() {
                return Err("signature_invalid");
            }
        } else if verifying_key.verify(self.receipt_sha256.as_bytes(), &signature).is_err() {
            return Err("signature_invalid");
        }
        Ok(())
    }
}

/// Load a trusted Ed25519 public key file, refusing any path inside the workspace.
pub fn load_trusted_receipt_key(path: &Path, workspace: &Path) -> Result<VerifyingKey, &'static str> {
    let canonical_path = fs::canonicalize(path).map_err(|_| "trusted_key_unreadable")?;
    let canonical_workspace = fs::canonicalize(workspace).map_err(|_| "workspace_unreadable")?;
    if canonical_path.starts_with(&canonical_workspace) || canonical_workspace.starts_with(&canonical_path) {
        return Err("trusted_key_inside_workspace");
    }
    load_trusted_verifying_key(&canonical_path).map_err(|_| "trusted_key_invalid")
}

/// Parse and verify a receipt JSON document, returning the receipt on success.
pub fn verify_receipt_bytes(raw: &[u8], trusted_key: Option<&VerifyingKey>) -> Result<RobotEpisodeReceipt, &'static str> {
    let receipt: RobotEpisodeReceipt = serde_json::from_slice(raw).map_err(|_| "receipt_malformed")?;
    receipt.verify(trusted_key)?;
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn repo_root() -> PathBuf {
        // Resolve at runtime: a shared target directory caches binaries whose
        // compile-time manifest path may point at a deleted checkout.
        let mut dir = std::env::var_os("CARGO_MANIFEST_DIR")
            .map(PathBuf::from)
            .filter(|candidate| candidate.is_dir())
            .or_else(|| std::env::current_dir().ok())
            .expect("repository root resolves from the crate directory");
        loop {
            if dir.join("crates").join("lokahi-gate").join("Cargo.toml").is_file() {
                return dir;
            }
            if !dir.pop() {
                panic!("repository root resolves from the crate directory");
            }
        }
    }
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_TEMP_DIR: AtomicU64 = AtomicU64::new(0);

    fn fixture_path() -> PathBuf {
        repo_root().join("data").join("robots").join("receipts").join("robot_episode_v1.fixture.json")
    }

    fn contract_path() -> PathBuf {
        repo_root().join("data").join("robots").join("policies").join("scripted_reacher").join("policy.json")
    }

    fn temp_directory_nonce() -> String {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let sequence = NEXT_TEMP_DIR.fetch_add(1, Ordering::Relaxed);
        format!("{}-{nonce}-{sequence}", std::process::id())
    }

    fn temp_key_directory() -> PathBuf {
        std::env::temp_dir().join(format!("dirgha-robot-episode-keys-{}", temp_directory_nonce()))
    }

    #[test]
    fn test_temp_key_directories_are_unique() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..64 {
            assert!(seen.insert(temp_key_directory()), "parallel tests must get distinct key directories");
        }
    }

    fn load_contract() -> RobotPolicyContract {
        let raw = fs::read_to_string(contract_path()).expect("read policy contract");
        serde_json::from_str(&raw).expect("parse policy contract")
    }

    #[test]
    fn test_episode_gate_classifies_allow_hold_refuse_from_contract() {
        let contract = load_contract();
        contract.validate().unwrap();
        assert_eq!(evaluate_episode_action(contract.dof, contract.action.min, contract.action.max, &[0.25, -0.5]).0, "allow");
        assert_eq!(evaluate_episode_action(contract.dof, contract.action.min, contract.action.max, &[0.0, 0.0]), ("hold", Some("zero_action")));
        assert_eq!(evaluate_episode_action(contract.dof, contract.action.min, contract.action.max, &[3.5, 0.0]), ("refuse", Some("action_out_of_range")));
        assert_eq!(evaluate_episode_action(contract.dof, contract.action.min, contract.action.max, &[0.1]), ("refuse", Some("action_dof_mismatch")));
        assert_eq!(evaluate_episode_action(contract.dof, contract.action.min, contract.action.max, &[f64::NAN, 0.0]), ("refuse", Some("action_non_finite")));
    }

    #[test]
    fn test_episode_receipt_signs_with_shared_sat_dossier_key_and_verifies() {
        let contract = load_contract();
        let key_directory = temp_key_directory();
        let actions = vec![
            vec![0.25, -0.5],
            vec![0.0, 0.0],
            vec![3.5, 0.0],
            vec![0.1],
        ];
        let policy_sha256 = "76085c6c2b449d8a8f6a37f4dcb7a7a34a5a8bc9509576ad63924d864a1d9c04";
        let contract_sha256 = "8a00c3d8db935e935e32dac6fbd7673dfb8332b70d51650dadab5cb7f6157679";
        let receipt = RobotEpisodeReceipt::gate_and_sign("ep_gate_unit", &contract, policy_sha256, contract_sha256, &actions, &key_directory).unwrap();
        assert!(key_directory.join(SAT_DOSSIER_KEY_FILE).is_file(), "receipt must reuse the SAT dossier key file");
        assert!(key_directory.join(SAT_DOSSIER_ANCHOR_FILE).is_file());
        assert_eq!(receipt.steps.iter().map(|s| s.verdict.as_str()).collect::<Vec<_>>(), vec!["allow", "hold", "refuse", "refuse"]);
        assert_eq!(receipt.summary, RobotEpisodeSummary { steps: 4, allowed: 1, held: 1, refused: 2 });
        assert_eq!(receipt.verify(None), Ok(()));
        let trusted = dirgha_core::load_trusted_verifying_key(&key_directory.join(SAT_DOSSIER_ANCHOR_FILE)).unwrap();
        assert_eq!(receipt.verify(Some(&trusted)), Ok(()));
        let other = SigningKey::from_bytes(&[7u8; 32]).verifying_key();
        assert_eq!(receipt.verify(Some(&other)), Err("trusted_key_mismatch"));
        let _ = fs::remove_dir_all(&key_directory);
    }

    #[test]
    fn test_episode_receipt_detects_tampering_for_the_named_reason() {
        let contract = load_contract();
        let key_directory = temp_key_directory();
        let receipt = RobotEpisodeReceipt::gate_and_sign(
            "ep_tamper_unit",
            &contract,
            "76085c6c2b449d8a8f6a37f4dcb7a7a34a5a8bc9509576ad63924d864a1d9c04",
            "8a00c3d8db935e935e32dac6fbd7673dfb8332b70d51650dadab5cb7f6157679",
            &[vec![0.25, -0.5]],
            &key_directory,
        )
        .unwrap();
        let mut tampered = receipt.clone();
        tampered.steps[0].action[0] = 0.35;
        assert_eq!(tampered.verify(None), Err("digest_mismatch"));
        let mut tampered = receipt.clone();
        tampered.ed25519_sig_hex = "00".repeat(64);
        assert_eq!(tampered.verify(None), Err("signature_invalid"));
        let mut tampered = receipt.clone();
        tampered.summary.allowed = 0;
        assert_eq!(tampered.verify(None), Err("summary_mismatch"));
        let mut tampered = receipt.clone();
        tampered.schema = "dirgha.robot_episode/v2".into();
        assert_eq!(tampered.verify(None), Err("schema_unsupported"));
        let _ = fs::remove_dir_all(&key_directory);
    }

    #[test]
    fn test_checked_in_fixture_verifies_and_one_flipped_action_byte_fails_digest() {
        let raw = fs::read(fixture_path()).expect("checked-in robot episode fixture");
        let receipt = verify_receipt_bytes(&raw, None).expect("fixture must verify offline");
        assert_eq!(receipt.schema, ROBOT_EPISODE_SCHEMA);
        let mut tampered = raw.clone();
        let needle: &[u8] = b"0.25";
        let position = tampered.windows(needle.len()).position(|window| window == needle).expect("fixture action byte to flip");
        tampered[position + 2] = b'3';
        let changed = raw.iter().zip(tampered.iter()).filter(|(a, b)| a != b).count();
        assert_eq!(changed, 1, "tamper must flip exactly one action byte");
        assert_eq!(verify_receipt_bytes(&tampered, None).err(), Some("digest_mismatch"));
    }

    #[test]
    fn test_trusted_receipt_key_inside_workspace_is_refused_by_name() {
        let root = std::env::temp_dir().join(format!("dirgha-robot-episode-workspace-{}", temp_directory_nonce()));
        let workspace = root.join("workspace");
        let outside = root.join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let key_hex = SigningKey::from_bytes(&[9u8; 32]).verifying_key().to_bytes();
        let inside_key = workspace.join("trusted.pub");
        fs::write(&inside_key, hex::encode(key_hex)).unwrap();
        assert_eq!(load_trusted_receipt_key(&inside_key, &workspace).err(), Some("trusted_key_inside_workspace"));
        let outside_key = outside.join("trusted.pub");
        fs::write(&outside_key, hex::encode(key_hex)).unwrap();
        assert!(load_trusted_receipt_key(&outside_key, &workspace).is_ok());
        let _ = fs::remove_dir_all(&root);
    }
}
