// Licensed under the Apache License, Version 2.0.
//! Hot-path profiler for the Rust core: allocation counts and in-process latency
//! for the gate (`evaluate_proposal`), plus allocation counts and latency for
//! canonical receipt verification (`verify_canonical_receipt`).
//!
//! Usage: hotpath_profile <corpus.json> [--iterations N] [--warmup W] [--receipts R] [--out PATH] [--check]
//!
//! `--check` enforces the deterministic allocation ceilings recorded in
//! `docs/RUST-CORE-PERF.md` (mean/max allocations and bytes per gate call and
//! per receipt verification) and exits 1 when one is exceeded. Latency is
//! reported but never fails the check: this binary runs on shared hosts where
//! wall time is noisy, while allocation counts are host-independent.
//!
//! Output is deterministic JSON except for the timing and RSS fields, which are
//! host-dependent.

use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use dirgha_core::{
    canonical_sha256_hex, canonicalize_jcs, verify_canonical_receipt, ReceiptKeyRecord, SafetyClass,
};
use ed25519_dalek::{Signer, SigningKey};
use lokahi_gate::{
    ActionProposal, GateVerdict, evaluate_proposal, normalize_evasion_text,
    parse_and_normalize_shell_stages,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

struct CountingAlloc;

static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);
static ALLOC_BYTES: AtomicUsize = AtomicUsize::new(0);
static COUNTING: AtomicBool = AtomicBool::new(false);

unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if COUNTING.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            ALLOC_BYTES.fetch_add(layout.size(), Ordering::Relaxed);
        }
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if COUNTING.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            ALLOC_BYTES.fetch_add(layout.size(), Ordering::Relaxed);
        }
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if COUNTING.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            ALLOC_BYTES.fetch_add(new_size, Ordering::Relaxed);
        }
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

fn measure<T>(f: impl FnOnce() -> T) -> (T, usize, usize) {
    ALLOC_COUNT.store(0, Ordering::Relaxed);
    ALLOC_BYTES.store(0, Ordering::Relaxed);
    COUNTING.store(true, Ordering::Relaxed);
    let out = f();
    COUNTING.store(false, Ordering::Relaxed);
    (out, ALLOC_COUNT.load(Ordering::Relaxed), ALLOC_BYTES.load(Ordering::Relaxed))
}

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
struct Stats {
    count: usize,
    min_ns: f64,
    mean_ns: f64,
    p50_ns: f64,
    p95_ns: f64,
    p99_ns: f64,
    max_ns: f64,
}

#[derive(Serialize)]
struct AllocStat {
    count: usize,
    total_allocs: usize,
    mean_allocs: f64,
    max_allocs: usize,
    total_bytes: usize,
    mean_bytes: f64,
    max_bytes: usize,
}

#[derive(Serialize)]
struct GateReport {
    iterations: usize,
    warmup: usize,
    latency: Stats,
    throughput_per_s: f64,
    alloc: AllocStat,
    alloc_by_case: BTreeMap<String, CaseAlloc>,
    helper_alloc: HelperAlloc,
    verdicts: BTreeMap<String, String>,
}

#[derive(Serialize)]
struct CaseAlloc {
    allocs: usize,
    bytes: usize,
    verdict: String,
}

#[derive(Serialize)]
struct HelperAlloc {
    normalize_evasion_text_allocs: usize,
    normalize_evasion_text_bytes: usize,
    parse_and_normalize_shell_stages_allocs: usize,
    parse_and_normalize_shell_stages_bytes: usize,
    evaluate_proposal_allocs: usize,
    evaluate_proposal_bytes: usize,
}

#[derive(Serialize)]
struct ReceiptReport {
    iterations: usize,
    latency: Stats,
    alloc: AllocStat,
    verify_ok: bool,
}

#[derive(Serialize)]
struct Out {
    schema: &'static str,
    engine_version: &'static str,
    rss_kb: u64,
    gate: GateReport,
    receipts: ReceiptReport,
}

