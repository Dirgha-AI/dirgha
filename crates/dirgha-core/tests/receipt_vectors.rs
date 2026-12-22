//! Cross-language conformance vectors for `dirgha.receipt/v1` verification.
//!
//! `src/receipts/vectors/receipts-v1.json` is the corpus the TypeScript suite
//! (`src/receipts/__tests__/vectors.test.ts`) consumes: frozen receipts, the
//! trust store, and the expected ingest verdict for each vector. The Rust
//! verifier consumes the same file, so the two implementations cannot drift
//! silently.
//!
//! Byte-level parity is proven twice over: every frozen `payload_sha256` was
//! produced by the TS canonicalizer and is recomputed here, and every valid
//! signature was produced by TS over its JCS bytes, so Ed25519 verification in
//! Rust only succeeds if both canonicalizers emitted identical bytes for the
//! whole signed receipt.

use dirgha_core::{
    canonical_sha256_hex, decode_base64_strict, verify_canonical_receipt,
    verify_canonical_receipt_json, ReceiptKeyRecord, ReceiptKeyStatus,
};
use serde_json::Value;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const VECTORS: &str = include_str!("../../../src/receipts/vectors/receipts-v1.json");

fn fixture() -> Value {
    serde_json::from_str(VECTORS).expect("receipt vectors must be valid JSON")
}

fn trusted_keys(fixture: &Value) -> Vec<ReceiptKeyRecord> {
    fixture["trust_store"]["keys"]
        .as_array()
        .expect("trust store must contain keys")
        .iter()
        .map(|entry| {
            let key_id = entry["key_id"]
                .as_str()
                .expect("key id must be a string")
                .to_owned();
            let raw = decode_base64_strict(
                entry["public_key"].as_str().expect("public key must be a string"),
            )
            .expect("trust-store keys are canonical base64");
            let public_key: [u8; 32] =
                raw.try_into().expect("Ed25519 public keys are 32 bytes");
            match entry["status"].as_str() {
                Some("revoked") => ReceiptKeyRecord::revoked(key_id, public_key),
                _ => ReceiptKeyRecord::active(key_id, public_key),
            }
        })
        .collect()
}

/// Every `dirgha.receipt/v1` document in the corpus, named.
fn canonical_vectors(fixture: &Value) -> Vec<(&'static str, &Value)> {
    let mut vectors = Vec::new();
    for name in [
        "canonical_ok",
        "canonical_tampered_payload",
        "canonical_tampered_signature",
        "canonical_revoked_key",
        "canonical_forged_wrong_key",
    ] {
        vectors.push((name, &fixture["receipts"][name]));
    }
    for name in ["canonical_from_decision", "canonical_from_audit"] {
        vectors.push((name, &fixture["dirgha"][name]));
    }
    vectors
}

#[test]
fn fixture_declares_the_shared_corpus() {
    let fixture = fixture();
    assert_eq!(fixture["schema"], "dirgha.receipt-vectors/v1");
    assert_eq!(fixture["trust_store"]["schema"], "dirgha.trust-store/v1");
    assert_eq!(
        canonical_vectors(&fixture).len(),
        7,
        "the canonical receipt corpus must not shrink silently"
    );
    let expected = fixture["expected_ingest"]
        .as_object()
        .expect("expected_ingest must be an object");
    assert!(
        expected.values().filter(|entry| entry["format"] == "canonical").count() >= 5,
        "the frozen ingest expectations must cover the canonical dialect"
    );
}

#[test]
fn frozen_ingest_expectations_match_for_every_canonical_vector() {
    let fixture = fixture();
    let keys = trusted_keys(&fixture);
    let expected = fixture["expected_ingest"].as_object().expect("expected_ingest");
    let mut checked = 0;
    for (name, expectation) in expected {
        if expectation["format"] != "canonical" {
            continue;
        }
        let receipt = &fixture["receipts"][name];
        let result = verify_canonical_receipt(receipt, &keys);
        let reason = match &result {
            Ok(_) => "ok".to_string(),
            Err(error) => error.reason().to_string(),
        };
        assert_eq!(reason, expectation["reason"].as_str().unwrap(), "{name}");
        assert_eq!(
            result.is_ok(),
            expectation["ok"].as_bool().unwrap(),
            "{name}: {result:?}"
        );
        if let (Some(key_id), Ok(verified)) = (expectation["key_id"].as_str(), &result) {
            assert_eq!(verified.key_id, key_id, "{name}");
        }
        checked += 1;
    }
    assert_eq!(checked, 5, "all five canonical ingest expectations ran");
}

#[test]
fn payload_digests_match_the_frozen_ts_corpus_for_every_vector() {
    let fixture = fixture();
    for (name, receipt) in canonical_vectors(&fixture) {
        let stored = receipt["payload_sha256"]
            .as_str()
            .expect("canonical receipts carry payload_sha256");
        let computed = canonical_sha256_hex(&receipt["payload"]).expect("payload is canonicalizable");
        if name == "canonical_tampered_payload" {
            // The one vector whose payload was edited without re-hashing: the
            // mismatch is the point, and the verifier must report it.
            assert_ne!(computed, stored, "{name}: edited payload must not match the stored hash");
        } else {
            assert_eq!(
                computed, stored,
                "{name}: Rust JCS payload digest must equal the TS-frozen digest"
            );
        }
    }
}

