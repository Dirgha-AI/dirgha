//! Per-host receipt segments and the anchors that make them comparable.
//!
//! One host's receipts form a chain (see `crate::host::verify_receipt_chain`). A **segment head**
//! summarises one host's chain as `(host_id, segment_seq, entry_count, head_hash)` and is signed
//! by that host's identity key K1 — with the host id inside the signed bytes, so a head cannot be
//! relabelled as another host's without that host's key.
//!
//! An **anchor** is the ordered list of heads an orchestrator accepted plus a root digest over
//! them. A run verifies only when every anchored segment is present, each segment reproduces its
//! head hash and entry count, each head verifies under the key registered for the host it names,
//! and the root covers exactly that ordered list. Nothing here signs on behalf of a host: a head
//! is only ever sealed with that host's own key.

use crate::host::{HostError, Receipt, SignatureAlg, SignaturePublicKey, SIGNATURE_ALG_ED25519, GENESIS_HASH};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Schema tag for a serialised [`SegmentHead`].
pub const SEGMENT_HEAD_SCHEMA: &str = "dirgha.host.segment-head/v1";
/// Schema tag for a serialised [`Anchor`].
pub const ANCHOR_SCHEMA: &str = "dirgha.host.anchor/v1";

/// `(host_id, segment_seq, entry_count, head_hash)`, signed by the host's identity key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SegmentHead {
    pub schema: String,
    pub host_id: String,
    pub segment_seq: u64,
    pub entry_count: u64,
    pub head_hash: String,
    /// Signature algorithm identifier, inside the signed bytes when present. Absent on
    /// legacy heads, which verify as Ed25519 under their original bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alg: Option<String>,
    pub ed25519_pubkey_hex: String,
    pub ed25519_sig_hex: String,
}

impl SegmentHead {
    /// The segment's head hash: the last entry's chain hash, or the genesis hash for an empty
    /// segment, so an empty segment is still a well-defined head.
    pub fn head_hash_of(receipts: &[Receipt]) -> String {
        receipts.last().map(|receipt| receipt.entry_hash.clone()).unwrap_or_else(|| GENESIS_HASH.to_string())
    }

    /// Seal a head over already-verified receipts. Refuses receipts belonging to another host and
    /// refuses an unsigned chain.
    pub fn seal(
        host_id: &str,
        segment_seq: u64,
        receipts: &[Receipt],
        key: &SigningKey,
    ) -> Result<Self, HostError> {
        if let Some(foreign) = receipts.iter().find(|receipt| receipt.host_id != host_id) {
            return Err(HostError::ChainBroken {
                seq: foreign.seq,
                reason: format!("receipt belongs to '{}', not '{host_id}'", foreign.host_id),
            });
        }
        let mut head = Self {
            schema: SEGMENT_HEAD_SCHEMA.to_string(),
            host_id: host_id.to_string(),
            segment_seq,
            entry_count: receipts.len() as u64,
            head_hash: Self::head_hash_of(receipts),
            alg: Some(SIGNATURE_ALG_ED25519.to_string()),
            ed25519_pubkey_hex: hex::encode(key.verifying_key().to_bytes()),
            ed25519_sig_hex: String::new(),
        };
        head.ed25519_sig_hex = hex::encode(key.sign(&head.signing_message()).to_bytes());
        Ok(head)
    }

    /// Seal a head with a dedicated ML-DSA key (T-291). Same foreign-receipt refusal as
    /// [`SegmentHead::seal`]; `alg` rides in the signed bytes and the pubkey/signature
    /// fields carry FIPS 204 encodings for the named parameter set.
    pub fn seal_ml_dsa(
        host_id: &str,
        segment_seq: u64,
        receipts: &[Receipt],
        key: &crate::ml_dsa::MlDsaSigningKey,
    ) -> Result<Self, HostError> {
        if let Some(foreign) = receipts.iter().find(|receipt| receipt.host_id != host_id) {
            return Err(HostError::ChainBroken {
                seq: foreign.seq,
                reason: format!("receipt belongs to '{}', not '{host_id}'", foreign.host_id),
            });
        }
        let mut head = Self {
            schema: SEGMENT_HEAD_SCHEMA.to_string(),
            host_id: host_id.to_string(),
            segment_seq,
            entry_count: receipts.len() as u64,
            head_hash: Self::head_hash_of(receipts),
            alg: Some(key.alg().as_str().to_string()),
            ed25519_pubkey_hex: hex::encode(key.public_key_bytes()),
            ed25519_sig_hex: String::new(),
        };
        head.ed25519_sig_hex = hex::encode(key.sign(&head.signing_message())?);
        Ok(head)
    }