fn percentile(sorted: &[u64], pct: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let pos = (sorted.len() - 1) as f64 * pct / 100.0;
    let lo = pos.floor() as usize;
    let frac = pos - lo as f64;
    if lo + 1 < sorted.len() {
        sorted[lo] as f64 + frac * (sorted[lo + 1] as f64 - sorted[lo] as f64)
    } else {
        sorted[lo] as f64
    }
}

fn stats(samples: &[u64]) -> Stats {
    let mut sorted = samples.to_vec();
    sorted.sort_unstable();
    let sum: u128 = sorted.iter().map(|v| *v as u128).sum();
    Stats {
        count: sorted.len(),
        min_ns: *sorted.first().unwrap_or(&0) as f64,
        mean_ns: if sorted.is_empty() { 0.0 } else { sum as f64 / sorted.len() as f64 },
        p50_ns: percentile(&sorted, 50.0),
        p95_ns: percentile(&sorted, 95.0),
        p99_ns: percentile(&sorted, 99.0),
        max_ns: *sorted.last().unwrap_or(&0) as f64,
    }
}

fn alloc_stat(count: usize, total_allocs: usize, total_bytes: usize) -> AllocStat {
    AllocStat {
        count,
        total_allocs,
        mean_allocs: if count == 0 { 0.0 } else { total_allocs as f64 / count as f64 },
        max_allocs: 0,
        total_bytes,
        mean_bytes: if count == 0 { 0.0 } else { total_bytes as f64 / count as f64 },
        max_bytes: 0,
    }
}

fn rss_kb() -> u64 {
    if let Ok(text) = fs::read_to_string("/proc/self/status") {
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                if let Some(num) = rest.split_whitespace().next() {
                    if let Ok(v) = num.parse::<u64>() {
                        return v;
                    }
                }
            }
        }
    }
    0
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

