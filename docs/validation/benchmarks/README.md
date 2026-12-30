# Safety & receipts micro-benchmarks

<!-- evidence: src/safety/__tests__/lokahi-runtime.test.ts -->

AgentDojo artifacts in this directory: `agentdojo-2026-12-21.json` (deterministic
scripted-driver harness smoke, not an LLM score) and two small-subset LLM runs,
`agentdojo-llm-2026-12-22.json` (hosted DeepSeek route) and
`agentdojo-llm-subq-2026-12-22.json` (owned `subq-savant-1.4` route). Both LLM
artifacts cover 20 workspace pairs, record per-call Guard verdicts, and state
that neither model obeyed the injection on that subset: they evidence gate
availability and utility retention, not ASR reduction. See
`integrations/agentdojo/README.md` for the harness and exact commands.

The canonical latency note is [`LATENCY.md`](LATENCY.md). It defines every
latency number quoted from this repository, with its component and measurement
boundary. The rows below are in-process `@dirgha/code` measurements (Node into
the WASM gate; TypeScript receipt verifier), not the native Rust `lokahi-gate`
microbenchmark or a subprocess or HTTP measurement.

`scripts/bench-safety.mjs` measures the latency of two Guard paths that previously
had no harness:

1. **Safety gate decision** — `evaluateLokahiGateSync` from `src/safety/policy.ts`
   (the mandatory WebAssembly capability firewall), on an allow candidate
   (`git status`) and destructive / injection targets.
2. **Receipt verification, hash-chain verification and ledger append** — from
   `src/receipts/`:
   - `verifyReceipt` on one Ed25519-signed canonical receipt;
   - `verifyChain` and `verifyLedger` over an in-memory fixture chain of 200
     signed receipts;
   - `createChainEntry(receipt, seq, prevHash)` — the pure in-memory append
     primitive (no disk I/O, so no temp files are created).

The script is stdlib-only Node ESM and imports the compiled modules from
`dist/safety/policy.js` and `dist/receipts/index.js`.

## Prerequisite: build first

```sh
npm run build
node scripts/bench-safety.mjs
```

`npm run build` runs `tsc -p tsconfig.json`, which emits `dist/` (see
`tsconfig.json`: `rootDir: src`, `outDir: dist`, `module: nodenext`). The built
`.js` files are importable directly from Node because `package.json` sets
`"type": "module"`.

If `dist/` is missing the script prints a clear `SKIP` message (or a JSON
`{"skipped": true, ...}` object with `--json`) and **exits 0**, so a CI job that
runs it without a build does not fail. It does not write `--out` on skip.

The gate benchmark relies on `extensions/firefox-mv3/lokahi_gate.wasm` existing
at the repo root (the default loader resolves it relative to `dist/safety/`).
If the wasm file is missing, `evaluateLokahiGateSync` returns the fail-closed
`lokahi_gate_unavailable` verdict; the script records that verdict and adds a
warning to the report, so the timing is visibly not a WASM measurement.

## Commands

```sh
# human-readable markdown table on stdout
node scripts/bench-safety.mjs

# machine-readable JSON on stdout, also written to a file
node scripts/bench-safety.mjs --json --out docs/validation/benchmarks/latest.json

# shorter smoke run
node scripts/bench-safety.mjs --iterations 200 --warmup 20 --chain-iterations 5

# syntax check (no build required)
node --check scripts/bench-safety.mjs
```

### Flags

| Flag | Default | Meaning |
|---|---|---|
| `--json` | off | Print the JSON report to stdout instead of the markdown table |
| `--out <file>` | none | Also write the JSON report to `<file>` (parent dirs created) |
| `--iterations <n>` | 2000 | Iterations for gate, single-receipt verify and append benches |
| `--warmup <n>` | 200 | Warmup iterations for those benches |
| `--chain-iterations <n>` | 40 | Iterations for `verifyChain` / `verifyLedger` over the 200-entry chain |
| `--chain-length <n>` | 200 | Number of signed receipts in the fixture chain (min 2) |
| `-h`, `--help` | — | Usage text |

