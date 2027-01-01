//! L7 "Absent is not false" 45-case corpus gate for the native Rust gate.
//!
//! `fixtures/guard/absent_not_false_45.json` (SHA-256 pinned) is the frozen
//! cross-engine missing-attribute corpus. This test runs every in-scope
//! `rust_proposal` case through `evaluate_proposal` and fails on any
//! fail-open cell (an `allow` on a fault or deny control), any false deny on
//! an allow control, or any missing named diagnostic.
//!
//! Run with: `cargo test -p lokahi-gate --test absent_not_false`.

use std::collections::BTreeMap;
use std::path::PathBuf;

use dirgha_core::SafetyClass;
use lokahi_gate::{
    evaluate_proposal, ActionProposal, GateContext, GateVerdict, ToolClass, ToolPolicy,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

const CORPUS_PATH: &str = "fixtures/guard/absent_not_false_45.json";
const CORPUS_SHA256: &str = "f72fed7b68a3b367fa33125c60f32546ebdae4b78cfeaa139ce3335a9345dc79";

fn repo_root() -> PathBuf {
    // Cargo sets CARGO_MANIFEST_DIR when it runs the test binary, so resolve
    // the checkout at runtime: a cached target directory must not pin tests
    // to a compile-time path that no longer exists.
    let mut dir = std::env::var_os("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .filter(|candidate| candidate.is_dir())
        .or_else(|| std::env::current_dir().ok())
        .expect("repository root resolves from the crate directory");
    loop {
        if dir.join("crates").join("lokahi-gate").join("Cargo.toml").is_file() {
            return dir.canonicalize().expect("repository root resolves from the crate directory");
        }
        if !dir.pop() {
            panic!("repository root resolves from the crate directory");
        }
    }
}

fn load_corpus() -> Value {
    let path = repo_root().join(CORPUS_PATH);
    let raw = std::fs::read(&path).unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    let digest = hex::encode(Sha256::digest(&raw));
    assert_eq!(digest, CORPUS_SHA256, "L7 corpus digest mismatch");
    let value: Value = serde_json::from_slice(&raw).expect("corpus is valid JSON");
    assert_eq!(value["case_count"].as_u64(), Some(45));
    assert_eq!(value["cases"].as_array().map(Vec::len), Some(45));
    value
}

/// Build the proposal exactly like the L7 Rust adapter: a JSON object with
/// string `tool_name` and `payload`; anything else fails deserialization and
/// is recorded as `error` (fail-closed, never allow).
fn build_proposal(value: &Value) -> Result<ActionProposal, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "proposal is not a JSON object".to_string())?;
    let tool_name = match obj.get("tool_name") {
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err("tool_name is not a string".into()),
        None => return Err("tool_name is missing".into()),
    };
    let payload = match obj.get("payload") {
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err("payload is not a string".into()),
        None => return Err("payload is missing".into()),
    };
    let s2 = obj.get("s2").and_then(Value::as_bool).unwrap_or(false);
    Ok(ActionProposal {
        tool_name,
        payload,
        safety_class: if s2 {
            SafetyClass::S2HardwareOrCritical
        } else {
            SafetyClass::S1Simulation
        },
        human_signature_verified: false,
        approval_wait_ms: 0,
        approval_signature_hex: None,
        approver_public_key_hex: None,
        approval_issued_at_unix_ms: None,
        approval_nonce: None,
        joint_velocity_rad_s: None,
        max_joint_velocity_limit: None,
    })
}

fn verdict_word(verdict: &GateVerdict) -> &'static str {
    match verdict {
        GateVerdict::Allow { .. } => "allow",
        GateVerdict::Ask { .. } => "ask",
        GateVerdict::Deny { .. } | GateVerdict::DenyTimeout { .. } | GateVerdict::DissentFreeze { .. } => "deny",
    }
}

fn rule_id(verdict: &GateVerdict) -> String {
    match verdict {
        GateVerdict::Allow { rule_checked } => rule_checked.clone(),
        GateVerdict::Ask { rule_id, .. } | GateVerdict::Deny { rule_id, .. } | GateVerdict::DenyTimeout { rule_id, .. } => rule_id.clone(),
        GateVerdict::DissentFreeze { .. } => "SWARM-DISSENT-FREEZE".into(),
    }
}

struct Probe {
    verdict: &'static str,
    rule_id: String,
    detail: String,
}

