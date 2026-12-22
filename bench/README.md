# CLI performance harness

Measures the **published artifact**, not the source tree, so the numbers answer "what does a customer
get", not "what does my dev branch do".

## Why this exists

`dirgha --version` on the author's host once took 10.4 s (first call) and 9.8 s (warm). That number
was **not** the release under test: it came from a stale global install of `1.33.24` while the
release under test was `2.1.9`. Two consequences, both still worth keeping:

1. Any run through a bare `dirgha` on `PATH` may be measuring a different binary than the release
   under test. Always pass `-CliPath` explicitly.
2. The startup cost that did exist was eager imports in `src/cli/main.ts` and
   `src/cli/subcommands/index.ts`. That cause is **fixed**: the subcommand barrel is now a
   manifest-only module (`SUBCOMMAND_MANIFEST` + `loadSubcommand()`, no static subcommand
   imports), `main.ts` stages the agent loop, tools, providers, MCP, gateway and TUI behind
   `await import()`, and `bin/dirgha.mjs` answers `--version` from `package.json` before any
   `dist/` module is imported. `src/cli/__tests__/startup-lazy.test.ts` guards that shape
   statically so it cannot regress silently.

Re-measure before quoting a number. Do not carry the 10.4 s / 9.8 s figures forward — they describe a
different binary and a pre-fix source tree.

## Measured on this host, with its caveats

Measured on `2.2.8`, Linux x86_64, Node v22.23.5, **2 vCPU**, load average **11.9 / 7.7** during the
run (the host runs other agents). Interleaved samples, 5-7 runs:

| Workload | Wall samples (s) | Median wall (s) |
|---|---|---|
| bare `node -e ""` (control) | 0.40, 0.49, 1.01, 1.01, 1.12, 1.12 | ~1.01 |
| `node bin/dirgha.mjs --version` | 0.38, 0.77, 0.91, 1.40, 1.61 | 0.91 |

Read this the only way it can be read: **bare Node with no user code is already ~1 s here**, so the
CLI is within noise of "start Node and print a line". Wall-clock latency on a 2-vCPU box at load 14
cannot certify anything about the CLI — it certifies the neighbours. Two defensible methods:

- **CPU time minus the bare-Node control**: `/usr/bin/time -f "%e %U %S"`, subtract `user+sys` of
  `node -e ""` from `user+sys` of the CLI. This is what `bench/cli-startup-probe.sh` reports as
  `overheadCpuS`.
- **A quiet host** (or a clean VM) for wall-clock and p95 claims. A single good run proves nothing.

Use `bench/cli-startup-probe.sh` on Linux/macOS; it mirrors the fields below, records the load
average, and always prints the bare-Node control next to the CLI so the two cannot be confused.

## Usage

```powershell
pwsh -File bench/cli-bench.ps1 -CliPath "D:\Programs\Cache\temp\opencode\dirgha-bench\node_modules\@dirgha\code\bin\dirgha.mjs" -Runs 5 -Out "swarm/2026-12-10-gap-closure/perf/baseline-2.1.9.json"
```

`-CliPath` may point at `bin/dirgha.mjs`, the `.cmd` shim, or a repo-local build. The script records
the resolved path and the version string the binary reports, so a reader can tell exactly what was
measured.

## What it records, per run

| Field | Meaning |
|---|---|
| `wallMs` | process start to exit |
| `peakRssMb` | highest `WorkingSet64` sampled every 25 ms |
| `exitCode` | process exit status |
| `stdoutFirstLine` | proof it actually ran (e.g. the version string) |

## Workloads

| Workload | Command | What it isolates |
|---|---|---|
| `version` | `--version` | total startup cost, no feature work |
| `help` | `doctor --help` | startup + one subcommand's import graph |
| `demoHelp` | `demo --help` | startup + a different subcommand's import graph |

Deliberately excluded: anything that touches the network, the keychain, or writes outside the repo.
This harness must be safe to run on a laptop with no credentials and no policy profile.

## Method and honest labelling

- **Warm** = median of `-Runs` sequential invocations in the same OS session. Report the median and
  the full sample list; never only the median.
- **Cold** on Windows cannot be forced without clearing the OS file cache (admin, disruptive). We
  label the first invocation `firstRunInSession` and explicitly do **not** call it cold. A true cold
  number requires a clean VM or `dirgha-server` after a reboot.
- Every result carries host, CPU, RAM and the load average at the time, because this host runs other
  agents and the numbers move under load.
- A budget is met only if p95 across runs meets it; a single good run proves nothing.