## What is measured

- **Timing**: per-operation wall time from `process.hrtime.bigint()` around each
  call, after warmup, reported in microseconds as `mean_us`, `p50_us`, `p95_us`,
  `p99_us`, `min_us`, `max_us`, `stddev_us` (linear-interpolated percentiles).
- **Fixture**: one freshly generated Ed25519 keypair (`generateKeyPairSync`),
  key id from `deriveKeyId(publicKey)`, 200 canonical receipts signed with
  `signReceipt` (deterministic nonces and `issued_at`), chained with
  `createReceiptChain`. Verification is pinned with `{ publicKey, keyId }`.
  Fixture construction happens once, outside timing.
- **Observed verdicts**: the report records what each call actually returned
  (`allowed`/`reason` for the gate, `ok`/`trust`/`verified` for receipts and
  chains) instead of assuming allow/deny outcomes. The fixture is validated
  before timing and the script exits non-zero if verification fails.
- **Append**: `createChainEntry` is timed with an incrementing `seq` and the
  previous entry's `entry_hash` as `prev_hash`, matching a real sequential
  append. It writes nothing to disk.

### API-shape assumptions

- `evaluateLokahiGateSync(payload: string, isS2Critical: boolean, wasmOrLoader?)`
  returns `{ allowed: boolean; reason: string }`. The third argument is omitted
  so the cached default WASM loader is measured. No manifest or workspace
  config is needed for this call.
- `signReceipt(payload, privateKey, { keyId, kind, nonce?, issuedAt? })` returns
  a canonical `dirgha.receipt/v1` receipt; `kind` must match
  `^[a-z][a-z0-9._-]*$` and `nonce` must be at least 16 characters.
- `verifyReceipt(receipt, { publicKey, keyId })` returns
  `{ ok, reason, trust, state, ... }`; `verifyChain(entries, options)` returns
  `{ ok, errors, verified, state }`; `verifyLedger(entries, options)` returns
  `{ ok, errors, verified, total, truncated, state, chain }`. Ledger
  verification here runs without a checkpoint or anchor.
- `createChainEntry(receipt, seq, prevHash)` returns a chain entry
  `{ schema, seq, prev_hash, receipt, entry_hash }` where `entry_hash` is
  64-char lowercase hex.

If any of these exports is missing from `dist/`, the script fails with a clear
"dist/ is stale or incomplete" error — rebuild.

## Output

The markdown table and the JSON report both carry:

- date (`generated_at`), Node version, platform/arch, CPU model/count, total RAM,
  and `git rev-parse --short HEAD`;
- the build command and dist modules used;
- the explicit label **"measured on this host"** (JSON `label`, markdown header);
- per-benchmark stats and the observed verdict.

JSON schema id: `dirgha.bench-safety/v1`.

## Measured baseline (2026-12-21, Linux server)

A measured baseline is committed as `bench-safety-2026-12-21.json` (schema
`dirgha.bench-safety/v1`), generated `2026-12-21T13:24:48.402Z`, label
**"measured on this host"** — a single run, not an averaged set.

**Host:** AMD EPYC 9354P 32-Core Processor, 2 vCPUs, 7941 MB RAM, Node
v22.23.5, linux x64, git `488cc123`. These are in-process `@dirgha/code`
measurements; see [`LATENCY.md`](LATENCY.md) for the boundary and the other rows.

| Result id | p50 | p95 |
|---|---|---|
| `gate_allow_candidate` | 7.5745 µs | 15.5315 µs |
| `gate_deny_destructive` | 7.61 µs | 16.421 µs |
| `gate_deny_injection` | 4.43 µs | 7.7335 µs |
| `receipt_verify_single` | 149.7795 µs | 234.619 µs |
| `chain_verify_200` | 102.116 ms | 172.283 ms |
| `ledger_verify_200` | 101.055 ms | 172.207 ms |
| `ledger_append_entry` | 5.52 µs | 9.932 µs |

