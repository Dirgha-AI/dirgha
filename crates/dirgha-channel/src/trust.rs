//! What a side remembers about the other side's channel key: a pin, a revocation, and the history
//! of its *own* channel keys after a rotation.
//!
//! Two files, because they answer two different questions:
//!
//! - [`HostPins`] answers "is this the host I paired with, and has that pairing been withdrawn?"
//!   It is the orchestrator's side of host-key pinning, and it is the value a human compares.
//! - [`ChannelTrust`] answers, for a host, "has this peer been revoked?" and "which of my own
//!   channel keys is the active one?". The host's pairing record (`paired.json`) stays the source
//!   of truth for *which* orchestrator it paired with; this file adds revocation and rotation on
//!   top, so a withdrawn peer is refused even while its pin is still on disk.
//!
//! Neither file is a certificate store: there is no name, no expiry and no chain. A fingerprint is
//! the whole identity, because it is the thing the handshake authenticated.

use crate::{display_fingerprint, normalize_fingerprint, ChannelError, ChannelKey};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};

/// Schema tag for the orchestrator's pin file.
pub const PIN_SCHEMA: &str = "dirgha.host.pins/v1";
/// Schema tag for a host's own trust file.
pub const TRUST_SCHEMA: &str = "dirgha.host.trust/v1";
/// How many withdrawn peers a file remembers.
pub const MAX_REVOCATIONS: usize = 256;
/// How many retired channel keys a rotation keeps. Enough for a rollback, not a key escrow.
pub const MAX_RETIRED_KEYS: usize = 8;

/// One peer whose key was withdrawn. The reason is for the operator's log, never for the decision:
/// a revoked fingerprint is refused whatever it says.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Revocation {
    pub fingerprint: String,
    pub reason: String,
    pub revoked_at_unix: u64,
}

/// One channel key this host used to present.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RetiredKey {
    pub fingerprint: String,
    /// `ChannelKey::to_json()` — the same hex halves the active key is stored as.
    pub key_json: String,
    pub retired_at_unix: u64,
}

fn push_revocation(revoked: &mut Vec<Revocation>, revocation: Revocation) {
    revoked.push(revocation);
    while revoked.len() > MAX_REVOCATIONS {
        revoked.remove(0);
    }
}

/// The answer to "may I talk to this fingerprint?".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinCheck {
    /// Pinned, and the pin stands.
    Pinned,
    /// Nothing is pinned under this fingerprint.
    Unknown,
    /// Pinned once, then explicitly withdrawn.
    Revoked { reason: String, at_unix: u64 },
}

/// The orchestrator's record of the hosts it pinned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostPin {
    pub fingerprint: String,
    #[serde(default)]
    pub label: String,
    pub pinned_at_unix: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_unix: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoke_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostPins {
    pub schema: String,
    #[serde(default)]
    pub pins: Vec<HostPin>,
}

impl Default for HostPins {
    fn default() -> Self {
        Self { schema: PIN_SCHEMA.to_string(), pins: Vec::new() }
    }
}

impl HostPins {
    pub fn path_in(state_dir: &Path) -> PathBuf {
        state_dir.join("host-pins.json")
    }

    pub fn load(path: &Path) -> Result<Self, ChannelError> {
        if !path.exists() {
            return Ok(Self::default());
        }
        Self::parse(&fs::read_to_string(path)?)
    }

    /// Parse a pin file from its text. Kept separate from [`HostPins::load`] so a caller that
    /// stores the file inside a sealed blob can hand the decrypted text straight in.
    pub fn parse(raw: &str) -> Result<Self, ChannelError> {
        let mut file: Self = serde_json::from_str(raw).map_err(|e| ChannelError::Config(e.to_string()))?;
        if file.schema != PIN_SCHEMA {
            return Err(ChannelError::Config(format!(
                "pin file schema is '{}', expected '{PIN_SCHEMA}'",
                file.schema
            )));
        }
        for pin in &mut file.pins {
            pin.fingerprint = normalize_fingerprint(&pin.fingerprint);
        }
        Ok(file)
    }

    pub fn render(&self) -> Result<String, ChannelError> {
        let mut raw = serde_json::to_string_pretty(self).map_err(|e| ChannelError::Config(e.to_string()))?;
        raw.push('\n');
        Ok(raw)
    }