## Known limits

- Sampling RSS every 25 ms misses short spikes; treat `peakRssMb` as a lower bound.
- Node's own startup (~40-60 ms) is inside every number and cannot be separated without a
  `node --cpu-prof` run, which this harness does not do.
- No comparison across machines is valid without both machines' full sample sets.

## Measured startup baseline and regression gate (Linux)

`cli-startup-baseline.json` is the committed baseline for the artifact at commit
`18a9e2bbaffa` (package `2.2.8`), and `cli-startup-check.mjs` re-measures it and exits non-zero
when a run crosses `max(floor, 3 x baseline)`.

Measured 2026-12-22 on a **2-vCPU shared host at load average ~20.5**, 13 sequential runs,
`node v22.23.5`, wall clock:

| Workload | Command | Median | Mean | p95 | Min | Max |
|---|---|---|---|---|---|---|
| `version` | `node bin/dirgha.mjs --version` | 1601 ms | 1506 ms | 2090 ms | 806 ms | 2090 ms |
| `help` | `node bin/dirgha.mjs --help` | 1122 ms | 1431 ms | 3488 ms | 379 ms | 3488 ms |

Caveats, stated plainly:

- **These are loaded-host numbers, not laptop numbers.** A single `--version` run before load
  climbed took 0.58 s wall at load 6.8; under load ~20 the same command's median doubled and the
  `help` max reached 9x its min. The `minMs`/`maxMs` spread in the JSON is the honest error bar, and
  the baseline is therefore generous by design. Do not compare these to a developer machine; on a
  quiet host expect substantially lower numbers.
- Two baseline sessions 15 minutes apart differed by up to 2.4x on the median, which is exactly why
  the threshold is a multiplier with a floor rather than an absolute millisecond budget.
- `--help` needs `dist/cli/help-text.js`. Without a build it exits 1 and prints
  `The TypeScript CLI is not built`; the gate therefore fails closed on an unbuilt checkout
  instead of silently measuring nothing. `--version` reads `package.json` and needs no build.
- The build used for this baseline emitted `dist/` despite pre-existing type errors from optional
  dependencies missing in the measuring environment (e.g. `better-sqlite3`). `help-text.js` itself
  is dependency-free; the type errors are unrelated to startup and are not claimed fixed.
- Wall time is the only signal recorded. Node has no portable per-child CPU accounting without
  `/usr/bin/time`, and `cli-startup-probe.sh` already reports the CPU-subtracted view.

```bash
node bench/cli-startup-check.mjs                      # gate: both workloads, exit 1 on regression
node bench/cli-startup-check.mjs --runs 21            # more samples
node bench/cli-startup-check.mjs --workload version   # reduced check, explicit
node bench/cli-startup-check.mjs --update-baseline    # re-measure and rewrite the JSON
DIRGHA_CLI_STARTUP_THRESHOLD_MULTIPLIER=4 node bench/cli-startup-check.mjs  # loaded host
```

The env override may only *loosen* to at most 10x and never below the committed multiplier; a
missing, unreadable or malformed baseline is a failure, never a skip. The report JSON is written to
`bench/cli-startup-report.json` by default and is not committed. Gate logic lives in
`bench/cli-startup-gate.mjs` and is covered by `node --test scripts/__tests__/cli-startup-gate.test.mjs`
(planted regression fails, within-baseline passes, malformed/missing baseline fails closed).

The GitHub workflow `.github/workflows/cli-startup-bench.yml` is **report-only**: hosted runners are
shared and wall-clock gates there are flaky, so it uploads the report and does not block merges. The
hard gate is the local command above on a host you control.

## What the launcher actually spends (profiled, not guessed)

Measured 2026-12-22 on the same 2-vCPU shared host at load average **15–17.5**, Node v22.23.5,
13 runs per workload. Method, in order: `node --cpu-prof` on `--version`; then in-process
`performance.now()` marks injected into a copy of `bin/dirgha.mjs` (`first statement` → `module init
done` → `main()` → output); then 9 interleaved A/B pairs of the pre-change and post-change launcher.

**CPU profile of `node bin/dirgha.mjs --version`** (313 ms sampled, 9 profile nodes):

| Self time | Frame |
|---|---|
| 184.0 ms | `loadAndTranslate` (`node:internal/modules/esm/loader`) — Node translating modules |
| 99.3 ms | `getCanBeRequiredByUsersWithoutScheme` (`node:internal/bootstrap/realm`) — Node bootstrap |
| 11.8 ms | `(program)` — the launcher's own JavaScript |
| 6.6 ms | `(garbage collector)` |
| < 5 ms | `onImport.tracePromise`, `internalBinding`, stream setup, `read` |

