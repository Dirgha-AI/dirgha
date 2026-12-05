# Constraints & flags log (append-only)

Process rule: every constraint hit during autonomous work is recorded here with
date, impact, and mitigation. Flags are reported to the master session, not buried.

## 2026-12-05 — P0 autonomous run
1. **Evidence schema is quantum-shaped.** `evidence.py` requires resources/physical sections;
   geometry tasks (circpack) can't produce a valid pack. Impact: driver attaches
   `solver-result.json` instead of a validated pack. Fix (P1): generalise pack sections
   to `sections: {name: {...}}` with per-domain validators, keep quantum as one profile.
2. **Dev signing only.** Receipts use HMAC-SHA256 with a local key file (shared secret ≠
   Ed25519). Impact: third-party verification requires sharing the secret — unacceptable
   for public receipts. Fix (P1): Ed25519 (`cryptography` or pure-Python implementation),
   public-key verification, key-id in receipt.
3. **No sandbox.** Sealed evaluators and programs execute as local subprocesses.
   Impact: untrusted task packs are code execution. Fix (P2): Lokahi policy + container
   runner; until then: trusted tasks only (documented in README/SPEC).
4. **Agent-less budget zeros.** P0 driver workers are deterministic; ledger honestly records
   tokens=0/usd=0. Impact: budget enforcement unproven until LLM agent adapter lands (P1).
5. **Seal covers evaluate.py only.** task.md/spec hashes are in the manifest but the
   *seal* concept binds evaluator. Impact: spec tampering changes spec_hash (detected at
   verify vs receipt) — acceptable, but document that verify compares against receipt,
   not against a trusted registry. Fix (P3): registry-signed task packs.
6. **Replica scoring in solvers.** Search guided by copied scoring math; sealed evaluator
   authoritative at record time. Impact: replica/sealed divergence would surface as
   sealed_best_score mismatch — driver records both, paper states limitation.

## 2026-12-05 — cloud quantum baseline (mlai, PySCF 2.15.1 / OpenFermion 1.8.1)
7. **PySCF 2.15 API breaks**: `run()` returns the object (not tuple); `MP2/CCSD.kernel()`
   returns correlation energy only. Fix in quantum_baseline.py `_energy` + add mf.e_tot.
   Real totals verified: HF -74.9629, MP2 -74.9983, CCSD -75.0121 Ha.
8. **openfermion-pyscf API**: `run_pyscf` needs an OpenFermion `MolecularData`, not a pyscf
   Mole or geometry list; JW operator via `get_molecular_hamiltonian()`; no `n_qubits` attr
   (fallback to 2*nao). Result: 1086 JW Pauli terms, 14 qubits for H2O/STO-3G.
9. **mlai cloud**: Large profile locked until after free month (use Medium);
   `cloud sh` hard 90s limit → background install + poll; sync conflicts never auto-overwrite
   (use `--pick path=laptop`). Pattern now codified in skill `mlai-cloud`.
11. **Docker live-daemon proof (dirgha-server, 5 Dec 2026).** No Docker locally
    or in mlai cloud sandbox (checked). On dirgha-server (Docker 29.10.1):
    full suite 25/25 incl. `test_sandbox` — Grover baseline evaluated inside
    `python:3.11-slim` via SCIENCE_SANDBOX=docker, network none. Suite-test
    extraction cleaned afterward; tracked files restored (git checkout).
    Docker mode requires an image with task deps — slim covers stdlib tasks.

## 2026-12-05 — M2 sequencing decision (autonomous)
10. **Monorepo integration deferred, standalone M2 done instead.** Factory lane
    `dirgha-M20-desktop-agent-panel` is live in the Dirgha tree; writing there now would
    collide. Shipped meanwhile: secret-stripped evaluator env + stdio MCP server
    (verify/inspect/problems), 13/13 tests (49207b0). Revisit `packages/science-kit`
    port + `dirgha science` verb when M20 closes or Salik directs a lane switch.
