# Dirgha Science Kit — full milestone & task plan (parity target)

Parity = match-or-beat shipped peers (Sakana v3, Robin, DeepScientist, InternAgent,
RD-Agent) on capability, then win on verification. Edison/Co-Scientist are closed —
parity there = interop + open alternative, not clone.

## Parity matrix (✓ shipped · ◐ partial · ✗ missing)

| Capability | Sakana v3 | Robin | DeepSci | **Dirgha today** | Gap → milestone |
|---|---|---|---|---|---|
| Task contract + sealed evaluator | ✓ | ✗ (LLM rank) | ◐ | ✓ conformance | registry-signed packs (M5) |
| Signed receipts / offline verify | ✗ | ✗ | ✗ (git only) | ◐ HMAC dev | **Ed25519 (M1)** — our lead |
| Agent loop (ideate→experiment→eval) | ✓ | ◐ (no exec) | ✓ | ◐ deterministic workers | LLM/coding-agent adapters (M1) |
| Coding-agent CLIs (opencode etc) | ✓ | ✗ | ✓ | ✗ interface only | adapters (M1) |
| Baselines/ablations/posthoc phases | ✓ | ✗ | ◐ | ✗ | loop phases (M1–M3) |
| Paper output w/ claim-evidence links | ✓ | ◐ reports | ◐ | ◐ stub | claim-hash linking enforced (M3) |
| Budget enforcement (tokens/usd/time) | ◐ presets | ✗ | ◐ daemon | ✗ recorded only | Lokahi-backed enforcement (M1 loop, M2 gate) |
| Security scan of agent artifacts | ✗ | ✗ | ✗ | ✗ | Arniko gate (M2) |
| Sandbox for untrusted evaluators | ◐ Docker | ◐ | ✗ | ✗ | container runner (M2) |
| Desktop/run inspector UI | ◐ web | ✗ Jupyter | ✓ Studio | ✗ | desktop Science view (M2) |
| Interop (Sakana tasks, Metriq, Robin) | — | — | — | ✗ | adapters (M3) |
| Vertical evaluators | ◐ ML tasks | bio | ◐ ML | ◐ quantum baseline + MuJoCo ext | Qualtran/Azure pack (M1), registry (M5) |
| Packaging/install (pip/brew/etc) | ✓ | ✓ | ✓ | ✗ source only | wheel + releases (M1) |
| RBAC/audit/billing (enterprise) | ✗ | ✗ | ✗ | ✗ in kit (✓ in Dirgha core) | control-plane mapping (M4) |
| Linux CI / soak / clean-room repro | ◐ | ◐ | ◐ | ◐ local tests | CI on dirgha-server/cloud (M1) |

## Milestones (tasks → acceptance gate)

**M0 P0 Foundation — DONE** (4be7d4e, f3fc3df, d3f461a)
- [x] Task contract + sealed evaluator + conformance · [x] hash-chained envelope + HMAC receipt + offline verify
- [x] CLI init/conformance/run/verify/pack/paper · [x] problems registry+board · [x] 2 autonomous solves w/ receipts
- [x] Real H2O baseline in mlai cloud (PySCF/OpenFermion, JW 1086) · [x] mlai-cloud skill + pattern

**M1 P1 Real work** ← current
- [x] Agent loop: worker interface + deterministic workers + budget caps (steps/wallclock enforced, ledger signed) — 2446c83
- [x] Coding-agent adapter (command worker + token ledgering; opencode/mlai templates) — test_command_worker_loop_ledgers_tokens
- [x] Ed25519 receipts (sign/verify; HMAC kept as dev fallback) — 2446c83
- [x] Real quantum pack: H2O evidence.json committed (CCSD −75.0121 Ha, JW λ=72.0/1086 terms, walk 2090 T/query ×45,002 ≈9.4e7 T, Azure QDK 508,800 physical qubits / 902 s)
- [x] Packaging: pyproject wheel installs in clean cloud venv (`dirgha-science --help` OK); Linux tests in cloud sandbox
- Gate: external-style task (Sakana circpack import) runs end-to-end; clean-clone repro; tamper suite green

**M2 P2 Dirgha integration**
- [ ] `packages/science-kit` in monorepo; `dirgha science` verb; submit-paper migration (real PR path + tests)
- [ ] Lokahi budgets fail-closed (loop enforces steps/wallclock today) · Arniko scan gate (subset regex scanner shipped, M4) · sandbox runner (env allowlist + cwd confinement + timeouts shipped; container runner not yet shipped)
- [ ] Desktop Science inspector (reuse Liquid Reader/Carbon assets) · MCP tools (run/verify/inspect/evidence)
- Gate: tests prove overspend + unscanned + unsandboxed runs are blocked

**M3 P3 Interop & proof**
- [x] Sakana-v3 adapter (import task+envelope) · Metriq export — 26bc610/69a8448, proof docs/INTEROP-PROOF.md
- [x] Robin CSV ingest hardening (sealed envelope from robin_output CSVs) — test_ingest_robin_output_sealed
- [x] Ablations/posthoc phases in loop; paper carries ablation/posthoc sections under receipt head; hard-fail pilot gate implemented (`require_evidence`) with tests
- [x] Public proof run on third-party task (Sakana v3 circpack import + conformance + sealed baseline 0.9598; docs/INTEROP-PROOF.md)
- [x] H2O evidence pack inside sealed envelope (Ed25519 receipt, tools/run_h2o_pack.py)
- Gate: unmodified external task completes + verifies; paper claim links all resolve

**M4 P4 Pilot-ready (v1.0)**
- [ ] Control-plane mapping: envelope→runs/artifacts/approvals/traces/billing export shipped (dirgha_science/controlplane.py); RBAC/audit server side awaits pilot
- [ ] Signed releases + SBOM · ops runbook · support tiers · data-retention controls
- [ ] Pilot SOW template; NEDO S-16 consortium demo; XPrize-finalist verifier pilot
- Gate: ≥1 paid pilot or signed LOI

**M5 P5 Ecosystem**
- [ ] Evaluator plugin registry (anyone hosts packs) · GitHub Action verifier · papers/DOI flow hardened
- [ ] Standalone repo extraction only on triggers (≥5 external contributors or ≥100 ext. runs/wk)
- Gate: third-party packs in registry solved by third-party agents, receipts verified

**M6+ Research frontier (post-parity)**
- [ ] Lean-verified circuit optimizations (DeepMind method) as a vertical evaluator
- [ ] Wet-lab/hardware-in-loop adapters via Dirgha robotics (MuJoCo→real)
- [ ] Cross-lab problem federation (registry-of-registries, LeftToSolve-style packs)