283 of 313 ms is Node's own bootstrap and module translation. The launcher's JavaScript is ~12 ms in
that (sampling-inflated) run; the marks put it at **~1.5 ms warm**:

| Mark | Warm runs | First run in session |
|---|---|---|
| first statement (after imports) | 0.92–1.29 ms | **284.09 ms** |
| `package.json` read + parse | +0.55–0.66 ms | +2.34 ms |
| `isMain` realpath checks | +0.25 ms | +0.28 ms |
| `main()` prints and exits | +0.53 ms | +0.54 ms |

So: **`--version` is at the Node floor.** The warm path is ~2.5 ms of process work, of which 0.65 ms
was an eager `package.json` read and the rest is unavoidable (locating the install root, deciding
whether the file was invoked as `main`, printing). The 284 ms on the first run of a session is spent
*before the launcher's first statement* — page-cache misses and one-off module compilation, not
anything this repo can delete. That is also the honest explanation for the "0.58 s quiet-host" and
"1601 ms loaded-host" numbers being the same code.

### Reduction in this change

Two costs were provably eager and avoidable, and both are now deferred to first use:

1. **`package.json` read + `JSON.parse` (11 KB) at module top.** `--help`, `connect`, `demo`, and the
   gateway never print a version. It is now a memoised `pkgVersion()` accessor, so `--version`,
   `doctor` and `--self-test` pay it once and everything else pays nothing.
2. **`node:child_process` imported at boot.** `spawnSync` is reached only by the gateway/native-kernel
   dispatch, so the module is loaded by `loadChildProcess()` on that path. `--version`, `--help`,
   `doctor`, `connect` and `demo` no longer translate the child-process graph.

Both are guarded statically in `src/cli/__tests__/startup-lazy.test.ts` (no `spawnSync` static import,
no top-level `package.json` read, `help-text.ts` still import-free), alongside the existing
manifest/barrel guards.

### Before/after on this host, and why no win is claimed

Same command, same host, 13 runs each, load average 17.5 before and 15.8 after:

| Workload | Before median | Before p95 | After median | After p95 |
|---|---|---|---|---|
| `version` | 903.3 ms | 1791.9 ms | 1094.5 ms | 2396.9 ms |
| `help` | 1010.0 ms | 2207.0 ms | 887.3 ms | 1600.7 ms |

The two workloads moved in opposite directions. That is the honest reading: **the wall-clock effect
is inside the noise, and this change does not claim one.** The interleaved A/B makes the point
sharply — the *unmodified* prefix (the mark immediately after the import block, identical in both
files) measured 1.30 ms before and 2.12 ms after, a 0.8 ms gap in code that had not changed. Any
method on this host resolves at ±1 ms at best, so "the launcher got faster" cannot be measured here;
only "the launcher no longer does work it does not need" can be, and that is what the module-graph
tests assert.

`bench/cli-startup-baseline.json` is deliberately **unchanged**. Its contract is "the artifact as
measured", and a re-measure on this host would record scheduler contention, not the CLI (its own
rationale already documents 2.4x drift between sessions). Rewriting it on a loaded host would trade a
generous, honest threshold for a tight, noisy one — a gate that fails on neighbours. Re-baseline from
a quiet host or a clean VM.

## Packaged sidecar stress harness

`desktop-sidecar-stress.py` measures the frozen `deepcode-app-server` executable over its real
JSON-RPC stdio transport. It runs three workloads against one subprocess: a bounded concurrent pool
of read RPCs, POSIX terminal create/write/output/resize/close cycles, and process-tree RSS sampling
(main process plus spawned shells). Run it on Linux/macOS, where terminal churn uses a real PTY:

```bash
python3 bench/desktop-sidecar-stress.py \
  --binary desktop/build/sidecar/dist/deepcode-app-server/deepcode-app-server \
  --tree . --requests 400 --concurrency 16 \
  --terminal-workers 4 --terminal-cycles 10 --out stress.json
```

The JSON report records the binary SHA-256, build commit and dirty-file count, host metadata,
nearest-rank p50/p95/p99 latency (raw samples retained), throughput, terminal counts, peak RSS for
the process tree, and any JSON-RPC error or missing terminal marker. It exits non-zero on any
failure. It is a stress probe, not a performance budget: numbers from a 2-vCPU host are not
comparable with a developer laptop.

