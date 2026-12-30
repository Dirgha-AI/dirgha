# Interop proof — Sakana Agentic Scientist v3 circpack (5 Dec 2026)

Real third-party task (github.com/SakanaAI/AI-Scientist-v3, examples/circpack),
sparse-cloned and imported unmodified by `dirgha_science.interop.import_sakana_task`.

## What their task actually looks like
- `task.md` (goal: maximize sum of radii, n=26, unit square)
- `evaluate.py` — argparse CLI (`--program_path`, `--results_dir`), loads a
  `solution()` function via importlib in a child process with timeout,
  validates packing, writes `metrics.json` (`combined_score`) + `correct.json`.
  Imports sibling `capture.py` (OutputCapture).
- `program_0/program_spec.toml` (`code_root="src"`, entrypoint `program.py`)
  + `program_0/src/program.py` defining `solution() -> (centers, radii, sum)`.

## Adapter mapping (interop.py v2)
- Entrypoint resolved from program_spec.toml → `src/program.py`.
- Original evaluator + sibling modules vendored verbatim under `_sakana/`.
- Generated shim `evaluate.py` (our sealed contract): calls vendored
  `main(entry, tmpdir)`, maps metrics+correct to `{"score": ...}` JSON,
  exit 0 iff correct.
- Baseline copied recursively to `program_0/`; `broken_program/` generated
  with `solution()` raising (negative control).
- Provenance recorded in spec.json `imported_from` (format, source, entrypoint).

## Result (mlai cloud sandbox, .venv python3.11 + numpy)
```
conformance_passed: true
baseline_score: 0.9597642169962064   (sum of radii, Sakana baseline construction)
baseline_exit: 0
```
Broken program fails conformance as designed. Local suite: 19/19 incl.
synthetic Sakana-shape import test.

## Known limits
- Loop solving of imported Sakana tasks uses the generic `command` worker
  (their investigation loop format is richer; we do not fork it).
- Vendored evaluator is executed as-is: trusted-task assumption remains
  until the M2 sandbox runner lands.
- Robin CSV ingest / full Metriq schema parity: documented subset only.

## Local sealed run (closing the audit gap)
The imported task was also run through the investigation loop in-cloud
(`tools/run_sakana_proof.py`, command worker = baseline copy) producing a
sealed envelope now stored locally at
`../science-runs/sakana-circpack/20261205T102225-2d1e50/`:
baseline = best = 0.9597642169962064, receipt head
`2981d41fe5c90a09cabb5e9cdcb49e071e77634cf47a2b5f21ea5af6aacb38a5`,
`verify` ok:true locally. The score is now backed by a locally
auditable receipt like the other three packs.

## Ed25519 re-seal (master caveat closed)
Re-run with Ed25519 signing (`tools/run_sakana_ed25519.py`): local run at
`../science-runs/sakana-circpack-ed25519/20261205T102734-2d1e50/`,
receipt head `5ced443df765be505794e6354e2981c019f59d77f9d8b393aceb1fff9b6f3da0`,
scheme `ed25519-v1`, verified locally via
`science-kit verify <run> --pub-key-file <run>/evidence/pubkey.pem` → ok:true.
The vendored `_sakana/` evaluator tree remains in the cloud workspace +
imported task copy (.tmp-test, gitignored) rather than committed
third-party code; reproduction is via sparse-clone + import commands above.

## Robin real-output ingest (closes fixture-only gap)
Real pre-generated Robin output (Future-House/robin `examples/example_outputs/
celiac_disease_2025-05-15_13-27`, sparse-cloned) ingested via
`science-kit import-robin` into a sealed envelope at
`../science-runs/robin-import/import-001/`: 372 candidate rows across
3 CSVs (30 ranked therapeutic candidates, 297 therapeutic ranking results,
45 assay ranking results), top score 299.0, receipt head
`177dcc1e8f1e1b3085c20a66d475301f81ad5fee42c443335521b58c25ac14a3`,
verified locally with key → ok:true. Candidate names keep Robin's raw
tuple-string form (subset mapping, documented in interop.py).
Re-sealed with Ed25519 (`tools/run_robin_ed25519.py`): local run at
`../science-runs/robin-import-ed25519/robin-import/import-001/`, head
`a08c10086b24877892f47ea1dd32267fa02cd080e26f2fdb4c7efba9f914e8d9`,
verified locally via `--pub-key-file evidence/pubkey.pem` → ok:true.
Scheme parity achieved: Sakana + Robin proofs both ed25519-v1.
