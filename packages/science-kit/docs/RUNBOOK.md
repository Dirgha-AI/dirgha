# Science Kit ops runbook (M4 prep)

## Install
- Standalone: `pip install .` from repo root (core), `pip install ".[signing]"`
  for Ed25519, `pip install ".[quantum]"` for PySCF/OpenFermion extras.
- Heavy deps (PySCF/Qualtran/QDK) belong in mlai cloud venvs, not the laptop
  (skill `mlai-cloud`): sync folder, background-install, run, bring results.

## Daily operations
- New task: `science-kit init <dir> --task-id <id>` → write task.md,
  sealed evaluate.py, program_0 + broken_program → `conformance` must pass.
- Run: `science-kit run <task> --key-file <exported HMAC key>` (P0 driver) or
  loop via tools (autonomous_run / run_h2o_pack / run_sakana_proof).
- Verify anyone's run: `science-kit verify <run_dir> --task-dir <task>
  --pub-key-file <trust-root-pubkey.pem>` (Ed25519) or `--key-file` (HMAC dev).
  Add `--task-dir` to re-hash the seal; evidence digests are always re-hashed.
  No network needed.
- Keys: dev keys live in gitignored `.tmp-test/`; production keys never enter
  the repo (receipts carry signatures only). Rotate by generating a new pair;
  distribute the trust-root pubkey out of band, never from inside a run dir.
  MCP verify reads `SCIENCE_PUBKEY_FILE`; the inspector takes `--pubkey`.

## Troubleshooting
- `conformance failed: broken_program did not fail` → evaluator cannot
  distinguish good/bad; fix evaluator or broken control, never waive.
- `verify` hash mismatch → envelope tampered or truncated; treat as invalid.
- `paper_blocked` in events → pilot gate: attach evidence pack or use a
  worker with ablations; never edit the paper by hand to hide the block.
- Cloud sh timeouts (>90s) → background nohup + poll (mlai-cloud skill).

## Release checklist (per version)
1. Full test suite green locally + cloud. 2. Anchor artifacts refreshed
(quantum-baseline/qualtran-qft/evidence.json with tool versions).
3. MILESTONES checkboxes updated with commit refs. 4. Notify master session
with milestone id, evidence paths, head hashes, blockers.
5. Nothing pushed/published without Salik's per-instance approval.
