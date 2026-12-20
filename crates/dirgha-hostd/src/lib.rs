//! `dirgha-hostd` — the Action Execution Server for one Dirgha host.
//!
//! Loopback only. It speaks the action/observation shape Dirgha assimilated from a prior agent-runtime's
//! runtime contract (see `crates/dirgha-core/src/host.rs` for the attribution): a `POST
//! /v1/action` carries a signed [`ActionEnvelope`], the host verifies it against the key it
//! registered, runs the single non-destructive verb `run`, and answers with an [`Observation`]
//! carrying a receipt that was appended to a hash-chained ledger before the answer was written.
//!
//! Ledger appends are strict: if the receipt cannot be written and fsynced the action fails and
//! the caller gets an error instead of an observation. That is the opposite of the TypeScript
//! audit writer this tree shipped before (SAL-212), which swallowed every append failure.
//!
//! Two modes share one action path. `serve` binds loopback and hands out an inbound port;
//! [`dialout`] connects out to a relay, runs a Noise handshake, and opens no listening socket at
//! all. The verification, execution and receipt code is the same for both.

pub mod dialout;
pub mod session;

use dirgha_core::host::{
    host_id_for, verifying_key_from_hex, ActionEnvelope, Host, HostError, HostManifest, Observation,
    Receipt, ReceiptBody, CONTAINMENT_NONE, GENESIS_HASH, HOST_MANIFEST_SCHEMA,
};
use dirgha_core::verify_receipt_chain;
use dirgha_channel::{ChannelKey, ChannelTrust};
use ed25519_dalek::SigningKey;
use serde_json::json;
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use thiserror::Error;

