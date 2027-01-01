// Licensed under the Apache License, Version 2.0.
//! Keeps `docs/RUST-CORE-PERF.md` and the profiler it documents honest: the
//! frozen corpus exists with 87 cases, the doc names the corpus fixture and
//! the allocation ceilings the profiler's `--check` enforces, and the example
//! source carries the same ceiling constants.

use std::fs;
use std::path::PathBuf;

fn repo_root() -> PathBuf {
    // Cargo sets CARGO_MANIFEST_DIR when it runs the test binary, so resolve
    // the checkout at runtime: a cached target directory must not pin tests
    // to a compile-time path that no longer exists.
    let mut dir = std::env::var_os("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .filter(|candidate| candidate.is_dir())
        .or_else(|| std::env::current_dir().ok())
        .expect("crates/lokahi-gate has a workspace root");
    loop {
        if dir.join("crates").join("lokahi-gate").join("Cargo.toml").is_file() {
            return dir.canonicalize().expect("crates/lokahi-gate has a workspace root");
        }
        if !dir.pop() {
            panic!("crates/lokahi-gate has a workspace root");
        }
    }
}

#[test]
fn perf_doc_and_frozen_corpus_exist_and_agree_with_the_profiler() {
    let root = repo_root();
    let doc_path = root.join("docs/RUST-CORE-PERF.md");
    let doc = fs::read_to_string(&doc_path).expect("docs/RUST-CORE-PERF.md exists");
    let fixture = "crates/lokahi-gate/tests/fixtures/guard_parity_87.json";
    assert!(doc.contains(fixture), "the doc names the frozen corpus fixture");
    assert!(doc.contains("hotpath_profile"), "the doc names the profiler example");

    let corpus: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(root.join(fixture)).expect("frozen corpus exists"),
    )
    .expect("frozen corpus is valid JSON");
    assert_eq!(
        corpus["cases"].as_array().expect("cases array").len(),
        87,
        "frozen corpus has 87 cases"
    );

    let example = fs::read_to_string(
        root.join("crates/lokahi-gate/examples/hotpath_profile.rs"),
    )
    .expect("profiler example exists");
    for (constant, doc_ceiling) in [
        ("GATE_MEAN_ALLOCS_CEILING: f64 = 8.0", "≤ 8 allocations, ≤ 256 B"),
        ("GATE_MAX_ALLOCS_CEILING: usize = 20", "≤ 20 allocations, ≤ 1,024 B"),
        ("RECEIPT_ALLOCS_CEILING: usize = 40", "≤ 40 allocations, ≤ 4,096 B"),
    ] {
        assert!(example.contains(constant), "example carries {constant}");
        assert!(doc.contains(doc_ceiling), "doc records the ceiling {doc_ceiling}");
    }
    assert!(
        example.contains("GATE_MEAN_BYTES_CEILING: f64 = 256.0")
            && example.contains("GATE_MAX_BYTES_CEILING: usize = 1024")
            && example.contains("RECEIPT_BYTES_CEILING: usize = 4096"),
        "example byte ceilings match the doc"
    );
}
