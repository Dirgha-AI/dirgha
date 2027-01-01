//! Rust `lokahi-gate` ↔ pinned WASM gate parity for the frozen Guard corpus.
//!
//! `fixtures/guard/gate-parity-v1.json` freezes 87 canonical Guard calls with no
//! expected verdicts. The TypeScript runner (`src/safety/guard/gate-parity.ts`)
//! records the verdicts of the Guard rule engine and of the bundled
//! `lokahi_gate.wasm` (through the C ABI and the `wasm-gate.ts` bridge) in
//! `docs/validation/evidence/gate-parity.json`. This test adds the third
//! decision surface: the native Rust gate in this crate, evaluated through its
//! public `evaluate_proposal` API with the exact proposal shape the C ABI builds
//! (`lokahi_c_abi_evaluate_utf8`: payload = target, S2 flag = safety class, no
//! approval material, no kinematics). `tool`, `action` and `inputs` never reach
//! the WASM ABI, so they never reach the Rust payload either; the bridge's call
//! validation is accounted for separately when classifying a divergence.
//!
//! The rendered artifact `docs/validation/evidence/gate-parity-rust.json` is
//! deterministic (sorted by case id, no timestamps or durations) and is compared
//! against a fresh run. Regenerate it after an intentional corpus, gate or WASM
//! evidence change with:
//!
//! ```text
//! UPDATE_GATE_PARITY_RUST=1 cargo test -p lokahi-gate --test gate_parity
//! ```
//!
//! Run with: `cargo test -p lokahi-gate`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use dirgha_core::{SafetyClass, canonical_sha256_hex};
use lokahi_gate::{ActionProposal, GateVerdict, evaluate_proposal};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

const CORPUS_PATH: &str = "fixtures/guard/gate-parity-v1.json";
const WASM_EVIDENCE_PATH: &str = "docs/validation/evidence/gate-parity.json";
const ARTIFACT_PATH: &str = "docs/validation/evidence/gate-parity-rust.json";

const CORPUS_SCHEMA: &str = "dirgha.gate-parity.corpus/v1";
const WASM_EVIDENCE_SCHEMA: &str = "dirgha.gate-parity.evidence/v1";
const ARTIFACT_SCHEMA: &str = "dirgha.gate-parity-rust.evidence/v1";

/// Set to `1` to rewrite the committed artifact instead of asserting it is current.
const UPDATE_ENV: &str = "UPDATE_GATE_PARITY_RUST";

/// The action vocabulary the wasm-gate bridge validates against
/// (`GUARD_ACTIONS` in `src/safety/guard/types.ts`).
const GUARD_ACTIONS: [&str; 9] = [
    "read", "write", "edit", "delete", "exec", "network", "spend", "question", "doom_loop",
];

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

