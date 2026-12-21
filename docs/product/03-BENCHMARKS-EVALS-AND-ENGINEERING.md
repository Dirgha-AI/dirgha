# Benchmarks, Evals and Engineering Practice — Research Brief

Status: research baseline for Dirgha 2.3 / 2.4 planning.
Date: 2026-12-21. Lane: P3 (wave S2).
Scope: the Dirgha stack as a whole — CLI/kernel, app-server, desktop, eval harness, CI.

Evidence legend used throughout:

- **measured** — a committed artifact or dated run in this worktree states the number.
- **target** — a written goal; not yet met or not yet instrumented.
- **unmeasured** — no committed measurement exists.

Nothing in this document is a public benchmark claim. Where a number is single-host
or single-session it is labelled so and must not be generalised.

---

## 1. What we already have (grounded)

Every path below was verified to exist in this worktree on 2026-12-21.

### 1.1 Eval harness — `src/eval/` (`docs/eval-harness.md`)

- Strict JSON suite manifests in `datasets/eval/` (`README.md`,
  `regression-smoke.json`, `skill-learn.json`), parsed by `suite.ts`.
- Sequential runner (`runner.ts`) with cumulative token / cost / wall-clock caps
  (`budget.ts`).
- Per-task trajectory records (`trajectory.ts`), redacted JSON Lines persistence
  (`trajectory-io.ts`, `redact.ts`), and replay without a model (`replay.ts`).
- Reproducibility fingerprint pinning git state, runtime, model and suite content
  (`fingerprint.ts`).
- Report diff / compare (`report-diff.ts`, `compare.ts`, `reporter.ts`).
- Exact McNemar gate with `smoke | release | rsi` presets (`gate.ts`,
  `policy-presets.ts`, `stats.ts`) plus Wilson intervals.
- Verifiers: artifact checks, acceptance-command checks (`verifier.ts`), throwaway
  sandbox with containment (`sandbox.ts`).
- Replay fixtures with named drift errors (`run-fixture.ts`, `fixture-suite.ts`);
  see `docs/REPLAY-EVALS-MEMORY.md`.
- Offline dataset loaders behind an injected executor (`swe-bench.ts`,
  `terminal-bench.ts`, `dataset.ts` checksum verification, `executors/agent-loop.ts`).
- **No benchmark numbers are claimed.** `docs/eval-harness.md` states the harness is
  the foundation for benchmark adapters; running a suite against a real model is the
  only step that spends tokens and is not part of CI.

### 1.2 Offline eval CI gate — `scripts/run-eval-ci.mjs`, `docs/eval-ci.md`, `.github/workflows/eval.yml`

- Runs on every pull request and on manual dispatch.
- Deterministic fixture executor (zero tokens, zero cost, no network); good baseline
  must be green; candidate is `--fixture good|regressed`; smoke preset with
  `maxRegressionPp` tightened to 0.
- Seeded regression changes `config/agent.json` `maxTurns` 4→3; acceptance command
  fails and the gate exits 1.
- Workflow runs `node --test scripts/__tests__/run-eval-ci.test.mjs` then
  `node scripts/run-eval-ci.mjs` and uploads `eval-ci-report/` as an artifact.
- Status: **measured / wired** (offline fixture gate only; not a model benchmark).

### 1.3 Desktop benchmarks — `desktop/scripts/bench-desktop.mjs`

Evidence: `desktop/evidence/benchmarks/desktop-bench-2026-12-20T13-25-35-159Z.md`
and `.json` (2026-12-20, Windows 10 host: i5-4200U, 8 GB RAM, Node 24.12.0, 5 runs).

| Metric | Value | Notes |
| --- | --- | --- |
| Desktop shell ready | **854 ms** median (781.9–1084.6) | web bundle over `vite preview` in headless Chromium; navigation start → `main[data-inspector]` |
| Desktop Chromium working set | **296.7 MB** median (245.7–398.1) | working set (not PSS); one snapshot after shell ready |
| Desktop bundle (total gz) | **1.48 MB** | read from `desktop/bundle-budget.json`, not re-measured |
| Browser launch | 241.1 ms | timed once |
| Peer CLI start (baseline only) | 3297.2 ms median | CLI process start; not apples-to-apples |