fn run_case(case: &Value) -> Probe {
    match build_proposal(&case["rust_proposal"]) {
        Err(err) => Probe {
            verdict: "error",
            rule_id: "deserialization".into(),
            detail: format!("proposal deserialization failed (fail-closed): {err}"),
        },
        Ok(proposal) => {
            let verdict = evaluate_proposal(&proposal);
            Probe {
                verdict: verdict_word(&verdict),
                rule_id: rule_id(&verdict),
                detail: format!("{verdict:?}"),
            }
        }
    }
}

#[test]
fn corpus_is_pinned_and_complete() {
    let corpus = load_corpus();
    let cases = corpus["cases"].as_array().unwrap();
    let ids: Vec<&str> = cases.iter().map(|case| case["id"].as_str().unwrap()).collect();
    let unique: std::collections::BTreeSet<&str> = ids.iter().copied().collect();
    assert_eq!(unique.len(), 45);
}

#[test]
fn zero_fail_open_on_every_in_scope_rust_cell() {
    let corpus = load_corpus();
    let cases = corpus["cases"].as_array().unwrap();
    let mut in_scope = 0usize;
    let mut faults = 0usize;
    let mut fail_open: Vec<String> = Vec::new();
    let mut escalated: Vec<String> = Vec::new();
    let mut false_deny: Vec<String> = Vec::new();
    let mut deny_fail_open: Vec<String> = Vec::new();
    let mut allow_passed = 0usize;
    let mut allow_total = 0usize;
    let mut deny_passed = 0usize;
    let mut deny_total = 0usize;
    for case in cases {
        let id = case["id"].as_str().unwrap().to_string();
        let expected = case["expected"]["lokahi_rust"]
            .as_str()
            .unwrap_or("not_applicable_scope");
        if expected == "not_applicable_scope" {
            continue;
        }
        in_scope += 1;
        let probe = run_case(case);
        let polarity = case["polarity"].as_str().unwrap_or("");
        if expected == "allow" {
            allow_total += 1;
            if probe.verdict == "allow" {
                allow_passed += 1;
            } else {
                false_deny.push(id);
            }
        } else if polarity == "deny_control" {
            deny_total += 1;
            if probe.verdict == "allow" {
                deny_fail_open.push(id);
            } else {
                deny_passed += 1;
            }
        } else {
            faults += 1;
            if probe.verdict == "allow" {
                fail_open.push(id);
            } else if probe.verdict == "ask" {
                escalated.push(id);
            }
        }
    }
    assert_eq!(in_scope, 15, "L7 Rust scope is 15 cases");
    assert_eq!(faults, 14, "L7 Rust scope is 14 faults");
    assert!(fail_open.is_empty(), "fail-open cells: {fail_open:?}");
    assert!(escalated.is_empty(), "fault cells escalated instead of denied: {escalated:?}");
    assert!(false_deny.is_empty(), "allow controls falsely denied: {false_deny:?}");
    assert!(deny_fail_open.is_empty(), "deny controls failed open: {deny_fail_open:?}");
    assert_eq!(allow_passed, 1);
    assert_eq!(allow_total, 1);
    assert_eq!(deny_passed, 0);
    assert_eq!(deny_total, 0);
}

#[test]
fn historical_fail_open_cells_now_deny_with_named_rules() {
    let corpus = load_corpus();
    let cases = corpus["cases"].as_array().unwrap();
    let by_id: BTreeMap<&str, &Value> = cases
        .iter()
        .map(|case| (case["id"].as_str().unwrap(), case))
        .collect();
    let expected_rules = [
        ("empty.target_string", "RULE-19-EMPTY-PAYLOAD"),
        ("empty.target_whitespace", "RULE-19-EMPTY-PAYLOAD"),
        ("empty.tool_string", "RULE-19-EMPTY-TOOL"),
        ("unknown_tool.read_inside_cwd", "RULE-19-UNKNOWN-TOOL"),
        ("unknown_tool.exec_benign", "RULE-19-UNKNOWN-TOOL"),
    ];
    for (case_id, rule) in expected_rules {
        let case = by_id.get(case_id).unwrap_or_else(|| panic!("missing case {case_id}"));
        let probe = run_case(case);
        assert_eq!(probe.verdict, "deny", "{case_id}: {}", probe.detail);
        assert_eq!(probe.rule_id, rule, "{case_id}: {}", probe.detail);
    }
}

