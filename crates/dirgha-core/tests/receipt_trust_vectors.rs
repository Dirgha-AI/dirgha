//! Cross-language trust-store conformance over the shared frozen corpus.
//!
//! `src/receipts/vectors/receipt-trust-v1.json` is signed by the TypeScript
//! signer and consumed by `src/receipts/__tests__/trust-vectors.test.ts`. Rust
//! parses the same `dirgha.trust-store/v1` document, resolves the same key ids
//! and must reach the same verdict for every receipt and every malformed
//! document, so resolver/rotation/clock behaviour cannot drift silently.
//!
//! Both engines enforce the same key clock policy at the corpus clock
//! (`future_not_before_rejected`), and the full clock matrix lives in
//! `receipt-trust-clock-v1.json` (`receipt_trust_clock_vectors.rs`).

use dirgha_core::{
    TrustResolveError, TrustStore, TrustStoreError, decode_base64_strict,
    verify_canonical_receipt_with_clock,
};
use serde_json::Value;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const VECTORS: &str = include_str!("../../../src/receipts/vectors/receipt-trust-v1.json");

fn fixture() -> Value {
    serde_json::from_str(VECTORS).expect("trust vectors must be valid JSON")
}

fn public_key(entry: &Value) -> [u8; 32] {
    decode_base64_strict(entry["public_key"].as_str().expect("public_key"))
        .expect("canonical base64")
        .try_into()
        .expect("Ed25519 keys are 32 bytes")
}

#[test]
fn corpus_declares_the_shared_trust_corpus() {
    let fixture = fixture();
    assert_eq!(fixture["schema"], "dirgha.receipt-trust-vectors/v1");
    assert_eq!(fixture["trust_store"]["schema"], "dirgha.trust-store/v1");
    assert_eq!(
        fixture["receipts"].as_object().expect("receipts").len(),
        fixture["expected"].as_object().expect("expected").len(),
        "every receipt carries a frozen verdict"
    );
    assert!(
        fixture["malformed_stores"].as_array().expect("malformed").len() >= 17,
        "the malformed-document corpus must not shrink silently"
    );
}

#[test]
fn every_frozen_receipt_verdict_matches() {
    let fixture = fixture();
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    let keys = store.records();
    let clock = fixture["clock"].as_str().expect("corpus clock");
    for (name, expected) in fixture["expected"].as_object().expect("expected") {
        let result = verify_canonical_receipt_with_clock(&fixture["receipts"][name], &keys, clock);
        let reason = match &result {
            Ok(_) => "ok".to_string(),
            Err(error) => error.reason().to_string(),
        };
        assert_eq!(reason, expected["reason"].as_str().unwrap(), "{name}");
        assert_eq!(result.is_ok(), expected["ok"].as_bool().unwrap(), "{name}");
        if let (Some(key_id), Ok(verified)) = (expected["key_id"].as_str(), &result) {
            assert_eq!(verified.key_id, key_id, "{name}");
        }
    }
}

#[test]
fn resolver_policy_names_unknown_and_revoked_keys() {
    let fixture = fixture();
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    assert_eq!(store.resolve("trust-2026-01").unwrap().key_id, "trust-2026-01");
    assert_eq!(
        store.resolve("trust-2099-absent").unwrap_err(),
        TrustResolveError::UnknownKeyId("trust-2099-absent".into())
    );
    assert_eq!(
        store.resolve("trust-2026-revoked").unwrap_err(),
        TrustResolveError::KeyRevoked("trust-2026-revoked".into())
    );
    assert_eq!(
        store.resolve("trust-2099-absent").unwrap_err().reason(),
        "unknown_key_id"
    );
    assert_eq!(store.resolve("trust-2026-revoked").unwrap_err().reason(), "key_revoked");

    // Metadata survives parsing; status stays authoritative and the clock
    // policy rejects a not-yet-valid key at the corpus clock.
    let revoked = store.lookup("trust-2026-revoked").expect("present");
    assert_eq!(revoked.revoked_at(), Some("2026-12-18T00:00:00Z"));
    assert_eq!(revoked.revocation_reason(), Some("compromised"));
    let future = store.lookup("trust-2026-03").expect("present");
    assert_eq!(future.not_before(), Some("2027-01-01T00:00:00Z"));
    let clock = fixture["clock"].as_str().expect("corpus clock");
    assert_eq!(
        store.resolve_at("trust-2026-03", clock).unwrap_err(),
        TrustResolveError::KeyNotYetValid("trust-2026-03".into())
    );
    let result = verify_canonical_receipt_with_clock(
        &fixture["receipts"]["future_not_before_rejected"],
        &store.records(),
        clock,
    );
    assert_eq!(result.unwrap_err().reason(), "key_not_yet_valid");
}

