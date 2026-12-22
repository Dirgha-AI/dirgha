//! Cross-language key clock-policy conformance over the shared frozen corpus.
//!
//! `src/receipts/vectors/receipt-trust-clock-v1.json` is signed by the
//! TypeScript signer and consumed by
//! `src/receipts/__tests__/trust-clock-vectors.test.ts`. Both engines must
//! reach the same verdict at the same injected clock: `not_before` in the
//! future rejects (`key_not_yet_valid`), `revoked_at` at or before the clock
//! rejects (`key_revoked`), a revoked status stays authoritative, malformed
//! stamps fail closed (`invalid_key_timestamp`) and a malformed clock is
//! `invalid_clock`. No case reads the wall clock.

use dirgha_core::{
    TrustResolveError, TrustStore, parse_timestamp_micros, verify_canonical_receipt_with_clock,
    ReceiptError,
};
use serde_json::Value;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const VECTORS: &str = include_str!("../../../src/receipts/vectors/receipt-trust-clock-v1.json");

fn fixture() -> Value {
    serde_json::from_str(VECTORS).expect("clock vectors must be valid JSON")
}

fn key_id_of(error: &ReceiptError) -> Option<&str> {
    match error {
        ReceiptError::UnknownKeyId(id)
        | ReceiptError::KeyRevoked(id)
        | ReceiptError::KeyNotYetValid(id)
        | ReceiptError::InvalidKeyTimestamp(id) => Some(id),
        _ => None,
    }
}

fn assert_verdict(fixture: &Value, receipt: &Value, clock: &str, expected: &Value, name: &str) {
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    let result = verify_canonical_receipt_with_clock(receipt, &store.records(), clock);
    let (ok, reason, key_id) = match &result {
        Ok(verified) => (true, "ok".to_string(), Some(verified.key_id.as_str())),
        Err(error) => (false, error.reason().to_string(), key_id_of(error)),
    };
    assert_eq!(reason, expected["reason"].as_str().unwrap(), "{name}");
    assert_eq!(ok, expected["ok"].as_bool().unwrap(), "{name}");
    if let Some(expected_key_id) = expected["key_id"].as_str() {
        assert_eq!(key_id, Some(expected_key_id), "{name}");
    }
}

#[test]
fn corpus_declares_the_shared_clock_policy() {
    let fixture = fixture();
    assert_eq!(fixture["schema"], "dirgha.receipt-trust-clock-vectors/v1");
    assert_eq!(fixture["trust_store"]["schema"], "dirgha.trust-store/v1");
    assert_eq!(
        fixture["receipts"].as_object().expect("receipts").len(),
        fixture["expected"].as_object().expect("expected").len(),
        "every receipt carries a frozen verdict"
    );
    assert!(
        !fixture["clock_cases"].as_array().expect("clock cases").is_empty(),
        "the boundary/parser cases must not shrink silently"
    );
}

#[test]
fn every_frozen_verdict_matches_at_the_corpus_clock() {
    let fixture = fixture();
    let clock = fixture["clock"].as_str().expect("corpus clock");
    for (name, expected) in fixture["expected"].as_object().expect("expected") {
        assert_verdict(&fixture, &fixture["receipts"][name], clock, expected, name);
    }
}

#[test]
fn boundary_and_parser_cases_match_under_alternative_clocks() {
    let fixture = fixture();
    for entry in fixture["clock_cases"].as_array().expect("clock cases") {
        let name = entry["name"].as_str().expect("name");
        assert_verdict(
            &fixture,
            &fixture["receipts"][entry["receipt"].as_str().expect("receipt")],
            entry["clock"].as_str().expect("clock"),
            &entry["expected"],
            name,
        );
    }
}

#[test]
fn resolver_policy_applies_the_same_clock() {
    let fixture = fixture();
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    let clock = fixture["clock"].as_str().expect("corpus clock");
    assert_eq!(store.resolve_at("clock-active", clock).unwrap().key_id, "clock-active");
    assert_eq!(
        store.resolve_at("clock-not-before-future", clock).unwrap_err(),
        TrustResolveError::KeyNotYetValid("clock-not-before-future".into())
    );
    assert_eq!(
        store.resolve_at("clock-revoked-at-past", clock).unwrap_err(),
        TrustResolveError::KeyRevoked("clock-revoked-at-past".into())
    );
    assert_eq!(
        store.resolve_at("clock-revoked-status-future", clock).unwrap_err(),
        TrustResolveError::KeyRevoked("clock-revoked-status-future".into())
    );
    assert_eq!(
        store.resolve_at("clock-malformed-not-before", clock).unwrap_err(),
        TrustResolveError::InvalidKeyTimestamp("clock-malformed-not-before".into())
    );
    assert_eq!(
        store.resolve_at("clock-active", "not-a-timestamp").unwrap_err(),
        TrustResolveError::InvalidClock("not-a-timestamp".into())
    );
}

#[test]
fn timestamp_parser_is_exact_and_strict() {
    let clock = parse_timestamp_micros("2026-12-22T00:00:00Z").expect("valid");
    assert_eq!(
        parse_timestamp_micros("2026-12-22T05:30:00+05:30"),
        Some(clock)
    );
    assert_eq!(
        parse_timestamp_micros("2026-12-22T00:00:00.5Z"),
        Some(clock + 500_000)
    );
    for bad in [
        "not-a-timestamp",
        "2026-13-01T00:00:00Z",
        "2026-02-30T00:00:00Z",
        "2026-12-22T24:00:00Z",
        "2026-12-22T00:00:60Z",
        "2026-12-22T00:00:00",
    ] {
        assert_eq!(parse_timestamp_micros(bad), None, "{bad}");
    }
}