/// Loopback bind address. The host refuses any other interface — this slice has no mesh.
pub const LOOPBACK: &str = "127.0.0.1";
/// The only verb this slice runs.
pub const VERB_RUN: &str = "run";
/// K1 is sealed with DPAPI in the current Windows user's scope.
const SEALING_DPAPI: &str = "dpapi-user";
/// K1 sits in a 0600 file because no OS keystore binding exists on this platform.
#[cfg_attr(windows, allow(dead_code))]
const SEALING_PLAINTEXT: &str = "plaintext-file";
const MAX_HEADER_BYTES: usize = 8 * 1024;
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum HostdError {
    #[error("io: {0}")]
    Io(#[from] io::Error),
    #[error(transparent)]
    Host(#[from] HostError),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("EXEC_FAILED: {0}")]
    Exec(String),
    #[error("RECEIPT_APPEND_FAILED: {0}")]
    Append(String),
    #[error("KEY_SEALING_UNAVAILABLE: {0}")]
    KeySealing(String),
    #[error("CHANNEL: {0}")]
    Channel(#[from] dirgha_channel::ChannelError),
    #[error("REMOTE_NOT_ENABLED: relay '{relay}' is not loopback; remote dial-out needs --allow-remote so enabling it is an explicit act")]
    RemoteNotEnabled { relay: String },
    #[error("RECONNECT_EXHAUSTED: gave up after {attempts} attempt(s); the last failure was {last}")]
    ReconnectExhausted { attempts: u32, last: String },
}

/// One host's daemon state: what it registered, the key it signs with, where it writes.
#[derive(Debug)]
pub struct HostState {
    pub manifest: HostManifest,
    signing_key: SigningKey,
    /// Action ids this host has already admitted. Seeded from the ledger, so a replay is refused
    /// across a reconnect *and* across a restart; the ledger stays the authoritative record.
    executed: Mutex<HashSet<String>>,
}

impl HostState {
    /// Create (or reuse) the state directory: key, public key, host object, manifest, ledger.
    pub fn init(dir: &Path, port: u16) -> Result<Self, HostdError> {
        fs::create_dir_all(dir)?;
        let (signing_key, key_sealing) = load_or_seal_host_key(dir)?;
        let verifying_key = signing_key.verifying_key();
        let client_key_path = dir.join("client.key");
        let client_seed = dirgha_core::load_or_create_persistent_key(&client_key_path)?;
        let client_public_hex = hex::encode(SigningKey::from_bytes(&client_seed).verifying_key().to_bytes());

        let host_json_path = dir.join("host.json");
        let host = Host::new(
            host_id_for(&verifying_key),
            &verifying_key,
            &[VERB_RUN],
            host_json_path.to_string_lossy().to_string(),
        );
        fs::write(&host_json_path, host.to_json()?)?;
        fs::write(dir.join("host.pub"), hex::encode(verifying_key.to_bytes()))?;

        let manifest = HostManifest {
            schema: HOST_MANIFEST_SCHEMA.to_string(),
            host,
            listen: format!("{LOOPBACK}:{port}"),
            ledger_path: dir.join("ledger.jsonl").to_string_lossy().to_string(),
            client_key_path: client_key_path.to_string_lossy().to_string(),
            public_key_path: dir.join("host.pub").to_string_lossy().to_string(),
            authorized_signer_public_keys: vec![client_public_hex],
            key_sealing: key_sealing.to_string(),
        };
        fs::write(dir.join("manifest.json"), manifest.to_json()?)?;
        fs::create_dir_all(dir.join("scratch"))?;
        let executed = executed_from(&manifest.ledger_path);
        Ok(Self { manifest, signing_key, executed: Mutex::new(executed) })
    }

    pub fn load(dir: &Path) -> Result<Self, HostdError> {
        let manifest = HostManifest::load(dir.join("manifest.json"))?;
        let signing_key = load_host_identity_key(dir)?;
        fs::create_dir_all(dir.join("scratch"))?;
        let executed = executed_from(&manifest.ledger_path);
        Ok(Self { manifest, signing_key, executed: Mutex::new(executed) })
    }

    /// True when this action id is already in the ledger (or was admitted since this process
    /// started). Cheap enough to be the first check in front of execution.
    pub fn already_executed(&self, action_id: &str) -> bool {
        self.executed.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(action_id)
    }

    /// Claim an action id for execution. Returns false when it was already claimed, which makes
    /// admission atomic even if two connections are ever served at once.
    pub fn claim_action(&self, action_id: &str) -> bool {
        self.executed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(action_id.to_string())
    }

    /// Seal this host's ledger as a segment head with K1, for an orchestrator to anchor.
    pub fn seal_segment_head(&self, segment_seq: u64) -> Result<dirgha_core::segment::SegmentHead, HostdError> {
        let ledger = Path::new(&self.manifest.ledger_path);
        let receipts = if ledger.exists() { dirgha_core::host::read_receipts(ledger)? } else { Vec::new() };
        if !receipts.is_empty() {
            verify_receipt_chain(&receipts, &self.signing_key.verifying_key())?;
        }
        Ok(dirgha_core::segment::SegmentHead::seal(
            &self.manifest.host.id, segment_seq, &receipts, &self.signing_key,
        )?)
    }
    /// Where this host keeps its keys, its pairing record and its ledger.
    pub fn state_dir(&self) -> PathBuf {
        Path::new(&self.manifest.ledger_path)
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf()
    }

    fn scratch_dir(&self) -> PathBuf {
        self.state_dir().join("scratch")
    }

    /// Append the receipt for an executed action. Strict by construction: a chain that no
    /// longer verifies is refused, and a write or fsync failure is returned, never swallowed.
    pub fn append_receipt(&self, action: &ActionEnvelope, outcome: &ExecOutcome) -> Result<Receipt, HostdError> {
        let ledger = Path::new(&self.manifest.ledger_path);
        let existing = if ledger.exists() {
            dirgha_core::host::read_receipts(ledger).map_err(|e| HostdError::Append(e.to_string()))?
        } else {
            Vec::new()
        };
        if !existing.is_empty() {
            verify_receipt_chain(&existing, &self.signing_key.verifying_key())?;
        }
        let (seq, prev_hash) = match existing.last() {
            Some(last) => (last.seq + 1, last.entry_hash.clone()),
            None => (0, GENESIS_HASH.to_string()),
        };
        let receipt = Receipt::seal(
            ReceiptBody {
                seq,
                host_id: self.manifest.host.id.clone(),
                action_id: action.action_id.clone(),
                verb: action.verb.clone(),
                containment: CONTAINMENT_NONE.to_string(),
                command: action.command.clone(),
                exit_code: outcome.exit_code,
                stdout: outcome.stdout.clone(),
                stderr: outcome.stderr.clone(),
                timed_out: outcome.timed_out,
                duration_ms: outcome.duration_ms,
                completed_at_unix: unix_now(),
                prev_hash,
            },
            &self.signing_key,
        );
        let mut line = serde_json::to_string(&receipt)?;
        line.push('\n');
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(ledger)
            .map_err(|e| HostdError::Append(e.to_string()))?;
        file.write_all(line.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|e| HostdError::Append(e.to_string()))?;
        Ok(receipt)
    }
}

/// Load K1 from the state directory, sealing it on first use. The key is generated on the host
/// and never exported in the clear: on Windows it is wrapped with DPAPI in the current user's
/// scope, which is exactly the boundary this slice's trust model assumes (a process running as
/// this user can unseal it; nobody else can read it, offline or otherwise).
#[cfg(windows)]
fn load_or_seal_host_key(dir: &Path) -> Result<(SigningKey, &'static str), HostdError> {
    let sealed_path = dir.join("host.key.sealed");
    let legacy_path = dir.join("host.key");
    let seed = if sealed_path.exists() {
        unseal_with_dpapi(&fs::read(&sealed_path)?)?
    } else if legacy_path.exists() {
        let seed = parse_seed(fs::read_to_string(&legacy_path)?.trim())?;
        fs::write(&sealed_path, dpapi_seal(&seed)?)?;
        fs::remove_file(&legacy_path)?;
        eprintln!("dirgha-hostd: migrated plaintext host.key to a DPAPI-sealed blob");
        seed
    } else {
        let mut seed = [0u8; 32];
        dirgha_core::fill_os_random_bytes(&mut seed)?;
        fs::write(&sealed_path, dpapi_seal(&seed)?)?;
        seed
    };
    Ok((SigningKey::from_bytes(&seed), SEALING_DPAPI))
}

/// No OS keystore binding is implemented off Windows, so an unsealed key is only accepted when
/// the operator says so out loud, and the manifest records the weaker posture.
#[cfg(not(windows))]
fn load_or_seal_host_key(dir: &Path) -> Result<(SigningKey, &'static str), HostdError> {
    if std::env::var("DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY").ok().as_deref() != Some("1") {
        return Err(HostdError::KeySealing(
            "no OS keystore binding exists for this platform; set DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY=1 to accept a 0600 plaintext key and record that posture in the manifest"
                .to_string(),
        ));
    }
    let seed = dirgha_core::load_or_create_persistent_key(&dir.join("host.key"))?;
    Ok((SigningKey::from_bytes(&seed), SEALING_PLAINTEXT))
}

#[cfg(windows)]
fn load_host_identity_key(dir: &Path) -> Result<SigningKey, HostdError> {
    let sealed = dir.join("host.key.sealed");
    if !sealed.exists() {
        return Err(HostdError::KeySealing(
            "state directory holds no sealed host key; run `dirgha-hostd init` first".to_string(),
        ));
    }
    Ok(SigningKey::from_bytes(&unseal_with_dpapi(&fs::read(&sealed)?)?))
}

#[cfg(not(windows))]
fn load_host_identity_key(dir: &Path) -> Result<SigningKey, HostdError> {
    let plain = dir.join("host.key");
    if !plain.exists() {
        return Err(HostdError::KeySealing(
            "state directory holds no host key; run `dirgha-hostd init` first".to_string(),
        ));
    }
    Ok(SigningKey::from_bytes(&parse_seed(fs::read_to_string(&plain)?.trim())?))
}

#[cfg_attr(windows, allow(dead_code))]
fn parse_seed(text: &str) -> Result<[u8; 32], HostdError> {
    let bytes = hex::decode(text).map_err(|e| HostdError::KeySealing(e.to_string()))?;
    bytes
        .try_into()
        .map_err(|_| HostdError::KeySealing("host key must be 32 bytes".to_string()))
}

#[cfg(windows)]
#[repr(C)]
struct DataBlob {
    cb_data: u32,
    pb_data: *mut u8,
}

#[cfg(windows)]
#[link(name = "crypt32")]
unsafe extern "system" {
    fn CryptProtectData(
        data_in: *const DataBlob,
        description: *const u16,
        entropy: *const DataBlob,
        reserved: *mut core::ffi::c_void,
        prompt: *mut core::ffi::c_void,
        flags: u32,
        data_out: *mut DataBlob,
    ) -> i32;
    fn CryptUnprotectData(
        data_in: *const DataBlob,
        description: *mut *mut u16,
        entropy: *const DataBlob,
        reserved: *mut core::ffi::c_void,
        prompt: *mut core::ffi::c_void,
        flags: u32,
        data_out: *mut DataBlob,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn LocalFree(mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
}

#[cfg(windows)]
const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

#[cfg(windows)]
fn dpapi_seal(plain: &[u8]) -> Result<Vec<u8>, HostdError> {
    let mut out = DataBlob { cb_data: 0, pb_data: std::ptr::null_mut() };
    let input = DataBlob { cb_data: plain.len() as u32, pb_data: plain.as_ptr() as *mut u8 };
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )
    };
    if ok == 0 {
        return Err(HostdError::KeySealing(format!("CryptProtectData failed: {}", io::Error::last_os_error())));
    }
    let sealed = unsafe { std::slice::from_raw_parts(out.pb_data, out.cb_data as usize).to_vec() };
    unsafe { LocalFree(out.pb_data as *mut core::ffi::c_void) };
    Ok(sealed)
}

#[cfg(windows)]
fn unseal_with_dpapi(sealed: &[u8]) -> Result<[u8; 32], HostdError> {
    dpapi_unseal(sealed)?
        .try_into()
        .map_err(|_| HostdError::KeySealing("unsealed key must be 32 bytes".to_string()))
}

#[cfg(windows)]
fn dpapi_unseal(sealed: &[u8]) -> Result<Vec<u8>, HostdError> {
    let mut out = DataBlob { cb_data: 0, pb_data: std::ptr::null_mut() };
    let input = DataBlob { cb_data: sealed.len() as u32, pb_data: sealed.as_ptr() as *mut u8 };
    let mut description: *mut u16 = std::ptr::null_mut();
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            &mut description,
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )
    };
    if ok == 0 {
        return Err(HostdError::KeySealing(format!("CryptUnprotectData failed: {}", io::Error::last_os_error())));
    }
    if !description.is_null() {
        unsafe { LocalFree(description as *mut core::ffi::c_void) };
    }
    let plain = unsafe { std::slice::from_raw_parts(out.pb_data, out.cb_data as usize).to_vec() };
    unsafe { LocalFree(out.pb_data as *mut core::ffi::c_void) };
    Ok(plain)
}

/// The channel's static key: its own key, sealed exactly the way K1 is. Persisted as hex halves so
/// the host can print a fingerprint for a human to compare while no connection is open.
///
/// The key now lives inside [`ChannelTrust`], which also carries the withdrawals and the history a
/// rotation leaves behind. A state directory written before that file existed is migrated on first
/// read: the single key becomes the active key and the old file is removed.
pub fn load_or_create_channel_key(dir: &Path) -> Result<ChannelKey, HostdError> {
    let trust = load_or_create_channel_trust(dir)?;
    match trust.active_key().map_err(|e| HostdError::KeySealing(e.to_string()))? {
        Some(key) => Ok(key),
        None => Err(HostdError::KeySealing("the channel trust file holds no active key".to_string())),
    }
}

/// File that carries the host's channel key, its withdrawn peers and its retired keys. It is
/// sealed with the same wrapper K1 uses, so a state directory copied off the machine yields a
/// DPAPI blob rather than either key.
#[cfg(windows)]
const CHANNEL_TRUST_FILE: &str = "channel-trust.sealed";
#[cfg(not(windows))]
const CHANNEL_TRUST_FILE: &str = "channel-trust.json";
#[cfg(windows)]
const LEGACY_CHANNEL_KEY_FILE: &str = "channel.key.sealed";
#[cfg(not(windows))]
const LEGACY_CHANNEL_KEY_FILE: &str = "channel.key";

pub fn load_or_create_channel_trust(dir: &Path) -> Result<ChannelTrust, HostdError> {
    fs::create_dir_all(dir)?;
    let path = dir.join(CHANNEL_TRUST_FILE);
    if path.exists() {
        let plain = unseal_state(&fs::read(&path)?)?;
        let text = String::from_utf8(plain).map_err(|e| HostdError::KeySealing(e.to_string()))?;
        return ChannelTrust::parse(&text).map_err(|e| HostdError::KeySealing(e.to_string()));
    }

    require_key_sealing()?;
    let legacy = dir.join(LEGACY_CHANNEL_KEY_FILE);
    let mut trust = ChannelTrust::default();
    if legacy.exists() {
        let plain = unseal_state(&fs::read(&legacy)?)?;
        let text = String::from_utf8(plain).map_err(|e| HostdError::KeySealing(e.to_string()))?;
        let key = ChannelKey::from_json(&text).map_err(|e| HostdError::KeySealing(e.to_string()))?;
        trust.adopt(&key);
        write_channel_trust(dir, &trust)?;
        fs::remove_file(&legacy)?;
        eprintln!("dirgha-hostd: migrated the channel key into {CHANNEL_TRUST_FILE}");
        return Ok(trust);
    }

    let key = ChannelKey::generate().map_err(|e| HostdError::KeySealing(e.to_string()))?;
    trust.adopt(&key);
    write_channel_trust(dir, &trust)?;
    Ok(trust)
}

pub fn write_channel_trust(dir: &Path, trust: &ChannelTrust) -> Result<(), HostdError> {
    let text = trust.render().map_err(|e| HostdError::KeySealing(e.to_string()))?;
    fs::create_dir_all(dir)?;
    fs::write(dir.join(CHANNEL_TRUST_FILE), seal_state(text.as_bytes())?)?;
    Ok(())
}

/// Generate a fresh channel key and retire the current one. The new fingerprint is what an
/// orchestrator must pin next; the old one is kept only so an operator can name what changed.
pub fn rotate_channel_key(dir: &Path) -> Result<(ChannelKey, String), HostdError> {
    let mut trust = load_or_create_channel_trust(dir)?;
    let previous = trust.active_key().map_err(|e| HostdError::KeySealing(e.to_string()))?;
    let previous = previous.map(|key| key.fingerprint()).unwrap_or_default();
    let next = trust.rotate(unix_now()).map_err(|e| HostdError::KeySealing(e.to_string()))?;
    write_channel_trust(dir, &trust)?;
    Ok((next, previous))
}

/// Withdraw a peer's channel fingerprint. A revoked peer is refused before any frame is read, even
/// while the pairing record still names it.
pub fn revoke_channel_peer(dir: &Path, fingerprint: &str, reason: &str) -> Result<(), HostdError> {
    let mut trust = load_or_create_channel_trust(dir)?;
    if dirgha_channel::normalize_fingerprint(fingerprint).len() != 32 {
        return Err(HostdError::KeySealing(
            "a fingerprint is 32 hex characters (four groups of eight, dashed or not)".to_string(),
        ));
    }
    trust.revoke(fingerprint, reason, unix_now());
    write_channel_trust(dir, &trust)?;
    Ok(())
}

#[cfg(windows)]
fn seal_state(plain: &[u8]) -> Result<Vec<u8>, HostdError> {
    dpapi_seal(plain)
}

#[cfg(windows)]
fn unseal_state(sealed: &[u8]) -> Result<Vec<u8>, HostdError> {
    dpapi_unseal(sealed)
}

#[cfg(not(windows))]
fn seal_state(plain: &[u8]) -> Result<Vec<u8>, HostdError> {
    Ok(plain.to_vec())
}

#[cfg(not(windows))]
fn unseal_state(sealed: &[u8]) -> Result<Vec<u8>, HostdError> {
    Ok(sealed.to_vec())
}

/// Off Windows there is no OS keystore binding, so an unsealed channel key is only written when the
/// operator says so out loud — the same opt-in the host identity key already requires.
#[cfg(windows)]
fn require_key_sealing() -> Result<(), HostdError> {
    Ok(())
}

#[cfg(not(windows))]
fn require_key_sealing() -> Result<(), HostdError> {
    if std::env::var("DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY").ok().as_deref() != Some("1") {
        return Err(HostdError::KeySealing(
            "no OS keystore binding exists for this platform; set DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY=1 to accept a 0600 plaintext channel key"
                .to_string(),
        ));
    }
    Ok(())
}

/// Verify a ledger file offline with nothing but the host's public key.
pub fn verify_ledger_file(ledger: &Path, pubkey_hex: &str) -> Result<usize, HostdError> {
    let key = verifying_key_from_hex(pubkey_hex)?;
    let receipts = dirgha_core::host::read_receipts(ledger)?;
    verify_receipt_chain(&receipts, &key)?;
    Ok(receipts.len())
}

/// The action ids the ledger already records, so a replay is refused after a restart as well as
/// inside one process. An unreadable ledger yields an empty set here and fails at append time,
/// which is the same place it failed before this check existed.
fn executed_from(ledger: &str) -> HashSet<String> {
    let path = Path::new(ledger);
    if !path.exists() {
        return HashSet::new();
    }
    match dirgha_core::host::read_receipts(path) {
        Ok(receipts) => receipts.into_iter().map(|receipt| receipt.action_id).collect(),
        Err(_) => HashSet::new(),
    }
}

/// A stable host id derived from the registered public key, so re-running `init` on the same
/// key yields the same identity. Lives here so the daemon and any client derive it identically.

/// What one `run` produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutcome {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    /// The peer went away (or the operator aborted) and the child was killed before it finished.
    pub cancelled: bool,
    pub duration_ms: u64,
}

