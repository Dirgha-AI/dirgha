use crate::ChannelError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// Schema tag for the pairing file.
pub const PAIRING_SCHEMA: &str = "dirgha.host.pairing/v1";

/// What a completed pairing remembers about the orchestrator.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairingRecord {
    pub fingerprint: String,
    pub label: String,
    pub paired_at_unix: u64,
}

/// The result of checking an observed fingerprint against what this host recorded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairingCheck {
    /// The peer is the one this host already paired with.
    Paired,
    /// Nothing is recorded yet, so trust-on-first-use may record this peer.
    FirstContact,
    /// A different peer is recorded. The caller prints both and closes; it never prompts.
    Mismatch { known: String },
}

/// One orchestrator per host in this slice. A second pairing overwrites the first, and a peer
/// whose fingerprint is not the recorded one is refused rather than silently replaced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairingFile {
    pub schema: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orchestrator: Option<PairingRecord>,
}

impl Default for PairingFile {
    fn default() -> Self {
        Self { schema: PAIRING_SCHEMA.to_string(), orchestrator: None }
    }
}

impl PairingFile {
    pub fn path_in(state_dir: &Path) -> PathBuf {
        state_dir.join("paired.json")
    }

    pub fn load(path: &Path) -> Result<Self, ChannelError> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let raw = fs::read_to_string(path)?;
        let mut file: Self = serde_json::from_str(&raw).map_err(|e| ChannelError::Config(e.to_string()))?;
        if let Some(record) = &file.orchestrator {
            file.orchestrator = Some(PairingRecord {
                fingerprint: normalize_fingerprint(&record.fingerprint),
                ..record.clone()
            });
        }
        Ok(file)
    }

    pub fn check(&self, observed: &str) -> PairingCheck {
        match &self.orchestrator {
            None => PairingCheck::FirstContact,
            Some(record) if record.fingerprint == normalize_fingerprint(observed) => PairingCheck::Paired,
            Some(record) => PairingCheck::Mismatch { known: record.fingerprint.clone() },
        }
    }

    pub fn record(&mut self, fingerprint: &str, label: &str, paired_at_unix: u64) -> Result<(), ChannelError> {
        self.orchestrator = Some(PairingRecord {
            fingerprint: normalize_fingerprint(fingerprint),
            label: label.to_string(),
            paired_at_unix,
        });
        Ok(())
    }

    pub fn save(&self, path: &Path) -> Result<(), ChannelError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut raw = serde_json::to_string_pretty(self).map_err(|e| ChannelError::Config(e.to_string()))?;
        raw.push('\n');
        fs::write(path, raw)?;
        Ok(())
    }
}

/// Render a stored (undashed) fingerprint the way a human reads it: four groups of eight.
pub fn display_fingerprint(fingerprint: &str) -> String {
    let normalized = normalize_fingerprint(fingerprint);
    if normalized.len() != 32 {
        return fingerprint.to_string();
    }
    format!(
        "{}-{}-{}-{}",
        &normalized[0..8],
        &normalized[8..16],
        &normalized[16..24],
        &normalized[24..32]
    )
}

/// Accept a fingerprint with or without the display dashes, lowercased.
pub fn normalize_fingerprint(fingerprint: &str) -> String {
    fingerprint.chars().filter(|c| *c != '-').flat_map(char::to_lowercase).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_contact_then_pairing_then_mismatch() {
        let mut file = PairingFile::default();
        assert_eq!(file.check("aaaa-bbbb-cccc-dddd"), PairingCheck::FirstContact);

        file.record("AAAA-bbbb-cccc-dddd", "orchestrator", 1_700_000_000).unwrap();
        assert_eq!(file.check("aaaa-bbbb-cccc-dddd"), PairingCheck::Paired);
        assert_eq!(
            file.check("eeee-bbbb-cccc-dddd"),
            PairingCheck::Mismatch { known: "aaaabbbbccccdddd".to_string() }
        );
    }

    #[test]
    fn a_pairing_file_round_trips_and_an_absent_file_is_first_contact() {
        let dir = std::env::temp_dir().join(format!("dirgha-pairing-{}", std::process::id()));
        let path = PairingFile::path_in(&dir);
        let _ = fs::remove_file(&path);

        assert_eq!(PairingFile::load(&path).unwrap().check("abcd-1234-abcd-1234"), PairingCheck::FirstContact);

        let mut file = PairingFile::default();
        file.record("abcd1234abcd1234", "orchestrator", 7).unwrap();
        file.save(&path).unwrap();

        let loaded = PairingFile::load(&path).unwrap();
        assert_eq!(loaded.check("abcd-1234-abcd-1234"), PairingCheck::Paired);
        assert_eq!(loaded.orchestrator.unwrap().paired_at_unix, 7);
        assert_eq!(
            display_fingerprint("abcd1234abcd1234abcd1234abcd1234"),
            "abcd1234-abcd1234-abcd1234-abcd1234"
        );
        let _ = fs::remove_file(&path);
    }
}
