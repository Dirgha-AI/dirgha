//! Cross-language replay guard and `expected` payload binding conformance.
//!
//! `src/receipts/vectors/receipt-replay-expected-v1.json` is signed by the TS
//! signer with a test-only seed and consumed by
//! `src/receipts/__tests__/replay-expected-vectors.test.ts`. Each case is an
//! ordered sequence of steps sharing one in-memory guard, so both engines must
//! produce the same verdict/reason for every step, in order:
//!
//! * `expected` binds a subset of the payload with JCS equality (key order and
//!   control-character escaping are irrelevant), a missing key or a different
//!   value is `expected_mismatch`, and a non-object is `malformed_expected`;
//! * a canonical receipt's replay token is exactly `nonce:<nonce>`; the first
//!   sighting is `ok`, the second is `replay_detected`;
//! * a guard shared across receipts tracks each nonce independently;
//! * a failed verification never records the token;
//! * `expected` is checked before the guard, so a mismatch wins over a replay.

use dirgha_core::{
    canonical_replay_token, parse_timestamp_micros, payload_matches_expected,
    verify_canonical_receipt_with_options, ReceiptReplayGuard, ReceiptVerifyOptions, TrustStore,
};
use serde_json::Value;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const VECTORS: &str = include_str!("../../../src/receipts/vectors/receipt-replay-expected-v1.json");

fn fixture() -> Value {
    serde_json::from_str(VECTORS).expect("replay/expected vectors must be valid JSON")
}

fn clock_micros(fixture: &Value) -> i64 {
    parse_timestamp_micros(fixture["clock"].as_str().expect("corpus clock"))
        .expect("corpus clock is RFC 3339")
}

fn records(fixture: &Value) -> Vec<dirgha_core::ReceiptKeyRecord> {
    TrustStore::from_document(&fixture["trust_store"])
        .expect("trust store parses")
        .records()
}

/// Run one case's steps in order against a fresh guard.
fn run_case(fixture: &Value, entry: &Value) -> Vec<(bool, String)> {
    let records = records(fixture);
    let clock = clock_micros(fixture);
    let mut guard = ReceiptReplayGuard::new();
    entry["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .map(|step| {
            let receipt = &fixture["receipts"][step["receipt"].as_str().expect("receipt")];
            let replay = step.get("replay").and_then(Value::as_bool).unwrap_or(false);
            let options = ReceiptVerifyOptions {
                clock_micros: Some(clock),
                expected: step.get("expected"),
                replay_guard: if replay { Some(&mut guard) } else { None },
                ..ReceiptVerifyOptions::default()
            };
            match verify_canonical_receipt_with_options(receipt, &records, options) {
                Ok(_) => (true, "ok".to_string()),
                Err(error) => (false, error.reason().to_string()),
            }
        })
        .collect()
}

#[test]
fn corpus_declares_the_shared_contract() {
    let fixture = fixture();
    assert_eq!(
        fixture["schema"],
        "dirgha.receipt-replay-expected-vectors/v1"
    );
    assert_eq!(fixture["trust_store"]["schema"], "dirgha.trust-store/v1");
    assert!(fixture["clock"].is_string(), "the corpus freezes one clock");
    assert!(
        fixture["cases"].as_array().expect("cases").len() >= 10,
        "the replay/expected matrix must not shrink silently"
    );
    assert!(
        fixture["receipts"].as_object().expect("receipts").len() >= 3,
        "the corpus must carry signed receipts"
    );
}

#[test]
fn every_frozen_verdict_matches_in_order() {
    let fixture = fixture();
    for entry in fixture["cases"].as_array().expect("cases") {
        let name = entry["name"].as_str().expect("name");
        let verdicts = run_case(&fixture, entry);
        let expected: Vec<_> = entry["steps"]
            .as_array()
            .expect("steps")
            .iter()
            .map(|step| {
                (
                    step["verdict"]["ok"].as_bool().expect("ok"),
                    step["verdict"]["reason"].as_str().expect("reason").to_string(),
                )
            })
            .collect();
        assert!(!expected.is_empty(), "{name}: a case needs steps");
        assert_eq!(verdicts, expected, "{name}");
    }
}

#[test]
fn replay_tokens_are_nonce_keyed_and_distinct_per_receipt() {
    let fixture = fixture();
    let alpha = canonical_replay_token(&fixture["receipts"]["alpha"]).expect("alpha token");
    let beta = canonical_replay_token(&fixture["receipts"]["beta"]).expect("beta token");
    assert_eq!(
        alpha,
        format!(
            "nonce:{}",
            fixture["receipts"]["alpha"]["nonce"].as_str().unwrap()
        )
    );
    assert!(alpha.starts_with("nonce:"), "canonical token shape");
    assert_ne!(alpha, beta, "different receipts carry different nonces");
}

#[test]
fn expected_binding_is_subset_and_jcs_equal_on_the_corpus_payload() {
    let fixture = fixture();
    let payload = &fixture["receipts"]["alpha"]["payload"];
    // Nested key order is reversed relative to the payload; JCS equality holds.
    assert!(payload_matches_expected(
        payload,
        &serde_json::json!({
            "nested": {"alpha": {"x": true, "y": [2, 1]}, "zeta": "line\nbreak\u{1}end"}
        })
    ));
    assert!(payload_matches_expected(payload, &serde_json::json!({})));
    assert!(!payload_matches_expected(
        payload,
        &serde_json::json!({"count": 4})
    ));
    assert!(!payload_matches_expected(
        payload,
        &serde_json::json!({"absent": true})
    ));
}

#[test]
fn a_failed_verification_never_consumes_a_token() {
    let fixture = fixture();
    let records = records(&fixture);
    let clock = clock_micros(&fixture);
    let mut guard = ReceiptReplayGuard::new();

    // Well-shaped envelope, alpha's nonce, beta's signature: verification fails.
    let options = ReceiptVerifyOptions {
        clock_micros: Some(clock),
        replay_guard: Some(&mut guard),
        ..ReceiptVerifyOptions::default()
    };
    let error = verify_canonical_receipt_with_options(
        &fixture["receipts"]["tampered-alpha"],
        &records,
        options,
    )
    .unwrap_err();
    assert_eq!(error.reason(), "signature_invalid");
    assert!(guard.is_empty(), "a failed step recorded nothing");

    // The same nonce now verifies and is recorded exactly once.
    let options = ReceiptVerifyOptions {
        clock_micros: Some(clock),
        replay_guard: Some(&mut guard),
        ..ReceiptVerifyOptions::default()
    };
    verify_canonical_receipt_with_options(&fixture["receipts"]["alpha"], &records, options)
        .expect("alpha verifies after the failed step");
    assert_eq!(guard.len(), 1);
    assert!(guard.has_seen(&canonical_replay_token(&fixture["receipts"]["alpha"]).unwrap()));

    let options = ReceiptVerifyOptions {
        clock_micros: Some(clock),
        replay_guard: Some(&mut guard),
        ..ReceiptVerifyOptions::default()
    };
    let error = verify_canonical_receipt_with_options(
        &fixture["receipts"]["alpha"],
        &records,
        options,
    )
    .unwrap_err();
    assert_eq!(error.reason(), "replay_detected");
}