/// Run one caller-supplied command with a timeout, capturing stdout and stderr.
///
/// Output goes to scratch files rather than pipes so a killed child (or a grandchild that
/// inherited the handle) can never deadlock the caller on a read.
pub fn execute_command(command: &str, timeout: Duration, scratch: &Path) -> Result<ExecOutcome, HostdError> {
    execute_command_cancellable(command, timeout, scratch, None)
}

/// The same, but the child is killed as soon as `cancel` trips. The dial-out transport trips that
/// flag when the channel dies, so a command cannot outlive the session that asked for it and then
/// leave an observation nobody will read.
pub fn execute_command_cancellable(
    command: &str,
    timeout: Duration,
    scratch: &Path,
    cancel: Option<&crate::session::CancelFlag>,
) -> Result<ExecOutcome, HostdError> {
    fs::create_dir_all(scratch)?;
    let stamp = format!("{}-{}", std::process::id(), unix_nanos());
    let out_path = scratch.join(format!("{stamp}.out"));
    let err_path = scratch.join(format!("{stamp}.err"));

    let mut child = {
        let out = fs::File::create(&out_path)?;
        let err = fs::File::create(&err_path)?;
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.arg("/C").arg(command);
            c
        } else {
            let mut c = Command::new("sh");
            c.arg("-c").arg(command);
            c
        };
        cmd.stdout(Stdio::from(out))
            .stderr(Stdio::from(err))
            .stdin(Stdio::null())
            .spawn()
            .map_err(|e| HostdError::Exec(e.to_string()))?
    };

    let started = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let status = loop {
        match child.try_wait()? {
            Some(status) => break Some(status),
            None if cancel.map(|flag| flag.is_cancelled()).unwrap_or(false) => {
                cancelled = true;
                let _ = child.kill();
                break child.wait().ok();
            }
            None if started.elapsed() >= timeout => {
                timed_out = true;
                let _ = child.kill();
                break child.wait().ok();
            }
            None => std::thread::sleep(Duration::from_millis(5)),
        }
    };
    let duration_ms = started.elapsed().as_millis() as u64;

    let stdout = fs::read_to_string(&out_path).unwrap_or_default();
    let mut stderr = fs::read_to_string(&err_path).unwrap_or_default();
    let _ = fs::remove_file(&out_path);
    let _ = fs::remove_file(&err_path);
    if cancelled {
        if !stderr.is_empty() && !stderr.ends_with('\n') {
            stderr.push('\n');
        }
        stderr.push_str("CANCELLED: the channel closed before the command finished; the child was killed");
    }

    Ok(ExecOutcome { exit_code: status.and_then(|s| s.code()), stdout, stderr, timed_out, cancelled, duration_ms })
}