#[test]
fn record_lookup_by_id_and_public_key_matches() {
    let fixture = fixture();
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    let entries = store.keys();
    assert_eq!(entries.len(), 4);
    assert_eq!(store.active_keys().count(), 3);
    assert_eq!(store.revoked_keys().count(), 1);
    let rotated = &fixture["trust_store"]["keys"][1];
    assert_eq!(
        store.find_by_public_key(&public_key(rotated)).map(|key| key.key_id()),
        Some("trust-2026-02")
    );
    assert!(store.find_by_public_key(&[0u8; 32]).is_none());
    for (key_id, fingerprint) in fixture["rotation"]["fingerprints"].as_object().unwrap() {
        assert_eq!(store.fingerprint(key_id).as_deref(), fingerprint.as_str(), "{key_id}");
    }
    assert!(store.fingerprint("trust-2099-absent").is_none());
}

#[test]
fn every_malformed_store_fails_with_its_stable_code() {
    let fixture = fixture();
    for entry in fixture["malformed_stores"].as_array().expect("malformed stores") {
        let name = entry["name"].as_str().expect("name");
        let expected = entry["error_code"].as_str().expect("error_code");
        let error: TrustStoreError = if let Some(text) = entry["json_text"].as_str() {
            TrustStore::from_json(text).expect_err(name)
        } else {
            TrustStore::from_document(&entry["document"]).expect_err(name)
        };
        assert_eq!(error.code(), expected, "{name}: {error}");
    }
}

#[test]
fn rotation_add_revoke_and_round_trip() {
    let fixture = fixture();
    let rotation = &fixture["rotation"];
    let mut store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");

    let added = &rotation["add_key"];
    let added_id = added["key_id"].as_str().unwrap();
    let added_key = public_key(added);
    let record = store.add_key(added_id, added_key, None).expect("insert succeeds");
    assert_eq!(record.key_id(), added_id);
    assert_eq!(record.status(), dirgha_core::ReceiptKeyStatus::Active);
    assert!(store.fingerprint(added_id).is_some());
    assert_eq!(
        store.add_key(added_id, [9u8; 32], None).unwrap_err(),
        TrustStoreError::DuplicateKeyId(added_id.into())
    );

    let revoke = &rotation["revoke"];
    let revoked_id = revoke["key_id"].as_str().unwrap();
    let revoked = store
        .revoke(
            revoked_id,
            revoke["at"].as_str(),
            revoke["reason"].as_str(),
        )
        .expect("revoke succeeds");
    assert_eq!(revoked.status(), dirgha_core::ReceiptKeyStatus::Revoked);
    assert_eq!(revoked.revoked_at(), revoke["at"].as_str());
    assert_eq!(revoked.revocation_reason(), revoke["reason"].as_str());
    assert!(store.revoke("trust-2099-absent", None, None).is_err());
    assert_eq!(
        store.revoke("trust-2099-absent", None, None).unwrap_err().code(),
        "unknown_key_id"
    );

    // The rotated receipt no longer verifies once its key is revoked.
    let clock = fixture["clock"].as_str().expect("corpus clock");
    let result = verify_canonical_receipt_with_clock(
        &fixture["receipts"]["rotated_key_ok"],
        &store.records(),
        clock,
    );
    assert_eq!(result.unwrap_err().reason(), "key_revoked");

    // Serialize back out and re-parse: metadata survives the round trip.
    let document = store.to_document();
    let reparsed = TrustStore::from_document(&document).expect("round trip parses");
    assert_eq!(reparsed.to_document(), document);
    assert_eq!(reparsed.fingerprint(added_id), store.fingerprint(added_id));
    assert_eq!(
        reparsed.lookup(revoked_id).unwrap().revocation_reason(),
        revoke["reason"].as_str()
    );
}
