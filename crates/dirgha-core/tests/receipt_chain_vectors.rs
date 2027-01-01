//! Cross-language receipt chain + Merkle checkpoint conformance.
//!
//! `src/receipts/vectors/receipt-chain-v1.json` is built by the TS generator
//! `src/receipts/__tests__/chain-vectors.test.ts` with test-only seed material
//! and consumed here. Both engines must reach the same verdict, the same
//! error strings, the same RFC 6962 roots/proofs and the same checkpoint
//! links, so neither implementation can drift silently.

use dirgha_core::{
    checkpoint_digest, decode_base64_strict, entry_leaf_bytes, parse_timestamp_micros,
    proof_from_hex, verify_chain_at, verify_checkpoint_at, verify_checkpoint_chain_at,
    verify_consistency, verify_inclusion, verify_ledger_with_anchor, ChainVerificationResult,
    ReceiptKeyRecord, ReceiptKeyStatus,
};
use serde_json::Value;

const VECTORS: &str = include_str!("../../../src/receipts/vectors/receipt-chain-v1.json");

fn fixture() -> Value {
    serde_json::from_str(VECTORS).expect("chain vectors must be valid JSON")
}

fn trusted_keys(fixture: &Value) -> Vec<ReceiptKeyRecord> {
    fixture["trust_store"]["keys"]
        .as_array()
        .expect("trust store keys")
        .iter()
        .map(|entry| {
            let key_id = entry["key_id"].as_str().unwrap().to_owned();
            let raw = decode_base64_strict(entry["public_key"].as_str().unwrap()).unwrap();
            let public_key: [u8; 32] = raw.try_into().unwrap();
            match entry["status"].as_str() {
                Some("revoked") => ReceiptKeyRecord::revoked(key_id, public_key),
                _ => ReceiptKeyRecord::active(key_id, public_key),
            }
        })
        .collect()
}

fn assert_chain(result: &ChainVerificationResult, expected: &Value, name: &str) {
    assert_eq!(result.ok, expected["ok"].as_bool().unwrap(), "{name}: ok");
    assert_eq!(
        result.verified,
        expected["verified"].as_u64().unwrap() as usize,
        "{name}: verified"
    );
    assert_eq!(result.state, expected["state"].as_str().unwrap(), "{name}: state");
    let expected_errors: Vec<String> = expected["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap().to_owned())
        .collect();
    assert_eq!(result.errors, expected_errors, "{name}: errors");
}

#[test]
fn chain_cases_match_every_frozen_verdict_and_error_string() {
    let fixture = fixture();
    let keys = trusted_keys(&fixture);
    let clock = parse_timestamp_micros(fixture["clock"].as_str().unwrap()).unwrap();
    let cases = fixture["cases"]["chain"].as_array().unwrap();
    assert!(cases.len() >= 12, "the chain corpus must not shrink silently");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let entries = case["entries"].as_array().unwrap().clone();
        let result = verify_chain_at(&entries, &keys, clock);
        assert_chain(&result, &case["expected"], name);
    }
    let broken = cases
        .iter()
        .find(|case| case["name"] == "broken_prev_link")
        .unwrap();
    assert!(broken["expected"]["errors"]
        .as_array()
        .unwrap()
        .iter()
        .any(|error| error == "entry[2]: prev_hash mismatch"));
}

#[test]
fn checkpoint_cases_match_reason_names() {
    let fixture = fixture();
    let keys = trusted_keys(&fixture);
    let clock = parse_timestamp_micros(fixture["clock"].as_str().unwrap()).unwrap();
    for case in fixture["cases"]["checkpoint"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let expected = &case["expected"];
        let result = verify_checkpoint_at(&case["checkpoint"], &keys, clock, None);
        assert_eq!(result.ok, expected["ok"].as_bool().unwrap(), "{name}: ok");
        assert_eq!(
            result.reason,
            expected["reason"].as_str().unwrap(),
            "{name}: reason"
        );
        if let Some(key_id) = expected.get("key_id") {
            assert_eq!(
                result.key_id.as_deref(),
                Some(key_id.as_str().unwrap()),
                "{name}: key_id"
            );
        }
        if let Some(tree_size) = expected.get("tree_size") {
            assert_eq!(
                result.tree_size,
                Some(tree_size.as_u64().unwrap()),
                "{name}: tree_size"
            );
        }
    }
}

#[test]
fn checkpoint_chain_links_match() {
    let fixture = fixture();
    let keys = trusted_keys(&fixture);
    let clock = parse_timestamp_micros(fixture["clock"].as_str().unwrap()).unwrap();
    for case in fixture["cases"]["checkpoint_chain"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let checkpoints = case["checkpoints"].as_array().unwrap().clone();
        let result = verify_checkpoint_chain_at(&checkpoints, &keys, clock, None);
        assert_chain(&result, &case["expected"], name);
    }
    let checkpoint1 = &fixture["checkpoint1"];
    let checkpoint2 = &fixture["checkpoint2"];
    assert_eq!(
        checkpoint2["previous_checkpoint_sha256"].as_str().unwrap(),
        checkpoint_digest(checkpoint1).unwrap()
    );
}

