//! Cross-language receipt `issued_at` freshness conformance over the shared
//! frozen corpus.
//!
//! `src/receipts/vectors/receipt-freshness-v1.json` is signed by the
//! TypeScript signer and consumed by
//! `src/receipts/__tests__/freshness-vectors.test.ts`. Both engines must reach
//! the same verdict at the same injected clock under the same max-age policy:
//! an exact-boundary age is fresh, an older receipt is `receipt_expired`, a
//! future stamp beyond the allowed skew is `receipt_not_yet_valid`, a
//! malformed `issued_at` is `invalid_issued_at`, and with no max age the
//! receipt verifies exactly as before. No case reads the wall clock.
//!
//! Rust represents the policy as a constructed struct, so the corpus cases
//! with a negative max age or a skew without a max age assert that the policy
//! cannot be constructed (`invalid_freshness_policy`) instead of being passed
//! to the verifier.

use dirgha_core::{
    verify_canonical_receipt_with_clock, verify_canonical_receipt_with_clock_and_policy,
    ReceiptError, ReceiptFreshnessPolicy, TrustStore,
};
use serde_json::Value;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const VECTORS: &str = include_str!("../../../src/receipts/vectors/receipt-freshness-v1.json");

fn fixture() -> Value {
    serde_json::from_str(VECTORS).expect("freshness vectors must be valid JSON")
}

/// Resolve the case's policy exactly as the TS verifier normalizes it:
/// absent max age means the policy is off, a non-integer/negative value or a
/// skew without a max age fails closed.
fn policy_of(entry: &Value) -> Result<Option<ReceiptFreshnessPolicy>, &'static str> {
    let max_age = entry.get("max_age_seconds");
    let skew = entry.get("future_skew_seconds");
    match max_age {
        // A skew without a max age is a configuration error in both engines;
        // the Rust API has no "skew only" representation.
        None => {
            if skew.is_some() {
                return Err("invalid_freshness_policy");
            }
            Ok(None)
        }
        Some(value) => {
            let max_age_seconds = value.as_u64().ok_or("invalid_freshness_policy")?;
            let skew_seconds = match skew {
                None => 0,
                Some(skew) => skew.as_u64().ok_or("invalid_freshness_policy")?,
            };
            ReceiptFreshnessPolicy::new(max_age_seconds, skew_seconds)
                .map(Some)
                .map_err(|_| "invalid_freshness_policy")
        }
    }
}

fn verdict(fixture: &Value, entry: &Value) -> (bool, String) {
    let policy = match policy_of(entry) {
        Ok(policy) => policy,
        Err(reason) => return (false, reason.to_string()),
    };
    let clock = entry
        .get("clock")
        .and_then(Value::as_str)
        .unwrap_or_else(|| fixture["clock"].as_str().expect("corpus clock"));
    let receipt = &fixture["receipts"][entry["receipt"].as_str().expect("receipt")];
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    let records = store.records();
    let result = match policy {
        Some(policy) => {
            verify_canonical_receipt_with_clock_and_policy(receipt, &records, clock, &policy)
        }
        None => verify_canonical_receipt_with_clock(receipt, &records, clock),
    };
    match result {
        Ok(_) => (true, "ok".to_string()),
        Err(error) => (false, error.reason().to_string()),
    }
}

#[test]
fn corpus_declares_the_shared_freshness_policy() {
    let fixture = fixture();
    assert_eq!(fixture["schema"], "dirgha.receipt-freshness-vectors/v1");
    assert_eq!(fixture["trust_store"]["schema"], "dirgha.trust-store/v1");
    assert!(
        fixture["cases"].as_array().expect("cases").len() >= 20,
        "the freshness matrix must not shrink silently"
    );
    assert!(
        !fixture["receipts"]
            .as_object()
            .expect("receipts")
            .is_empty(),
        "the corpus must carry signed receipts"
    );
}

#[test]
fn every_frozen_verdict_matches_in_both_modes() {
    let fixture = fixture();
    for entry in fixture["cases"].as_array().expect("cases") {
        let name = entry["name"].as_str().expect("name");
        let (ok, reason) = verdict(&fixture, entry);
        assert_eq!(reason, entry["expected"]["reason"].as_str().unwrap(), "{name}");
        assert_eq!(ok, entry["expected"]["ok"].as_bool().unwrap(), "{name}");
    }
}

#[test]
fn fresh_receipt_verifies_and_stale_receipt_expires() {
    let fixture = fixture();
    let store = TrustStore::from_document(&fixture["trust_store"]).expect("trust store parses");
    let records = store.records();
    let clock = fixture["clock"].as_str().expect("corpus clock");
    let policy = ReceiptFreshnessPolicy::new(3600, 0).expect("policy");

    assert_eq!(
        verify_canonical_receipt_with_clock_and_policy(
            &fixture["receipts"]["fresh-now"],
            &records,
            clock,
            &policy
        )
        .unwrap()
        .key_id,
        "freshness-key"
    );
    assert_eq!(
        verify_canonical_receipt_with_clock_and_policy(
            &fixture["receipts"]["stale"],
            &records,
            clock,
            &policy
        )
        .unwrap_err(),
        ReceiptError::ReceiptExpired
    );
    // Without a policy the stale receipt is unchanged (backward compatible).
    assert!(verify_canonical_receipt_with_clock(&fixture["receipts"]["stale"], &records, clock)
        .is_ok());
}

#[test]
fn policy_construction_fails_closed_on_overflow() {
    let error = ReceiptFreshnessPolicy::new(u64::MAX, 0).unwrap_err();
    assert_eq!(error.reason(), "invalid_freshness_policy");
    let error = ReceiptFreshnessPolicy::new(0, u64::MAX).unwrap_err();
    assert_eq!(error.reason(), "invalid_freshness_policy");
    assert_eq!(
        ReceiptFreshnessPolicy::new(60, 5),
        Ok(ReceiptFreshnessPolicy {
            max_age_micros: 60_000_000,
            future_skew_micros: 5_000_000,
        })
    );
}
