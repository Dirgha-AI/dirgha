//! Cross-language kind-binding conformance over the shared frozen corpus.
//!
//! `src/receipts/vectors/receipt-kind-binding-v1.json` is signed by the
//! TypeScript signer and consumed by `src/receipts/__tests__/`
//! `kind-binding-vectors.test.ts`. Rust verifies the same receipts against the
//! same expected verdicts, so the two registries cannot drift silently.
//!
//! The corpus proves three properties:
//! 1. every registered kind verifies when its marker is present;
//! 2. a registered kind signed over another kind's payload fails closed with
//!    `kind_payload_mismatch` (the signature itself is valid — only the binding
//!    rejects it);
//! 3. an unregistered kind still verifies on the signature alone and reports
//!    `kind_known: false`.

use dirgha_core::{
    KIND_PAYLOAD_MISMATCH, ReceiptError, canonical_receipt_kinds, is_known_receipt_kind,
    parse_trust_store_document, receipt_kind_binding_error, verify_canonical_receipt,
};
use serde_json::Value;
use std::collections::BTreeSet;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const VECTORS: &str = include_str!("../../../src/receipts/vectors/receipt-kind-binding-v1.json");

fn fixture() -> Value {
    serde_json::from_str(VECTORS).expect("kind-binding vectors must be valid JSON")
}

#[test]
fn corpus_declares_every_registered_kind() {
    let fixture = fixture();
    assert_eq!(fixture["schema"], "dirgha.receipt-kind-binding-vectors/v1");
    let receipts = fixture["receipts"].as_object().expect("receipts");
    let corpus_kinds: BTreeSet<&str> = receipts
        .values()
        .map(|receipt| receipt["kind"].as_str().expect("kind"))
        .collect();
    for kind in canonical_receipt_kinds() {
        assert!(
            corpus_kinds.contains(kind),
            "the shared corpus must carry a vector for {kind}"
        );
    }
    // The corpus also carries an unregistered kind, so signature-only
    // verification is exercised, not just asserted.
    assert!(corpus_kinds.contains("thirdparty.custom-event"));
}

#[test]
fn rust_matches_the_frozen_verdicts_for_every_vector() {
    let fixture = fixture();
    let keys = parse_trust_store_document(&fixture["trust_store"])
        .expect("the corpus trust store must parse through the Rust ingestion path");
    let expected = fixture["expected"].as_object().expect("expected verdicts");
    assert_eq!(
        expected.len(),
        fixture["receipts"].as_object().unwrap().len()
    );

    for (name, expectation) in expected {
        let receipt = &fixture["receipts"][name];
        let result = verify_canonical_receipt(receipt, &keys);
        let reason = match &result {
            Ok(_) => "ok",
            Err(error) => error.reason(),
        };
        assert_eq!(reason, expectation["reason"].as_str().unwrap(), "{name}");
        assert_eq!(
            result.is_ok(),
            expectation["ok"].as_bool().unwrap(),
            "{name}"
        );
        assert_eq!(
            is_known_receipt_kind(expectation["kind"].as_str().unwrap()),
            expectation["kind_known"].as_bool().unwrap(),
            "{name}: kind_known"
        );
        if let Ok(verified) = &result {
            assert_eq!(
                verified.kind,
                expectation["kind"].as_str().unwrap(),
                "{name}"
            );
            assert_eq!(
                verified.kind_known,
                expectation["kind_known"].as_bool().unwrap(),
                "{name}"
            );
            assert_eq!(verified.key_id, "contextdesk-2026-01", "{name}");
        }
    }
}

#[test]
fn wrong_kind_pairing_fails_on_the_binding_not_the_signature() {
    let fixture = fixture();
    let keys = parse_trust_store_document(&fixture["trust_store"]).unwrap();
    let receipt = &fixture["receipts"]["mismatched_kind"];
    assert_eq!(
        verify_canonical_receipt(receipt, &keys).unwrap_err(),
        ReceiptError::KindPayloadMismatch("pay.spend.decision".to_string())
    );
    assert_eq!(
        verify_canonical_receipt(receipt, &keys)
            .unwrap_err()
            .reason(),
        KIND_PAYLOAD_MISMATCH
    );
    // The envelope and signature are intact: an unregistered kind over the
    // same payload would verify, which is exactly why the registry matters.
    assert_eq!(
        receipt_kind_binding_error("thirdparty.custom-event", &receipt["payload"]),
        None
    );
    let mut relabelled = receipt.clone();
    relabelled["kind"] = Value::String("thirdparty.custom-event".to_string());
    // Relabelling breaks the signature, so kind openness alone cannot smuggle
    // a payload past verification.
    assert_eq!(
        verify_canonical_receipt(&relabelled, &keys)
            .unwrap_err()
            .reason(),
        "signature_invalid"
    );
}

#[test]
fn unregistered_kind_keeps_signature_only_verification() {
    let fixture = fixture();
    let keys = parse_trust_store_document(&fixture["trust_store"]).unwrap();
    let verified = verify_canonical_receipt(&fixture["receipts"]["unknown_kind"], &keys).unwrap();
    assert_eq!(verified.kind, "thirdparty.custom-event");
    assert!(!verified.kind_known);
    assert_eq!(verified.payload["any"], "payload");
    assert_eq!(
        receipt_kind_binding_error(&verified.kind, &verified.payload),
        None,
        "unknown kinds are never binding-checked"
    );
}

#[test]
fn tampering_a_registered_payload_still_fails_on_the_digest_first() {
    let fixture = fixture();
    let keys = parse_trust_store_document(&fixture["trust_store"]).unwrap();
    let mut tampered = fixture["receipts"]["guard_decision"].clone();
    tampered["payload"]["verdict"] = Value::String("deny".to_string());
    // Payload hash is checked before the signature and the kind binding, so an
    // edited payload can never reach a mismatch verdict.
    assert_eq!(
        verify_canonical_receipt(&tampered, &keys)
            .unwrap_err()
            .reason(),
        "payload_hash_mismatch"
    );
}