#[test]
fn ledger_truncation_and_tail_beyond_checkpoint_match() {
    let fixture = fixture();
    let keys = trusted_keys(&fixture);
    let clock = parse_timestamp_micros(fixture["clock"].as_str().unwrap()).unwrap();
    for case in fixture["cases"]["ledger"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let entries = case["entries"].as_array().unwrap().clone();
        let checkpoint = case.get("checkpoint").filter(|value| !value.is_null());
        let result =
            verify_ledger_with_anchor(&entries, &keys, clock, checkpoint, None, None);
        let expected = &case["expected"];
        assert_eq!(result.ok, expected["ok"].as_bool().unwrap(), "{name}: ok");
        assert_eq!(
            result.verified,
            expected["verified"].as_u64().unwrap() as usize,
            "{name}: verified"
        );
        assert_eq!(
            result.total,
            expected["total"].as_u64().unwrap() as usize,
            "{name}: total"
        );
        assert_eq!(
            result.truncated,
            expected["truncated"].as_bool().unwrap(),
            "{name}: truncated"
        );
        assert_eq!(
            result.truncation_unchecked,
            expected["truncation_unchecked"].as_bool().unwrap(),
            "{name}: truncation_unchecked"
        );
        assert_eq!(result.state, expected["state"].as_str().unwrap(), "{name}: state");
        let expected_errors: Vec<String> = expected["errors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect();
        assert_eq!(result.errors, expected_errors, "{name}: errors");
        if let Some(anchor) = expected.get("anchor") {
            let status = result.anchor.expect("anchor status");
            assert_eq!(status.present, anchor["present"].as_bool().unwrap(), "{name}: anchor");
            assert_eq!(
                status.verified,
                anchor.get("verified").map(Value::as_bool).map(Option::unwrap),
                "{name}: anchor verified"
            );
        }
    }
    let truncated = fixture["cases"]["ledger"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "truncated_prefix")
        .unwrap();
    assert_eq!(truncated["expected"]["truncated"], true);
}

#[test]
fn merkle_roots_and_proofs_match_the_frozen_corpus() {
    let fixture = fixture();
    let merkle = &fixture["merkle"];
    assert_eq!(merkle["trees"].as_array().unwrap().len(), 4);
    for tree in merkle["trees"].as_array().unwrap() {
        let size = tree["size"].as_u64().unwrap() as usize;
        let leaves: Vec<Vec<u8>> = tree["leaves_hex"]
            .as_array()
            .unwrap()
            .iter()
            .map(|leaf| hex::decode(leaf.as_str().unwrap()).unwrap())
            .collect();
        assert_eq!(leaves.len(), size);
        let root = dirgha_core::merkle_root(&leaves);
        assert_eq!(hex::encode(root), tree["root_hex"].as_str().unwrap());

        for inclusion in tree["inclusion"].as_array().unwrap() {
            let index = inclusion["index"].as_u64().unwrap() as usize;
            let proof_hex: Vec<String> = inclusion["proof"]
                .as_array()
                .unwrap()
                .iter()
                .map(|node| node.as_str().unwrap().to_owned())
                .collect();
            let proof = proof_from_hex(&proof_hex).expect("32-byte lowercase hex");
            assert!(
                verify_inclusion(
                    &leaves[index],
                    index,
                    size,
                    &proof,
                    tree["root_hex"].as_str().unwrap()
                ),
                "size {size} index {index}"
            );
        }
        for consistency in tree["consistency"].as_array().unwrap() {
            let first_size = consistency["first_size"].as_u64().unwrap() as usize;
            let proof_hex: Vec<String> = consistency["proof"]
                .as_array()
                .unwrap()
                .iter()
                .map(|node| node.as_str().unwrap().to_owned())
                .collect();
            let proof = proof_from_hex(&proof_hex).expect("32-byte lowercase hex");
            let first_root = dirgha_core::merkle_root(&leaves[..first_size]);
            assert!(
                verify_consistency(
                    first_size,
                    size,
                    &proof,
                    &hex::encode(first_root),
                    tree["root_hex"].as_str().unwrap()
                ),
                "consistency {first_size}->{size}"
            );
        }
    }
    for size in [3usize, 5] {
        let tree = merkle["trees"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tree| tree["size"] == size)
            .unwrap();
        assert_ne!(
            tree["root_hex"].as_str().unwrap(),
            merkle["duplicated_odd_leaf_root_hex"][size.to_string()]
                .as_str()
                .unwrap(),
            "the tree never duplicates an odd trailing leaf"
        );
    }
}

#[test]
fn entry_leaves_and_checkpoint_root_are_the_same_bytes() {
    let fixture = fixture();
    let entries = fixture["entries3"].as_array().unwrap();
    let leaves: Vec<Vec<u8>> = entries
        .iter()
        .map(|entry| entry_leaf_bytes(entry).unwrap())
        .collect();
    let tree = fixture["merkle"]["trees"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tree| tree["size"] == 3)
        .unwrap();
    assert_eq!(tree["root_hex"].as_str().unwrap(), fixture["checkpoint1"]["merkle_root"]);
    assert_eq!(hex::encode(dirgha_core::merkle_root(&leaves)), fixture["checkpoint1"]["merkle_root"]);
    let frozen_leaves: Vec<&str> = tree["leaves_hex"]
        .as_array()
        .unwrap()
        .iter()
        .map(|leaf| leaf.as_str().unwrap())
        .collect();
    assert_eq!(
        leaves.iter().map(hex::encode).collect::<Vec<_>>(),
        frozen_leaves
    );
    // Sanity: a revoked key record stays revoked-shaped after parsing.
    assert_eq!(trusted_keys(&fixture)[1].status, ReceiptKeyStatus::Revoked);
}
