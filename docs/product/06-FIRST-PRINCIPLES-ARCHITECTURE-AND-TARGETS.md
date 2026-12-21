# First-principles architecture, targets and enterprise-pilot readiness

**Date:** 21 Dec 2026 · **Status:** working architecture spec (wave S2 follow-up)
**Inputs:** `docs/product/01..05`, `docs/architecture/STACK-TAXONOMY.md`,
`docs/architecture/DIAGRAMS.md`, `docs/experience/SCREENS-AND-FLOWS.md`,
`docs/experience/INDUSTRY-STANDARDS.md`, `docs/KNOWN-LIMITS.md`, the 2026-12-19 owner
decision (one product, modules under Dirgha).
**Rule:** targets are labelled **target**; anything measured is dated and cited.

---

## 1. First principles: what must be true

For an autonomous agent to act on real repositories, infrastructure and money on behalf of
a person or enterprise, twelve properties are non-negotiable. Every primitive in the
architecture exists to make one of them true.

| # | Property | What it means | Primitive that owns it |
|---|---|---|---|
| P1 | **Attributable identity** | Every actor (user, Avatar, host, module, agent) is a verifiable key identity; no ambient authority | Dirgha ID (Ed25519 / `did:key`, trust store, rotation) |
| P2 | **Policy outside the prompt** | Tool calls are evaluated against human-authored deterministic rules *before* execution; deny wins; decisions are logged | Dirgha Guard (Lokahi) gate, manifests, decision log |
| P3 | **Isolation with honest degradation** | Execution runs inside an explicit filesystem/network/process scope; if the sandbox cannot run, the system says so and falls back to approval-first, never silently | Sandbox adapter (bwrap / seatbelt / Job Object), runner |
| P4 | **Human control at consequence** | Consequential actions are digest-bound approvals (approve the exact action), durable waits, expiry = refusal, step-up | Approvals engine (ADR-0002), access presets |
| P5 | **Verifiable evidence** | Every action, approval and payment can emit a tamper-evident receipt that verifies offline; a receipt proves integrity and authorization, not truth | Dirgha Receipts (`dirgha.receipt/v1`, hash chain, Merkle, offline verifier) |
| P6 | **Durable, idempotent execution** | Runs survive restarts/crashes; leases fence workers; side effects are at-most-once via outbox/idempotency; retries are bounded | Durable runner, checkpoints, outbox, scheduler |
| P7 | **Model neutrality** | One provider contract; BYOK, OpenAI-compatible, local/offline; context survives model switch; cost is accounted per step | Provider registry + `llm-router`, `agents.defaults` |
| P8 | **Single-writer state** | One writer per store, append-only event journal, schema migrations, clear retention/ownership | SQLite single-writer ADR-0001, migrations, event log |
| P9 | **One product surface contract** | Surfaces are clients of one protocol (`dirgha.rpc` 1.0), one approval model, one receipt viewer, one settings model, one design-token set | `protocol/app-server.schema.json`, generated TS, `docs/DESIGN.md` |
| P10 | **Modules at the edges** | The core never depends on an optional module; absent module = honest unavailable; versioned manifests + capability negotiation | `modules.manifest.json`, `dirgha modules`, module adapters |
| P11 | **Observability and cost** | Structured events, redacted trajectories, opt-in telemetry, budget/SLO/error-budget accounting | Observability docs, `docs/operations/SLO.md`, eval trajectories |
| P12 | **Trustworthy distribution** | Reproducible builds, signed artifacts, SBOM/VEX, provenance, upgrade/rollback, offline install | Release train, `.github/workflows/desktop-release.yml`, SBOMs |

If a change weakens any P1–P12, it is a regression regardless of feature value.

---

## 2. Target architecture: one spine, modules at the edges

```
L0  CONTRACTS (versioned, additive; breaking = new version + adapter)
    dirgha.rpc 1.0 · dirgha.receipt/v1 · policy manifest · approval state machines
    spend envelope · modules.manifest.json · design tokens
L1  KERNEL (Rust crates/ + TS kernel) — trust kernel primitives
    sandbox/exec · policy decision · approvals engine · receipts/ledger · spend
    provider transport · session/turn state machine · identity
L2  RUNTIME (app_server sidecar today → thin shim; packages/control-plane)
    threads/turns · providers · artifacts · automations · avatars · runners/relays
    evidence ingest · billing/spend views
L3  MODULES (edges; feature-flagged; never depended on by L1/L2)
    Guard (bundled) · Scan (builtin + separate) · Computer Use (opt-in Savvy)
    Pay/Spend rails · Lab/Science · Integrations gateway · Witness/Mail/Health
L4  SURFACES (clients only — no business logic)
    CLI · TUI · Desktop (Tauri) · Web console · Mobile · MCP/IDE/extensions
L5  DISTRIBUTION & OPERATIONS
    npm/PyPI/releases · signed installers · deploy charts · CI gates · docs/status · SLO
```