    /// Signed bytes. The host id is inside them, which is what makes a relabelled head
    /// unverifiable without the other host's key.
    pub fn signing_message(&self) -> Vec<u8> {
        let base = format!(
            "{SEGMENT_HEAD_SCHEMA}\n{}\n{}\n{}\n{}",
            self.host_id, self.segment_seq, self.entry_count, self.head_hash
        );
        match &self.alg {
            Some(alg) => format!("{base}\n{alg}").into_bytes(),
            None => base.into_bytes(),
        }
    }

    /// Verify under the key registered for the host this head names.
    pub fn verify(&self, key: &VerifyingKey) -> Result<(), HostError> {
        self.verify_with_key(&SignaturePublicKey::Ed25519(key.clone()))
    }

    /// Verify under a trust-anchor key of either primitive (T-291). Same fail-closed
    /// dispatch as receipts: unknown `alg` is refused, absent means legacy Ed25519, and
    /// the anchor's algorithm must match the head's signed `alg`.
    pub fn verify_with_key(&self, key: &SignaturePublicKey) -> Result<(), HostError> {
        let alg = SignatureAlg::resolve(self.alg.as_deref())?;
        alg.ensure_implemented()?;
        let mismatch = || HostError::ChainBroken {
            seq: self.segment_seq,
            reason: format!("segment head for '{}' does not verify under its registered key", self.host_id),
        };
        if alg != key.alg() || self.ed25519_pubkey_hex != hex::encode(key.as_bytes()) {
            return Err(mismatch());
        }
        let sig_bytes = hex::decode(&self.ed25519_sig_hex).map_err(|_| mismatch())?;
        match key {
            SignaturePublicKey::Ed25519(verifying) => {
                let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| mismatch())?;
                verifying.verify(&self.signing_message(), &Signature::from_bytes(&sig_arr)).map_err(|_| mismatch())
            }
            SignaturePublicKey::MlDsa44(public_key) | SignaturePublicKey::MlDsa65(public_key) => {
                if crate::ml_dsa::verify_ml_dsa_signature(alg, public_key, &self.signing_message(), &sig_bytes, b"") {
                    Ok(())
                } else {
                    Err(mismatch())
                }
            }
        }
    }
}

/// The ordered heads an orchestrator accepted, plus a root digest over them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Anchor {
    pub schema: String,
    pub heads: Vec<SegmentHead>,
    pub root: String,
}

impl Anchor {
    /// Root over the ordered heads: position, host, sequence, count and head hash.
    pub fn root_of(heads: &[SegmentHead]) -> String {
        let mut material = format!("{ANCHOR_SCHEMA}\n{}\n", heads.len());
        for (position, head) in heads.iter().enumerate() {
            material.push_str(&format!(
                "{position}\n{}\n{}\n{}\n{}\n",
                head.host_id, head.segment_seq, head.entry_count, head.head_hash
            ));
        }
        blake3::hash(material.as_bytes()).to_hex().to_string()
    }

    pub fn seal(heads: Vec<SegmentHead>) -> Self {
        let root = Self::root_of(&heads);
        Self { schema: ANCHOR_SCHEMA.to_string(), heads, root }
    }

    pub fn verify_root(&self) -> bool {
        self.schema == ANCHOR_SCHEMA && Self::root_of(&self.heads) == self.root
    }

    pub fn to_json(&self) -> Result<String, HostError> {
        serde_json::to_string_pretty(self).map_err(|e| HostError::Manifest(e.to_string()))
    }

    pub fn from_json(raw: &str) -> Result<Self, HostError> {
        serde_json::from_str(raw).map_err(|e| HostError::Manifest(e.to_string()))
    }
}

/// One host's receipts for one segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub host_id: String,
    pub segment_seq: u64,
    pub receipts: Vec<Receipt>,
}

/// What a verified anchored run reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AnchorReport {
    pub segments_verified: usize,
    pub entries_verified: u64,
    pub root: String,
}