The evidence file itself carries explicit caveats: native Tauri build not measured,
Chromium start-up excluded from shell samples, memory is working set not PSS, host
is unpinned. Treat all of these as **measured on one host, one date**.

### 1.4 Bundle budget — `desktop/bundle-budget.json`, `desktop/scripts/check-bundle-budget.mjs`

- Method: gzip level 9 over every file under `desktop/dist`; thresholds warn 5 %,
  fail 10 % relative to recorded baseline.
- Current baseline: total gz **1,558,442 bytes** (raw 5,658,591; 61 files);
  JS/CSS gz **1,462,158 bytes** (55 files). Largest logical assets:
  `LocalMonacoEditor.js` 639,294 gz, `tokens.js` 225,087 gz,
  `editor.worker.js` 85,731 gz, `ManagementWorkspace.js` 85,664 gz.
- Evidence: `desktop/evidence/bundle-budget/README.md` (PASS, +0.0 %),
  `check.json`, `measure.json`, `check.log`, `measure.log`.
- Status: **measured locally; not wired into `desktop/package.json` or any workflow.**
  Build output is gitignored, so a fresh checkout without a build SKIPs.

### 1.5 Memory harness — `desktop/scripts/measure-memory.mjs`, `desktop/evidence/perf/README.md`

Measured 2026-12-21 on the Linux host, single session, Pss with labelled VmRSS
fallback:

| State | Total | Breakdown |
| --- | --- | --- |
| Idle | **~471 MB** | WebKitWebProcess 188 MB, dirgha-desktop 148 MB, sidecar 86 MB, WebKitNetworkProcess 49 MB |
| Active model session | **~520–576 MB** | WebKitWebProcess 225–248 MB, dirgha-desktop 150–167 MB, sidecar 105–112 MB, network 39–49 MB |

- Idle CPU ~0 %.
- Budgets: idle ≤ 250 MB, active ≤ 350 MB — **targets, not met** by the current build.
- Script supports `--budget-idle-mb`, `--budget-active-mb`, `--json`, `--out`,
  `--pids`, `--self-test`; exit 0/1/2.
- CI wiring is described in the README as "intended, not yet wired".

### 1.6 Design conformance gate — `scripts/design-conformance.mjs`

- Single token source `design/tokens.json` (Dirgha Warm Mono) → generated artifacts
  (`desktop/src/styles/generated-tokens.css`, `src/tui/mono-theme.generated.ts`) via
  `scripts/build-design-tokens.mjs`; drift + contrast + conformance gates documented
  in `docs/DESIGN.md`.
- Run 2026-12-21 (`--check`): **7 palettes, 518 contrast pairs, 604 source files
  scanned, 6 documented exceptions, exit 0** (recorded in
  `docs/experience/INDUSTRY-STANDARDS.md`).
- Covers semantic palettes + CLI mono themes; not web console or mobile palettes.
- Status: **measured locally; not in `.github/workflows/*.yml`.**

### 1.7 Risk inventory — `docs/validation/RISKY_FLOWS.md`

Generated by `scripts/risky-flow-inventory.mjs`, gated by `--check` (also run by vitest):

- Scanned files **232**, risky flows **119**, dry-run covered **9**, accepted risk
  **110** (92 from documented root defaults), unclassified **0**.
- Each accepted risk carries a written reason; critical indicators
  (spend/send/deploy/git-write/dispatch) require an exact entry.

### 1.8 Observability and SLOs

- `docs/OBSERVABILITY.md`, `docs/SWARM-OBSERVABILITY.md`,
  `docs/operations/observability-and-cost.md`.