**Dependency rule (enforced by review + tests):** L4 → L0 only; L3 → L0/L1 only; L2 → L0/L1;
L1 → L0. A module importing another module, or a surface bypassing the protocol, is a defect.

**Migration path (where Rust replaces Python):** move L1 primitives into the Rust native
host in this order — sandbox/exec + policy decision (already mirrored in `crates/native-host`,
`crates/lokahi-gate`) → session/turn store + evidence ledger/receipts → provider streaming.
The Python sidecar shrinks to a compatibility shim; the desktop Tauri host spawns whichever
is present and scrubs the AppImage environment first (`app_server/env_scrub.py`,
`desktop/src-tauri/src/sidecar.rs`).

**Module contract template** (every module declares, checked by `npm run modules:check`):

| Field | Meaning |
|---|---|
| `id`, `displayName` (`Dirgha <Module>`), `repoAlias`, `version`, `licence` | identity/provenance |
| `status` | `built-in` / `bundled` / `separate` |
| `default` | on/off (e.g. Guard: off in `developer`, enforced in `team`; Savvy: off) |
| `capabilities` | RPC methods / CLI verbs / tools it adds |
| `failureMode` | fail-closed or honest-unavailable when absent/broken |
| `hotPath` | whether it runs per tool call or out-of-band |
| `conformance` | test command proving the module contract |

**No-new-surface freeze (owner decision 2026-12-19 §2.5):** until the finish gates pass
(one implementation per shared primitive, hero wedge green, release train, honest narrative),
work goes to convergence, reliability and evidence — not new surface area.

---

## 3. Findings to fix now (grounded in this repo)

Ranked by correctness/security/release risk; sources are the product research set.

### P0 — fix before any pilot conversation

| # | Finding | Source | Fix |
|---|---|---|---|
| F1 | Org-policy lock schema mismatch: `docs/ENTERPRISE_STACK.md` nested keys vs `loadOrgPolicyLock` top-level keys | `docs/product/04` | one schema + validator + fail-closed test + doc correction |
| F2 | Enterprise preset does not auto-set `manifestPath`; gateway ignores profile mode | `docs/product/04` | preset sets manifest path; gateway reads resolved profile; tests |
| F3 | No Guard-decision-latency, Scan-duration, receipt-verify or ledger-append benchmark in committed artifacts | `docs/product/03`, `04` | add benchmark lane B1–B10; publish dated JSON under `desktop/evidence/perf/` or `docs/validation/` |
| F4 | Design-conformance, bundle-budget, memory-budget, docs-truth, eval gates are local scripts only; no committed axe artifact | `docs/experience/INDUSTRY-STANDARDS.md` | wire into `.github/workflows/ci.yml`; commit axe JSON artifact |
| F5 | Version/doc drift: `docs/MODULES.md` 2.2.3 vs manifest/`package.json` 2.2.8; Science manifest vs `science-kit`; `VISUAL-EVIDENCE` 24 vs 27 PNGs; settings-search evidence conflict | `docs/product/04`, `docs/experience/INDUSTRY-STANDARDS.md` | single source (manifest) drives docs/check; reconcile evidence files |
| F6 | Desktop RAM exceeds targets: idle ~471 MB (target ≤250), active ~520–576 MB (target ≤350) | `desktop/evidence/perf/README.md` | sidecar diet → Rust; WebKit tuning; memory budget in CI |
| F7 | Unsigned installers only; install smoke workflow exists but has never run | `docs/desktop/RELEASE.md`, `.github/workflows/desktop-install-smoke.yml` | run smoke on `desktop-v2.2.8-unsigned-r3`; signing path is owner-gated (no spend for now) |
| F8 | No committed consolidated desktop gap-matrix artifact (16/34 & 124/229 live only in internal status) | `docs/product/01`, `03` | commit a dated matrix JSON generated from tests/evidence |

### P1 — pilot hardening

- Real-model eval suite with fingerprints and published numbers (the harness exists in
  `src/eval/`; no benchmark numbers are claimed today). Curated 10–20 tasks, pass@1 with
  Wilson intervals, exact McNemar gate, cost per successful task.