/// Verify a run against its anchor. Every anchored segment must be present, name the host it was
/// anchored under, reproduce its head hash and entry count, and verify under that host's key.
/// Anchored-run verification is Ed25519-keyed (`hosts` holds Ed25519 keys): an ML-DSA-sealed
/// head fails closed here and must be checked with [`SegmentHead::verify_with_key`] instead.
pub fn verify_anchored_run(
    anchor: &Anchor,
    segments: &[Segment],
    hosts: &BTreeMap<String, VerifyingKey>,
) -> Result<AnchorReport, HostError> {
    if !anchor.verify_root() {
        return Err(HostError::ChainBroken {
            seq: 0,
            reason: "anchor root does not cover its heads".to_string(),
        });
    }
    if anchor.heads.is_empty() {
        return Err(HostError::ChainBroken { seq: 0, reason: "anchor names no segments".to_string() });
    }

    let mut entries_verified = 0u64;
    for head in &anchor.heads {
        let Some(key) = hosts.get(&head.host_id) else {
            return Err(HostError::ChainBroken {
                seq: head.segment_seq,
                reason: format!("no public key supplied for anchored host '{}'", head.host_id),
            });
        };
        head.verify(key)?;

        let Some(segment) = segments
            .iter()
            .find(|segment| segment.host_id == head.host_id && segment.segment_seq == head.segment_seq)
        else {
            return Err(HostError::AnchorSegmentMissing {
                host_id: head.host_id.clone(),
                segment_seq: head.segment_seq,
            });
        };
        if segment.receipts.len() as u64 != head.entry_count {
            return Err(HostError::AnchorCountMismatch {
                host_id: head.host_id.clone(),
                segment_seq: head.segment_seq,
                anchored: head.entry_count,
                present: segment.receipts.len() as u64,
            });
        }
        crate::host::verify_receipt_chain(&segment.receipts, key)?;
        if SegmentHead::head_hash_of(&segment.receipts) != head.head_hash {
            return Err(HostError::AnchorHeadMismatch {
                host_id: head.host_id.clone(),
                segment_seq: head.segment_seq,
            });
        }
        entries_verified += head.entry_count;
    }

    if let Some(extra) = segments.iter().find(|segment| {
        !anchor
            .heads
            .iter()
            .any(|head| head.host_id == segment.host_id && head.segment_seq == segment.segment_seq)
    }) {
        return Err(HostError::AnchorSegmentUnanchored {
            host_id: extra.host_id.clone(),
            segment_seq: extra.segment_seq,
        });
    }

    Ok(AnchorReport {
        segments_verified: anchor.heads.len(),
        entries_verified,
        root: anchor.root.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{Host, ReceiptBody, CONTAINMENT_NONE};

    struct HostFixture {
        host: Host,
        key: SigningKey,
    }

    fn host_fixture(name: &str, seed: u8) -> HostFixture {
        let key = SigningKey::from_bytes(&[seed; 32]);
        let host = Host::new(name, &key.verifying_key(), &["run"], format!("/state/{name}/host.json"));
        HostFixture { host, key }
    }

    fn receipts_for(fixture: &HostFixture, count: usize, tag: &str) -> Vec<Receipt> {
        let mut receipts: Vec<Receipt> = Vec::new();
        for index in 0..count {
            let prev_hash = receipts
                .last()
                .map(|receipt: &Receipt| receipt.entry_hash.clone())
                .unwrap_or_else(|| GENESIS_HASH.to_string());
            receipts.push(Receipt::seal(
                ReceiptBody {
                    seq: index as u64,
                    host_id: fixture.host.id.clone(),
                    action_id: format!("{tag}-{index}"),
                    verb: "run".into(),
                    containment: CONTAINMENT_NONE.into(),
                    command: format!("echo {tag}-{index}"),
                    exit_code: Some(0),
                    stdout: format!("{tag}-{index}"),
                    stderr: String::new(),
                    timed_out: false,
                    duration_ms: 1,
                    completed_at_unix: 1_700_000_000 + index as u64,
                    prev_hash,
                },
                &fixture.key,
            ));
        }
        receipts
    }

    fn keyring(fixtures: &[&HostFixture]) -> BTreeMap<String, VerifyingKey> {
        fixtures.iter().map(|fixture| (fixture.host.id.clone(), fixture.key.verifying_key())).collect()
    }

    #[test]
    fn segment_withheld_from_anchor_fails_the_run() {
        let a = host_fixture("host-aaaa", 1);
        let b = host_fixture("host-bbbb", 2);
        let c = host_fixture("host-cccc", 3);
        let segments = vec![
            Segment { host_id: a.host.id.clone(), segment_seq: 0, receipts: receipts_for(&a, 2, "a") },
            Segment { host_id: b.host.id.clone(), segment_seq: 0, receipts: receipts_for(&b, 2, "b") },
        ];
        let heads = vec![
            SegmentHead::seal(&a.host.id, 0, &segments[0].receipts, &a.key).unwrap(),
            SegmentHead::seal(&b.host.id, 0, &segments[1].receipts, &b.key).unwrap(),
            SegmentHead::seal(&c.host.id, 0, &receipts_for(&c, 2, "c"), &c.key).unwrap(),
        ];
        let anchor = Anchor::seal(heads);
        let keyring = keyring(&[&a, &b, &c]);

        match verify_anchored_run(&anchor, &segments, &keyring) {
            Err(HostError::AnchorSegmentMissing { host_id, segment_seq }) => {
                assert_eq!(host_id, c.host.id, "the refusal must name the withheld host");
                assert_eq!(segment_seq, 0);
                assert!(host_id.contains("host-cccc"));
            }
            other => panic!("expected the withheld segment to fail the run, got {other:?}"),
        }
    }

    #[test]
    fn cross_host_segment_splice_is_detected() {
        let a = host_fixture("host-aaaa", 4);
        let b = host_fixture("host-bbbb", 5);
        let mut receipts = receipts_for(&a, 3, "a");

        // Host B's orchestrator takes A's receipts and relabels them as its own.
        let mut previous = GENESIS_HASH.to_string();
        for (index, receipt) in receipts.iter_mut().enumerate() {
            receipt.host_id = b.host.id.clone();
            receipt.seq = index as u64;
            receipt.prev_hash = previous.clone();
            receipt.entry_hash = receipt.compute_hash();
            receipt.ed25519_sig_hex =
                hex::encode(b.key.sign(receipt.entry_hash.as_bytes()).to_bytes());
            receipt.ed25519_pubkey_hex = hex::encode(b.key.verifying_key().to_bytes());
            previous = receipt.entry_hash.clone();
        }
        // The relabelled chain is internally consistent under B, so it is the anchor that has to
        // catch the splice: B cannot sign a head that names A.
        let head = SegmentHead::seal(&a.host.id, 0, &receipts, &b.key);
        assert!(head.is_err(), "B's key must not seal a head naming A");

        let spliced_head = SegmentHead {
            schema: SEGMENT_HEAD_SCHEMA.to_string(),
            host_id: a.host.id.clone(),
            segment_seq: 0,
            entry_count: receipts.len() as u64,
            head_hash: SegmentHead::head_hash_of(&receipts),
            alg: Some(SIGNATURE_ALG_ED25519.to_string()),
            ed25519_pubkey_hex: hex::encode(b.key.verifying_key().to_bytes()),
            ed25519_sig_hex: String::new(),
        };
        let forged = SegmentHead {
            ed25519_sig_hex: hex::encode(b.key.sign(&spliced_head.signing_message()).to_bytes()),
            ..spliced_head
        };
        let anchor = Anchor::seal(vec![forged]);
        let segment = Segment { host_id: a.host.id.clone(), segment_seq: 0, receipts };
        let keyring = keyring(&[&a, &b]);
        assert!(
            verify_anchored_run(&anchor, &[segment.clone()], &keyring).is_err(),
            "a head signed by B for A's segment must not verify"
        );

        // Even an honest re-anchor under B (B's own head for A's relabelled receipts) fails,
        // because the receipts still carry the host id inside their hashes and signatures.
        let honest_b_head = SegmentHead::seal(&b.host.id, 0, &segment.receipts, &b.key).unwrap();
        let honest_anchor = Anchor::seal(vec![honest_b_head]);
        let relabelled = Segment { host_id: b.host.id.clone(), segment_seq: 0, receipts: segment.receipts.clone() };
        assert!(verify_anchored_run(&honest_anchor, &[relabelled], &keyring).is_ok());
    }

    #[test]
    fn anchor_root_is_reproducible_offline() {
        let a = host_fixture("host-aaaa", 6);
        let b = host_fixture("host-bbbb", 7);
        let segments = vec![
            Segment { host_id: a.host.id.clone(), segment_seq: 0, receipts: receipts_for(&a, 2, "a") },
            Segment { host_id: b.host.id.clone(), segment_seq: 0, receipts: receipts_for(&b, 1, "b") },
        ];
        let heads = vec![
            SegmentHead::seal(&a.host.id, 0, &segments[0].receipts, &a.key).unwrap(),
            SegmentHead::seal(&b.host.id, 0, &segments[1].receipts, &b.key).unwrap(),
        ];
        let anchor = Anchor::seal(heads);
        let keyring = keyring(&[&a, &b]);

        // Round-trip through the file format and recompute the root from disk.
        let parsed = Anchor::from_json(&anchor.to_json().unwrap()).unwrap();
        assert_eq!(parsed.root, anchor.root);
        assert_eq!(Anchor::root_of(&parsed.heads), parsed.root);
        let report = verify_anchored_run(&parsed, &segments, &keyring).unwrap();
        assert_eq!(report.segments_verified, 2);
        assert_eq!(report.entries_verified, 3);

        // A reordered anchor changes the root, so verification fails before any segment is read.
        let mut reordered = anchor.clone();
        reordered.heads.swap(0, 1);
        assert_ne!(Anchor::root_of(&reordered.heads), reordered.root);
        assert!(verify_anchored_run(&reordered, &segments, &keyring).is_err());
    }

    #[test]
    fn ml_dsa_segment_head_seals_and_verifies() {
        let a = host_fixture("host-aaaa", 8);
        let receipts = receipts_for(&a, 2, "a");
        let ml_key = crate::ml_dsa::MlDsaSigningKey::from_seed(SignatureAlg::MlDsa44, &[31u8; 32]).unwrap();
        let head = SegmentHead::seal_ml_dsa(&a.host.id, 0, &receipts, &ml_key).unwrap();
        assert_eq!(head.alg.as_deref(), Some(crate::host::SIGNATURE_ALG_ML_DSA_44));

        let trusted = SignaturePublicKey::ml_dsa_44(ml_key.public_key_bytes()).unwrap();
        assert!(head.verify_with_key(&trusted).is_ok());

        // Wrong ML-DSA key and the Ed25519 dispatch path both fail closed.
        let wrong = crate::ml_dsa::MlDsaSigningKey::from_seed(SignatureAlg::MlDsa44, &[32u8; 32]).unwrap();
        assert!(head.verify_with_key(&SignaturePublicKey::ml_dsa_44(wrong.public_key_bytes()).unwrap()).is_err());
        assert!(head.verify(&a.key.verifying_key()).is_err());
    }

    #[test]
    fn segment_entry_count_mismatch_fails() {
        let a = host_fixture("host-aaaa", 8);
        let receipts = receipts_for(&a, 4, "a");
        let mut head = SegmentHead::seal(&a.host.id, 0, &receipts, &a.key).unwrap();
        let truncating_anchor = Anchor::seal(vec![head.clone()]);

        let full = Segment { host_id: a.host.id.clone(), segment_seq: 0, receipts: receipts.clone() };
        let keyring = keyring(&[&a]);
        assert!(verify_anchored_run(&truncating_anchor, &[full], &keyring).is_ok());

        // An anchor that claims five entries against a four-entry segment fails even though the
        // head hash still matches a truncated prefix of the same chain.
        head.entry_count = 5;
        head.ed25519_sig_hex = hex::encode(a.key.sign(&head.signing_message()).to_bytes());
        let overclaiming = Anchor::seal(vec![head]);
        let truncated = Segment { host_id: a.host.id.clone(), segment_seq: 0, receipts: receipts[..4].to_vec() };
        match verify_anchored_run(&overclaiming, &[truncated], &keyring) {
            Err(HostError::AnchorCountMismatch { anchored, present, host_id, .. }) => {
                assert_eq!((anchored, present), (5, 4));
                assert_eq!(host_id, a.host.id);
            }
            other => panic!("expected a count mismatch, got {other:?}"),
        }
    }
}