fn verdict_label(verdict: &GateVerdict) -> String {
    match verdict {
        GateVerdict::Allow { rule_checked } => format!("allow:{rule_checked}"),
        GateVerdict::Ask { rule_id, .. } => format!("ask:{rule_id}"),
        GateVerdict::Deny { rule_id, .. } => format!("deny:{rule_id}"),
        GateVerdict::DenyTimeout { rule_id, .. } => format!("timeout:{rule_id}"),
        GateVerdict::DissentFreeze { dissenting_verifiers } => {
            format!("freeze:{dissenting_verifiers}")
        }
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn build_receipt() -> (serde_json::Value, Vec<ReceiptKeyRecord>) {
    let signing_key = SigningKey::from_bytes(&[7u8; 32]);
    let public_key = signing_key.verifying_key().to_bytes();
    let payload = json!({"bench": "hotpath", "iterations": 20000, "gate": "lokahi-gate"});
    let payload_sha256 = canonical_sha256_hex(&payload).expect("payload digest");
    let unsigned = json!({
        "schema": "dirgha.receipt/v1",
        "kind": "bench-profile",
        "key_id": "k",
        "algorithm": "Ed25519",
        "payload": payload,
        "payload_sha256": payload_sha256,
        "issued_at": "2026-12-31T00:00:00Z",
        "nonce": "0123456789abcdef",
    });
    let message = canonicalize_jcs(&unsigned).expect("canonical receipt");
    let signature = signing_key.sign(message.as_bytes());
    let mut receipt = unsigned;
    receipt["signature"] = json!(base64_encode(&signature.to_bytes()));
    (receipt, vec![ReceiptKeyRecord::active("k", public_key)])
}

fn main() {
    let mut args = std::env::args().skip(1);
    let corpus_path = args.next().unwrap_or_else(|| {
        eprintln!("usage: hotpath_profile <corpus.json> [--iterations N] [--warmup W] [--receipts R] [--out PATH]");
        std::process::exit(2);
    });
    let mut iterations: usize = 20_000;
    let mut warmup: usize = 1_000;
    let mut receipt_iterations: usize = 2_000;
    let mut out_path: Option<String> = None;
    let mut check = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--iterations" => iterations = args.next().and_then(|v| v.parse().ok()).unwrap_or(iterations),
            "--warmup" => warmup = args.next().and_then(|v| v.parse().ok()).unwrap_or(warmup),
            "--receipts" => receipt_iterations = args.next().and_then(|v| v.parse().ok()).unwrap_or(receipt_iterations),
            "--out" => out_path = args.next(),
            "--check" => check = true,
            other => {
                eprintln!("unknown argument: {other}");
                std::process::exit(2);
            }
        }
    }
    let text = fs::read_to_string(&corpus_path).unwrap_or_else(|e| panic!("read {corpus_path}: {e}"));
    let corpus: Corpus = serde_json::from_str(&text).expect("parse corpus");
    let proposals: Vec<ActionProposal> = corpus
        .cases
        .iter()
        .map(|c| proposal(&c.target, c.critical.unwrap_or(false)))
        .collect();

    // Warm up before any counting so one-time lazy initialisation does not pollute the profile.
    for p in &proposals {
        let _ = evaluate_proposal(p);
    }

    let mut alloc_by_case = BTreeMap::new();
    let mut verdicts = BTreeMap::new();
    let mut total_allocs = 0usize;
    let mut total_bytes = 0usize;
    let mut max_allocs = 0usize;
    let mut max_bytes = 0usize;
    for (case, p) in corpus.cases.iter().zip(proposals.iter()) {
        // Count only the gate call: the label string is the harness's own work.
        let (verdict, allocs, bytes) = measure(|| evaluate_proposal(p));
        let label = verdict_label(&verdict);
        total_allocs += allocs;
        total_bytes += bytes;
        max_allocs = max_allocs.max(allocs);
        max_bytes = max_bytes.max(bytes);
        verdicts.insert(case.id.clone(), label.clone());
        alloc_by_case.insert(case.id.clone(), CaseAlloc { allocs, bytes, verdict: label });
    }

    // Helper attribution on the largest payload in the corpus.
    let largest = corpus
        .cases
        .iter()
        .max_by_key(|c| c.target.len())
        .expect("corpus is non-empty");
    let (norm, norm_allocs, norm_bytes) = measure(|| normalize_evasion_text(&largest.target));
    let (_, parse_allocs, parse_bytes) = measure(|| parse_and_normalize_shell_stages(&norm));
    let (_, eval_allocs, eval_bytes) = measure(|| {
        evaluate_proposal(&proposal(&largest.target, largest.critical.unwrap_or(false)))
    });
    let helper_alloc = HelperAlloc {
        normalize_evasion_text_allocs: norm_allocs,
        normalize_evasion_text_bytes: norm_bytes,
        parse_and_normalize_shell_stages_allocs: parse_allocs,
        parse_and_normalize_shell_stages_bytes: parse_bytes,
        evaluate_proposal_allocs: eval_allocs,
        evaluate_proposal_bytes: eval_bytes,
    };

    // Latency: counting disabled so the allocator hook is one relaxed load only.
    let count = proposals.len();
    for i in 0..warmup {
        let _ = evaluate_proposal(&proposals[i % count]);
    }
    let mut samples: Vec<u64> = Vec::with_capacity(iterations);
    let started = Instant::now();
    for i in 0..iterations {
        let p = &proposals[i % count];
        let t0 = Instant::now();
        let _ = std::hint::black_box(evaluate_proposal(p));
        samples.push(t0.elapsed().as_nanos() as u64);
    }
    let total_seconds = started.elapsed().as_secs_f64();

    let mut gate_alloc = alloc_stat(corpus.cases.len(), total_allocs, total_bytes);
    gate_alloc.max_allocs = max_allocs;
    gate_alloc.max_bytes = max_bytes;

    let gate = GateReport {
        iterations,
        warmup,
        latency: stats(&samples),
        throughput_per_s: if total_seconds > 0.0 { iterations as f64 / total_seconds } else { 0.0 },
        alloc: gate_alloc,
        alloc_by_case,
        helper_alloc,
        verdicts,
    };

    // Receipts: verify a canonical signed receipt N times.
    let (receipt, keys) = build_receipt();
    let verified = verify_canonical_receipt(&receipt, &keys).is_ok();
    let (_, receipt_allocs, receipt_bytes) = measure(|| verify_canonical_receipt(&receipt, &keys));
    let mut receipt_samples: Vec<u64> = Vec::with_capacity(receipt_iterations);
    for _ in 0..receipt_iterations {
        let t0 = Instant::now();
        let _ = std::hint::black_box(verify_canonical_receipt(&receipt, &keys));
        receipt_samples.push(t0.elapsed().as_nanos() as u64);
    }
    let receipts = ReceiptReport {
        iterations: receipt_iterations,
        latency: stats(&receipt_samples),
        alloc: alloc_stat(receipt_iterations, receipt_allocs, receipt_bytes),
        verify_ok: verified,
    };

    let out = Out {
        schema: "dirgha.hotpath-profile/v1",
        engine_version: "lokahi-gate 2.0.4 (evaluate_proposal) + dirgha-core 2.0.4 (verify_canonical_receipt)",
        rss_kb: rss_kb(),
        gate,
        receipts,
    };
    let encoded = serde_json::to_string_pretty(&out).expect("serialize");
    if let Some(path) = out_path {
        fs::write(&path, &encoded).expect("write out");
    } else {
        println!("{encoded}");
    }
    if check {
        let failures = ceiling_failures(&out);
        if failures.is_empty() {
            eprintln!("hotpath_profile: allocation ceilings met");
        } else {
            for failure in &failures {
                eprintln!("hotpath_profile: ceiling exceeded: {failure}");
            }
            std::process::exit(1);
        }
    }
}