- Cross-surface approval + receipt parity proof on one fixture (Desktop + CLI + Web).
- Soak/leak tests (8 h session, memory drift ≤5 %), runner crash-recovery timing
  (kill worker mid-run → lease expiry → resume; zero double-execution), backup/restore drill.
- Web/Mobile/TUI flow evidence sweeps (per `docs/experience/SCREENS-AND-FLOWS.md` gaps).
- Single canonical implementations per primitive: identity, receipts, approvals, spend,
  policy, sandbox (UN2–UN7 of the 2026-12-19 decision).
- Observability: live SLO measurements (fix `metrics_process_scope` / `window_unknown`
  caveats), opt-in crash reporting, run-level traces; error-budget policy.
- Host transport: `hostd` loopback → relay deployment, reconnect/queue, key rotation.
- Threat model + security questionnaire pack + pen-test RFP (no audit claims before it exists).

### P2 — scale

- HA/Postgres path for multi-instance control plane; multi-tenant authorization tests.
- Native Rust UI evaluation (GPUI/egui/Slint) only if Tauri+WebKit misses RAM target.
- Native macOS AX acceptance, Windows/macOS signed release train.
- Continuous eval regression in release pipeline; model-routing cost benchmarks.

---

## 4. Targets and objectives (measurable)

### 2.3 GA (convergence + reliability)

| Area | Metric | Baseline (dated) | 2.3 target |
|---|---|---|---|
| Memory | Desktop idle / active PSS | ~471 / ~520–576 MB (21 Dec, Linux AppImage) | **≤250 / ≤350 MB** |
| Startup | Shell ready (native Tauri) | 854 ms (vite preview, 20 Dec) | **≤2 s cold** (native measured) |
| Bundle | gzip total | 1.48 MB (20 Dec) | hold ≤1.5 MB with budget gate in CI |
| Performance | Guard decision p50/p95; receipt verify; Scan fixture | unmeasured | measured + published; Guard p50 ≤5 ms/p95 ≤20 ms (target), verify ≤1 ms warm |
| Quality gates | desktop 34/34; program ≥90 % verified; docs-truth 0; axe 0 | 16/34; 124/229; docs-truth 0 after this wave | **34/34, ≥90 %, 0, 0 committed artifact** |
| Eval | Curated real-model suite pass@1 + cost/task | harness only | suite green in CI gate; numbers published |
| Release | Install smoke on 3 OSes; upgrade/rollback test | workflow written, never run | **3/3 green; rollback tested** |
| Governance | Org-lock fail-closed; preset/gateway fixes; red-team suite | F1/F2 open | fixed + tests green |
| Reliability | 8 h soak drift; crash recovery | unmeasured | ≤5 % drift; recovery ≤60 s; zero double-exec |
| Hero wedge | 10-minute governed path on clean machine | partial (real-model task proven) | **recorded, reproducible script + video** |

### 2.4 (platform maturity)

- Signed Windows NSIS + macOS DMG + Linux AppImage (owner-gated spend), reproducible
  builds, SBOM/VEX per release, Rust kernel owns sandbox/policy/session/receipts/provider
  transport, Python sidecar optional; HA control-plane path; host transport relay live;
  continuous evals with published benchmark board.

---

## 5. Enterprise pilot readiness

**Verdict today: NOT ready for an enforcing enterprise pilot. Ready for a
design-partner / monitor-only pilot once the P0 list is closed (realistic: 2–3 waves of
focused work), and only on Linux/unsigned until signing is funded.**

### Pilot gate checklist (all must be true)

**Technical**
- [ ] F1–F8 closed (policy lock schema, preset/gateway, benchmarks, CI gates, drift, RAM, install smoke, committed gap matrix).
- [ ] Clean-machine install + uninstall verified on Windows, macOS, Linux (unsigned waiver documented if signing not yet funded).
- [ ] Hero wedge demo recorded end-to-end: install → repo → provider → Avatar team → policy gate → approval → sandboxed run → diff → offline receipt verify → spend cap.
- [ ] Org policy lock fails closed and cannot be bypassed by flags; enterprise preset sets signed manifest; gateway enforces resolved profile.
- [ ] Approvals: digest-bound, expiry = refusal, durable wait survives restart; deny wins; audit of every decision.
- [ ] Receipts verify offline with the daemon stopped; tamper tests pass; export bundle.
- [ ] Spend caps: fail-closed zero-cap default, reserve/commit/release conservation, dry-run.
- [ ] Backup/restore drill + upgrade/rollback documented and tested; single-writer topology stated (no HA claim).
- [ ] Security: threat model, data-flow, red-team suite (prompt injection/policy bypass) green, pen-test scheduled (no compliance claims).
- [ ] Observability: run-level traces, live SLO endpoint without the process-scope caveat, opt-in telemetry off by default, incident runbook.