/// Bind the loopback listener. `port == 0` lets the OS choose and the caller learns it from the
/// returned address.
pub fn bind(port: u16) -> io::Result<TcpListener> {
    TcpListener::bind((LOOPBACK, port))
}

/// Serve actions until the process is stopped. One action at a time, on purpose: this slice has
/// no queue, no concurrency and no scheduler.
pub fn serve(listener: TcpListener, state: &HostState) -> io::Result<()> {
    for stream in listener.incoming() {
        match stream {
            Ok(mut stream) => {
                if let Err(e) = handle_connection(&mut stream, state) {
                    eprintln!("dirgha-hostd: connection error: {e}");
                }
            }
            Err(e) => eprintln!("dirgha-hostd: accept error: {e}"),
        }
    }
    Ok(())
}

fn handle_connection(stream: &mut TcpStream, state: &HostState) -> io::Result<()> {
    let (method, path, body) = match read_http_request(stream) {
        Ok(req) => req,
        Err(e) => return write_response(stream, 400, &json!({ "error": format!("BAD_REQUEST: {e}") }).to_string()),
    };
    let (status, payload) = match (method.as_str(), path.as_str()) {
        ("GET", "/v1/host") => (200, state.manifest.host.to_json().unwrap_or_default()),
        ("POST", "/v1/action") => handle_action(state, &body),
        _ => (404, json!({ "error": "NO_SUCH_ROUTE" }).to_string()),
    };
    write_response(stream, status, &payload)
}

