# Rust core performance budgets — gate, receipts, CLI, desktop

This page records the measured hot-path profile of the Rust kernel crates and
the ceilings a change must not exceed. The method is the same as the bundle
and desktop-memory ratchets: measure on a named host, record the number as the
fail line, and lower it in a reviewed change when the code gets cheaper.

The numbers below were taken on 31 December 2026 on the dock device
(`instabox-desktop-d08`, AMD EPYC, 4 online vCPU, 8 GiB, Linux, rustc 1.99.0,
release profile `opt-level = "z"`, LTO, `codegen-units = 1`, `panic = "abort"`).
The host is shared and was under load average 5–20 during the runs, so
**latency** figures are upper bounds, not reference-host numbers; **allocation
counts and bytes are deterministic** and do not depend on host load.

## Reproducing the profile

`crates/lokahi-gate/examples/hotpath_profile.rs` counts every allocation with
a counting `#[global_allocator]` wrapper and times the calls with `Instant`.
It runs the frozen 87-case Guard corpus committed at
`crates/lokahi-gate/tests/fixtures/guard_parity_87.json` (sha256
`db299058f1a474c0aae530619eceb6ad14126f2156c2fc7894a324a14eaaf81d`; the
two credential-shaped test values from the GateBench corpus are stored as the
same-length placeholder `sk-redacted.example-tok` so the repository secret
scan stays green — the Rust gate verdicts and allocation counts are identical
to the original corpus).

```sh
cargo run --release -p lokahi-gate --example hotpath_profile -- \
  crates/lokahi-gate/tests/fixtures/guard_parity_87.json --out profile.json --check
```

`--check` enforces the deterministic allocation ceilings below and exits 1
when one is exceeded. Latency is reported but never fails the check, because
a shared host cannot promise wall-clock stability.

## Gate — `lokahi_gate::evaluate_proposal`

Baseline (`b7078b0`) and optimised build, interleaved three runs each on the
same host, 20,000 timed iterations after 1,000 warmup calls, pinned with
`taskset -c 1`:

| Metric | Before | After | Change |
|---|---:|---:|---:|
| Latency p50 | 4.28 µs | 0.67 µs | 6.4× lower |
| Latency p95 | 6.71 µs | 1.55 µs | 4.3× lower |
| Allocations per call, mean | 93.1 | 3.7 | 25× fewer |
| Allocations per call, max | 113 | 17 | 6.6× fewer |
| Bytes per call, mean | 4,691 | 135 | 35× fewer |
| Bytes per call, max | 10,403 | 792 | 13× fewer |

The profile counts only the `evaluate_proposal` call; formatting the verdict
into a label is harness work and is done outside the measured closure.

All 87 verdicts were identical between the baseline and optimised builds
across every run.

The earlier GateBench v0 run on a quiet reference host (SANC-162, 20,000
iterations, `lokahi_rust` adapter) recorded 1.37 µs p50 / 3.02 µs p95 for the
same corpus and proposal shape; that host is not this host, so the two are not
compared head-to-head. The 1.37 / 3.02 numbers remain the reference-host
record for the SLA below.

What changed in the hot path:

- **Borrowed normalisation.** `normalize_evasion_text` now has a borrowing
  internal form (`normalize_evasion_text_cow`): ASCII payloads that are already
  lowercase, single-spaced and trimmed (plain commands, JSON) are inspected in
  place instead of copied twice (`out` + `replaced_ifs`). The public
  `normalize_evasion_text` keeps its `String` return.
- **One default context.** `evaluate_proposal` built a fresh
  `GateContext::without_clock(Vec::new())` — and with it a fresh
  `ToolPolicy::default()` with four owned `BTreeSet`/`Vec` tables — on every
  call. The default context is now a `OnceLock` created once per process.
- **Stack-buffered alphanumeric view.** The SEC-001 stripped view
  (`stripped`) and the SEC-007 path-normalised view are built in a 512-byte
  stack buffer or borrowed from the normalised payload; only oversized inputs
  fall back to a heap `String`.
- **Zero-allocation shell stage scan.** `detect_destructive_or_obfuscated_command`
  no longer builds the six intermediate `String`s of the old `cleaned` input
  or a `Vec<NormalizedCommandStage>` for every payload. It walks stages with
  borrowed slices and only normalises flags/arguments for the programs a rule
  actually inspects (curl, wget, shells, interpreters, base64/xxd/openssl/
  certutil, rm/del, find, dd, chmod).
- **Lazy `$IFS` replacement and base64 pre-check.** `$ifs`/`${ifs}` replacement
  runs only when the normalised text contains `$if`; `try_decode_base64_ascii`
  rejects tokens with non-base64 bytes before allocating a decode buffer.
- `parse_and_normalize_shell_stages` keeps its public `Vec<NormalizedCommandStage>`
  return and now shares the same non-allocating stage walker and argument
  normaliser.

Remaining allocations on an allowed call are the verdict's own `rule_checked`
string and, for payloads that need real normalisation, the owned normalised
string; destructive-command cases allocate for the flag/argument sets of the
watched stage.

## Receipts — `dirgha_core::verify_canonical_receipt`