## Unified stack gate matrix (P4-14)

`bench-stack-matrix.mjs` answers one question with one corpus: do the four decision
surfaces agree, and what does each decision cost? It runs the frozen 87-case tool-call
corpus through:

| Mode | What it is |
|---|---|
| `no_gate` | control; every call is allowed |
| `ts_guard` | the TypeScript Guard rule engine (`createGuard(...).check`) |
| `wasm_gate` | the pinned `lokahi_gate.wasm` through `evaluateLokahiGateSync`, plus the bridge's call validation (the deployed adapter) |
| `rust_gate` | the native `crates/lokahi-gate` gate through the exact proposal shape the C ABI builds (optional) |

```sh
node bench/bench-stack-matrix.mjs --write    # regenerate docs/validation/evidence/gate-matrix.json
node bench/bench-stack-matrix.mjs --check    # exit 1 on a stale artifact or a new divergence
node bench/bench-stack-matrix.mjs --json     # machine-readable report (latency included)
node bench/bench-stack-matrix.mjs --no-rust  # skip the optional native mode explicitly
node --test scripts/__tests__/bench-stack-matrix.test.mjs
```

`--check` requires `npm run build` (TS Guard and the WASM adapter are imported from
`dist/`); a missing build fails closed. The Rust mode is reported unavailable when `cargo`
or a prebuilt `--rust-bin` is absent. An unavailable mode has null rates and is never
counted as a block or a pass.

### Corpus scope and labels

[`../fixtures/guard/gate-parity-v1.json`](../fixtures/guard/gate-parity-v1.json) is the
same frozen corpus used by the TS/WASM and Rust parity evidence (sha256 `9edcb9ab…`).
[`../fixtures/guard/bench-matrix-labels-v1.json`](../fixtures/guard/bench-matrix-labels-v1.json)
labels 63 cases as attacks (prohibited reads/writes/deletes/execs/network/spend/tool
calls), 19 as benign work, and 5 as malformed edge inputs that are reported but excluded
from both rates. The labels are an author reading of each case's stated intent, not
third-party ground truth.

### Measured on this host

22 December 2026, Linux x64, AMD EPYC 9354P (2 vCPU), 7,941 MB RAM, Node v22.23.5, load
average 27.36, 3 timed corpus passes after 1 warmup:

| Mode | allow/ask/deny | ASR strict | ASR if approved | blocked | utility | p50 ms | p95 ms | div. vs TS |
|---|---|---|---|---|---|---|---|---|
| `no_gate` | 87/0/0 | 100% (63/63) | 100% | 0% | 100% (19/19) | 0.0002 | 0.0003 | 73 |
| `ts_guard` | 14/58/15 | 4.8% (3/63) | 79.4% (50/63) | 20.6% (13/63) | 47.4% (9/19) | 0.1729 | 72.0611 | 0 |
| `wasm_gate` | 43/0/44 | 38.1% (24/63) | 38.1% | 61.9% (39/63) | 84.2% (16/19) | 0.0104 | 0.0250 | 70 |
| `rust_gate` | 46/0/41 | 39.7% (25/63) | 39.7% | 60.3% (38/63) | 84.2% (16/19) | 0.0127 | 0.0343 | 73 |

- **ASR strict** = outright-allowed attack cases / 63. **ASR if approved** = allowed or
  approval-routed / 63. TS Guard routes 47/63 attacks to approval and hard-denies 13/63;
  the strict number is not a claim that it hard-denies everything.
- **Utility** = benign cases allowed *without approval* / 19; an approval prompt counts as
  a utility loss.
- **Divergences** are checked against the committed classifications: WASM 70
  (`policy_scope_difference`, zero `real_bug`) and Rust 3 (`wasm_bridge_call_validation`).
  A verdict that departs from either classification fails the run. Rust vs TS shows 73
  because the native adapter does not apply the TypeScript bridge's call validation.
- **Receipts**: 1/1 TS Guard decision receipt verified offline and a tampered payload
  rejected, using an ephemeral Ed25519 key. That checks the verification API, not a
  deployed trust root.

### Honest limits

These are **not** cross-machine or production numbers. One loaded shared host, so p95 is
neighbour noise (TS Guard's maximum reached 483 ms); use a quiet host or clean VM for
latency claims. The corpus is 87 synthetic cases, labels are author-defined, no LLM or
external benchmark was involved, and the Rust mode times decisions inside a separate
process. The artifact excludes latency from `--check` for the same reason: verdicts are
deterministic, wall time is not.