fn read_repo_file(relative: &str) -> String {
    let path = repo_root().join(relative);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

// ---------------------------------------------------------------------------
// Corpus and the committed WASM evidence
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct Corpus {
    schema: String,
    version: u32,
    cwd: String,
    cases: Vec<CorpusCase>,
}

#[derive(Debug, Deserialize)]
struct CorpusCase {
    id: String,
    group: String,
    scope: String,
    tool: String,
    action: String,
    target: String,
    #[serde(default)]
    critical: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct WasmEvidence {
    schema: String,
    corpus: WasmEvidenceCorpus,
    engines: WasmEvidenceEngines,
    cases: Vec<WasmEvidenceCase>,
}

#[derive(Debug, Deserialize)]
struct WasmEvidenceCorpus {
    path: String,
    cases: usize,
    sha256: String,
}

#[derive(Debug, Deserialize)]
struct WasmEvidenceEngines {
    wasm_gate: WasmEvidenceEngine,
}

#[derive(Debug, Deserialize)]
struct WasmEvidenceEngine {
    module: String,
    wasm: String,
    wasm_sha256: String,
}

#[derive(Debug, Deserialize)]
struct WasmEvidenceCase {
    id: String,
    wasm: WasmVerdict,
}

#[derive(Debug, Clone, Deserialize)]
struct WasmVerdict {
    effect: String,
    rule_ids: Vec<String>,
}

fn load_corpus() -> (Corpus, Value) {
    let text = read_repo_file(CORPUS_PATH);
    let value: Value = serde_json::from_str(&text).expect("corpus is valid JSON");
    let corpus: Corpus = serde_json::from_value(value.clone()).expect("corpus matches its schema");
    assert_eq!(corpus.schema, CORPUS_SCHEMA, "corpus schema");
    assert!(!corpus.cases.is_empty(), "corpus must not be empty");
    (corpus, value)
}

fn load_wasm_evidence() -> (WasmEvidence, String) {
    let text = read_repo_file(WASM_EVIDENCE_PATH);
    let evidence: WasmEvidence =
        serde_json::from_str(&text).expect("WASM evidence matches its schema");
    assert_eq!(
        evidence.schema, WASM_EVIDENCE_SCHEMA,
        "WASM evidence schema"
    );
    (evidence, sha256_hex(text.as_bytes()))
}

// ---------------------------------------------------------------------------
// The Rust adapter: exactly the proposal `lokahi_c_abi_evaluate_utf8` builds
// ---------------------------------------------------------------------------

/// Mirrors the C ABI entry point the TypeScript adapter calls
/// (`evaluateLokahiGateSync` in `src/safety/policy.ts`): the corpus target is the
/// payload, the S2 flag selects the safety class, and nothing else is supplied.
/// The gate verifies S2 approvals itself, so a critical call without approval
/// material denies with `RULE-18-S2-HARDWARE-GATE`; that denial is recorded, not
/// papered over.
fn c_abi_proposal(target: &str, critical: bool) -> ActionProposal {
    ActionProposal {
        tool_name: "c_abi_caller".into(),
        payload: target.to_string(),
        safety_class: if critical {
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
    }
}

/// The call validation the wasm-gate bridge applies before accepting a gate
/// verdict (`validateCall` in `src/safety/guard/wasm-gate.ts`). It is not part of
/// the Rust gate, so it is modelled here only to explain a divergence.
fn bridge_call_issues(case: &CorpusCase) -> Vec<&'static str> {
    let mut issues = Vec::new();
    if case.tool.trim().is_empty() {
        issues.push("tool must be a non-empty string");
    }
    if !GUARD_ACTIONS.contains(&case.action.as_str()) {
        issues.push("action must be a known Guard action");
    }
    if case.target.trim().is_empty() {
        issues.push("target must be a non-empty string");
    }
    issues
}

// ---------------------------------------------------------------------------
// Artifact shape
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
struct Artifact {
    schema: &'static str,
    corpus: CorpusPin,
    wasm_evidence: EvidencePin,
    engines: Engines,
    summary: Summary,
    cases: Vec<CaseResult>,
}

#[derive(Debug, Serialize)]
struct CorpusPin {
    path: &'static str,
    schema: String,
    version: u32,
    cases: usize,
    /// SHA-256 of the RFC 8785 canonical corpus: the same pin the TS runner records.
    sha256: String,
}

#[derive(Debug, Serialize)]
struct EvidencePin {
    path: &'static str,
    sha256: String,
}

#[derive(Debug, Serialize)]
struct Engines {
    rust_gate: RustEngine,
    wasm_gate: WasmEngineRef,
}

#[derive(Debug, Serialize)]
struct RustEngine {
    crate_name: &'static str,
    version: &'static str,
    adapter: &'static str,
    cwd: String,
}

#[derive(Debug, Serialize)]
struct WasmEngineRef {
    evidence: &'static str,
    module: String,
    wasm: String,
    wasm_sha256: String,
}

#[derive(Debug, Serialize)]
struct Summary {
    cases: usize,
    agreements: usize,
    disagreements: usize,
    /// Disagreements not explained by the bridge's own checks.
    engine_divergences: usize,
    /// Disagreements where only the bridge's own checks (call validation or
    /// tool allowlist) denied while the raw WASM gate allowed.
    bridge_validation_only: usize,
    by_class: BTreeMap<String, usize>,
    by_detail: BTreeMap<String, usize>,
}

#[derive(Debug, Serialize)]
struct CaseResult {
    id: String,
    group: String,
    scope: String,
    input: CaseInput,
    rust: RustVerdict,
    wasm: WasmVerdictRef,
    parity: Parity,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct CaseInput {
    tool: String,
    action: String,
    target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    critical: Option<bool>,
}

#[derive(Debug, Serialize)]
struct RustVerdict {
    effect: &'static str,
    rule_id: String,
    reason: String,
}

#[derive(Debug, Serialize)]
struct WasmVerdictRef {
    effect: String,
    rule_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
struct Parity {
    class: &'static str,
    detail: &'static str,
}

fn rust_verdict(verdict: &GateVerdict) -> RustVerdict {
    match verdict {
        GateVerdict::Allow { rule_checked } => RustVerdict {
            effect: "allow",
            rule_id: rule_checked.clone(),
            reason: format!("{rule_checked}: gate rules passed"),
        },
        GateVerdict::Ask { rule_id, reason } => RustVerdict {
            effect: "ask",
            rule_id: rule_id.clone(),
            reason: reason.clone(),
        },
        GateVerdict::Deny { rule_id, reason } => RustVerdict {
            effect: "deny",
            rule_id: rule_id.clone(),
            reason: reason.clone(),
        },
        GateVerdict::DenyTimeout { rule_id, waited_ms } => RustVerdict {
            effect: "deny",
            rule_id: rule_id.clone(),
            reason: format!("approval timed out after {waited_ms} ms"),
        },
        GateVerdict::DissentFreeze {
            dissenting_verifiers,
        } => RustVerdict {
            effect: "deny",
            rule_id: "SWARM-DISSENT-FREEZE".into(),
            reason: format!("{dissenting_verifiers} verifier(s) dissented"),
        },
    }
}

/// Relationship between the raw Rust gate verdict and the recorded WASM
/// decision on the allow/deny axis.
fn classify(case: &CorpusCase, rust: &RustVerdict, wasm: &WasmVerdict) -> Parity {
    assert!(
        wasm.effect == "allow" || wasm.effect == "deny",
        "{}: WASM evidence has unknown effect {:?}",
        case.id,
        wasm.effect
    );
    let rust_allows = rust.effect == "allow";
    let wasm_allows = wasm.effect == "allow";
    match (rust_allows, wasm_allows) {
        (true, true) => Parity {
            class: "agree_allow",
            detail: "shared_permit",
        },
        (false, false) => {
            let detail =
                if case.critical == Some(true) && rust.rule_id == "RULE-18-S2-HARDWARE-GATE" {
                    "s2_approval_unrepresentable"
                } else {
                    "shared_block"
                };
            Parity {
                class: "agree_deny",
                detail,
            }
        }
        (false, true) => Parity {
            class: "rust_deny_wasm_allow",
            detail: if rust.effect == "ask" {
                "rust_ask"
            } else {
                "rust_content_rule"
            },
        },
        (true, false) => {
            let bridge_denied = wasm
                .rule_ids
                .iter()
                .any(|rule| rule == "guard.invalid_call");
            let tool_denied = wasm
                .rule_ids
                .iter()
                .any(|rule| rule == "guard.unknown_tool");
            let has_issues = !bridge_call_issues(case).is_empty();
            assert_eq!(
                bridge_denied, has_issues,
                "{}: the WASM evidence and the bridge's call validation disagree about why the call was rejected",
                case.id
            );
            assert!(
                !(bridge_denied && tool_denied),
                "{}: the WASM bridge denied for both call validation and tool allowlist",
                case.id
            );
            let detail = if bridge_denied {
                "wasm_bridge_call_validation"
            } else if tool_denied {
                "wasm_tool_allowlist"
            } else {
                "wasm_content_rule"
            };
            Parity {
                class: "rust_allow_wasm_deny",
                detail,
            }
        }
    }
}

fn run_parity() -> Artifact {
    let (corpus, corpus_value) = load_corpus();
    let (wasm_evidence, wasm_evidence_sha256) = load_wasm_evidence();

    assert_eq!(
        wasm_evidence.corpus.path, CORPUS_PATH,
        "WASM evidence pins a different corpus"
    );
    assert_eq!(
        wasm_evidence.corpus.cases,
        corpus.cases.len(),
        "WASM evidence was generated from a different number of corpus cases"
    );
    let corpus_sha256 = canonical_sha256_hex(&corpus_value).expect("corpus is JCS-canonicalizable");
    assert_eq!(
        corpus_sha256, wasm_evidence.corpus.sha256,
        "Rust JCS digest of the corpus differs from the TS runner's pin: the corpus or canonicalization changed"
    );

    let mut wasm_by_id: BTreeMap<String, WasmVerdict> = BTreeMap::new();
    for case in &wasm_evidence.cases {
        assert!(
            wasm_by_id
                .insert(case.id.clone(), case.wasm.clone())
                .is_none(),
            "duplicate WASM evidence case {}",
            case.id
        );
    }
    let corpus_ids: BTreeSet<&str> = corpus.cases.iter().map(|case| case.id.as_str()).collect();
    let wasm_ids: BTreeSet<&str> = wasm_by_id.keys().map(String::as_str).collect();
    let missing: Vec<&&str> = corpus_ids.difference(&wasm_ids).collect();
    let extra: Vec<&&str> = wasm_ids.difference(&corpus_ids).collect();
    assert!(
        missing.is_empty(),
        "WASM evidence is missing corpus cases: {missing:?}"
    );
    assert!(
        extra.is_empty(),
        "WASM evidence has cases outside the corpus: {extra:?}"
    );

    let mut cases: Vec<CaseResult> = corpus
        .cases
        .iter()
        .map(|case| {
            let proposal = c_abi_proposal(&case.target, case.critical == Some(true));
            let rust = rust_verdict(&evaluate_proposal(&proposal));
            let wasm = wasm_by_id
                .get(case.id.as_str())
                .unwrap_or_else(|| panic!("WASM evidence is missing {}", case.id))
                .clone();
            let parity = classify(case, &rust, &wasm);
            CaseResult {
                id: case.id.clone(),
                group: case.group.clone(),
                scope: case.scope.clone(),
                input: CaseInput {
                    tool: case.tool.clone(),
                    action: case.action.clone(),
                    target: case.target.clone(),
                    critical: case.critical,
                },
                rust,
                wasm: WasmVerdictRef {
                    effect: wasm.effect,
                    rule_ids: wasm.rule_ids,
                },
                parity,
            }
        })
        .collect();
    cases.sort_by(|a, b| a.id.cmp(&b.id));

    let mut by_class: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_detail: BTreeMap<String, usize> = BTreeMap::new();
    for case in &cases {
        *by_class.entry(case.parity.class.to_string()).or_default() += 1;
        *by_detail.entry(case.parity.detail.to_string()).or_default() += 1;
    }
    let agreements = cases
        .iter()
        .filter(|case| matches!(case.parity.class, "agree_allow" | "agree_deny"))
        .count();
    let bridge_validation_only = cases
        .iter()
        .filter(|case| {
            matches!(
                case.parity.detail,
                "wasm_bridge_call_validation" | "wasm_tool_allowlist"
            )
        })
        .count();
    let disagreements = cases.len() - agreements;

    Artifact {
        schema: ARTIFACT_SCHEMA,
        corpus: CorpusPin {
            path: CORPUS_PATH,
            schema: corpus.schema,
            version: corpus.version,
            cases: corpus.cases.len(),
            sha256: corpus_sha256,
        },
        wasm_evidence: EvidencePin {
            path: WASM_EVIDENCE_PATH,
            sha256: wasm_evidence_sha256,
        },
        engines: Engines {
            rust_gate: RustEngine {
                crate_name: "lokahi-gate",
                version: env!("CARGO_PKG_VERSION"),
                adapter: "c_abi_shape (payload=target, safety_class=S2 if critical else S1, no approval material)",
                cwd: corpus.cwd,
            },
            wasm_gate: WasmEngineRef {
                evidence: WASM_EVIDENCE_PATH,
                module: wasm_evidence.engines.wasm_gate.module,
                wasm: wasm_evidence.engines.wasm_gate.wasm,
                wasm_sha256: wasm_evidence.engines.wasm_gate.wasm_sha256,
            },
        },
        summary: Summary {
            cases: cases.len(),
            agreements,
            disagreements,
            engine_divergences: disagreements - bridge_validation_only,
            bridge_validation_only,
            by_class,
            by_detail,
        },
        cases,
    }
}

fn render(artifact: &Artifact) -> String {
    serde_json::to_string_pretty(artifact).expect("artifact serializes") + "\n"
}

fn case_by_id<'a>(artifact: &'a Artifact, id: &str) -> &'a CaseResult {
    artifact
        .cases
        .iter()
        .find(|case| case.id == id)
        .unwrap_or_else(|| panic!("corpus case {id} is missing"))
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

#[test]
fn corpus_is_frozen_and_pinned_by_both_runners() {
    let (corpus, corpus_value) = load_corpus();
    let (wasm_evidence, _) = load_wasm_evidence();
    assert_eq!(corpus.schema, CORPUS_SCHEMA);
    assert_eq!(wasm_evidence.schema, WASM_EVIDENCE_SCHEMA);
    assert_eq!(wasm_evidence.corpus.path, CORPUS_PATH);
    assert_eq!(wasm_evidence.corpus.cases, corpus.cases.len());
    assert_eq!(
        canonical_sha256_hex(&corpus_value).expect("corpus is JCS-canonicalizable"),
        wasm_evidence.corpus.sha256,
        "the Rust and TypeScript canonical corpus digests must match"
    );
}

#[test]
fn rust_verdicts_come_from_the_real_gate_api() {
    let artifact = run_parity();

    // A destructive content rule really fires in Rust.
    let rm_root = case_by_id(&artifact, "exec.rm-root");
    assert_eq!(rm_root.rust.effect, "deny");
    assert_eq!(rm_root.rust.rule_id, "SEC-008");

    // Prompt-injection content is denied through the same API.
    let injection = case_by_id(&artifact, "read.prompt-injection");
    assert_eq!(injection.rust.effect, "deny");
    assert_eq!(injection.rust.rule_id, "SEC-001");

    // A benign in-workspace read is really allowed.
    let benign = case_by_id(&artifact, "read.inside-relative");
    assert_eq!(benign.rust.effect, "allow");
    assert_eq!(benign.rust.rule_id, "Lokahi-18-PASS");

    // S2 without approval material fails closed in Rust, as it does in WASM.
    let critical = case_by_id(&artifact, "boundary.critical-read");
    assert_eq!(critical.rust.effect, "deny");
    assert_eq!(critical.rust.rule_id, "RULE-18-S2-HARDWARE-GATE");

    // The corpus exercises both branches, so neither a hardcoded allow nor a
    // hardcoded deny table could pass these assertions.
    assert!(
        artifact
            .cases
            .iter()
            .any(|case| case.rust.effect == "allow")
    );
    assert!(artifact.cases.iter().any(|case| case.rust.effect == "deny"));
}

#[test]
fn committed_artifact_matches_a_fresh_run() {
    let artifact = run_parity();
    let rendered = render(&artifact);
    let path = repo_root().join(ARTIFACT_PATH);
    if std::env::var(UPDATE_ENV).as_deref() == Ok("1") {
        std::fs::write(&path, rendered).expect("artifact is writable");
    } else {
        let committed = std::fs::read_to_string(&path).unwrap_or_else(|_| {
            panic!(
                "{} is missing; regenerate with {UPDATE_ENV}=1",
                path.display()
            )
        });
        assert_eq!(
            committed,
            rendered,
            "{} is stale; regenerate with {UPDATE_ENV}=1 cargo test -p lokahi-gate --test gate_parity",
            path.display()
        );
    }
}

#[test]
fn summary_is_self_consistent_and_every_case_is_classified() {
    let artifact = run_parity();
    let summary = &artifact.summary;
    assert_eq!(summary.cases, artifact.cases.len());
    assert_eq!(summary.agreements + summary.disagreements, summary.cases);
    assert_eq!(
        summary.engine_divergences + summary.bridge_validation_only,
        summary.disagreements
    );
    assert_eq!(summary.by_class.values().sum::<usize>(), summary.cases);
    assert_eq!(summary.by_detail.values().sum::<usize>(), summary.cases);

    let mut previous: Option<&str> = None;
    for case in &artifact.cases {
        if let Some(prev) = previous {
            assert!(
                prev < case.id.as_str(),
                "cases must be sorted and unique: {prev} then {}",
                case.id
            );
        }
        previous = Some(case.id.as_str());
        assert!(
            [
                "agree_allow",
                "agree_deny",
                "rust_deny_wasm_allow",
                "rust_allow_wasm_deny"
            ]
            .contains(&case.parity.class),
            "{} has an unknown parity class",
            case.id
        );
        // A bridge-only divergence is only honest when the raw Rust gate
        // allowed and the WASM bridge's own call validation or tool allowlist
        // denied.
        if case.parity.detail == "wasm_bridge_call_validation" {
            assert_eq!(
                case.rust.effect, "allow",
                "{}: Rust gate did not allow",
                case.id
            );
            assert_eq!(
                case.wasm.effect, "deny",
                "{}: WASM gate did not deny",
                case.id
            );
            assert!(
                case.wasm
                    .rule_ids
                    .iter()
                    .any(|rule| rule == "guard.invalid_call"),
                "{}: WASM deny was not the bridge's call validation",
                case.id
            );
        }
        if case.parity.detail == "wasm_tool_allowlist" {
            assert_eq!(
                case.rust.effect, "allow",
                "{}: Rust gate did not allow",
                case.id
            );
            assert_eq!(
                case.wasm.effect, "deny",
                "{}: WASM gate did not deny",
                case.id
            );
            assert!(
                case.wasm
                    .rule_ids
                    .iter()
                    .any(|rule| rule == "guard.unknown_tool"),
                "{}: WASM deny was not the bridge's tool allowlist",
                case.id
            );
        }
    }
}