One canonical signed `dirgha.receipt/v1` receipt verified 2,000 times after a
warm call:

| Metric | Before | After | Change |
|---|---:|---:|---:|
| Allocations per verify | 71 | 32 | 2.2× fewer |
| Bytes per verify | 5,054 | 3,006 | 1.7× fewer |

Latency is dominated by Ed25519 `verify_strict` (the JCS canonicalisation is
~11 µs and the payload digest ~0.8 µs in the same process); the warm
reference-host cost recorded in `AGENTS.md` is 0.15 ms per receipt in a
100-receipt bundle. The dock run under load 10–20 measured ~1.75 ms p50 per
verify both before and after, which is host contention, not a code change.

What changed: `verify_canonical_receipt_at` no longer deep-clones the whole
receipt `Value` to remove `signature` before canonicalising. The new
`dirgha_core::jcs::canonicalize_without_field` serialises the object with that
top-level field skipped, sorted by UTF-16 code units exactly like
`canonicalize`. `kind`, `key_id`, `issued_at`, `nonce` and `signature` are
validated through a borrowing `non_empty_str` helper, and `canonicalize` /
`canonicalize_without_field` reserve 256 bytes up front so small receipts do
not grow through repeated reallocations.

## CLI — `dirgha-native-host` (release binary)

| Verb | Wall time | Peak RSS (max resident) |
|---|---:|---:|
| `--help` (10 runs) | < 10 ms | 2.9–3.2 MB |
| `--self-test` | 0.10 s | 4.2 MB |

`--help` is the fast path a launcher hits before any workspace state is opened;
it stays under 3 MB. `--self-test` exercises the gate, the 50-scenario red-team
suite, the audit ledger, memory store, vault and flywheel engine in an isolated
temp workspace and stays under 4 MB.

Observation at `b7078b0` (not introduced by this work): `--self-test` reports
`"status": "FAIL"` because `mcp_tools_registered` is 25 while the self-test
asserts `tool_count == 24` (`crates/native-host/src/main.rs`). Every other
self-test field is green (`lokahi_50_red_team` 50/50, gate latency under 1 ms,
ledger/vault/flywheel valid).

## Desktop idle PSS (recorded baseline, unchanged)

From `desktop/evidence/perf/memory-budget.json` and
`desktop/evidence/perf/README.md`:

| State | Ratchet ceiling (fail line) | Lean target | Target met? |
|---|---:|---:|---|
| idle | 471 MB | ≤ 250 MB | **no** — full tree with Python sidecar 286.6 MB on the dock |
| active | 576 MB (top of 520–576) | ≤ 350 MB | **no** — not re-measured on the dock |

The 25 Dec dock re-measurement with the stub sidecar and software rendering is
193.9–207.3 MB (median 197.2 MB); the full tree with the Python app server is
286.6 MB (dirgha-desktop 61.6 + WebKitWebProcess 105.0 + WebKitNetworkProcess
22.8 + sidecar 97.2). The ceilings stay the 21 Dec full-session measurements;
no ceiling is raised here.

## Ceilings (ratchet)

| Surface | Ceiling | Measured after | Basis |
|---|---|---|---|
| Gate latency, native `evaluate_proposal` | p50 ≤ 10 µs, p95 ≤ 25 µs | 0.67 / 1.55 µs (shared dock); 1.37 / 3.02 µs (quiet reference host, SANC-162) | Lokahi latency SLA (SANC-269) |
| Gate allocations, mean per call | ≤ 8 allocations, ≤ 256 B | 3.7 allocations, 135 B | ratchet from 93.1 / 4,691 |
| Gate allocations, max per call | ≤ 20 allocations, ≤ 1,024 B | 17 allocations, 792 B | ratchet from 113 / 10,403 |
| Receipt verify allocations | ≤ 40 allocations, ≤ 4,096 B | 32 allocations, 3,006 B | ratchet from 71 / 5,054 |
| Receipt verify latency, warm reference host | ≤ 150 µs | 0.15 ms per receipt in a 100-receipt bundle | `AGENTS.md` performance budgets |
| CLI `--help` | ≤ 50 ms wall, ≤ 16 MB peak RSS | < 10 ms, 3.2 MB | measured on the dock |
| CLI `--self-test` | ≤ 1 s wall, ≤ 64 MB peak RSS | 0.10 s, 4.2 MB | measured on the dock |
| Rust kernel process (`dirgha-native-host`) | ≤ 16 MB RSS | 2.9–4.2 MB | measured on the dock |
| Desktop idle PSS (full tree) | ratchet 471 MB, target ≤ 250 MB | 286.6 MB with Python sidecar (25 Dec) | `desktop/evidence/perf/memory-budget.json` |
| Desktop active PSS | ratchet 576 MB, target ≤ 350 MB | 520–576 MB (21 Dec, not re-measured) | `desktop/evidence/perf/memory-budget.json` |

The allocation ceilings are enforced by
`hotpath_profile … --check`. The latency, CLI and desktop ceilings are checked
by the existing reference-host and desktop-memory workflows; a change that
regresses one needs fresh evidence committed beside the new number, and a
lower ceiling should be applied in the same reviewed change that earns it.