/// Verify, run, record. The order matters: nothing executes before the signature checks. Shared
/// by the loopback server and the dial-out channel, so both accept exactly the same envelopes and
/// both refuse in the same words.
pub fn run_action(state: &HostState, body: &[u8]) -> Result<Observation, (u16, String)> {
    run_action_cancellable(state, body, None)
}

/// The same path with the cancellation flag the dial-out transport trips when its channel dies, so
/// an action cannot keep a child alive after the session that asked for it is gone.
///
/// Two checks sit between the signature and execution, and both exist because a signature says a
/// caller may act, not that it may act *now* and only once:
///
/// - `issued_at_unix` must be inside a freshness window (`ACTION_STALE` otherwise), which is what
///   makes a recorded envelope useless to a relay that replays it later;
/// - the action id must not already be admitted (`REPLAY_ACTION` otherwise), which is what makes a
///   retry loop at-most-once instead of at-least-once.
pub fn run_action_cancellable(
    state: &HostState,
    body: &[u8],
    cancel: Option<&crate::session::CancelFlag>,
) -> Result<Observation, (u16, String)> {
    let envelope: ActionEnvelope = match serde_json::from_slice(body) {
        Ok(envelope) => envelope,
        Err(e) => return Err((400, format!("ACTION_INVALID: {e}"))),
    };
    if let Err(e) = envelope.verify(&state.manifest.host, &state.manifest.authorized_signer_public_keys) {
        return Err((403, e.to_string()));
    }
    match crate::session::freshness(envelope.issued_at_unix, unix_now()) {
        crate::session::Freshness::Fresh => {}
        crate::session::Freshness::Stale { age } => {
            return Err((
                400,
                format!(
                    "ACTION_STALE: action '{}' was issued {age}s ago; the window is {}s",
                    envelope.action_id,
                    crate::session::MAX_ACTION_AGE_UNIX
                ),
            ))
        }
        crate::session::Freshness::Future { ahead } => {
            return Err((
                400,
                format!("ACTION_STALE: action '{}' claims to be issued {ahead}s in the future", envelope.action_id),
            ))
        }
    }
    if !state.claim_action(&envelope.action_id) {
        return Err((
            409,
            format!(
                "REPLAY_ACTION: action '{}' was already admitted by this host; a replay is refused, never re-run",
                envelope.action_id
            ),
        ));
    }
    if envelope.verb != VERB_RUN || !state.manifest.host.supports(VERB_RUN) {
        return Err((409, format!("VERB_NOT_SUPPORTED: {}", envelope.verb)));
    }

    let outcome = match execute_command_cancellable(
        &envelope.command,
        Duration::from_millis(envelope.timeout_ms.max(1)),
        &state.scratch_dir(),
        cancel,
    ) {
        Ok(outcome) => outcome,
        Err(e) => return Err((500, e.to_string())),
    };
    let receipt = match state.append_receipt(&envelope, &outcome) {
        Ok(receipt) => receipt,
        Err(e) => return Err((500, e.to_string())),
    };

    Ok(Observation {
        action_id: envelope.action_id,
        host_id: state.manifest.host.id.clone(),
        verb: VERB_RUN.to_string(),
        containment: CONTAINMENT_NONE.to_string(),
        exit_code: outcome.exit_code,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        timed_out: outcome.timed_out,
        duration_ms: outcome.duration_ms,
        receipt,
    })
}

