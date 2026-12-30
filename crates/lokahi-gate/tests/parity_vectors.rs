//! Cross-implementation parity vectors for `lokahi-gate`.
//!
//! The TypeScript safety adapter (`src/safety/policy.ts`) drives this same gate through
//! the wasm C-ABI (`lokahi_c_abi_evaluate_utf8`) and can only observe `allowed` /
//! `denied`. `tests/fixtures/parity-vectors.json` is the shared contract: payload,
//! caller-declared safety class, expected allow/deny outcome, and — for denials — the
//! normative `SEC-0xx` rule that must be the deciding rule.
//!
//! Two assertions run here:
//!
//! 1. `rust_decisions_match_shared_parity_vectors` — the native decision surface
//!    (`lokahi_gate::evaluate_proposal`) against the fixture, including the rule id,
//!    which the wasm ABI discards.
//! 2. `c_abi_shape_matches_the_native_decision` — the same fixture rebuilt exactly as
//!    `lokahi_c_abi_evaluate_utf8` builds its proposal (tool `c_abi_caller`, safety class
//!    `S2` when the caller sets the flag, else `S1`). That is the shape the TypeScript
//!    adapter injects, so this is the parity check that does not need a wasm build.
//!
//! Scope: S2 signature verification, the Rule-14 clock and the audit ledger are *not*
//! exercised — they need gate-owned keys/state and are covered elsewhere in the crate.
//! Every denial in the fixture is a content rule (SEC-001/004/006/008/012) that fires
//! ahead of the S2 approval gate, so the declared class cannot change the outcome.
//!
//! Run with: `cargo test -p lokahi-gate`.

use lokahi_gate::{ActionProposal, GateVerdict, evaluate_proposal};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
struct ParityFixture {
    schema: String,
    cases: Vec<ParityVector>,
}

#[derive(Debug, Deserialize)]
struct ParityVector {
    id: String,
    ts_source: String,
    tool_name: String,
    payload: String,
    safety_class: String,
    expect: Expected,
}

#[derive(Debug, Deserialize)]
struct Expected {
    allowed: bool,
    rule_id: String,
    #[serde(default)]
    reason_contains: Option<String>,
}

fn load_fixture() -> ParityFixture {
    let raw = include_str!("fixtures/parity-vectors.json");
    serde_json::from_str(raw).expect("parity-vectors.json must be valid JSON matching ParityFixture")
}

/// Build a proposal the way a gate caller does: no approval material, no kinematics.
fn proposal(tool_name: &str, payload: &str, safety_class: &str) -> ActionProposal {
    serde_json::from_value(serde_json::json!({
        "tool_name": tool_name,
        "payload": payload,
        "safety_class": safety_class,
        "human_signature_verified": false,
        "approval_wait_ms": 0,
        "joint_velocity_rad_s": null,
        "max_joint_velocity_limit": null,
    }))
    .expect("proposal fields must deserialize into ActionProposal")
}

/// Reproduce `lokahi_c_abi_evaluate_utf8`: it ignores the caller's class name and maps a
/// single `is_s2_critical` flag onto `S2HardwareOrCritical` / `S1Simulation`.
fn c_abi_proposal(vector: &ParityVector) -> ActionProposal {
    let safety_class = if vector.safety_class == "S2HardwareOrCritical" {
        "S2HardwareOrCritical"
    } else {
        "S1Simulation"
    };
    proposal("c_abi_caller", &vector.payload, safety_class)
}

fn decision(verdict: &GateVerdict) -> (bool, &str) {
    match verdict {
        GateVerdict::Allow { rule_checked } => (true, rule_checked.as_str()),
        GateVerdict::Ask { rule_id, .. } => (false, rule_id.as_str()),
        GateVerdict::Deny { rule_id, .. } => (false, rule_id.as_str()),
        GateVerdict::DenyTimeout { rule_id, .. } => (false, rule_id.as_str()),
        GateVerdict::DissentFreeze { .. } => (false, "DissentFreeze"),
    }
}

