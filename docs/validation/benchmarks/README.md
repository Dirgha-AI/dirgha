# Safety & receipts micro-benchmarks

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

## Baseline status

**No baseline numbers are committed yet.** This harness was added without
running `npm run build` locally (the laptop policy forbids local builds/tests),
so any number here would be fabricated. Generate a baseline on the target host
or CI runner with:

```sh
npm run build && node scripts/bench-safety.mjs --json --out docs/validation/benchmarks/baseline-$(date +%F).json
```

and commit the resulting file together with the host metadata it contains.
Numbers from different machines, Node versions or concurrent load are not
comparable; re-run rather than compare across hosts.

## Wiring into CI later

Suggested CI shape (not yet wired):

1. After the existing build step (`npm run build`), run
   `node scripts/bench-safety.mjs --json --out bench-safety.json` on a pinned
   Linux runner.
2. Upload `bench-safety.json` as a build artifact for trend tracking.
3. Only once a baseline from the same runner class is committed, add a
   comparison step (for example a future `--check <baseline>` mode) that fails
   on a p95 regression band. Until then, treat the output as informational:
   the script exits 0 on success and on a missing `dist/` build.
4. Keep it out of `npm test`; it needs `dist/` and is a measurement, not a unit
   test.