**Product / UX**
- [ ] Desktop 34/34 verified rows; cross-surface approval/receipt parity (Desktop + CLI + Web) on one fixture.
- [ ] Web/Mobile/TUI critical flows evidenced; accessibility axe artifact committed; keyboard maps.
- [ ] 10-minute onboarding; provider connect in 2 steps; honest empty/error/degraded states.

**Commercial / legal (owner)**
- [ ] Signed pilot paper with KPI, baseline, kill criteria; support owner + response time; DPA + security questionnaire pack; pricing ladder published (planning model, not actuals).

### What a pilot should promise (and not promise)

Promise: deterministic policy outside the prompt, sandboxed execution with honest fallback,
digest-bound approvals, offline-verifiable receipts, bounded spend, durable runs, BYOK/local
models, self-host/air-gap. Do **not** promise: SOC 2/ISO/HIPAA, audited status, HA/failover,
realtime voice, native desktop control by default, benchmark superiority, or "receipts prove
truth".

---

## 6. How to build and ship continuously without drift

1. **Contracts first.** Change `protocol/app-server.schema.json`, `dirgha.receipt/v1`,
   policy/approval/spend schemas or `modules.manifest.json` first; regenerate TS; additive
   only; breaking = new version + adapter. ADR for every primitive decision.
2. **One writer per area, waves of 3–5 lanes.** Each lane: exclusive write area, acceptance
   command, evidence path. Coordinator verifies from git/disk/logs, merges, updates matrix.
   Heavy verification on `dirgha-server` under turnstile; build/install tests on GitHub
   Actions; cloud sandboxes for parallel evidence.
3. **CI is the contract gate** (every push): lint/typecheck → unit/contract → eval gate →
   design-conformance → bundle-budget → memory budget (Linux) → docs-truth → module manifest
   check → desktop build → install smoke (dispatch/nightly) → signed release (manual
   promotion). Red CI blocks merge; no exceptions.
4. **Release train.** SemVer, immutable tags, patch releases for corrections; module
   versions in `modules.manifest.json`; compatibility matrix; deprecation policy (announce,
   keep working one minor, remove only with replacement).
5. **Optionality tests.** For every module: a test that the core works with the module
   absent (honest unavailable) and with it present (contract), plus the hot-path latency
   budget when enabled.
6. **Evidence discipline.** Every claim has a dated command/artifact; evidence files are
   generated, not hand-edited; drift between docs and evidence fails `docs-truth`.
7. **Performance and reliability budgets as code.** Bundle budget, memory budget, startup
   budget, soak test, crash-recovery test — fail PRs, not dashboards.
8. **Ralph loop per gap.** pick top open row → brief → implement in isolated worktree →
   acceptance command on Linux/CI → evidence + matrix update → commit → next. No report-only
   iterations.

---

## 7. Immediate next waves (mapped to findings)

| Wave | Lanes | Exit |
|---|---|---|
| **S3 (this week)** | F1 org-lock schema + F2 preset/gateway · F4 CI gate wiring + axe artifact · F3 benchmark lane (Guard/Scan/receipt/ledger) · F5/F8 drift + gap-matrix artifact · F7 run install smoke on r3 | P0 correctness/release blockers closed; CI gates red/green proven |
| **S4** | F6 RAM diet (sidecar→Rust phase 1 + WebKit tuning) · eval suite + real-model benchmark · soak/crash-recovery tests · cross-surface approval/receipt parity | idle ≤300 MB; eval numbers published; parity proof |
| **S5** | Hero wedge recording · security pack/threat model/red-team · backup/restore + rollback drill · pilot checklist sign-off | **Pilot-ready (monitor-only) gate** |
| **S6** | 2.3.0 release train (signing decision, signed installers when funded, SBOM/VEX, upgrade feed) | 2.3 GA |

---

## 8. What "flawless" means operationally

- **Fail-closed where consequence lives** (policy, approvals, spend, org lock, sandbox
  fallback notice), **fail-open only where the user chose it** (developer profile, advisory).
- **No silent degradation**: every fallback is visible in UI, logs and evidence.
- **Every side effect is idempotent or fenced**; every decision is attributable; every
  artifact verifies offline.
- **Bounded everything**: budgets, caps, retries, timeouts, memory, bundle size, token cost.
- **Proven, not asserted**: each target has a command, a dated artifact and a CI gate.