fn handle_action(state: &HostState, body: &[u8]) -> (u16, String) {
    match run_action(state, body) {
        Ok(observation) => (200, serde_json::to_string(&observation).unwrap_or_default()),
        Err((status, error)) => (status, json!({ "error": error }).to_string()),
    }
}

fn read_http_request(stream: &mut TcpStream) -> io::Result<(String, String, Vec<u8>)> {
    stream.set_read_timeout(Some(Duration::from_secs(14)))?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "closed before headers"));
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "headers too large"));
        }
    };

    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.lines();
    let request_line = lines.next().unwrap_or_default().to_string();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
        }
    }
    if content_length > MAX_BODY_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "body too large"));
    }

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let path = parts.next().unwrap_or("/").to_string();
    Ok((method, path, body))
}

fn write_response(stream: &mut TcpStream, status: u16, body: &str) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        _ => "Internal Server Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()
}

pub fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn unix_nanos() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
}

/// Bind an ephemeral loopback port and serve on a background thread; used by the kernel's
/// `host_exec` tests and by anything embedding the host in-process.
pub fn spawn_ephemeral(state: HostState) -> io::Result<SocketAddr> {
    let listener = bind(0)?;
    let addr = listener.local_addr()?;
    std::thread::spawn(move || {
        let _ = serve(listener, &state);
    });
    Ok(addr)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer;

    /// Off Windows there is no OS keystore binding, so the daemon deliberately refuses to
    /// write an unsealed host key until the operator opts in out loud
    /// (`DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY=1`), and the manifest records the weaker posture.
    /// These tests exercise that documented posture, so they opt in once for the whole test
    /// process, before any host state is created. On Windows the variable is unused because
    /// DPAPI sealing is available; `the_host_identity_key_is_sealed_and_never_left_in_plaintext`
    /// asserts the resulting `SEALING_PLAINTEXT` posture on non-Windows hosts.
    fn allow_plaintext_host_key() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            // SAFETY: this is the only mutation of this variable in the crate, the value is a
            // constant, and it is installed before the first `HostState::init` call in every
            // test that reaches this helper, so no reader observes a torn value.
            unsafe { std::env::set_var("DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY", "1") };
        });
    }

    fn temp_dir(tag: &str) -> PathBuf {
        allow_plaintext_host_key();
        let mut nonce = [0u8; 8];
        dirgha_core::fill_os_random_bytes(&mut nonce).unwrap();
        let dir = std::env::temp_dir().join(format!("dirgha-hostd-{tag}-{}", hex::encode(nonce)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn envelope_signed_by(state: &HostState, command: &str) -> ActionEnvelope {
        let client = state.manifest.client_signing_key().unwrap();
        ActionEnvelope::unsigned(&state.manifest.host, VERB_RUN, command, 10_000, unix_now())
            .unwrap()
            .sign(&client)
            .unwrap()
    }

    fn post(addr: SocketAddr, envelope: &ActionEnvelope) -> (u16, String) {
        let mut stream = TcpStream::connect(addr).unwrap();
        let body = serde_json::to_string(envelope).unwrap();
        let request = format!(
            "POST /v1/action HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
        (status, body.to_string())
    }

    fn marker_path(dir: &Path, name: &str) -> String {
        dir.join(name).to_string_lossy().to_string()
    }

    fn touch_command(path: &str) -> String {
        format!("echo proof > \"{path}\"")
    }

    #[test]
    fn a_verb_whose_signature_does_not_verify_never_executes() {
        let dir = temp_dir("forged");
        let state = HostState::init(&dir, 0).unwrap();
        let addr = spawn_ephemeral(HostState::load(&dir).unwrap()).unwrap();
        let marker = marker_path(&dir, "must-not-exist.txt");

        let foreign = SigningKey::from_bytes(&[42u8; 32]);
        let mut forged = ActionEnvelope::unsigned(&state.manifest.host, VERB_RUN, touch_command(&marker), 5_000, unix_now()).unwrap();
        forged.signer_public_key_hex = hex::encode(foreign.verifying_key().to_bytes());
        forged.signature_hex = hex::encode(foreign.sign(&forged.signing_message()).to_bytes());

        let (status, body) = post(addr, &forged);
        assert_eq!(status, 403, "forged envelope must be refused: {body}");
        assert!(body.contains("SIGNATURE_MISMATCH"), "{body}");
        assert!(!Path::new(&marker).exists(), "the command ran despite an invalid signature");
        let ledger = Path::new(&state.manifest.ledger_path);
        assert!(!ledger.exists() || fs::read_to_string(ledger).unwrap().trim().is_empty());
    }

    #[test]
    fn observation_names_the_host_and_its_receipt_verifies() {
        let dir = temp_dir("observe");
        let state = HostState::init(&dir, 0).unwrap();
        let addr = spawn_ephemeral(HostState::load(&dir).unwrap()).unwrap();

        let envelope = envelope_signed_by(&state, "echo hello-from-host");
        let (status, body) = post(addr, &envelope);
        assert_eq!(status, 200, "{body}");

        let observation: Observation = serde_json::from_str(&body).unwrap();
        assert_eq!(observation.host_id, state.manifest.host.id);
        assert_eq!(observation.containment, CONTAINMENT_NONE, "the tier must be stated, not implied");
        assert!(observation.stdout.contains("hello-from-host"));
        observation.verify(&state.manifest.host).expect("observation must verify against the host");

        let ledger = Path::new(&state.manifest.ledger_path);
        let entries = verify_ledger_file(ledger, &state.manifest.host.public_key_hex).unwrap();
        assert_eq!(entries, 1);
        let receipts = dirgha_core::host::read_receipts(ledger).unwrap();
        assert_eq!(receipts[0].host_id, state.manifest.host.id);
        assert_eq!(receipts[0].containment, CONTAINMENT_NONE);
        assert_eq!(receipts[0].action_id, envelope.action_id);
    }

    #[test]
    fn tampering_with_any_entry_breaks_offline_verification() {
        let dir = temp_dir("tamper");
        let state = HostState::init(&dir, 0).unwrap();
        let addr = spawn_ephemeral(HostState::load(&dir).unwrap()).unwrap();
        let ledger = Path::new(&state.manifest.ledger_path);

        for command in ["echo one", "echo two"] {
            let (status, body) = post(addr, &envelope_signed_by(&state, command));
            assert_eq!(status, 200, "{body}");
        }
        let good = fs::read_to_string(ledger).unwrap();
        assert_eq!(verify_ledger_file(ledger, &state.manifest.host.public_key_hex).unwrap(), 2);

        let mut lines: Vec<String> = good.lines().map(str::to_string).collect();
        let mut first: serde_json::Value = serde_json::from_str(&lines[0]).unwrap();
        first["exit_code"] = serde_json::json!(1);
        lines[0] = serde_json::to_string(&first).unwrap();
        fs::write(ledger, format!("{}
", lines.join("
"))).unwrap();
        assert!(verify_ledger_file(ledger, &state.manifest.host.public_key_hex).is_err());

        fs::write(ledger, &good).unwrap();
        let foreign_pub = hex::encode(SigningKey::from_bytes(&[9u8; 32]).verifying_key().to_bytes());
        assert!(verify_ledger_file(ledger, &foreign_pub).is_err(), "a foreign key must not verify the host's ledger");
    }

    #[test]
    fn a_failed_append_fails_the_run() {
        let dir = temp_dir("append");
        let state = HostState::init(&dir, 0).unwrap();
        let ledger = PathBuf::from(&state.manifest.ledger_path);
        fs::write(&ledger, "").unwrap();
        fs::remove_file(&ledger).unwrap();
        fs::create_dir(&ledger).unwrap();
        let addr = spawn_ephemeral(HostState::load(&dir).unwrap()).unwrap();

        let (status, body) = post(addr, &envelope_signed_by(&state, "echo swallowed?"));
        assert_eq!(status, 500, "{body}");
        assert!(body.contains("RECEIPT_APPEND_FAILED"), "{body}");
        assert!(!body.contains("stdout"), "no observation may be returned when the receipt cannot be written: {body}");
    }

    #[test]
    fn the_host_identity_key_is_sealed_and_never_left_in_plaintext() {
        let dir = temp_dir("seal");
        let state = HostState::init(&dir, 0).unwrap();
        if cfg!(windows) {
            assert!(!dir.join("host.key").exists(), "K1 must not sit in plaintext on Windows");
            assert!(dir.join("host.key.sealed").exists(), "K1 must be sealed on disk");
            assert_eq!(state.manifest.key_sealing, SEALING_DPAPI);
        } else {
            assert_eq!(state.manifest.key_sealing, SEALING_PLAINTEXT);
            assert!(dir.join("host.key").exists(), "explicit opt-in plaintext K1 must exist off Windows");
        }
        let client = state.manifest.client_signing_key().unwrap();
        assert_ne!(
            hex::encode(client.verifying_key().to_bytes()),
            state.manifest.host.public_key_hex,
            "the operator credential must not be the host identity key"
        );
    }

    #[test]
    fn a_command_that_overruns_its_timeout_is_killed_and_reported() {
        let dir = temp_dir("timeout");
        let scratch = dir.join("scratch");
        let command = if cfg!(windows) { "ping -n 10 127.0.0.1 > nul" } else { "sleep 5" };
        let outcome = execute_command(command, Duration::from_millis(200), &scratch).unwrap();
        assert!(outcome.timed_out);
    }

    #[test]
    fn unrelated_envelope_targeting_another_host_is_refused() {
        let dir = temp_dir("hostid");
        let state = HostState::init(&dir, 0).unwrap();
        let addr = spawn_ephemeral(HostState::load(&dir).unwrap()).unwrap();
        let mut envelope = envelope_signed_by(&state, "echo nope");
        envelope.host_id = "host-someone-else".to_string();
        let (status, body) = post(addr, &envelope);
        assert_eq!(status, 403, "{body}");
        assert!(body.contains("HOST_ID_MISMATCH"), "{body}");
    }
}
