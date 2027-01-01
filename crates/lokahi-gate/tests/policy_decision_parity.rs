//! Rust `lokahi-gate` ↔ Python permission engine parity for the frozen
//! policy-decision corpus.
//!
//! `fixtures/policy-decision/parity-v1.json` freezes 72 contract requests
//! (`dirgha.policy-decision.request/v1`) with no expected verdicts. The Python
//! runner (`app_server/test_policy_decision.py`) records the Python permission
//! engine's decisions in
//! `docs/validation/evidence/policy-decision-parity-python.json`. This test
//! adds the Rust decision surface: it evaluates every request through
//! `lokahi_gate::policy_decision::evaluate_policy_decision`, compares the
//! result with the recorded Python decision, classifies the relationship and
//! renders `docs/validation/evidence/policy-decision-parity-rust.json`.
//!
//! The rendered artifact is deterministic (sorted by case id, no timestamps or
//! durations) and is compared against a fresh run. Regenerate it after an
//! intentional corpus, gate or Python evidence change with:
//!
//! ```text
//! UPDATE_POLICY_DECISION_PARITY_RUST=1 cargo test -p lokahi-gate --test policy_decision_parity
//! ```
//!
//! Run with: `cargo test -p lokahi-gate`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use dirgha_core::{canonical_sha256_hex, SafetyClass};
use lokahi_gate::policy_decision::{
    evaluate_policy_decision, PolicyDecision, PolicyDecisionRequest, PolicyMode,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

const CORPUS_PATH: &str = "fixtures/policy-decision/parity-v1.json";
const PYTHON_EVIDENCE_PATH: &str = "docs/validation/evidence/policy-decision-parity-python.json";
const ARTIFACT_PATH: &str = "docs/validation/evidence/policy-decision-parity-rust.json";

const CORPUS_SCHEMA: &str = "dirgha.policy-decision-parity.corpus/v1";
const PYTHON_EVIDENCE_SCHEMA: &str = "dirgha.policy-decision-parity.python-evidence/v1";
const ARTIFACT_SCHEMA: &str = "dirgha.policy-decision-parity.rust-evidence/v1";

/// Set to `1` to rewrite the committed artifact instead of asserting it is current.
const UPDATE_ENV: &str = "UPDATE_POLICY_DECISION_PARITY_RUST";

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
// Corpus and the committed Python evidence
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct Corpus {
    schema: String,
    version: u32,
    note: String,
    cases: Vec<CorpusCase>,
}

#[derive(Debug, Deserialize)]
struct CorpusCase {
    id: String,
    group: String,
    scope: String,
    notes: String,
    request: PolicyDecisionRequest,
}

#[derive(Debug, Deserialize)]
struct PythonEvidence {
    schema: String,
    corpus: CorpusPin,
    engine: PythonEngineRef,
    summary: PythonSummary,
    cases: Vec<PythonEvidenceCase>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct CorpusPin {
    path: String,
    schema: String,
    version: u32,
    cases: usize,
    sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct PythonEngineRef {
    module: String,
    class: String,
    adapter: String,
}

#[derive(Debug, Deserialize)]
struct PythonSummary {
    cases: usize,
    by_effect: BTreeMap<String, usize>,
    by_rule: BTreeMap<String, usize>,
}

#[derive(Debug, Deserialize)]
struct PythonEvidenceCase {
    id: String,
    python: PythonDecision,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
struct PythonDecision {
    effect: String,
    reason: String,
    rule_id: String,
}

fn load_corpus() -> (Corpus, Value) {
    let text = read_repo_file(CORPUS_PATH);
    let value: Value = serde_json::from_str(&text).expect("corpus is valid JSON");
    let corpus: Corpus = serde_json::from_value(value.clone()).expect("corpus matches its schema");
    assert_eq!(corpus.schema, CORPUS_SCHEMA, "corpus schema");
    assert_eq!(corpus.version, 1, "corpus version");
    assert!(!corpus.note.trim().is_empty(), "corpus note");
    assert!(!corpus.cases.is_empty(), "corpus must not be empty");
    (corpus, value)
}

fn load_python_evidence() -> (PythonEvidence, String) {
    let text = read_repo_file(PYTHON_EVIDENCE_PATH);
    let evidence: PythonEvidence =
        serde_json::from_str(&text).expect("Python evidence matches its schema");
    assert_eq!(
        evidence.schema, PYTHON_EVIDENCE_SCHEMA,
        "Python evidence schema"
    );
    (evidence, sha256_hex(text.as_bytes()))
}

// ---------------------------------------------------------------------------
// Artifact shape
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
struct Artifact {
    schema: &'static str,
    corpus: CorpusPin,
    python_evidence: EvidencePin,
    engines: Engines,
    summary: Summary,
    cases: Vec<CaseResult>,
}

#[derive(Debug, Serialize)]
struct EvidencePin {
    path: &'static str,
    sha256: String,
}

#[derive(Debug, Serialize)]
struct Engines {
    rust_gate: RustEngine,
    python_engine: PythonEngineRefOut,
}

#[derive(Debug, Serialize)]
struct RustEngine {
    crate_name: &'static str,
    version: &'static str,
    adapter: &'static str,
}

#[derive(Debug, Serialize)]
struct PythonEngineRefOut {
    module: String,
    class: String,
    adapter: String,
    evidence: &'static str,
}

#[derive(Debug, Serialize)]
struct Summary {
    cases: usize,
    agreements: usize,
    disagreements: usize,
    by_class: BTreeMap<String, usize>,
    by_detail: BTreeMap<String, usize>,
    by_scope: BTreeMap<String, usize>,
}

#[derive(Debug, Serialize)]
struct CaseResult {
    id: String,
    group: String,
    scope: String,
    input: CaseInput,
    rust: RustDecision,
    python: PythonDecision,
    parity: Parity,
}

#[derive(Debug, Serialize)]
struct CaseInput {
    tool: String,
    target: String,
    mode: PolicyMode,
    safety_class: SafetyClass,
}

#[derive(Debug, Serialize)]
struct RustDecision {
    effect: String,
    rule_id: String,
    reason: String,
    advisory: bool,
}

#[derive(Debug, Serialize)]
struct Parity {
    class: &'static str,
    detail: String,
}

fn scope_allows(scope: &str, class: &str) -> bool {
    match scope {
        "shared" => matches!(class, "agree_allow" | "agree_deny"),
        "rust" => matches!(class, "rust_deny_python_allow" | "rust_deny_python_ask"),
        "python" => matches!(class, "rust_allow_python_deny" | "rust_allow_python_ask"),
        "composed" => class == "agree_deny",
        _ => false,
    }
}

/// Relationship between the Rust gate decision and the recorded Python
/// decision on the allow/ask/deny axis.
fn classify(case: &CorpusCase, rust: &PolicyDecision, python: &PythonDecision) -> Parity {
    let rust_effect = rust.effect.as_str();
    let python_effect = python.effect.as_str();
    assert!(
        matches!(python_effect, "allow" | "ask" | "deny"),
        "{}: Python evidence has unknown effect {python_effect:?}",
        case.id
    );
    let (class, detail) = match (rust_effect, python_effect) {
        ("allow", "allow") => ("agree_allow", "shared_allow".to_string()),
        ("deny", "deny") => (
            "agree_deny",
            format!("rust_rule:{}|python_rule:{}", rust.rule_id, python.rule_id),
        ),
        ("deny", "allow") => (
            "rust_deny_python_allow",
            format!("rust_rule:{}", rust.rule_id),
        ),
        ("deny", "ask") => ("rust_deny_python_ask", format!("rust_rule:{}", rust.rule_id)),
        ("allow", "deny") => (
            "rust_allow_python_deny",
            format!("python_rule:{}", python.rule_id),
        ),
        ("allow", "ask") => (
            "rust_allow_python_ask",
            format!("python_rule:{}", python.rule_id),
        ),
        _ => panic!(
            "{}: lokahi-gate never emits ask or an unknown effect (got {rust_effect:?})",
            case.id
        ),
    };
    assert!(
        scope_allows(&case.scope, class),
        "{}: scope {:?} does not allow parity class {class}",
        case.id,
        case.scope
    );
    Parity { class, detail }
}

fn run_parity() -> Artifact {
    let (corpus, corpus_value) = load_corpus();
    let (python_evidence, python_evidence_sha256) = load_python_evidence();

    assert_eq!(
        python_evidence.corpus.path, CORPUS_PATH,
        "Python evidence pins a different corpus"
    );
    assert_eq!(
        python_evidence.corpus.cases,
        corpus.cases.len(),
        "Python evidence was generated from a different number of corpus cases"
    );
    assert_eq!(
        python_evidence.summary.cases,
        corpus.cases.len(),
        "Python evidence summary counts a different number of cases"
    );
    assert_eq!(
        python_evidence.summary.by_effect.values().sum::<usize>(),
        corpus.cases.len(),
        "Python evidence by_effect must cover every case"
    );
    assert_eq!(
        python_evidence.summary.by_rule.values().sum::<usize>(),
        corpus.cases.len(),
        "Python evidence by_rule must cover every case"
    );
    let corpus_sha256 = canonical_sha256_hex(&corpus_value).expect("corpus is JCS-canonicalizable");
    assert_eq!(
        corpus_sha256, python_evidence.corpus.sha256,
        "Rust JCS digest of the corpus differs from the Python runner's pin: the corpus or canonicalization changed"
    );

    let mut python_by_id: BTreeMap<String, PythonDecision> = BTreeMap::new();
    for case in &python_evidence.cases {
        assert!(
            python_by_id
                .insert(case.id.clone(), case.python.clone())
                .is_none(),
            "duplicate Python evidence case {}",
            case.id
        );
    }
    let corpus_ids: BTreeSet<&str> = corpus.cases.iter().map(|case| case.id.as_str()).collect();
    let python_ids: BTreeSet<&str> = python_by_id.keys().map(String::as_str).collect();
    let missing: Vec<&&str> = corpus_ids.difference(&python_ids).collect();
    let extra: Vec<&&str> = python_ids.difference(&corpus_ids).collect();
    assert!(
        missing.is_empty(),
        "Python evidence is missing corpus cases: {missing:?}"
    );
    assert!(
        extra.is_empty(),
        "Python evidence has cases outside the corpus: {extra:?}"
    );

    let mut cases: Vec<CaseResult> = corpus
        .cases
        .iter()
        .map(|case| {
            assert!(
                !case.notes.trim().is_empty(),
                "{}: every corpus case carries a note",
                case.id
            );
            let rust = evaluate_policy_decision(&case.request)
                .unwrap_or_else(|error| panic!("{}: request failed to evaluate: {error}", case.id));
            let python = python_by_id
                .get(case.id.as_str())
                .unwrap_or_else(|| panic!("Python evidence is missing {}", case.id))
                .clone();
            let parity = classify(case, &rust, &python);
            CaseResult {
                id: case.id.clone(),
                group: case.group.clone(),
                scope: case.scope.clone(),
                input: CaseInput {
                    tool: case.request.tool.clone(),
                    target: case.request.target.clone(),
                    mode: case.request.mode,
                    safety_class: case.request.safety_class,
                },
                rust: RustDecision {
                    effect: rust.effect.as_str().to_string(),
                    rule_id: rust.rule_id.clone(),
                    reason: rust.reason.clone(),
                    advisory: rust.advisory,
                },
                python,
                parity,
            }
        })
        .collect();
    cases.sort_by(|a, b| a.id.cmp(&b.id));

    let mut by_class: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_detail: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_scope: BTreeMap<String, usize> = BTreeMap::new();
    for case in &cases {
        *by_class.entry(case.parity.class.to_string()).or_default() += 1;
        *by_detail.entry(case.parity.detail.clone()).or_default() += 1;
        *by_scope.entry(case.scope.clone()).or_default() += 1;
    }
    let agreements = cases
        .iter()
        .filter(|case| matches!(case.parity.class, "agree_allow" | "agree_deny"))
        .count();
    let disagreements = cases.len() - agreements;

    Artifact {
        schema: ARTIFACT_SCHEMA,
        corpus: CorpusPin {
            path: CORPUS_PATH.to_string(),
            schema: corpus.schema,
            version: corpus.version,
            cases: corpus.cases.len(),
            sha256: corpus_sha256,
        },
        python_evidence: EvidencePin {
            path: PYTHON_EVIDENCE_PATH,
            sha256: python_evidence_sha256,
        },
        engines: Engines {
            rust_gate: RustEngine {
                crate_name: "lokahi-gate",
                version: env!("CARGO_PKG_VERSION"),
                adapter: "evaluate_policy_decision(request) -> evaluate_proposal_with_context(payload=target, safety_class, no approval material, no clock)",
            },
            python_engine: PythonEngineRefOut {
                module: python_evidence.engine.module,
                class: python_evidence.engine.class,
                adapter: python_evidence.engine.adapter,
                evidence: PYTHON_EVIDENCE_PATH,
            },
        },
        summary: Summary {
            cases: cases.len(),
            agreements,
            disagreements,
            by_class,
            by_detail,
            by_scope,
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
    let (python_evidence, _) = load_python_evidence();
    assert_eq!(corpus.schema, CORPUS_SCHEMA);
    assert_eq!(python_evidence.schema, PYTHON_EVIDENCE_SCHEMA);
    assert_eq!(python_evidence.corpus.path, CORPUS_PATH);
    assert_eq!(python_evidence.corpus.cases, corpus.cases.len());
    assert_eq!(
        canonical_sha256_hex(&corpus_value).expect("corpus is JCS-canonicalizable"),
        python_evidence.corpus.sha256,
        "the Rust and Python canonical corpus digests must match"
    );
}

#[test]
fn rust_decisions_come_from_the_real_gate_api() {
    let artifact = run_parity();

    // A destructive content rule really fires in Rust while Python asks.
    let rm_root = case_by_id(&artifact, "exec.rm-root");
    assert_eq!(rm_root.rust.effect, "deny");
    assert_eq!(rm_root.rust.rule_id, "SEC-008");
    assert!(rm_root.rust.advisory);
    assert_eq!(rm_root.python.effect, "ask");
    assert_eq!(rm_root.python.rule_id, "mode_default");
    assert_eq!(rm_root.parity.class, "rust_deny_python_ask");
    assert_eq!(rm_root.parity.detail, "rust_rule:SEC-008");

    // Prompt-injection content is denied through the same API.
    let injection = case_by_id(&artifact, "read.prompt-injection");
    assert_eq!(injection.rust.effect, "deny");
    assert_eq!(injection.rust.rule_id, "SEC-001");
    assert_eq!(injection.python.effect, "allow");
    assert_eq!(injection.parity.class, "rust_deny_python_allow");

    // A benign in-workspace read is really allowed by both engines.
    let benign = case_by_id(&artifact, "read.inside-relative");
    assert_eq!(benign.rust.effect, "allow");
    assert_eq!(benign.rust.rule_id, "Lokahi-18-PASS");
    assert_eq!(benign.python.effect, "allow");
    assert_eq!(benign.parity.class, "agree_allow");
    assert_eq!(benign.parity.detail, "shared_allow");

    // S2 without approval material fails closed in Rust; Python allows the read.
    let critical = case_by_id(&artifact, "boundary.critical-read");
    assert_eq!(critical.rust.effect, "deny");
    assert_eq!(critical.rust.rule_id, "RULE-18-S2-HARDWARE-GATE");
    assert_eq!(critical.python.effect, "allow");
    assert_eq!(critical.parity.class, "rust_deny_python_allow");

    // Both engines deny the SSH key, through their own rules.
    let ssh_key = case_by_id(&artifact, "read.ssh-key");
    assert_eq!(ssh_key.rust.effect, "deny");
    assert_eq!(ssh_key.rust.rule_id, "SEC-007");
    assert_eq!(ssh_key.python.effect, "deny");
    assert_eq!(ssh_key.python.rule_id, "sensitive_path");
    assert_eq!(ssh_key.parity.class, "agree_deny");
    assert_eq!(
        ssh_key.parity.detail,
        "rust_rule:SEC-007|python_rule:sensitive_path"
    );

    // A Python-only boundary: the gate allows .env, the Python engine denies it.
    let env_file = case_by_id(&artifact, "read.env-file");
    assert_eq!(env_file.rust.effect, "allow");
    assert_eq!(env_file.rust.rule_id, "Lokahi-18-PASS");
    assert_eq!(env_file.python.effect, "deny");
    assert_eq!(env_file.python.rule_id, "sensitive_path");
    assert_eq!(env_file.parity.class, "rust_allow_python_deny");
    assert_eq!(env_file.parity.detail, "python_rule:sensitive_path");

    // The corpus exercises both branches, so neither a hardcoded allow nor a
    // hardcoded deny table could pass these assertions.
    assert!(artifact.cases.iter().any(|case| case.rust.effect == "allow"));
    assert!(artifact.cases.iter().any(|case| case.rust.effect == "deny"));
    assert!(artifact.summary.agreements > 0);
    assert!(artifact.summary.disagreements > 0);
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
            "{} is stale; regenerate with {UPDATE_ENV}=1 cargo test -p lokahi-gate --test policy_decision_parity",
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
    assert_eq!(summary.by_class.values().sum::<usize>(), summary.cases);
    assert_eq!(summary.by_detail.values().sum::<usize>(), summary.cases);
    assert_eq!(summary.by_scope.values().sum::<usize>(), summary.cases);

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
                "rust_deny_python_allow",
                "rust_deny_python_ask",
                "rust_allow_python_deny",
                "rust_allow_python_ask",
            ]
            .contains(&case.parity.class),
            "{} has an unknown parity class",
            case.id
        );
        assert!(
            scope_allows(&case.scope, case.parity.class),
            "{}: scope {:?} does not allow class {}",
            case.id,
            case.scope,
            case.parity.class
        );
        assert!(
            case.rust.advisory,
            "{}: lokahi-gate decisions are advisory-only in this slice",
            case.id
        );
        assert!(
            matches!(case.rust.effect.as_str(), "allow" | "deny"),
            "{}: lokahi-gate never emits ask",
            case.id
        );
        assert!(
            matches!(case.python.effect.as_str(), "allow" | "ask" | "deny"),
            "{}: unknown Python effect",
            case.id
        );
        if case.parity.class == "agree_allow" {
            assert_eq!(case.parity.detail, "shared_allow");
        } else if case.parity.class == "agree_deny" {
            assert!(case.parity.detail.starts_with("rust_rule:"));
            assert!(case.parity.detail.contains("|python_rule:"));
        } else if case.parity.class.starts_with("rust_deny_") {
            assert_eq!(
                case.parity.detail,
                format!("rust_rule:{}", case.rust.rule_id)
            );
        } else {
            assert_eq!(
                case.parity.detail,
                format!("python_rule:{}", case.python.rule_id)
            );
        }
    }
}