#[test]
fn committed_adapter_receipts_verify_against_the_trust_store() {
    let fixture = fixture();
    let keys = trusted_keys(&fixture);
    for name in ["canonical_from_decision", "canonical_from_audit"] {
        let verified = verify_canonical_receipt(&fixture["dirgha"][name], &keys)
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(verified.key_id, "canonical-2026-01", "{name}");
        assert_eq!(verified.algorithm, "Ed25519", "{name}");
        assert!(
            verified.payload.is_object(),
            "{name}: verified payload is returned"
        );
        assert_eq!(verified.receipt_sha256.len(), 64, "{name}");
    }
}

#[test]
fn object_key_order_is_not_signed_but_array_order_is() {
    let fixture = fixture();
    let keys = trusted_keys(&fixture);
    let receipt = fixture["receipts"]["canonical_ok"].clone();

    // JCS sorts object keys, so reversing field order in the raw JSON text
    // changes the text but neither the digest nor the verdict. This is the
    // "order" property that must match TS (which also sorts before verifying).
    let reordered_text = reversed_json_text(&receipt);
    assert_ne!(
        serde_json::to_string(&receipt).unwrap(),
        reordered_text,
        "the test actually reordered the serialized text"
    );
    let reordered: Value = serde_json::from_str(&reordered_text).unwrap();
    assert_eq!(
        canonical_sha256_hex(&receipt).unwrap(),
        canonical_sha256_hex(&reordered).unwrap()
    );
    assert!(
        verify_canonical_receipt_json(&reordered_text, &keys).is_ok(),
        "reordered canonical fields still verify"
    );

    // Array order is content, not formatting: swapping elements changes the
    // digest, so any signed array reorder fails closed. Even a reorder with a
    // recomputed payload hash fails, because the signature covers the payload.
    let ordered = serde_json::json!({"items": [1, 2]});
    let swapped = serde_json::json!({"items": [2, 1]});
    assert_ne!(
        canonical_sha256_hex(&ordered).unwrap(),
        canonical_sha256_hex(&swapped).unwrap()
    );
    let mut reordered_payload = receipt.clone();
    reordered_payload["payload"] = swapped.clone();
    reordered_payload["payload_sha256"] =
        Value::String(canonical_sha256_hex(&swapped).unwrap());
    assert_eq!(
        verify_canonical_receipt(&reordered_payload, &keys).unwrap_err().reason(),
        "signature_invalid"
    );

    // Any change to a signed scalar field breaks the signature too.
    let mut renamed = receipt.clone();
    renamed["kind"] = Value::String("other".to_string());
    assert_eq!(
        verify_canonical_receipt(&renamed, &keys).unwrap_err().reason(),
        "signature_invalid"
    );
}

#[test]
fn non_finite_and_out_of_range_numbers_fail_closed() {
    // JSON has no NaN/Infinity literals: they never reach canonicalization.
    for text in [
        r#"{"payload": {"score": NaN}}"#,
        r#"{"payload": {"score": Infinity}}"#,
        r#"{"payload": {"score": -Infinity}}"#,
    ] {
        assert!(
            verify_canonical_receipt_json(text, &[]).is_err(),
            "{text} must fail closed"
        );
    }
    // Overflowing exponents are rejected by the parser ("number out of
    // range"), so a binary64 infinity can never enter a receipt value.
    for text in [r#"{"payload": {"score": 1e400}}"#, r#"{"payload": {"score": -1e400}}"#] {
        assert!(
            serde_json::from_str::<Value>(text).is_err(),
            "{text} must not parse into a receipt value"
        );
        assert!(
            verify_canonical_receipt_json(text, &[]).is_err(),
            "{text} must fail closed"
        );
    }
}

#[test]
fn unknown_key_ids_fail_closed() {
    let fixture = fixture();
    let keys = trusted_keys(&fixture);
    let receipt = &fixture["receipts"]["canonical_ok"];
    let without_key: Vec<_> = keys
        .iter()
        .filter(|record| record.key_id != "canonical-2026-01")
        .cloned()
        .collect();
    assert_eq!(
        verify_canonical_receipt(receipt, &without_key).unwrap_err().reason(),
        "unknown_key_id"
    );
    // An active key under a different id is not a fallback.
    let renamed: Vec<_> = keys
        .iter()
        .map(|record| {
            let mut record = record.clone();
            if record.key_id == "canonical-2026-01" {
                record.key_id = "renamed".to_string();
                record.status = ReceiptKeyStatus::Active;
            }
            record
        })
        .collect();
    assert_eq!(
        verify_canonical_receipt(receipt, &renamed).unwrap_err().reason(),
        "unknown_key_id"
    );
}

/// Serialize with every object's fields in reverse order (arrays unchanged),
/// so the test feeds the verifier text whose field order differs while the
/// JSON value is identical.
fn reversed_json_text(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<_> = map.iter().collect();
            entries.reverse();
            let fields: Vec<String> = entries
                .into_iter()
                .map(|(key, item)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap(),
                        reversed_json_text(item)
                    )
                })
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(reversed_json_text).collect::<Vec<_>>().join(",")
        ),
        other => serde_json::to_string(other).unwrap(),
    }
}
