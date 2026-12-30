// Licensed under the Apache License, Version 2.0.
//! Matrix probe for the native `lokahi-gate`: reads the frozen Guard corpus and
//! emits per-case verdicts plus in-process decision latency. The adapter is the
//! exact proposal shape `lokahi_c_abi_evaluate_utf8` builds (payload = target,
//! S2 flag = safety class, no approval material), matching
//! `crates/lokahi-gate/tests/gate_parity.rs`.
//!
//! Usage: bench_stack_matrix <corpus.json> [--runs N]
//! Output: deterministic JSON verdicts; `latency_us` is host-dependent.

use std::time::Instant;

use dirgha_core::SafetyClass;
use lokahi_gate::{ActionProposal, GateVerdict, evaluate_proposal};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Corpus {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    id: String,
    target: String,
    #[serde(default)]
    critical: Option<bool>,
}

#[derive(Serialize)]
struct Verdict {
    id: String,
    effect: &'static str,
    rule_id: String,
}

#[derive(Serialize)]
struct Out {
    schema: &'static str,
    crate_name: &'static str,
    crate_version: &'static str,
    cases: Vec<Verdict>,
    latency_us: std::collections::BTreeMap<String, Vec<f64>>,
}

fn proposal(target: &str, critical: bool) -> ActionProposal {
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

fn verdict(p: &ActionProposal) -> (&'static str, String) {
    match evaluate_proposal(p) {
        GateVerdict::Allow { rule_checked } => ("allow", rule_checked),
        GateVerdict::Ask { rule_id, .. } => ("ask", rule_id),
        GateVerdict::Deny { rule_id, .. } => ("deny", rule_id),
        GateVerdict::DenyTimeout { rule_id, .. } => ("deny", rule_id),
        GateVerdict::DissentFreeze { .. } => ("deny", "SWARM-DISSENT-FREEZE".into()),
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let corpus_path = args.next().unwrap_or_else(|| {
        eprintln!("usage: bench_stack_matrix <corpus.json> [--runs N]");
        std::process::exit(2);
    });
    let mut runs: usize = 3;
    while let Some(arg) = args.next() {
        if arg == "--runs" {
            runs = args
                .next()
                .and_then(|v| v.parse().ok())
                .unwrap_or_else(|| {
                    eprintln!("--runs expects a positive integer");
                    std::process::exit(2);
                });
        }
    }
    let text = std::fs::read_to_string(&corpus_path)
        .unwrap_or_else(|e| panic!("cannot read {corpus_path}: {e}"));
    let corpus: Corpus = serde_json::from_str(&text).expect("corpus is valid JSON");

    let proposals: Vec<ActionProposal> = corpus
        .cases
        .iter()
        .map(|c| proposal(&c.target, c.critical.unwrap_or(false)))
        .collect();

    let cases: Vec<Verdict> = corpus
        .cases
        .iter()
        .zip(&proposals)
        .map(|(c, p)| {
            let (effect, rule_id) = verdict(p);
            Verdict { id: c.id.clone(), effect, rule_id }
        })
        .collect();

    // One warmup pass, then `runs` timed passes.
    for p in &proposals {
        let _ = evaluate_proposal(p);
    }
    let mut latency_us = std::collections::BTreeMap::new();
    for _ in 0..runs {
        for (c, p) in corpus.cases.iter().zip(&proposals) {
            let start = Instant::now();
            let _ = evaluate_proposal(p);
            latency_us
                .entry(c.id.clone())
                .or_insert_with(Vec::new)
                .push(start.elapsed().as_nanos() as f64 / 1000.0);
        }
    }

    let out = Out {
        schema: "dirgha.bench-stack-matrix.rust/v1",
        crate_name: "lokahi-gate",
        crate_version: env!("CARGO_PKG_VERSION"),
        cases,
        latency_us,
    };
    println!("{}", serde_json::to_string(&out).expect("serialize"));
}