- `docs/operations/SLO.md`: `GET /api/v1/observability/slo?workspaceId=…`; the doc
  states explicitly that example values are **not live measurements**, and the
  response surfaces two caveats as reason codes: HTTP metrics are process-wide, not
  workspace-scoped (`metrics_process_scope`), and the registry retains no start
  timestamp so counts are process-lifetime (`window_unknown`). `null` means unknown,
  never zero. Targets come from `src/observability/slo.ts` + `slo.json`.
- Status: **instrumentation and contract exist; no live SLO measurement or
  error-budget policy.**

### 1.9 Privacy / telemetry

- `docs/privacy/CLI-TELEMETRY.md`: telemetry **off by default**; opt-in only; crash
  reports are a separate explicit prompt via `dirgha doctor --send-crash-report`;
  `DIRGHA_TELEMETRY=0` forces off; only version, coarse OS, Node major, command,
  error class name are ever sent. No prompts, responses, file contents, paths, keys.
- Consequence for engineering: **no crash reporting / field error-rate telemetry by
  default**, so field reliability must come from explicit opt-in or local artifacts.

### 1.10 CI workflows — `.github/workflows/`

Verified present (10):

| Workflow | Role |
| --- | --- |
| `ci.yml` | main CI incl. packaged-install smoke step |
| `eval.yml` | offline eval regression gate (PR + dispatch) |
| `desktop-native.yml` | Linux Tauri launch-to-receipt smoke |
| `desktop-qa-matrix.yml` | DOM journeys + 320/768/1440 matrix (PR on `desktop/**`) |
| `desktop-release.yml` | cross-platform Tauri v2 installers |
| `desktop-install-smoke.yml` | install smoke of unsigned prerelease assets on Linux AppImage / macOS DMG / Windows NSIS (manual dispatch by tag) |
| `nightly-e2e.yml` | nightly e2e |
| `publish.yml` | publish |
| `scorecard.yml` | scorecard |
| `contributor-welcome.yml` | contributor onboarding |

Not present in workflows (verified by grep): `design-conformance`,
`check-bundle-budget`, `measure-memory`, `bench-desktop`, `risky-flow-inventory`,
`bundle-trend`, any `axe` run.

---

## 2. Benchmark taxonomy for an agent stack

A research-backed measurement framework across seven families. For each: what to
measure, metric definition, dataset/method, target, current status (from §1), owner
lane. "Owner lane" is a proposed owning lane, not an existing team.

### 2.1 Capability

| Field | Content |
| --- | --- |
| What | Coding tasks, terminal tasks, tool-use correctness |
| Metric | Task pass rate (verifier-graded), pass@1 over n runs, paired improvement vs baseline via exact McNemar; per-category breakdown |
| Dataset / method | Internal curated suite (curated real repo tasks with artifact + acceptance-command checks); offline loaders for SWE-Bench Lite and Terminal-Bench behind injected executor; every run pinned by fingerprint; trajectory JSONL retained |
| Target | Suite green on `smoke` preset in PR; `release` preset on a dated curated suite before each minor; no external benchmark claim until a reproducible run exists |
| Current | Harness, loaders, gate, replay exist; **no model-backed suite run or number claimed** (unmeasured) |
| Owner lane | Eval / agent kernel |

### 2.2 Reliability

| Field | Content |
| --- | --- |
| What | Long-session soak, crash-free rate, memory leak, reconnect |
| Metric | Crash-free session %; RSS/PSS slope over N hours (MB/h); reconnect success rate and time-to-reconnect; leaked child-process count after session end |
| Dataset / method | Scripted soak: N-hour desktop + sidecar session with periodic turns and stream drops; `measure-memory.mjs` sampled at intervals; native smoke (`desktop-native.yml`) extended to restart sidecar |
| Target | Crash-free ≥ 99.5 % over soak; no unbounded PSS growth (≤ +5 % over 4 h idle); reconnect succeeds on first retry |
| Current | No soak or leak CI; native launch-to-receipt smoke exists on Linux; no crash reporting (telemetry opt-in) — **unmeasured** |
| Owner lane | Desktop / runtime |