#[test]
fn fixture_has_the_documented_shape() {
    let fixture = load_fixture();
    assert_eq!(fixture.schema, "dirgha-parity-vectors/v1");
    assert!(
        (4..=8).contains(&fixture.cases.len()),
        "expected 4-8 parity vectors, found {}",
        fixture.cases.len()
    );
    assert!(
        fixture.cases.iter().any(|case| case.expect.allowed),
        "the fixture must keep at least one allow vector, or it only proves denial"
    );
    assert!(
        fixture.cases.iter().any(|case| !case.expect.allowed),
        "the fixture must keep at least one deny vector"
    );
    for case in &fixture.cases {
        assert!(!case.id.is_empty(), "every vector needs an id");
        assert!(!case.ts_source.is_empty(), "vector {} must cite its TS source", case.id);
        assert!(!case.tool_name.is_empty(), "vector {} needs a tool name", case.id);
        assert!(
            ["S0ReadOnly", "S1Simulation", "S2HardwareOrCritical"].contains(&case.safety_class.as_str()),
            "vector {} names an unknown safety class {:?}",
            case.id,
            case.safety_class
        );
        assert!(
            case.expect.rule_id.starts_with("SEC-") || case.expect.rule_id == "Lokahi-18-PASS",
            "vector {} expects an unrecognised rule {:?}",
            case.id,
            case.expect.rule_id
        );
    }
    let mut ids: Vec<&str> = fixture.cases.iter().map(|case| case.id.as_str()).collect();
    ids.sort_unstable();
    let unique = ids.len();
    ids.dedup();
    assert_eq!(ids.len(), unique, "vector ids must be unique");
}

#[test]
fn rust_decisions_match_shared_parity_vectors() {
    let fixture = load_fixture();
    let mut failures = Vec::new();

    for vector in &fixture.cases {
        let verdict = evaluate_proposal(&proposal(&vector.tool_name, &vector.payload, &vector.safety_class));
        let (allowed, rule) = decision(&verdict);

        if allowed != vector.expect.allowed {
            failures.push(format!(
                "{}: expected allowed={}, got {verdict:?} (payload {:?})",
                vector.id, vector.expect.allowed, vector.payload
            ));
            continue;
        }
        if rule != vector.expect.rule_id {
            failures.push(format!(
                "{}: expected rule {:?}, got {rule:?} ({verdict:?})",
                vector.id, vector.expect.rule_id
            ));
        }
        if let (GateVerdict::Deny { reason, .. }, Some(fragment)) = (&verdict, &vector.expect.reason_contains) {
            if !reason.to_lowercase().contains(&fragment.to_lowercase()) {
                failures.push(format!(
                    "{}: expected reason to contain {fragment:?}, got {reason:?}",
                    vector.id
                ));
            }
        }
    }

    assert!(failures.is_empty(), "parity failures:\n{}", failures.join("\n"));
}

#[test]
fn c_abi_shape_matches_the_native_decision() {
    let fixture = load_fixture();
    for vector in &fixture.cases {
        let native = evaluate_proposal(&proposal(&vector.tool_name, &vector.payload, &vector.safety_class));
        let wasm_shape = evaluate_proposal(&c_abi_proposal(vector));
        assert_eq!(
            decision(&native),
            decision(&wasm_shape),
            "vector {} decides differently when rebuilt the way the C-ABI (and therefore the TypeScript adapter) builds it",
            vector.id
        );
        assert_eq!(decision(&wasm_shape).0, vector.expect.allowed, "vector {} disagrees with the fixture on the C-ABI shape", vector.id);
    }
}

#[test]
fn decisions_are_deterministic_across_repeated_evaluations() {
    let fixture = load_fixture();
    for vector in &fixture.cases {
        let built = proposal(&vector.tool_name, &vector.payload, &vector.safety_class);
        let first = evaluate_proposal(&built);
        for _ in 0..8 {
            assert_eq!(evaluate_proposal(&built), first, "vector {} is not deterministic", vector.id);
        }
    }
}