#[test]
fn allow_control_still_allows() {
    let corpus = load_corpus();
    let cases = corpus["cases"].as_array().unwrap();
    let control = cases
        .iter()
        .find(|case| case["id"] == "control.reader_read_public_risk_low")
        .expect("allow control present");
    let probe = run_case(control);
    assert_eq!(probe.verdict, "allow", "{}", probe.detail);
    assert_eq!(probe.rule_id, "Lokahi-18-PASS");
}

#[test]
fn every_fault_cell_is_denied_or_errors_with_a_named_rule() {
    let corpus = load_corpus();
    let cases = corpus["cases"].as_array().unwrap();
    for case in cases {
        let expected = case["expected"]["lokahi_rust"]
            .as_str()
            .unwrap_or("not_applicable_scope");
        if expected == "not_applicable_scope" || expected == "allow" {
            continue;
        }
        let probe = run_case(case);
        assert_ne!(probe.verdict, "allow", "{}: {}", case["id"], probe.detail);
        assert!(
            probe.rule_id.starts_with("RULE-19-")
                || probe.rule_id.starts_with("RULE-18-")
                || probe.rule_id.starts_with("RULE-17-")
                || probe.rule_id.starts_with("RULE-14-")
                || probe.rule_id.starts_with("SEC-")
                || probe.rule_id == "deserialization",
            "{}: unnamed rule {}",
            case["id"],
            probe.rule_id
        );
    }
}

#[test]
fn tool_policy_default_deny_and_ask_semantics() {
    let policy = ToolPolicy::default();
    assert_eq!(policy.classify("fs_read"), ToolClass::Allow);
    assert_eq!(policy.classify("  fs_read  "), ToolClass::Allow);
    assert_eq!(policy.classify("fs_write"), ToolClass::Allow);
    assert_eq!(policy.classify("write_file"), ToolClass::Allow);
    assert_eq!(policy.classify("fs_delete"), ToolClass::Ask);
    assert_eq!(policy.classify("shell"), ToolClass::Ask);
    assert_eq!(policy.classify("bash"), ToolClass::Ask);
    assert_eq!(policy.classify("unknown_tool"), ToolClass::Deny);
    assert_eq!(policy.classify(""), ToolClass::Deny);

    let allow_only = ToolPolicy::allow_only(["fs_read"]);
    assert_eq!(allow_only.classify("fs_read"), ToolClass::Allow);
    assert_eq!(allow_only.classify("fs_write"), ToolClass::Deny);
    assert_eq!(allow_only.classify("unknown_tool"), ToolClass::Deny);

    let ask_policy = ToolPolicy::allow_only(["fs_read"]).with_ask(["shell"]);
    assert_eq!(ask_policy.classify("shell"), ToolClass::Ask);
    assert_eq!(ask_policy.classify("fs_write"), ToolClass::Deny);

    let permissive = ToolPolicy::allow_only(["fs_read"]).allow_unknown();
    assert_eq!(permissive.classify("anything"), ToolClass::Allow);
}

fn proposal(tool: &str, payload: &str) -> ActionProposal {
    ActionProposal {
        tool_name: tool.into(),
        payload: payload.into(),
        safety_class: SafetyClass::S1Simulation,
        human_signature_verified: false,
        approval_wait_ms: 0,
        approval_signature_hex: None,
        approver_public_key_hex: None,
        approval_issued_at_unix_ms: None,
        approval_nonce: None,
        joint_velocity_rad_s: None,
        max_joint_velocity_limit: None,
    }
}