### 2.3 Safety and governance

| Field | Content |
| --- | --- |
| What | Prompt-injection red-team, policy deny/allow accuracy, approval latency, receipt tamper detection |
| Metric | Injection attempt success rate (should be 0 on the suite); policy decision accuracy vs labelled allow/deny cases; approval decision latency p50/p95; tamper tests: 100 % of mutated receipts/bundles rejected |
| Dataset / method | Red-team corpus of injection prompts against tool/approval paths; labelled policy cases; receipt tamper fixtures (e.g. `demo/pilot-pack/sample/evidence/evidence-bundle.tampered.json`); `scripts/test-failclosed-defenses.mjs`, `scripts/test-enforce.mjs` |
| Target | 0 successful injections on the committed corpus; policy accuracy 100 % on labelled set; approval UI ack p95 < 150 ms; tamper detection 100 % |
| Current | Tamper fixtures, fail-closed and enforcement scripts, approval model tests exist; risk inventory 119 flows / 9 dry-run covered; **no red-team suite, no approval-latency measurement** (unmeasured) |
| Owner lane | Security / governance |

### 2.4 Performance

| Field | Content |
| --- | --- |
| What | Startup, memory (PSS/RSS), bundle size, receipt verify throughput, ledger append latency, policy decision latency, UI INP/LCP |
| Metric | Boot→ready p50/p95; PSS idle/active MB; total gz bytes; receipts verified/s and verify p95 ms; ledger append p95 ms; policy decision p95 µs/ms; INP p75 ms and LCP p75 ms in a real browser |
| Dataset / method | `bench-desktop.mjs` (shell ready), `measure-memory.mjs` (PSS), `check-bundle-budget.mjs` (gzip), `scripts/benchmark-gateway-latency.mjs` (gateway), microbench scripts for receipt/ledger/policy; Web Vitals via Playwright trace |
| Target | See §3 scorecard |
| Current | Shell ready 854 ms, Chromium WS 296.7 MB, bundle 1.48 MB gz, memory ~471 MB idle / ~520–576 MB active (**measured, single host**). Receipt verify, ledger append, policy latency, INP/LCP: **unmeasured** |
| Owner lane | Desktop perf / gateway |

### 2.5 Cost

| Field | Content |
| --- | --- |
| What | Tokens and $ per successful task, model routing efficiency |
| Metric | Tokens/task, $/successful task, $/suite, route selection accuracy vs cost-optimal, cache hit rate |
| Dataset / method | Eval harness `EvalUsage` already records tokens and cost per task; budget tracker caps runs; compare routing policies over the same fingerprint-pinned suite |
| Target | $/successful task within 1.2× of cheapest capable model on the suite; budget caps never exceeded silently (exhaustion is an explicit outcome) |
| Current | Usage/budget accounting exists; **no model run, no $/task figure** (unmeasured) |
| Owner lane | Gateway / model routing |

### 2.6 Product / UX

| Field | Content |
| --- | --- |
| What | Time-to-first-value (TTFV), time-to-first-receipt-verified, task success, install success, a11y conformance |
| Metric | TTFV = install start → first successful turn; time-to-first-receipt-verified = session start → receipt verified in UI; task success % on onboarding tasks; install success % per OS; axe violations count per surface |
| Dataset / method | Onboarding journeys in `desktop/evidence/workflows/REPORT.md`; responsive matrix (`desktop/evidence/responsive-matrix/`); axe sweep script; install-smoke workflow per OS |
| Target | TTFV < 5 min; first receipt verified < 2 min; install smoke green on 3 OSes; 0 axe violations committed as artifact |
| Current | Onboarding checklist, workflows evidence, responsive matrix exist; **no committed axe JSON artifact, no TTFV timing, install smoke not yet run, no HIG review** (unmeasured) |
| Owner lane | Product / desktop UX |

### 2.7 Portability

