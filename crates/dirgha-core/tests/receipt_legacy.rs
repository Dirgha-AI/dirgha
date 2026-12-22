//! Cross-language legacy-dialect receipt conformance.
//!
//! `src/receipts/vectors/legacy-dialects-v1.json` is built by the TypeScript
//! signer from fixed test-only seeds and consumed by
//! `src/receipts/__tests__/legacy-dialects-vectors.test.ts`. Rust parses the
//! same trust store, applies the same options and must reach the same verdict
//! and reason for every `labs`, `contextdesk` and `core` case, so the legacy
//! branches of `verifyReceipt` cannot drift silently.

use dirgha_core::{
    decode_base64_strict, verify_legacy_receipt, LegacyClock, LegacyKeyResolver,
    LegacyVerifyOptions, TrustStore, VerifyProfile,
};
use serde_json::Value;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const VECTORS: &str = include_str!("../../../src/receipts/vectors/legacy-dialects-v1.json");

fn fixture() -> Value {
    serde_json::from_str(VECTORS).expect("legacy vectors must be valid JSON")
}

fn public_key(text: &str) -> [u8; 32] {
    decode_base64_strict(text)
        .expect("canonical base64")
        .try_into()
        .expect("Ed25519 keys are 32 bytes")
}

#[test]
fn corpus_declares_the_shared_legacy_corpus() {
    let fixture = fixture();
    assert_eq!(fixture["schema"], "dirgha.receipt-legacy-vectors/v1");
    assert_eq!(fixture["trust_store"]["schema"], "dirgha.trust-store/v1");
    let cases = fixture["cases"].as_array().expect("cases");
    assert!(cases.len() >= 40, "the legacy corpus must not shrink silently");
    let formats: Vec<&str> = cases
        .iter()
        .map(|case| case["expected"]["format"].as_str().expect("format"))
        .collect();
    for format in ["labs", "contextdesk", "core", "unknown"] {
        assert!(formats.contains(&format), "missing {format} coverage");
    }
    assert!(
        cases
            .iter()
            .any(|case| case["options"]["profile"].as_str() == Some("ingest")),
        "the strict ingest profile must be covered"
    );
}

#[test]
fn every_frozen_legacy_verdict_matches() {
    let fixture = fixture();
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    let resolver: &dyn LegacyKeyResolver = &store;
    let corpus_clock = fixture["clock"].as_str().expect("corpus clock");
    let corpus_hmac_key = fixture["hmac_key"].as_str().expect("corpus hmac key");

    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().expect("case name");
        let options_json = &case["options"];
        let expected = &case["expected"];
        let mut options = LegacyVerifyOptions::default();
        if options_json["resolver"].as_bool().unwrap_or(false) {
            options.resolver = Some(resolver);
        }
        options.public_key = options_json["public_key"].as_str().map(public_key);
        options.key_id = options_json["key_id"].as_str();
        options.allow_unsigned = options_json["allow_unsigned"].as_bool().unwrap_or(false);
        options.trust_embedded_key = options_json["trust_embedded_key"]
            .as_bool()
            .unwrap_or(false);
        // Only cases that opt into HMAC carry a key; the rest must see `None`
        // so `core_hmac_key_missing` stays reachable.
        options.hmac_key = options_json["hmac_key"].as_str().map(str::as_bytes);
        if options_json["profile"].as_str() == Some("ingest") {
            options.profile = VerifyProfile::Ingest;
        }
        options.clock = match options_json["clock"].as_str() {
            Some(text) => LegacyClock::from_rfc3339(text),
            None => LegacyClock::from_rfc3339(corpus_clock),
        };
        if options_json["hmac_key"].as_str().is_none() && name == "core_hmac_ok" {
            options.hmac_key = Some(corpus_hmac_key.as_bytes());
        }

        let verdict = verify_legacy_receipt(&case["receipt"], &options);
        assert_eq!(verdict.ok, expected["ok"].as_bool().unwrap(), "{name}");
        assert_eq!(
            verdict.reason,
            expected["reason"].as_str().unwrap(),
            "{name}: reason"
        );
        assert_eq!(
            verdict.format.as_str(),
            expected["format"].as_str().unwrap(),
            "{name}: format"
        );
        assert_eq!(
            verdict.key_id.as_deref(),
            expected["key_id"].as_str(),
            "{name}: key_id"
        );
        if let Some(trust) = expected["trust"].as_str() {
            assert_eq!(verdict.trust, trust, "{name}: trust");
        }
        if let Some(state) = expected["state"].as_str() {
            assert_eq!(verdict.state, state, "{name}: state");
        }
        if let Some(flag) = expected["legacy_unchecked"].as_bool() {
            assert_eq!(verdict.legacy_unchecked, flag, "{name}: legacy_unchecked");
        }
    }
}

#[test]
fn embedded_key_trust_never_defaults_to_the_embedded_key() {
    let fixture = fixture();
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    let labs = fixture["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"] == "labs_pinned_key_ok")
        .expect("labs case");

    // No resolver, no pin, no opt-in: the embedded key is not trust.
    let verdict = verify_legacy_receipt(
        &labs["receipt"],
        &LegacyVerifyOptions {
            clock: LegacyClock::from_rfc3339(fixture["clock"].as_str().unwrap()),
            ..LegacyVerifyOptions::default()
        },
    );
    assert_eq!(verdict.reason, "trust_store_required");
    assert!(!verdict.ok);

    // The resolver path resolves the same material by public key.
    let verdict = verify_legacy_receipt(
        &labs["receipt"],
        &LegacyVerifyOptions {
            resolver: Some(&store),
            clock: LegacyClock::from_rfc3339(fixture["clock"].as_str().unwrap()),
            ..LegacyVerifyOptions::default()
        },
    );
    assert!(verdict.ok, "{}", verdict.reason);
    assert_eq!(verdict.key_id.as_deref(), Some("legacy-labs-2026"));
}

#[test]
fn legacy_verifier_never_panics_on_hostile_shapes() {
    let store = TrustStore::from_document(&fixture()["trust_store"]).expect("trust store parses");
    let options = LegacyVerifyOptions {
        resolver: Some(&store),
        ..LegacyVerifyOptions::default()
    };
    for receipt in [
        Value::Null,
        Value::Bool(true),
        serde_json::json!([]),
        serde_json::json!({}),
        serde_json::json!({"payload": 1, "signature": [], "public_key": {}}),
        serde_json::json!({"scheme": 1, "head_hash": [], "signature": {}}),
        serde_json::json!({"scheme": "ed25519-v1", "head_hash": 7, "signature": "zz"}),
        serde_json::json!({"payload": {}, "signature": "", "public_key": ""}),
    ] {
        let verdict = verify_legacy_receipt(&receipt, &options);
        assert!(!verdict.ok, "{receipt}");
        assert!(!verdict.reason.is_empty(), "{receipt}");
    }
}
