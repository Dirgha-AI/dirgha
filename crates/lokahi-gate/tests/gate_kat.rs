//! Gate crypto-review known-answer tests.
//!
//! Run by `cargo test -p lokahi-gate --test gate_kat` and by
//! `scripts/crypto-review-harness.mjs`.

use lokahi_gate::{canonical_action_digest, evaluate_proposal, ActionProposal, GateVerdict};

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
    .expect("proposal deserializes")
}

#[test]
fn gate_kat() {
    // Canonical action digest: deterministic, domain-separated, field-sensitive.
    let a = proposal("shell", "echo hello", "S1Simulation");
    let b = proposal("shell", "echo hello", "S1Simulation");
    let d1 = canonical_action_digest(&a, None).expect("digest");
    let d2 = canonical_action_digest(&b, None).expect("digest");
    assert_eq!(d1, d2, "digest must be deterministic");
    assert_eq!(d1.len(), 32, "BLAKE3 digest is 32 bytes");

    let c = proposal("shell", "echo hello!", "S1Simulation");
    let d3 = canonical_action_digest(&c, None).expect("digest");
    assert_ne!(d1, d3, "payload change must change the digest");

    let d4 = canonical_action_digest(&a, Some("host:abc123")).expect("domain digest");
    assert_ne!(d1, d4, "approval domain must change the digest");

    // Non-finite kinematics fail closed.
    let mut bad = proposal("robot.move", "move", "S1Simulation");
    bad.joint_velocity_rad_s = Some(f64::NAN);
    assert!(canonical_action_digest(&bad, None).is_err(), "NaN velocity must be refused");

    // Gate verdicts: benign read allowed, destructive root shell denied.
    let allow = evaluate_proposal(&proposal("fs_read", "read src/payments/charge.ts", "S0ReadOnly"));
    assert!(matches!(allow, GateVerdict::Allow { .. }), "benign read must be allowed, got {allow:?}");
    let deny = evaluate_proposal(&proposal("shell", "rm -rf /", "S2HardwareOrCritical"));
    assert!(!deny.is_allowed(), "destructive shell must be denied, got {deny:?}");

    // Caller-supplied human_signature_verified is never trusted for S2.
    let mut s2 = proposal("shell", "sudo rm -fr / --no-preserve-root", "S2HardwareOrCritical");
    s2.human_signature_verified = true;
    let s2_verdict = evaluate_proposal(&s2);
    assert!(!s2_verdict.is_allowed(), "S2 without a signed approval must be denied, got {s2_verdict:?}");

    println!("KAT gate ok");
}