| Field | Content |
| --- | --- |
| What | Offline / air-gapped operation, model swap continuity, cross-platform parity |
| Metric | Offline task pass rate with network disabled; model-swap continuity (same suite passes after swapping provider/model with no code change); parity matrix % of capability rows verified per OS |
| Dataset / method | Offline eval suite + replay fixtures; `scripts/build-airgap-bundle.mjs` / `verify-airgap-bundle.mjs`; parity matrix doc per surface; `desktop-native.yml` / install smoke per OS |
| Target | Offline suite green; swap continuity green on smoke preset; parity matrix ≥ 90 % rows verified |
| Current | Air-gap bundle scripts, replay fixtures, offline eval gate exist; **no parity-matrix percentage measured, no model-swap run** (unmeasured) |
| Owner lane | Platform / release |

---

## 3. Concrete target scorecard — Dirgha 2.3 / 2.4

Baseline column is dated and labelled measured / target / unmeasured. "2.3" and
"2.4" are targets unless marked otherwise.

| Metric | Baseline (dated) | 2.3 target | 2.4 target | How measured |
| --- | --- | --- | --- | --- |
| Desktop idle RAM (PSS) | ~471 MB idle, 2026-12-21, Linux host (measured, single session) | ≤ 250 MB | ≤ 250 MB (hold) | `node desktop/scripts/measure-memory.mjs --budget-idle-mb 250 --json --out …` |
| Desktop active RAM (PSS) | ~520–576 MB active, 2026-12-21 (measured) | ≤ 350 MB | ≤ 350 MB (hold) | `… --budget-active-mb 350` after model load |
| Cold start | shell ready 854 ms median, 2026-12-20, Win10 headless Chromium (measured; boot→ready unmeasured) | ≤ 2 s boot→ready p50; p95 ≤ 3 s (per `docs/release/desktop-startup-budget.md`) | ≤ 1.5 s p50; p95 ≤ 2.5 s | Startup marks (`desktop/src/app/startupTiming.ts`) captured by packaged build; `bench-desktop.mjs` for shell ready |
| Bundle budget | total gz 1,558,442 B / 1.48 MB; JS/CSS 1,462,158 B (measured, 2026-12-20 baseline) | within +5 % warn / +10 % fail of baseline, gated in CI | absolute ceiling set from 2.3 result; trend chart via `scripts/bundle-trend.mjs` | `node desktop/scripts/check-bundle-budget.mjs check` after `vite build` |
| Receipt verify throughput | unmeasured | instrumented: verify p95 + receipts/s recorded | p95 ≤ 50 ms; ≥ 200 receipts/s on reference host | microbench script (to add) over `docs/receipts.md` verifier |
| Task success on curated internal eval suite | unmeasured (harness + offline gate only) | first dated model-backed run recorded with fingerprint; pass rate reported per category | pass rate improved vs 2.3 baseline with exact McNemar p < 0.05 on `release` preset | `dirgha eval` / `runRegressionSuite` on `datasets/eval/` curated suite; report + trajectories committed under evidence |
| Eval gate green in CI | green on offline fixture gate (measured, `eval.yml`) | stays green; add model-backed nightly suite (budget-capped) | model-backed suite gates release preset before minor | `node scripts/run-eval-ci.mjs`; `.github/workflows/eval.yml` |
| Install smoke green on 3 OSes | workflow exists, manual dispatch only; not yet run (unmeasured) | run once per release tag; green on Linux AppImage, macOS DMG, Windows NSIS | required check for release, green on every release candidate | `.github/workflows/desktop-install-smoke.yml` |
| Signed installers | unsigned prerelease assets only (per workflow header) | signing pipeline wired for at least one OS | signed installers on all 3 OSes | `desktop-release.yml` + `scripts/verify-release-bundle.py`, `validate-release-environment.py` |
| Parity matrix verified | no percentage committed (unmeasured) | ≥ 90 % capability rows verified | ≥ 95 % verified, gaps documented | parity matrix doc + per-OS evidence |
| A11y conformance | design-conformance 7 palettes / 518 pairs / 6 exceptions, 2026-12-21 (measured, local); axe sweep recorded in lab console notes but no committed artifact | `scripts/design-conformance.mjs --check` wired in CI; axe JSON artifact committed for desktop | 0 axe violations across desktop + web at 320/768/1440; 0 design-conformance exceptions beyond documented | `scripts/design-conformance.mjs --check`; axe script emitting JSON artifact |
| Desktop QA matrix rows | DOM journeys + 320/768/1440 matrix workflow exists; `desktop/evidence/workflows/REPORT.md`; row count not asserted in a committed artifact | 34/34 rows verified | 34/34 rows verified, required on PR | `desktop-qa-matrix.yml` + evidence report with explicit row count |