All values are taken verbatim from the artifact's `p50_us` / `p95_us` fields.
`chain_verify_200` and `ledger_verify_200` are reported in the artifact in
microseconds; the table converts them to milliseconds (÷ 1000) because the
bench runs a 200-entry chain per iteration.

Same-run server gate results (dated 21 Dec 2026, same host):

- `npx vitest run src/safety/__tests__/lokahi-runtime.test.ts` — **15/15 PASS**
- `npm run build` — **PASS**

Numbers from different machines, Node versions or concurrent load are not
comparable; re-run rather than compare across hosts. To refresh the baseline:

```sh
npm run build && node scripts/bench-safety.mjs --json --out docs/validation/benchmarks/baseline-$(date +%F).json
```

and commit the resulting file together with the host metadata it contains.

## CI wiring

The bench and the regression gate run in `.github/workflows/ci-heavy.yml`, in the
`typescript` job (`TypeScript CLI (ubuntu-latest|macos-latest)`) on the Linux
leg only:

1. `Build` (`npm run build`) produces `dist/`.
2. `Safety and receipts micro-benchmark`:
   `node scripts/bench-safety.mjs --json --out bench-safety.json`.
3. `Safety benchmark regression gate`:
   `node scripts/check-bench-regression.mjs --candidate bench-safety.json`
   with the default thresholds (2.0× p50 / 3.0× p95 ratios and the
   25 µs / 100 µs noise floors; the floors were added in `2c6a2109`).
4. `Upload safety benchmark report` uploads `bench-safety.json` as the
   `bench-safety` artifact (`if-no-files-found: warn`).

The bench stays out of `npm test`: it needs `dist/` and is a measurement, not a
unit test. Because the committed baseline was measured on a different Linux
host from the CI runner, the bands are wide and the gate catches only
order-of-magnitude regressions, not small drift.

What is still **not** wired: a real memory soak. The `smoke-scripts` job runs
`node scripts/soak-memory.mjs --self-test` only, and no soak report is committed
under this directory. The desktop memory ratchet
(`desktop/scripts/check-memory-budget.mjs`) runs in
`.github/workflows/desktop-memory.yml` on a hosted `ubuntu-latest` runner, which
builds the binary, launches it under `xvfb-run` with the stdio stub sidecar and
measures the live tree; it gates regressions past the measured baseline, not the
250/350 MB targets, which remain ungated.

## Memory soak / leak sampler

`scripts/soak-memory.mjs` is a stdlib-only Node sampler for the Dirgha Desktop
process tree over time. It reuses the process matching and measurement approach
from `desktop/scripts/measure-memory.mjs` (`dirgha-desktop`, `WebKitWebProcess`,
`WebKitNetworkProcess`, `deepcode-app-server`), reading VmRSS and Pss from
Linux `/proc` (falling back to VmRSS when Pss is unavailable, and labelling the
fallback).

Each sample records RSS/PSS/effective totals overall and per process name
(role). The summary compares the last sample with the first to compute drift
percent (effective = PSS when available, else RSS), reports the peak sample,
and fails if a process that was present in one sample is missing from the
next. A negative drift (memory went down) is not a failure.

### Commands

```sh
# 8-hour soak, sample every 60 s, fail on > 5% drift or a disappeared process
node scripts/soak-memory.mjs --duration 28800 --interval 60 --max-drift-pct 5

# machine-readable JSON on stdout, also written to a file
node scripts/soak-memory.mjs --duration 3600 --interval 60 --json \
  --out docs/validation/benchmarks/soak-latest.json

# sample explicit PIDs instead of scanning /proc
node scripts/soak-memory.mjs --pids 1234,1235,1236 --duration 600 --interval 30

# quick self-test (spawns a tiny node child, samples it 3 times, exits 0)
node scripts/soak-memory.mjs --self-test

# syntax check
node --check scripts/soak-memory.mjs
```

