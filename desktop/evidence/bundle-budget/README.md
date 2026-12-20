# Desktop bundle-size budget gate — evidence

Lane B3 (turnstile batch B). Date: 2026-12-20 (local). Host: 8 GB Windows
laptop, Node v24.12.0. No `package.json`, `vite.config.ts`, source or dependency
changes were made; `desktop/dist/` is gitignored build output.

## What was run

```
cd desktop
npx vite build                                   # one-time build of current sources, default (Tauri desktop) mode
node scripts/check-bundle-budget.mjs measure     # writes desktop/bundle-budget.json
node scripts/check-bundle-budget.mjs check       # compares dist/ against the baseline
```

`npx vite build` completed in 50.73 s and emitted 49 files into `dist/`.
`check-bundle-budget.mjs` itself never builds anything; it only reads `dist/`.

## Baseline numbers

- Build mode detected: `desktop` (no `dist/web-build.json`).
- Method: `zlib.gzipSync(file, { level: 9 }).length` per file under `dist/`,
  same convention as `scripts/efficiency.mjs` `bundle_size`.
- **KB here = 1024 bytes** (same as `efficiency.mjs`). Vite's build log uses
  decimal kB, so Vite printed `647.35 kB` for the same Monaco chunk that is
  `624.3 KB gz` here — not a discrepancy, just a different kB definition.
- **Total gz (all 49 files): 1,552,032 bytes = 1,515.7 KB gz** (raw
  5,641,552 bytes = 5,509.3 KB).
- **JS + CSS gz (43 files → 42 logical assets): 1,455,749 bytes = 1,421.6 KB gz**
  (raw 5,538,921 bytes = 5,409.1 KB).
- `check` result against the baseline: total gz **+0.0%**, JS + CSS **+0.0%**,
  **44 pass, 0 warn, 0 fail, 0 new, 0 removed → Overall PASS, exit 0**.

### Top 5 assets by gzip

| # | Logical asset | Emitted file | Raw | Gzip | Share of total gz |
|---|---|---|---|---|---|
| 1 | `assets/LocalMonacoEditor.js` | `assets/LocalMonacoEditor-C-YzsxWP.js` | 2,463.6 KB | 624.3 KB gz | 41.2% |
| 2 | `assets/tokens.js` | `assets/tokens-BFX1f7TU.js` | 1,222.4 KB | 363.6 KB gz | 24.0% |
| 3 | `assets/editor.worker.js` | `assets/editor.worker-CNAXFOzz.js` | 274.4 KB | 83.7 KB gz | 5.5% |
| 4 | `assets/ManagementWorkspace.js` | `assets/ManagementWorkspace-2KcZiLiT.js` | 327.2 KB | 81.2 KB gz | 5.4% |
| 5 | `assets/xterm.js` | `assets/xterm-2Ri7-2Zo.js` | 323.0 KB | 80.0 KB gz | 5.3% |

The top 5 account for 1,232.8 KB gz of the 1,515.7 KB gz total (≈81%).

## Threshold behaviour

Same regression bands as the CLI efficiency gate (`bundle_size` in
`scripts/efficiency.mjs`): **warn when growth > 5%, fail when growth > 10%**,
where `delta_pct = (current_bytes - baseline_bytes) / baseline_bytes * 100`.
Because comparisons are strict `>`, exactly +5.0% still passes and exactly
+10.0% only warns.

Gated rows:

1. `total_gz` — gzip of every file under `dist/`.
2. `js_css_gz` — gzip of `*.js` / `*.mjs` / `*.cjs` / `*.css` only.
3. Each logical JS/CSS asset present in both baseline and current dist
   (content hash stripped: `assets/tokens-BFX1f7TU.js` → `assets/tokens.js`).

New or removed logical assets are listed with status `new` / `removed` but do
not gate on their own; their bytes are already reflected in the totals. A
baseline value of 0 with non-zero current size fails.

Exit codes: `0` = pass / warn / skip, `1` = regression in the fail band or bad
baseline, `2` = usage error.

### Exercised in a temp directory (outside the repo, cleaned up)

| Scenario | Result |
|---|---|
| `check --dist <missing>` | SKIP with reason, exit 0 |
| `measure --dist <missing> --baseline <temp>` | SKIP with reason, exit 0, temp baseline **not** created |
| copy of `dist` + 85 KiB random `.bin` | total **+5.61%**, JS/CSS +0% → overall `warn`, exit 0 |
| copy of `dist` + 200 KiB random `.bin` | total **+13.20%** → overall `fail`, exit 1 |
| copy of `dist`, 20 KiB random appended to xterm chunk | `assets/xterm.js` **+26.61% fail** while total **+1.4% pass** → overall `fail`, exit 1 (per-asset gate independent of total) |
| `check --update --baseline <temp>` | exit 0, `generated_by` updated to `... check --update` |
| missing baseline | exit 1 |
| unknown subcommand / unknown option | exit 2 |
| `--help` | exit 0 |
| `check --json` run twice | byte-identical stdout (16,123 bytes, sha256 prefix `82aafe985cd45241`) |

## How to run

```
cd desktop
npm run build                                     # or: npx vite build  (default Tauri desktop mode)
node scripts/check-bundle-budget.mjs measure      # record/overwrite bundle-budget.json
node scripts/check-bundle-budget.mjs check        # gate; exit 1 on >10% regression
node scripts/check-bundle-budget.mjs check --update   # intentional baseline refresh
node scripts/check-bundle-budget.mjs check --json     # machine-readable report
node scripts/check-bundle-budget.mjs check --all      # list all 42 assets, not top 10
```

Options: `--baseline <file>` (default `desktop/bundle-budget.json`), `--dist <dir>`
(default `desktop/dist`), `--update`, `--json`, `--all`, `-h/--help`.

The orchestrator wires the script into `package.json`/CI later; this lane did
not edit `package.json`.

## Files

- `desktop/scripts/check-bundle-budget.mjs` — the gate (Node stdlib + `node:zlib`
  only, no new dependencies).
- `desktop/bundle-budget.json` — recorded baseline: `schema_version: 1`,
  thresholds, totals, and 42 logical JS/CSS assets with exact bytes and emitted
  file names. No timestamp, so re-measuring the same `dist/` reproduces it
  byte-for-byte.
- `desktop/evidence/bundle-budget/README.md` — this file.
- `desktop/evidence/bundle-budget/measure.log` — human `measure` output.
- `desktop/evidence/bundle-budget/measure.json` — `measure --json` baseline (identical to `bundle-budget.json`).
- `desktop/evidence/bundle-budget/check.log` — human `check` output (PASS, exit 0).
- `desktop/evidence/bundle-budget/check.json` — `check --json` report (PASS, exit 0).
- `desktop/evidence/bundle-budget/check-all.log` — `check --all` human output.

## Notes and limits

- `build_mode` is detected from `dist/web-build.json`, which `vite.config.ts`
  emits only for `--mode web`. A baseline/current mode mismatch is reported as a
  note, not a failure; sizes still gate.
- Content hashes change when file contents change, so per-asset rows aggregate
  by hash-stripped logical name. Two `dist-js-*.js` chunks share
  `assets/dist-js.js` and are summed into one logical entry (43 files → 42
  logical assets).
- This evidence proves the zero-regression PASS on this machine's build of the
  current source, plus the synthetic warn/fail/per-asset/SKIP behaviours above.
  It is a relative gate (5% / 10% over the recorded baseline), not an absolute
  byte ceiling.
- `dist/` is gitignored: on a fresh checkout, `check` prints SKIP until a build
  exists. Refresh the baseline with `measure` after intentional dependency or
  source-size changes.