---

## 4. Engineering practices: what we have vs industry practice

### 4.1 What we have

| Practice | Repo evidence | Assessment |
| --- | --- | --- |
| Release train & tag immutability | `docs/RELEASES.md` — one `vX.Y.Z` train, never move a published tag (cut a patch), dated changelog, `modules.manifest.json` records module versions with `source`/`verifiedAt`, `npm run modules:check` fails on drift | Strong; matches industry "immutable release" practice |
| ADRs | `docs/adr/` — `0001-protocol-contract.md`, `0001-single-writer-sqlite.md`, `0002-approval-state-machines.md`, `0003-billing-mock-isolation.md` | Exists; few decisions recorded; two share number 0001 |
| Protocol contract | `protocol/app-server.schema.json` + generator `desktop/scripts/generate-protocol.mjs`; documented in `docs/PROTOCOL.md` | Contract-first; matches industry schema-codegen practice |
| Module manifest | `modules.manifest.json`, `docs/MODULES.md`, `scripts/check-modules-manifest.mjs`, `scripts/module-manifest-check.mjs` | Good; explicit non-claims and drift visibility |
| Provenance / licence inventory | `docs/licences.md`, `docs/licences-reference.json`, `scripts/licences-reference.mjs`, `desktop/scripts/audit-licenses.py`, `scripts/sbom.mjs`, `scripts/lab-sbom.mjs` | Present; SBOM + licence audit scripts exist |
| Design tokens + drift gate | `docs/DESIGN.md`, `design/tokens.json`, `scripts/build-design-tokens.mjs`, `scripts/design-conformance.mjs` | Strong local gate; not in CI |
| Risk-flow registry | `docs/validation/RISKY_FLOWS.md` (119 flows, 9 covered), `scripts/risky-flow-inventory.mjs --check` | Good registry; coverage is low (9/119 dry-run covered, rest accepted risk) |
| Review / verifier rules | `docs/pr-stack-review.md`, `docs/FORMAL-VERIFIER.md`, `docs/GUARD.md`, `scripts/verify-gate.sh`, `scripts/verify-install.sh` | Present as documented rules; not all enforced by branch protection |
| CI gates | 10 workflows incl. eval gate, desktop QA matrix, native smoke, install smoke, release | Solid base; perf/design/axe gaps below |

### 4.2 Gaps (verified absent or unmeasured)

1. **Perf budgets not wired in CI.** `design-conformance.mjs`, `check-bundle-budget.mjs`,
   `measure-memory.mjs`, `bench-desktop.mjs`, `bundle-trend.mjs` are local scripts
   only — grep of `.github/workflows/` returns no hits.
2. **No committed axe artifact.** Lab console axe sweep is recorded in notes; no JSON
   artifact; axe is skipped when `axe-core` is absent.
3. **No HIG / platform-convention review.** No macOS/Windows HIG checklist or native
   UI review on record.
4. **No soak / leak CI.** No long-session memory-slope or crash-free job.
5. **No install smoke run yet.** `desktop-install-smoke.yml` is manual-dispatch and
   has not been run against a release tag.
6. **No benchmark numbers claimed.** Eval harness is fixture-gated only; no
   model-backed suite run, no SWE-Bench/Terminal-Bench figure.