### Flags

| Flag | Default | Meaning |
|---|---|---|
| `--json` | off | Print the JSON report to stdout instead of the summary table |
| `--out <file>` | none | Also write the JSON report to `<file>` (parent dirs created; not written on SKIP) |
| `--pids <a,b,c>` | none | Sample exactly these PIDs instead of scanning `/proc` |
| `--interval <seconds>` | 60 | Seconds between samples |
| `--duration <seconds>` | 3600 | Total soak length in seconds |
| `--max-drift-pct <N>` | 5 | Fail (exit 1) when last-vs-first effective drift exceeds `N` percent |
| `--self-test` | off | Spawn a tiny node child, sample 3 times quickly, print, exit 0 |
| `-h`, `--help` | — | Usage text |

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Sampled successfully, drift within limit, no process disappeared (or self-test measured its child) |
| 1 | Drift exceeded `--max-drift-pct`, a process disappeared, or the self-test could not measure its child |
| 2 | No matching processes (SKIP) or usage/platform error |

On non-Linux hosts without `--pids` or `--self-test` the script prints an
honest `[soak-memory] SKIP: ...` line (or `{"skipped": true, ...}` with
`--json`) and exits 2. On Windows, `--pids` and `--self-test` use a
`tasklist` working-set fallback labelled `win32-workingset` (RSS only, no Pss).

JSON schema id: `dirgha.desktop.soak-memory/v1`. Each sample carries
`totals` and `byName` (per process name), and `summary` carries `drift`,
`rssDrift`, `peak`, `perName`, `disappeared` and `failures`.

## Regression check against the baseline

