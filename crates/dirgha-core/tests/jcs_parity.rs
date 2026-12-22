//! Cross-language parity vectors for RFC 8785 JCS.
//!
//! `fixtures/receipts/jcs-parity-v1.json` is the single corpus shared with the
//! TypeScript canonicalizer: `src/receipts/__tests__/jcs-parity.test.ts`
//! asserts the same canonical string and SHA-256 for every case, so the two
//! implementations cannot drift silently. The fixture also states the known
//! divergence (TS `JSON.stringify` control-character escapes) that keeps C0
//! controls out of the shared corpus; the RFC form is covered by unit tests in
//! `crates/dirgha-core/src/jcs.rs`.

use dirgha_core::{canonical_sha256_hex, canonicalize_jcs};
use serde_json::Value;
use std::collections::BTreeSet;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const PARITY_FIXTURE: &str = include_str!("../../../fixtures/receipts/jcs-parity-v1.json");

fn fixture() -> Value {
    serde_json::from_str(PARITY_FIXTURE).expect("parity fixture must be valid JSON")
}

fn vectors(fixture: &Value) -> &[Value] {
    fixture["vectors"]
        .as_array()
        .expect("parity fixture must contain a vectors array")
}

#[test]
fn fixture_declares_the_agreed_schema() {
    let fixture = fixture();
    assert_eq!(fixture["schema"], "dirgha.jcs-parity/v1");
    assert_eq!(fixture["rfc"], "RFC 8785");
    assert!(
        fixture["knownDivergences"]
            .as_array()
            .is_some_and(|divergences| !divergences.is_empty()),
        "the fixture must state the known TS/Rust divergences"
    );
    assert!(
        vectors(&fixture).len() >= 20,
        "the parity corpus must not shrink silently"
    );
}

#[test]
fn every_vector_canonicalizes_and_digests_byte_identically() {
    let fixture = fixture();
    let mut names = BTreeSet::new();
    for vector in vectors(&fixture) {
        let name = vector["name"]
            .as_str()
            .expect("vector name must be a string");
        assert!(
            names.insert(name.to_owned()),
            "duplicate vector name {name}"
        );
        let input = &vector["input"];
        let expected = vector["canonical"]
            .as_str()
            .expect("vector canonical must be a string");
        let expected_sha = vector["sha256"]
            .as_str()
            .expect("vector sha256 must be a string");

        assert_eq!(
            canonicalize_jcs(input).expect("vector input is canonicalizable"),
            expected,
            "{name}: canonical bytes"
        );
        assert_eq!(
            canonical_sha256_hex(input).expect("vector input is canonicalizable"),
            expected_sha,
            "{name}: receipt digest"
        );

        // The frozen canonical form is a fixed point: reparsing it and
        // canonicalizing again reproduces it, and its digest matches.
        let reparsed: Value = serde_json::from_str(expected).expect("canonical form is valid JSON");
        assert_eq!(
            canonicalize_jcs(&reparsed).expect("canonical form is canonicalizable"),
            expected,
            "{name}: canonical form must be idempotent"
        );
        assert_eq!(
            canonical_sha256_hex(&reparsed).expect("canonical form is canonicalizable"),
            expected_sha,
            "{name}: digest of the canonical form"
        );
    }
}