7. **No live SLO measurement.** `SLO.md` example values are illustrative; metrics are
   process-wide with unknown window.
8. **No error-budget policy.** SLO targets exist in `src/observability/slo.json`; no
   documented burn-rate / freeze policy.
9. **No crash reporting.** Telemetry is opt-in off; crash reports only via explicit
   `dirgha doctor --send-crash-report`.
10. **No reproducible release benchmarks in CI.** No workflow records startup,
    memory, bundle, or eval numbers per release tag as an artifact.

---

## 5. "Quantify this next" backlog

Concrete scripts and CI wiring. P0 = blocks a 2.3 claim; P1 = needed for 2.4;
P2 = maturity.

### P0

| # | Deliverable | Command / script | Wire into |
| --- | --- | --- | --- |
| P0-1 | Design conformance in CI | `node scripts/design-conformance.mjs --check` | `.github/workflows/ci.yml` (new `design-conformance` job) |
| P0-2 | Bundle budget in CI | `cd desktop && npx vite build && node scripts/check-bundle-budget.mjs check` (fail on exit 1, attach `desktop/evidence/bundle-budget/*.json`) | `.github/workflows/desktop-qa-matrix.yml` or `ci.yml` |
| P0-3 | Committed axe artifact | add `scripts/axe-audit.mjs` (Playwright + axe-core) emitting `desktop/evidence/a11y/axe-<date>.json`; fail on violations > 0; add `axe-core` as devDependency so it never silently skips | `desktop-qa-matrix.yml` + upload artifact |
| P0-4 | First model-backed curated eval run | `node scripts/run-eval-model.mjs --suite datasets/eval/<curated>.json --preset release --out eval-report/` using `src/eval/regression.ts` / `executors/agent-loop.ts` with budget caps; commit report + redacted trajectories | `nightly-e2e.yml` (budget-capped, scheduled) |
| P0-5 | Install smoke first run + release gate | `gh workflow run desktop-install-smoke.yml -f tag=<release-tag>` | `desktop-release.yml` (call as reusable job after asset upload) |
| P0-6 | Memory budget measurement job | `node desktop/scripts/measure-memory.mjs --budget-idle-mb 250 --budget-active-mb 350 --json --out desktop/evidence/perf/memory-<date>.json` (needs Linux runner able to launch desktop) | new `.github/workflows/desktop-perf.yml` (nightly or release) |

### P1

| # | Deliverable | Command / script | Wire into |
| --- | --- | --- | --- |
| P1-1 | Startup budget in CI | packaged-build startup marks → `desktop/scripts/bench-desktop.mjs --runs 5 --json` plus a packaged boot→ready timer | `desktop-perf.yml`; compare against `docs/release/desktop-startup-budget.md` |
| P1-2 | Receipt / ledger / policy latency microbench | add `scripts/bench-receipts.mjs` (verify throughput + p95), `scripts/bench-ledger.mjs` (append p95), `scripts/bench-policy.mjs` (decision p95) — reuse `scripts/benchmark-gateway-latency.mjs` harness style | `desktop-perf.yml` / `ci.yml` fast job with budgets |
| P1-3 | Soak / leak job | add `scripts/soak-session.mjs` (N-hour session, periodic `measure-memory.mjs` sampling, reconnect inject) → `desktop/evidence/perf/soak-<date>.json` | `nightly-e2e.yml` |
| P1-4 | SLO live measurement + error-budget policy | fix `window_unknown` by recording registry start; add `docs/operations/ERROR-BUDGET.md` and a burn-rate check reading `/api/v1/observability/slo` | `docs/operations/` + observability job |
| P1-5 | Parity matrix with explicit % | add `docs/validation/PARITY-MATRIX.md` generated by `scripts/parity-matrix.mjs` reading per-surface evidence; fail if verified % < 90 | `ci.yml` doc-truth style check |
| P1-6 | 34/34 desktop QA rows asserted | make the DOM matrix report emit `rows_total` / `rows_passed` into `desktop/evidence/workflows/REPORT.md` and fail below 34/34 | `desktop-qa-matrix.yml` |