`scripts/check-bench-regression.mjs` compares a fresh bench report with the
committed baseline and fails on a regression. Stdlib-only Node ESM. This is
the comparison step the earlier CI sketch suggested, now wired (see "CI
wiring" above).

```sh
# 1. produce a fresh report (needs `npm run build` first)
node scripts/bench-safety.mjs --json --out bench-safety.json

# 2. compare against the committed baseline
node scripts/check-bench-regression.mjs

# machine-readable report, also written to a file
node scripts/check-bench-regression.mjs --json --out bench-regression.json

# custom thresholds, noise floors or files
node scripts/check-bench-regression.mjs --max-p50-ratio 1.5 --max-p95-ratio 2.0 \
  --min-p50-delta-us 10 --min-p95-delta-us 50 \
  --baseline docs/validation/benchmarks/bench-safety-2026-12-21.json \
  --candidate bench-safety.json

# syntax check (no bench artifact required)
node --check scripts/check-bench-regression.mjs
```

### Flags

| Flag | Default | Meaning |
|---|---|---|
| `--baseline <path>` | `docs/validation/benchmarks/bench-safety-2026-12-21.json` | Committed baseline report |
| `--candidate <path>` | `bench-safety.json` | Fresh report from `scripts/bench-safety.mjs` |
| `--max-p50-ratio <n>` | 2.0 | Fail when candidate `p50_us` / baseline `p50_us` exceeds `n` |
| `--max-p95-ratio <n>` | 3.0 | Fail when candidate `p95_us` / baseline `p95_us` exceeds `n` |
| `--min-p50-delta-us <n>` | 25 | Noise floor: a p50 ratio breach only fails when the absolute increase also exceeds `n` microseconds |
| `--min-p95-delta-us <n>` | 100 | Noise floor for p95 |
| `--json` | off | Print the JSON report to stdout |
| `--out <file>` | none | Also write the JSON report to `<file>` (parent dirs created; not written on SKIP) |
| `-h`, `--help` | — | Usage text |

For each result id the check compares `p50_us` and `p95_us` as
`candidate / baseline`. A ratio breach alone does not fail: the absolute
increase (`candidate - baseline`) must also exceed the noise floor
(`--min-p50-delta-us`, default 25 µs; `--min-p95-delta-us`, default 100 µs;
both floors added in commit `2c6a2109`).
Sub-10 µs benchmarks on shared CI runners swing by several microseconds from
scheduler jitter, so a 2x ratio there is noise, not a regression; millisecond
measurements such as chain verification still fail because their absolute
deltas are far above the floor. It also fails when a result id is missing from
the candidate or newly added, because the benchmark set then no longer matches
the baseline. A baseline metric of 0 is reported as not comparable instead of
dividing by zero. Paths passed on the command line resolve from the current
directory; the defaults resolve from the repository root.

If the candidate file is missing (or holds the bench script's own
`{"skipped": true, ...}` JSON), the check prints an honest `SKIP` line and
exits 0, so CI can run it before a bench artifact exists.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Every ratio breach is within the noise floor and no mismatch, or SKIP (candidate missing) |
| 1 | At least one ratio exceeded its threshold beyond the noise floor, or a result id was missing/added |
| 2 | Usage error, or baseline/candidate unreadable or malformed |

JSON schema id: `dirgha.bench-regression/v1`. Each result row carries
`baseline`, `candidate`, `deltas`, `ratios`, per-metric `checks`
(`ratio_exceeded`, `delta_exceeded`, `verdict` of `ok`, `noise`, `exceeded` or
`not_comparable`), a pass/fail `status`, `floored` reasons and `failures`; the
summary counts `passed`, `failed`, `missing`, `added` and `floored`, and the
report-level `status` stays `pass`/`fail`.

## Related checkers and drills

Companion scripts that validate the benchmarks above, plus the parity, backup and
doc-hygiene drills. They are Node ESM: the backup drill also needs the
control-plane dependencies for the restored service. All exit 0 on pass or an
honest SKIP.

| Command | What it checks |
|---|---|
| `node scripts/parity-smoke.mjs --json` | Cross-surface approval/receipt parity: one governed flow through the policy engine and pinned Lokahi gate probe, the cli/desktop/web approval adapters on one hash-chained queue, a canonical receipt, then offline verification. SKIPs without `dist/`. See `docs/experience/PARITY-PROOF.md`. |
| `node scripts/check-bench-regression.mjs` | Baseline-vs-candidate `p50_us`/`p95_us` ratios per result id; defaults fail above 2x (p50) / 3x (p95) only when the absolute delta also exceeds 25 µs / 100 µs. See the section above. |
| `node scripts/backup-restore-drill.mjs --json` | End-to-end control-plane backup/restore/start: seed SQLite with the real schema, back up, restore, re-check integrity, schema version, row counts and SHA256 against the bundle manifest, start the server against the restored database, check `/api/v1/health` and read a restored workspace/evidence row back through the API; reports measured durations and RTO. Manual steps stay in `docs/operations/BACKUP-RESTORE-DRILL.md`. |
| `node scripts/check-doc-paths.mjs` | Every backticked repo-relative file path in `docs/{architecture,experience,product,operations}/*.md` still exists. |
| `node scripts/check-public-docs.mjs` | Public/private hygiene for `docs/**/*.md`, root `README.md` and `AGENTS.md`: no private workspace paths, pricing, unbacked status ratios or competitor names. |

npm aliases:

```sh
npm run bench:safety       # node scripts/bench-safety.mjs
npm run bench:regression   # node scripts/check-bench-regression.mjs
npm run parity:smoke       # node scripts/parity-smoke.mjs
npm run backup:drill       # node scripts/backup-restore-drill.mjs
npm run soak:memory        # node scripts/soak-memory.mjs
npm run check:doc-paths    # node scripts/check-doc-paths.mjs
npm run check:public-docs  # node scripts/check-public-docs.mjs
```