    pub fn save(&self, path: &Path) -> Result<(), ChannelError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, self.render()?)?;
        Ok(())
    }

    /// Pin a host. Pinning a revoked fingerprint clears the withdrawal: pinning is an explicit act
    /// by an operator who has compared the value, and leaving a silent revocation behind it would
    /// make the pin a lie.
    pub fn pin(&mut self, fingerprint: &str, label: &str, now_unix: u64) {
        let fingerprint = normalize_fingerprint(fingerprint);
        match self.pins.iter_mut().find(|pin| pin.fingerprint == fingerprint) {
            Some(existing) => {
                existing.label = label.to_string();
                existing.revoked_at_unix = None;
                existing.revoke_reason = None;
            }
            None => self.pins.push(HostPin {
                fingerprint,
                label: label.to_string(),
                pinned_at_unix: now_unix,
                revoked_at_unix: None,
                revoke_reason: None,
            }),
        }
    }

    /// Withdraw one pin. Returns false when nothing was pinned under that fingerprint.
    pub fn revoke(&mut self, fingerprint: &str, reason: &str, now_unix: u64) -> bool {
        let fingerprint = normalize_fingerprint(fingerprint);
        match self.pins.iter_mut().find(|pin| pin.fingerprint == fingerprint) {
            Some(pin) => {
                pin.revoked_at_unix = Some(now_unix);
                pin.revoke_reason = Some(reason.to_string());
                true
            }
            None => false,
        }
    }

    /// Point a pin at a new fingerprint. The old one is withdrawn, so a rotation cannot silently
    /// leave two accepted keys. Returns false when the old fingerprint was never pinned.
    pub fn rotate(&mut self, from: &str, to: &str, label: &str, now_unix: u64) -> bool {
        let from = normalize_fingerprint(from);
        if !self.pins.iter().any(|pin| pin.fingerprint == from) {
            return false;
        }
        self.revoke(&from, "rotated", now_unix);
        self.pin(to, label, now_unix);
        true
    }

    pub fn check(&self, observed: &str) -> PinCheck {
        let observed = normalize_fingerprint(observed);
        match self.pins.iter().find(|pin| pin.fingerprint == observed) {
            None => PinCheck::Unknown,
            Some(pin) => match pin.revoked_at_unix {
                Some(at_unix) => PinCheck::Revoked {
                    reason: pin.revoke_reason.clone().unwrap_or_default(),
                    at_unix,
                },
                None => PinCheck::Pinned,
            },
        }
    }

    /// Fail closed for the orchestrator: an unknown host is refused unless the caller asked for
    /// trust-on-first-use, and a revoked host is refused even then.
    pub fn verify_peer(&self, observed: &str, allow_first_contact: bool) -> Result<PinCheck, ChannelError> {
        match self.check(observed) {
            PinCheck::Pinned => Ok(PinCheck::Pinned),
            PinCheck::Unknown if allow_first_contact => Ok(PinCheck::Unknown),
            PinCheck::Unknown => Err(ChannelError::Unpaired { observed: display_fingerprint(observed) }),
            PinCheck::Revoked { reason, at_unix } => Err(ChannelError::Revoked {
                fingerprint: display_fingerprint(observed),
                reason,
                at_unix,
            }),
        }
    }
}

/// A host's own trust state: withdrawn peers and the history of its channel keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelTrust {
    pub schema: String,
    #[serde(default)]
    pub revoked: Vec<Revocation>,
    #[serde(default)]
    pub retired_keys: Vec<RetiredKey>,
    /// The active channel key, as `ChannelKey::to_json()`. `None` only before the first key exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_key: Option<String>,
}

impl Default for ChannelTrust {
    fn default() -> Self {
        Self { schema: TRUST_SCHEMA.to_string(), revoked: Vec::new(), retired_keys: Vec::new(), channel_key: None }
    }
}

impl ChannelTrust {
    pub fn path_in(state_dir: &Path) -> PathBuf {
        state_dir.join("channel-trust.json")
    }

    pub fn load(path: &Path) -> Result<Self, ChannelError> {
        if !path.exists() {
            return Ok(Self::default());
        }
        Self::parse(&fs::read_to_string(path)?)
    }

    /// Parse a trust file from its text, for callers that seal the file inside a blob.
    pub fn parse(raw: &str) -> Result<Self, ChannelError> {
        let mut file: Self = serde_json::from_str(raw).map_err(|e| ChannelError::Config(e.to_string()))?;
        if file.schema != TRUST_SCHEMA {
            return Err(ChannelError::Config(format!(
                "trust file schema is '{}', expected '{TRUST_SCHEMA}'",
                file.schema
            )));
        }
        if let Some(raw) = &file.channel_key {
            // Fail closed at load: a classical-only key string is refused here, not later.
            ChannelKey::from_json(raw)?;
        }
        for revocation in &mut file.revoked {
            revocation.fingerprint = normalize_fingerprint(&revocation.fingerprint);
        }
        Ok(file)
    }