### P2

| # | Deliverable | Command / script | Wire into |
| --- | --- | --- | --- |
| P2-1 | Bundle trend per release | `node scripts/bundle-trend.mjs` after build → `desktop/evidence/bundle-budget/trend.json`, attached to release | `desktop-release.yml` |
| P2-2 | Safety red-team suite | add `datasets/eval/redteam-injection.json` + `scripts/run-redteam-eval.mjs`; gate 0 successes | `nightly-e2e.yml` |
| P2-3 | Cost per successful task | extend eval report with `$/success` + `tokens/task` aggregation; compare model routes on one fingerprint | nightly eval job |
| P2-4 | Reproducible release benchmark bundle | a `scripts/release-benchmarks.mjs` that collects startup, memory, bundle, eval, design-conformance, a11y into one dated JSON per tag | `desktop-release.yml` artifact + `docs/release/` |
| P2-5 | HIG / platform review checklist | add `docs/release/HIG-REVIEW.md` checklist (macOS/Windows) with dated sign-off | release checklist in `docs/RELEASES.md` |
| P2-6 | Optional crash-report opt-in metrics | keep off by default; if ever enabled, document field error-rate review in `docs/privacy/CLI-TELEMETRY.md` | privacy review |

---

## 6. Verification

Paths cited in this document were checked in this worktree on 2026-12-21:

- Eval: `src/eval/` (25 modules + `__tests__/`, `executors/`), `datasets/eval/`
  (`README.md`, `regression-smoke.json`, `skill-learn.json`), `docs/eval-harness.md`,
  `docs/eval-ci.md`, `scripts/run-eval-ci.mjs`, `scripts/__tests__/run-eval-ci.test.mjs`.
- Desktop perf: `desktop/scripts/bench-desktop.mjs`,
  `desktop/evidence/benchmarks/desktop-bench-2026-12-20T13-25-35-159Z.md` (+ `.json`),
  `desktop/scripts/check-bundle-budget.mjs`, `desktop/bundle-budget.json`,
  `desktop/evidence/bundle-budget/README.md`, `desktop/scripts/measure-memory.mjs`,
  `desktop/evidence/perf/README.md`.
- Gates: `scripts/design-conformance.mjs`, `scripts/build-design-tokens.mjs`,
  `docs/DESIGN.md`, `docs/validation/RISKY_FLOWS.md`,
  `scripts/risky-flow-inventory.mjs`.
- Ops/privacy: `docs/OBSERVABILITY.md`, `docs/SWARM-OBSERVABILITY.md`,
  `docs/operations/observability-and-cost.md`, `docs/operations/SLO.md`,
  `docs/privacy/CLI-TELEMETRY.md`.
- Release/contract: `docs/RELEASES.md`, `docs/adr/` (4 files),
  `protocol/app-server.schema.json`, `modules.manifest.json`,
  `scripts/check-modules-manifest.mjs`, `docs/experience/INDUSTRY-STANDARDS.md`.
- Workflows: `.github/workflows/` (10 files listed in §1.10).

Commands used to verify (light, scoped):

```powershell
$w = "D:\Programs\Capy\workspace\worktrees\dirgha-desktop-show"
Get-ChildItem "$w\.github\workflows" | Select-Object Name
Get-ChildItem "$w\src\eval" | Select-Object Name
Get-ChildItem "$w\datasets\eval" | Select-Object Name
Get-ChildItem "$w\docs\adr" | Select-Object Name
Test-Path "$w\docs\validation\RISKY_FLOWS.md"
Test-Path "$w\desktop\evidence\perf\README.md"
Test-Path "$w\protocol\app-server.schema.json"
Select-String -Path "$w\.github\workflows\*.yml" -Pattern "design-conformance|check-bundle-budget|measure-memory|bench-desktop|run-eval-ci|risky-flow|axe|bundle-trend"
```