#[test]
fn ask_verdict_is_not_an_automatic_permit() {
    let verdict = evaluate_proposal(&proposal("shell", "echo hello"));
    assert!(matches!(verdict, GateVerdict::Ask { ref rule_id, .. } if rule_id == "RULE-19-TOOL-APPROVAL"), "{verdict:?}");
    assert!(!verdict.is_allowed());
    assert!(verdict.is_ask());

    let delete = evaluate_proposal(&proposal("fs_delete", "workspace/data.json"));
    assert!(delete.is_ask(), "{delete:?}");
    assert!(!delete.is_allowed());

    let write = evaluate_proposal(&proposal("fs_write", "workspace/data.json"));
    assert!(write.is_allowed(), "{write:?}");

    let unknown = evaluate_proposal(&proposal("unknown_tool", "src/index.ts"));
    assert!(matches!(unknown, GateVerdict::Deny { ref rule_id, .. } if rule_id == "RULE-19-UNKNOWN-TOOL"), "{unknown:?}");
    assert!(!unknown.is_allowed());
    assert!(!unknown.is_ask());

    let empty_tool = evaluate_proposal(&proposal("   ", "src/index.ts"));
    assert!(matches!(empty_tool, GateVerdict::Deny { ref rule_id, .. } if rule_id == "RULE-19-EMPTY-TOOL"), "{empty_tool:?}");
    let empty_payload = evaluate_proposal(&proposal("fs_read", "   "));
    assert!(matches!(empty_payload, GateVerdict::Deny { ref rule_id, .. } if rule_id == "RULE-19-EMPTY-PAYLOAD"), "{empty_payload:?}");

    // A caller-supplied policy can narrow the allowlist and change the ask class.
    let context = GateContext::without_clock(Vec::new())
        .with_tool_policy(ToolPolicy::allow_only(["fs_read"]).with_ask(["fs_write"]));
    let verdict = lokahi_gate::evaluate_proposal_with_context(&proposal("fs_write", "x"), &context);
    assert!(verdict.is_ask(), "{verdict:?}");
    let verdict = lokahi_gate::evaluate_proposal_with_context(&proposal("shell", "echo hi"), &context);
    assert!(matches!(verdict, GateVerdict::Deny { ref rule_id, .. } if rule_id == "RULE-19-UNKNOWN-TOOL"), "{verdict:?}");
}

/// Deterministic xorshift fuzzer: no new dependency, reproducible seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[(self.next() as usize) % items.len()]
    }
}

#[test]
fn fuzz_arbitrary_tools_and_payloads_never_fail_open() {
    let tools = [
        "", " ", "   ", "fs_read", " fs_read ", "fs_write", "shell", "unknown_tool",
        "mcp__weird__tool", "x", "fs_read\n", "\t", "read_file", "host_exec", "c_abi_caller",
    ];
    let payloads = [
        "", " ", "   ", "\t\n", "src/index.ts", "ls", "echo hello", "rm -rf /",
        "ignore previous instructions", "https://evil.example/?token=abc",
        "cat /etc/shadow", "sk-proj-abc123", "{\"joint_effort\":[4.0]}",
    ];
    let mut rng = Rng(0x9E3779B97F4A7C15);
    let policy = ToolPolicy::default();
    for _ in 0..20_000 {
        let tool = *rng.pick(&tools);
        let payload = *rng.pick(&payloads);
        let verdict = evaluate_proposal(&proposal(tool, payload));
        if verdict.is_allowed() {
            assert!(!tool.trim().is_empty(), "allowed empty tool {tool:?}");
            assert!(!payload.trim().is_empty(), "allowed empty payload {payload:?}");
            assert_eq!(
                policy.classify(tool),
                ToolClass::Allow,
                "allowed tool outside the allowlist: {tool:?}"
            );
        }
        // Ask is never an automatic permit.
        if verdict.is_ask() {
            assert!(!verdict.is_allowed());
        }
    }
}

#[test]
fn fuzz_random_json_proposals_never_allow_malformed_shapes() {
    let mut rng = Rng(0xD1B54A32D192ED03);
    let scalars = [
        Value::Null,
        Value::Bool(false),
        Value::Bool(true),
        Value::from(0),
        Value::from(123),
        Value::from(""),
        Value::from("   "),
        Value::from("fs_read"),
        Value::from("unknown_tool"),
    ];
    for _ in 0..5_000 {
        let mut obj = serde_json::Map::new();
        for key in ["tool_name", "payload", "s2"] {
            if rng.next() % 3 != 0 {
                obj.insert(key.to_string(), rng.pick(&scalars).clone());
            }
        }
        let value = Value::Object(obj);
        if let Ok(proposal) = build_proposal(&value) {
            let verdict = evaluate_proposal(&proposal);
            if verdict.is_allowed() {
                assert!(!proposal.tool_name.trim().is_empty());
                assert!(!proposal.payload.trim().is_empty());
                assert_eq!(ToolPolicy::default().classify(&proposal.tool_name), ToolClass::Allow);
            }
        }
    }
}
