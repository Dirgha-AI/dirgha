# Canonical latency note

This is the single reference for every latency number quoted from this repository.
Each row names the component, the measurement boundary, the host and the artifact.
Numbers from different rows are not comparable.

<!-- evidence: scripts/__tests__/latency-note.test.mjs -->

## The rows

| Measurement | Value | Component and path | Boundary | Source |
| --- | --- | --- | --- | --- |
| Gate allow, `@dirgha/code` | p50 7.57 µs, p95 15.53 µs | `evaluateLokahiGateSync` in `@dirgha/code` 2.2.8, bundled `lokahi_gate.wasm` | In-process Node call into the WASM capability firewall. Excludes process spawn, HTTP, the signed policy manifest and receipt signing. | `docs/validation/benchmarks/bench-safety-2026-12-21.json` (`gate_allow_candidate`, n=2000, 200 warmup, Node v22.23.5, 2 vCPU AMD EPYC 9354P, git `488cc123`) |
| Gate deny, destructive target | p50 7.61 µs, p95 16.42 µs | Same | Same | Same (`gate_deny_destructive`) |
| Gate deny, injection target | p50 4.43 µs, p95 7.73 µs | Same | Same | Same (`gate_deny_injection`) |
| Native Rust gate, in-process microbenchmark | p50 0.581 µs, p95 0.601 µs | Native Rust `lokahi-gate` 2.0.4, `evaluate_proposal_with_context` | In-process Rust microbenchmark, warm, n=200, 20 warmup. Excludes subprocess spawn, HTTP, the signed policy manifest layer and receipt signing. | OversightBench Phase 1 smoke run, 27 Dec 2026 (`oversight-bench` `results/phase1-smoke/report.md`); the v2.1 canonical table quotes p50 0.581 µs |
| Gate per decision, subprocess | p50 16.074 µs, p95 21.592 µs | Harness subprocess call to `lokahi-gate-bench` | Subprocess per decision: includes process spawn and IPC. Not the SLA subject. | Same smoke report (`lokahi_subprocess_per_decision_p50_us`) |
| Receipt verify, single Ed25519 receipt | p50 149.78 µs, p95 234.62 µs | `verifyReceipt` in `@dirgha/code` 2.2.8 | In-process Node call. Excludes process spawn, HTTP, ledger and checkpoint verification. | `bench-safety-2026-12-21.json` (`receipt_verify_single`, n=2000) |
| Receipt chain verify, 200 entries | p50 102.12 ms, p95 172.28 ms | `verifyChain(200)` in `@dirgha/code` 2.2.8 | In-process Node call over a 200-entry in-memory chain. | Same (`chain_verify_200`) |
| Receipt ledger verify, 200 entries | p50 101.06 ms, p95 172.21 ms | `verifyLedger(200)` in `@dirgha/code` 2.2.8 | In-process Node call over a 200-entry in-memory ledger, no checkpoint or anchor. | Same (`ledger_verify_200`) |
| Ledger append entry | p50 5.52 µs, p95 9.93 µs | `createChainEntry` in `@dirgha/code` 2.2.8 | In-process, no disk I/O. | Same (`ledger_append_entry`) |
| Native Hetu verifier, single receipt | p50 88.383 µs | Native Hetu verifier (`verify_witness.py` path) | In-process Python and native verifier, single receipt. SLA ≤ 200 µs. | OversightBench smoke report (`hetu_native_single_receipt_p50_us`) |
| Native Hetu verifier, full ledger | p50 422.765 µs | Native Hetu verifier, 50 records | In-process full-ledger verification. Reference row 352.449 µs. | Same (`hetu_native_full_ledger_p50_us`) |
| End-to-end wall-clock overhead | 10.581% (20 pairs, median 18.934%) | Arm C guarded against Arm A unguarded on smoke tasks | End-to-end wall-clock on short tasks. The `<1%` target applies to long-horizon runs and is not met here. | Same (`e2e_overhead_pct`) |
| HTTP | Not measured | None | No HTTP latency row is claimed for the gate or the verifier. | — |

## How to read the numbers

The 7.57 µs, 7.61 µs and 149.78 µs rows measure the shipped `@dirgha/code` 2.2.8 path: the WASM capability firewall and the TypeScript receipt verifier, both in-process on one host on 21 December 2026.
The 0.581 µs row measures the native Rust `lokahi-gate` 2.0.4 crate in-process on 27 December 2026.
They are different implementations with different boundaries, so they are not one series and must not be compared as one.
The OversightBench SLA subject is the native Rust in-process microbenchmark.
The shipped `@dirgha/code` path is the WASM gate.
Subprocess and end-to-end rows are separate boundaries; no HTTP row exists.

The OversightBench v2.1 plan table calls the 7.57, 15.53 and 149.78 µs rows superseded.
They are superseded as the OversightBench SLA subject, not retracted as measurements of `@dirgha/code`.
This note is the canonical reference for both.

## Reproduce

```sh
npm run build
node scripts/bench-safety.mjs --json --out docs/validation/benchmarks/bench-safety-$(date +%F).json
```

The OversightBench rows come from the Phase 1 smoke run; its report is an untracked handoff artifact (`~/.capy/artifacts/captain-dirgha-mission/handoffs/SANC-273/results/phase1-smoke/report.md`), not committed to the `Dirgha-AI/oversight-bench` repository, which ignores `results/`.