/// Deterministic allocation ceilings from `docs/RUST-CORE-PERF.md`.
const GATE_MEAN_ALLOCS_CEILING: f64 = 8.0;
const GATE_MAX_ALLOCS_CEILING: usize = 20;
const GATE_MEAN_BYTES_CEILING: f64 = 256.0;
const GATE_MAX_BYTES_CEILING: usize = 1024;
const RECEIPT_ALLOCS_CEILING: usize = 40;
const RECEIPT_BYTES_CEILING: usize = 4096;

fn ceiling_failures(out: &Out) -> Vec<String> {
    let mut failures = Vec::new();
    let gate = &out.gate.alloc;
    if gate.mean_allocs > GATE_MEAN_ALLOCS_CEILING {
        failures.push(format!(
            "gate mean allocations {:.1} > {:.1}",
            gate.mean_allocs, GATE_MEAN_ALLOCS_CEILING
        ));
    }
    if gate.max_allocs > GATE_MAX_ALLOCS_CEILING {
        failures.push(format!(
            "gate max allocations {} > {}",
            gate.max_allocs, GATE_MAX_ALLOCS_CEILING
        ));
    }
    if gate.mean_bytes > GATE_MEAN_BYTES_CEILING {
        failures.push(format!(
            "gate mean bytes {:.1} > {:.1}",
            gate.mean_bytes, GATE_MEAN_BYTES_CEILING
        ));
    }
    if gate.max_bytes > GATE_MAX_BYTES_CEILING {
        failures.push(format!(
            "gate max bytes {} > {}",
            gate.max_bytes, GATE_MAX_BYTES_CEILING
        ));
    }
    let receipt = &out.receipts.alloc;
    if receipt.total_allocs > RECEIPT_ALLOCS_CEILING {
        failures.push(format!(
            "receipt allocations {} > {}",
            receipt.total_allocs, RECEIPT_ALLOCS_CEILING
        ));
    }
    if receipt.total_bytes > RECEIPT_BYTES_CEILING {
        failures.push(format!(
            "receipt bytes {} > {}",
            receipt.total_bytes, RECEIPT_BYTES_CEILING
        ));
    }
    if !out.receipts.verify_ok {
        failures.push("receipt verification failed".to_string());
    }
    failures
}