    pub fn render(&self) -> Result<String, ChannelError> {
        let mut raw = serde_json::to_string_pretty(self).map_err(|e| ChannelError::Config(e.to_string()))?;
        raw.push('\n');
        Ok(raw)
    }

    pub fn save(&self, path: &Path) -> Result<(), ChannelError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, self.render()?)?;
        Ok(())
    }

    pub fn revoke(&mut self, fingerprint: &str, reason: &str, now_unix: u64) {
        let fingerprint = normalize_fingerprint(fingerprint);
        let revocation = Revocation { fingerprint, reason: reason.to_string(), revoked_at_unix: now_unix };
        // A repeat revocation replaces the earlier one rather than stacking.
        self.revoked.retain(|existing| existing.fingerprint != revocation.fingerprint);
        push_revocation(&mut self.revoked, revocation);
    }

    pub fn revocation(&self, fingerprint: &str) -> Option<&Revocation> {
        let fingerprint = normalize_fingerprint(fingerprint);
        self.revoked.iter().rev().find(|revocation| revocation.fingerprint == fingerprint)
    }

    pub fn is_revoked(&self, fingerprint: &str) -> bool {
        self.revocation(fingerprint).is_some()
    }

    /// The refusal the host raises for a withdrawn peer, or `Ok(())`.
    pub fn check_peer(&self, observed: &str) -> Result<(), ChannelError> {
        match self.revocation(observed) {
            None => Ok(()),
            Some(revocation) => Err(ChannelError::Revoked {
                fingerprint: display_fingerprint(observed),
                reason: revocation.reason.clone(),
                at_unix: revocation.revoked_at_unix,
            }),
        }
    }

    /// Adopt an existing key on first run, or after migrating a single-key state directory.
    pub fn adopt(&mut self, key: &ChannelKey) {
        self.channel_key = Some(key.to_json());
    }

    pub fn active_key(&self) -> Result<Option<ChannelKey>, ChannelError> {
        match &self.channel_key {
            None => Ok(None),
            Some(raw) => ChannelKey::from_json(raw).map(Some),
        }
    }

    /// Generate a new active key and retire the old one into a bounded history. The retired key is
    /// kept so an operator can identify a fingerprint that suddenly stopped being accepted; it is
    /// never presented again.
    pub fn rotate(&mut self, now_unix: u64) -> Result<ChannelKey, ChannelError> {
        let next = ChannelKey::generate()?;
        if let Some(previous) = self.channel_key.take() {
            if let Ok(old) = ChannelKey::from_json(&previous) {
                self.retired_keys.push(RetiredKey {
                    fingerprint: old.fingerprint(),
                    key_json: previous,
                    retired_at_unix: now_unix,
                });
            }
        }
        while self.retired_keys.len() > MAX_RETIRED_KEYS {
            self.retired_keys.remove(0);
        }
        self.adopt(&next);
        Ok(next)
    }

    /// Drop retired keys older than a grace period. Returns how many were dropped.
    pub fn prune_retired(&mut self, older_than_unix: u64) -> usize {
        let before = self.retired_keys.len();
        let keep: VecDeque<RetiredKey> =
            self.retired_keys.iter().filter(|key| key.retired_at_unix >= older_than_unix).cloned().collect();
        self.retired_keys = keep.into();
        before - self.retired_keys.len()
    }

    /// True when a fingerprint is the *active* key. A retired key is deliberately not active: a
    /// rotation that still accepted the old key would be a rename, not a rotation.
    pub fn is_active(&self, fingerprint: &str) -> bool {
        match self.active_key() {
            Ok(Some(key)) => normalize_fingerprint(&key.fingerprint()) == normalize_fingerprint(fingerprint),
            _ => false,
        }
    }

    pub fn is_retired(&self, fingerprint: &str) -> bool {
        let fingerprint = normalize_fingerprint(fingerprint);
        self.retired_keys.iter().any(|key| normalize_fingerprint(&key.fingerprint) == fingerprint)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        let mut nonce = [0u8; 8];
        dirgha_core::fill_os_random_bytes(&mut nonce).unwrap();
        std::env::temp_dir().join(format!("dirgha-trust-{name}-{}", hex::encode(nonce)))
    }

    #[test]
    fn pinning_then_rotating_then_revoking_is_a_one_way_door() {
        let mut pins = HostPins::default();
        assert_eq!(pins.check("aaaa-bbbb-cccc-dddd"), PinCheck::Unknown);
        assert!(pins.verify_peer("aaaa-bbbb-cccc-dddd", false).is_err());
        assert!(pins.verify_peer("aaaa-bbbb-cccc-dddd", true).is_ok());

        pins.pin("AAAA-bbbb-cccc-dddd", "workshop-3", 10);
        assert_eq!(pins.check("aaaabbbbccccdddd"), PinCheck::Pinned);

        assert!(pins.rotate("aaaa-bbbb-cccc-dddd", "eeee-bbbb-cccc-dddd", "workshop-3", 20));
        assert!(!pins.rotate("ffff-bbbb-cccc-dddd", "eeee-bbbb-cccc-dddd", "x", 21));
        assert!(matches!(pins.check("aaaa-bbbb-cccc-dddd"), PinCheck::Revoked { .. }));
        assert_eq!(pins.check("eeee-bbbb-cccc-dddd"), PinCheck::Pinned);
        assert!(pins.verify_peer("aaaa-bbbb-cccc-dddd", true).is_err(), "rotation withdraws the old key even under TOFU");

        assert!(pins.revoke("eeee-bbbb-cccc-dddd", "host retired", 30));
        assert!(!pins.revoke("0000-bbbb-cccc-dddd", "nothing here", 31));
        assert!(matches!(pins.check("eeee-bbbb-cccc-dddd"), PinCheck::Revoked { .. }));
    }

    #[test]
    fn a_pin_file_round_trips_and_a_foreign_schema_is_refused() {
        let path = HostPins::path_in(&temp_path("pins"));
        let mut pins = HostPins::default();
        pins.pin("abcd1234abcd1234abcd1234abcd1234", "orch", 5);
        pins.save(&path).unwrap();
        let loaded = HostPins::load(&path).unwrap();
        assert_eq!(loaded.check("abcd1234abcd1234abcd1234abcd1234"), PinCheck::Pinned);
        assert_eq!(HostPins::load(&HostPins::path_in(&temp_path("absent"))).unwrap(), HostPins::default());

        let mut broken = loaded.clone();
        broken.schema = "someone.else/v9".to_string();
        let path = HostPins::path_in(&temp_path("broken"));
        broken.save(&path).unwrap();
        assert!(HostPins::load(&path).is_err());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn a_rotation_retires_the_old_key_and_the_old_key_never_stays_active() {
        let first = ChannelKey::generate().unwrap();
        let mut trust = ChannelTrust::default();
        trust.adopt(&first);
        assert!(trust.is_active(&first.fingerprint()));

        let second = trust.rotate(100).unwrap();
        assert_ne!(second.fingerprint(), first.fingerprint());
        assert!(trust.is_active(&second.fingerprint()));
        assert!(!trust.is_active(&first.fingerprint()));
        assert!(trust.is_retired(&first.fingerprint()));
        assert_eq!(trust.retired_keys.len(), 1);
        assert_eq!(trust.active_key().unwrap().unwrap().fingerprint(), second.fingerprint());

        for step in 0..(MAX_RETIRED_KEYS + 4) {
            trust.rotate(200 + step as u64).unwrap();
        }
        assert_eq!(trust.retired_keys.len(), MAX_RETIRED_KEYS);
        assert_eq!(trust.prune_retired(u64::MAX), MAX_RETIRED_KEYS);
        assert!(trust.retired_keys.is_empty());
    }

    #[test]
    fn revocation_is_idempotent_and_bounded() {
        let mut trust = ChannelTrust::default();
        trust.revoke("aaaa-bbbb-cccc-dddd", "compromised", 1);
        trust.revoke("AAAA-bbbb-cccc-dddd", "compromised again", 2);
        assert_eq!(trust.revoked.len(), 1);
        assert_eq!(trust.revocation("aaaabbbbccccdddd").unwrap().revoked_at_unix, 2);
        assert!(trust.check_peer("aaaa-bbbb-cccc-dddd").is_err());
        assert!(trust.check_peer("0000-bbbb-cccc-dddd").is_ok());

        for index in 0..(MAX_REVOCATIONS + 8) {
            trust.revoke(&format!("{index:032x}"), "loop", index as u64);
        }
        assert_eq!(trust.revoked.len(), MAX_REVOCATIONS);
    }

    #[test]
    fn the_trust_file_round_trips() {
        let path = ChannelTrust::path_in(&temp_path("trust"));
        let key = ChannelKey::generate().unwrap();
        let mut trust = ChannelTrust::default();
        trust.adopt(&key);
        trust.revoke("abcd1234abcd1234abcd1234abcd1234", "gone", 9);
        trust.save(&path).unwrap();

        let loaded = ChannelTrust::load(&path).unwrap();
        assert_eq!(loaded.active_key().unwrap().unwrap().fingerprint(), key.fingerprint());
        assert!(loaded.is_revoked("abcd1234abcd1234abcd1234abcd1234"));
        assert_eq!(ChannelTrust::load(&ChannelTrust::path_in(&temp_path("none"))).unwrap(), ChannelTrust::default());
        let _ = fs::remove_file(path);
    }
}
