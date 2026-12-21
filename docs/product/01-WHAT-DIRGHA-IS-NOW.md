# What Dirgha is now — as-built product snapshot

**Date:** 21 December 2026 · **Repo snapshot:** `main` at `57224227` (`v2.2.8-11-g57224227`) · **Package:** `@dirgha/code` 2.2.8 (`package.json`) · **Wave:** S2 / lane P1.

This is the as-built snapshot of Dirgha as **one product**. Naming follows the 2026-12-19 owner decision recorded in `docs/product/README.md` and `docs/MODULES.md`: **Dirgha** is the single product name; other products are modules (`Dirgha <Module>`, repository alias in parentheses for one transition cycle); shared primitives collapse to one implementation each.

**Labels used in this document:**

| Label | Meaning |
|---|---|
| **Measured** | A number with a dated artifact in this repository (path cited). |
| **Verified** | A file, test, gate, or generated artifact in this repository proves the claim. |
| **Partial** | Implemented, with named coverage limits. |
| **Gap** | Not present or not proven in this repository. |
| **External evidence** | Dated artifact outside this repository (workspace `mission-control/`), named explicitly and not committed here. |
| **Target / plan** | Not shipped. |

---

## 1. What Dirgha is

Dirgha is an open-source coding agent and the control layer around it, in one Apache-2.0 codebase: a local-first runtime that runs on the user's machine against a model provider the user chooses — hosted providers, any OpenAI-compatible endpoint, or fully offline with Ollama or llama.cpp — and wraps every tool call in deterministic policy evaluated **before** the tool runs (the pinned Lokahi gate plus host rules, not an instruction in the prompt; a missing gate refuses rather than fails open), sandboxed execution where the OS adapter is available (fail-closed when a requested sandbox cannot start), approvals bound to the digest of the exact action, and hash-chained, signed receipts that verify offline with the daemon stopped. The same binary is reachable from five surfaces — CLI, TUI, Desktop, Web console, Mobile — over one JSON-RPC contract (`dirgha.rpc` v1.0, legacy `deepcode.rpc`), and the modules (`Dirgha Guard (Lokahi)`, `Dirgha Scan (Arniko)`, `Dirgha Witness (Hetu)`, `Dirgha Pay (Abundance)`, `Dirgha Mail (Machine Mail)`, `Dirgha Computer Use (Savvy)`, `Dirgha Health (Sancho)`, `Dirgha Science`, `Dirgha Lab`, plus built-in `Dirgha Avatars` and `Dirgha Receipts`) are opt-in or bundled capabilities of that one product rather than separate brands. Sources: `README.md`, `docs/ARCHITECTURE.md`, `docs/architecture/STACK-TAXONOMY.md`, `docs/architecture/DIAGRAMS.md`, `docs/MODULES.md`.

---

## 2. What is built today

### 2.1 Planes and surfaces (summary only)

The full taxonomy is in **`docs/architecture/STACK-TAXONOMY.md`** (§1 planes, §2 surfaces, §3 canonical objects, §4 unified-experience rules, §5 parity matrix) and the diagrams are in **`docs/architecture/DIAGRAMS.md`** (system context, five planes, surface→RPC seam, lifecycle, approval state machines, permission presets, receipt chain, deployment shapes). Summary:

| Plane | What it is | Primary locations |
|---|---|---|
| P1 Kernel | Local execution core: Rust crates + TypeScript agent kernel; Tauri shell boots the Python runtime as a sidecar | `crates/` (`native-host`, `dirgha-core`, `llm-router`, `dirgha-relay`, `memory-mgp`, `dirgha-channel`, `dirgha-cluster`, `dirgha-hostd`, `lokahi-gate`), `src/kernel/`, `desktop/src-tauri/src/sidecar.rs` |
| P2 Runtime | Sessions, turns, providers, artifacts, automations, runners, skills, plugins, memory | `app_server/`, `protocol/app-server.schema.json`, `src/providers/`, `src/skills/`, `src/tools/`, `src/subagents/`, `packages/control-plane/src/runner/`, `packages/control-plane/src/automations/`, `packages/control-plane/src/avatars/` |
| P3 Governance | Deterministic policy, approvals, receipts, evidence, SBOM hooks | `src/security/`, `crates/lokahi-gate/`, `src/approvals/`, `src/receipts/`, `src/evidence/`, `profiles/` |
| P4 Value modules | Opt-in modules present in this repo | Savvy bridge (`src/savvy/`, `app_server/savvy.py`), Science/Lab (`packages/science-kit/`, `packages/lab-*`), control-plane billing (`packages/control-plane/src/billing/`) |
| P5 Distribution | How it ships | npm `@dirgha/code` (`bin/dirgha.mjs`), desktop installers (`desktop/release-manifest.json`, `.github/workflows/desktop-release.yml`), deploy charts (`deploy/`), extensions (`extensions/firefox-mv3/`), docs (`docs/`, `llms.txt`) |

**Surfaces (verified in `docs/architecture/STACK-TAXONOMY.md` §2):** CLI (`src/cli/`, `bin/dirgha.mjs`), TUI (`src/tui/`), Desktop (`desktop/` React UI + `desktop/src-tauri/`), Web console (`packages/control-plane/`, plus a read-only loopback audit dashboard in `src/web/server.ts`), Mobile (`mobile/`, Capacitor shell), and MCP/IDE/extensions (`src/mcp/`, `crates/native-host/`, `extensions/firefox-mv3/`).

**Wire contract (counted 21 Dec 2026):** `protocol/app-server.schema.json` declares **128** `MethodParams`/`MethodResults` entries (including `initialize`/`shutdown`) and **25** notifications. The desktop coverage guard `desktop/src/rpc/contract-inventory.test.ts` inventories **126** quoted methods, of which **41** are uncalled (**85** called). `docs/architecture/STACK-TAXONOMY.md` §5 summarizes this as 128 declared / 87 called / 41 uncalled; the two-method difference is the unquoted lifecycle pair. Generated types are byte-checked with `npm run protocol:check`.

### 2.2 Module map

Canonical source: `modules.manifest.json` (schema `dirgha.modules.v1`, updated 2026-12-19), documented in `docs/MODULES.md`, surfaced by `dirgha modules` / `dirgha --modules` (JSON: `dirgha modules --json`), validated by `npm run modules:check`. Statuses below are exact (`built-in`, `bundled`, `separate`); versions are from `modules.manifest.json` and `docs/compatibility/manifest-2026-12-21.json`.

| ID | Module | Repo alias | Status | Version | Licence | Install hint |
|---|---|---|---|---|---|---|
| `dirgha` | Dirgha | `dirgha` | built-in | 2.2.8 | Apache-2.0 | `npm install -g @dirgha/code` |
| `avatars` | Dirgha Avatars | `dirgha` | built-in | 2.2.8 | Apache-2.0 | Bundled with `@dirgha/code` (`dirgha avatar --help`) |
| `guard` | Dirgha Guard (Lokahi) | `lokahi` | bundled | 1.3.3 | Apache-2.0 | Pinned gate WASM in `@dirgha/code`; standalone source `github.com/Dirgha-AI/lokahi` |
| `witness` | Dirgha Witness (Hetu) | `hetu` | separate | unknown (`null`) | Apache-2.0 | Source install from `github.com/Dirgha-AI/Hetu` |
| `receipts` | Dirgha Receipts | `dirgha` | built-in | 2.2.8 | Apache-2.0 | Bundled with `@dirgha/code` (`dirgha evidence verify`) |
| `pay` | Dirgha Pay (Abundance) | `abundance` | separate | 0.1.1 | Apache-2.0 | Source install from `github.com/Dirgha-AI/abundance` (`abundance` CLI) |
| `mail` | Dirgha Mail (Machine Mail / MIMP) | `machine-mail` | separate | unknown (`null`) | MIT OR Apache-2.0 | Source install from `github.com/Dirgha-AI/machine-mail` (`postboxd`) |
| `scan` | Dirgha Scan (Arniko) | `arniko` | separate | 0.2.3 | Apache-2.0 OR MPL-2.0 | Build from `github.com/Dirgha-AI/arniko` (`pnpm link --global`; not published to npm) |
| `computer-use` | Dirgha Computer Use (Savvy) | `savvy` | separate | unknown (`null`) | Apache-2.0 | `pip install dirgha-savvy` then `dirgha savvy enable` |
| `health` | Dirgha Health (Sancho) | `sancho` | separate | unknown (`null`) | Apache-2.0 | Source install from `github.com/Dirgha-AI/sancho` (vertical showcase) |
| `science` | Dirgha Science | `science` | separate | unknown (`null`) | Apache-2.0 | Source install from `github.com/Dirgha-AI/science` (`dirgha-science` CLI) |
| `lab` | Dirgha Lab | `dirgha` | built-in | 0.1.0 | Apache-2.0 | Bundled with `@dirgha/code` (`dirgha lab --help`, `@dirgha/lab-sdk`) |

**Notes and known drift (kept visible, not rounded away):**

- **Dirgha Guard is `bundled`, not separate-in-practice:** the pinned gate WASM ships inside `@dirgha/code` (manifest `detect` path `extensions/firefox-mv3/lokahi_gate.wasm`; `dirgha.lokahiGateWasmSha256` is recorded in `docs/compatibility/manifest-2026-12-21.json`). Its package version 1.3.3 is ahead of its latest tag `v1.3.2`, and `docs/compatibility/manifest-2026-12-21.json` records `lokahiExternalCompatibility: false` until a tagged 1.3.3 exists. The standalone repo remains the source.
- **Dirgha Scan is a `separate` repo, but an in-repo built-in scanner exists:** `dirgha scan --builtin` runs only the zero-dependency built-in secret scanner (`dirgha-builtin-secrets`) offline (`src/cli/subcommands/scan.ts`, help text line 59 and scanner selection lines 99–107); `--sarif` and orchestration of locally installed scanners are documented in `README.md`. Scan version drift: package 0.2.3, Cargo workspace 0.2.0, latest tag `v0.3.0-pilot.1`; `arnikoExternalCompatibility: false` (`docs/compatibility/manifest-2026-12-21.json`).
- **`docs/MODULES.md` table drift:** the table in `docs/MODULES.md` still records `2.2.3` for `dirgha`, `avatars`, and `receipts`, while `modules.manifest.json` and `package.json` record `2.2.8`; this snapshot uses the manifest/package version and flags the drift.
- **Unknown means unverified:** modules with `version: null` and `source: null` have no version verified in this repository; the manifest refuses to guess.

---

## 3. Progressive governance profiles

From `README.md` §Progressive governance (same table in `docs/AGENT-INTEGRATION.md` §7):

| Profile | Dirgha Guard (Lokahi) policy gate | Dirgha Scan (Arniko) scan | Best for |
|---|---|---|---|
| `developer` *(default)* | Off | Off | Solo developers who want no overhead |
| `safe-dev` | Advisory (log only) | Off | Seeing which tool calls happen without blocking any |
| `team` | Enforced (fail-closed) | Pre-commit scan | Shared engineering repositories |
| `enterprise` | Enforced + signed manifests | Pre-commit and write guard | Regulated teams that need verifiable traces |
| `robotics` | Enforced + S2 human approval | On | MuJoCo simulation and physical-AI pipelines |

**Solo default is fast and has no governance overhead:** `README.md` states the default profile leaves policy off and gives a fast local agent with no account and no server; security is opt-in for solo builders. The CLI and TUI work with no account and no server (`docs/ARCHITECTURE.md`). Switching is per session (`--profile team`, `--lokahi`, `--arniko`); inspect the resolved profile with `dirgha policy status`. A managed machine can be locked fail-closed by a read-only organization policy at `/etc/dirgha/policy.json` (or `DIRGHA_ORG_POLICY`) that a bypass flag cannot override (`README.md`; `docs/AGENT-INTEGRATION.md` §7).

**Honest nuance:** the default `developer` profile still runs the approval-based `DefaultPermissionEngine` for workspace writes and shell; the pinned Lokahi WASM gate is exercised separately by `dirgha demo` (`docs/DEMO-GOVERNED-TEAMMATES.md` §Honest limits). "Policy off" means the Lokahi policy gate is off in that profile, not that approvals disappear.

---

## 4. How a user uses it

### 4.1 Install and first checks

Requires Node.js 22 or newer; Rust stable is optional and only needed to compile the native kernel from source (`README.md` §Install). From `README.md` and `docs/AGENT-INTEGRATION.md` §1:

```bash
npm install -g @dirgha/code
dirgha demo     # zero-key offline proof — no account or API key needed
dirgha doctor   # exits 0 when the CLI + WASM gate are healthy (native host is optional)
```

To build the current source instead: `git clone https://github.com/Dirgha-AI/dirgha.git && cd dirgha && npm ci && npm run build`, then `node bin/dirgha.mjs doctor` (`README.md`). `dirgha setup` is the provider wizard (pick provider, authenticate, pick default model); BYOK keys are stored at `~/.dirgha/keys.json` with mode `0600` or supplied via environment; offline local models run through Ollama or llama.cpp (`docs/AGENT-INTEGRATION.md` §2.1, `docs/local-models.md`).

### 4.2 The 10-minute hero path (governed AI teammates)

The runnable proof is `npm run hero-demo` (direct: `node --disable-warning=ExperimentalWarning scripts/hero-demo.mjs`; `--json`, `--keep`, `--out <dir>`; targeted test `npm run test:hero-demo`, ~15 s). It runs from a fresh temporary `HOME` and a fresh temporary git repository, fully offline, with a deterministic scripted provider — no API keys, no network, no build step (`docs/DEMO-GOVERNED-TEAMMATES.md`).

| # | Step | Command / surface | What happens | Status |
|---|---|---|---|---|
| 1 | Install | `npm install -g @dirgha/code` | Installs the CLI, pinned gate WASM, and bundled modules | Verified (`README.md`, `package.json` bins) |
| 2 | Open repo | `dirgha init` in a git repo (or Desktop Open project → trust folder) | Writes `DIRGHA.md` project primer (476 bytes in the demo); Desktop keeps execution disabled until the folder is trusted | Verified (`docs/DEMO-GOVERNED-TEAMMATES.md` step 2; `docs/experience/SCREENS-AND-FLOWS.md` (c)) |
| 3 | Connect provider (BYOK or local) | `dirgha setup` / `dirgha login --provider=<name>` / env var; or Desktop Settings → Review → Agent config → "Save and check" probe; or `ollama` / llama.cpp | Stores BYOK key privately or points at a local model server | Verified for CLI/Desktop (`docs/AGENT-INTEGRATION.md` §2.1; `docs/experience/SCREENS-AND-FLOWS.md` (b)); hero demo substitutes a scripted provider |
| 4 | Create Avatar team from templates | Control plane `/avatars` + `/avatar-templates` (17 templates); Desktop Agents → Avatars; CLI `dirgha avatar` | Demo builds "Release Response Team": Code Review Lead (captain), CI Triage Engineer (specialist), Release Captain (specialist), each with instructions, capabilities, policy profile, memory scope, $5.00 budget | Verified (`docs/architecture/AVATARS.md`; `docs/DEMO-GOVERNED-TEAMMATES.md` step 3) |
| 5 | Standing assignment | Avatar-bound routine/automation (`automations.avatar_id`) claimed by the lease-fenced durable runner; or one governed task | Demo runs one scripted governed task (no schedule): `fs_write` on `src/slug.mjs`, `shell` with `node --test`, final summary | Verified for the model (`docs/architecture/AVATARS.md` §Routines, §Durable runner); demo covers one task only |
| 6 | Policy gate | `createRuntimePermissionEngine` with `PROFILE_PRESETS.developer`; pinned Lokahi WASM gate exercised in `dirgha demo` | Demo records 4 policy decisions (write + shell require approval); `dirgha demo` checks the pinned WASM digest and refuses the disallowed shell call | Verified (`docs/DEMO-GOVERNED-TEAMMATES.md` steps 1, 4) |
| 7 | Approval | Approval bus (`approval/respond`, `approvals` CLI, TUI `ApprovalPrompt`, Desktop `ApprovalCard`, Mobile approval sheet); control-plane window 45 s, silence = refusal | Demo: harness subscriber auto-approves once for each tool (2 approvals). Real surfaces: Allow once / Allow for Session / Deny, bound to the action digest | Verified (`docs/DEMO-GOVERNED-TEAMMATES.md` step 4; `docs/APPROVALS.md`; `docs/architecture/DIAGRAMS.md` §4b) |
| 8 | Sandboxed run | Runner `CommandExecutor` sandbox policy `off`/`auto`/`strict` (bwrap; fail closed with `sandbox_unavailable`); Desktop Ask preset enables command sandbox | Demo runs with sandbox `off` in the temp repo (approval gate proven, not process isolation). `auto`/`strict` makes cwd the only writable path, read-only host FS, seccomp/cgroup where available, clean env | Verified (`docs/architecture/AVATARS.md` §Durable runner; `docs/DEMO-GOVERNED-TEAMMATES.md` honest limits) |
| 9 | Diff | `git diff -- src/slug.mjs`; Desktop Review side pane (Changes/Files/Verify/Artifacts/Browser/Computer) with per-hunk review; CLI `diff`/`hunks` | Demo shows `src/slug.mjs` changed (+5/-1), `shell` tool exit 0, direct `node --test` exit 0 | Verified (`docs/DEMO-GOVERNED-TEAMMATES.md` step 5; `docs/experience/INDUSTRY-STANDARDS.md`; `docs/CLI-DIFF.md`, `docs/CLI-HUNKS.md`) |
| 10 | Receipt / evidence verify | `dirgha evidence verify --in <bundle> --key <pub.pem>` (also `dirgha receipt verify`, Desktop Verify tab and Evidence page) | Demo: 2 signed `dirgha.decision-receipt/1` receipts, in-process verify 2/2, CLI `dirgha evidence verify` exit 0 with `ok: true, verified: 2`; canonical format `dirgha.receipt/v1` (RFC 8785 JCS, Ed25519, hash chain, Merkle checkpoints) verifies offline | Verified (`docs/DEMO-GOVERNED-TEAMMATES.md` step 6; `docs/receipts.md`; `docs/architecture/DIAGRAMS.md` §6) |
| 11 | Spend cap | Avatar budget (`POST /avatars/:aid/usage`, 409 over budget); per-step cost ledger; module line `dirgha modules` | Demo: budget $5.00/avatar; records $1.25 + $0.75; a $5.00 charge is rejected `budget_exceeded` and spent stays $1.25. `dirgha modules` lists modules, versions, licences, honest presence (run separately; not one of the demo's 7 steps) | Verified (`docs/DEMO-GOVERNED-TEAMMATES.md` step 7; `docs/architecture/AVATARS.md`; `docs/MODULES.md`) |

### 4.3 Honest scope of the hero demo

`docs/DEMO-GOVERNED-TEAMMATES.md` §Honest limits records what the scripted demo does **not** prove: the model is scripted (`MockProvider`), approval is auto-granted by a harness subscriber (no human prompt or UI exercised), the agent loop uses the default `developer` profile with Lokahi off (the pinned WASM gate is proven separately in step 1), there is **no OS sandbox containment**, the Avatar team/budget uses the control-plane repository layer directly without HTTP/auth/CSRF/UI, receipts use an ephemeral demo key (integrity under that key, not operator identity), and `dirgha demo` uses a pinned deterministic demo key. Recorded video/screenshots, the desktop/web approval center, a signed Mail message, a live-provider run, and multi-agent relay execution remain outside the script.

### 4.4 Surfaces and roles

From `docs/AGENT-INTEGRATION.md` §8 and `docs/architecture/STACK-TAXONOMY.md` §2:

| Surface | Entry point | Auth | Output | Use it when |
|---|---|---|---|---|
| **CLI / TUI** | `dirgha`, `dirgha ask "<prompt>"`, `dirgha verify "<goal>" --accept "<cmd>"`; TUI REPL (`src/tui/`) | Provider keys from environment or `~/.dirgha/keys.json`; no Dirgha account | Text by default; NDJSON with `--json`; stable exit codes (`docs/EXIT-CODES.md`) | One task, a script, CI, headless automation; local default needs no server |
| **Desktop** | Tauri app + JSON-RPC sidecar (`app_server/`) | Local process boundary + workspace trust state | Interactive panels, terminal, diff review, approval cards, evidence verify | A person reviews diffs, terminals, and approvals in one window |
| **Web console** | Control-plane bundle (`packages/control-plane`, `STATIC_DIR`) | `dirgha_session` cookie + CSRF, or `drg_live_...` bearer; roles `owner` > `admin` > `approver` > `viewer` | HTTP JSON, SSE live events, approval queue with `secondsRemaining` | Approvers and auditors decide and read records from a browser |
| **Mobile** | Capacitor shell (`mobile/`) | Paired device + push deep links | Run list, diff review, approval sheet, outbox, QR pairing, push inbox | Approve/deny and review runs on a phone (view/approve only today; see §6) |
| **OpenAPI / MCP / ACP** | `GET /api/v1/openapi.json`; `dirgha-native-host --mcp` (`tools/list`); `/api/v1/acp/sessions...` | HTTP auth as above; MCP over stdio; ACP by operator-configured agent | OpenAPI description, JSON-RPC tool schemas, SSE frames | An agent or integrator drives every step without a terminal |

Note: `dirgha web` starts a separate read-only localhost dashboard (audit, cost, ledger) and never binds `0.0.0.0`; it is not the web console (`docs/AGENT-INTEGRATION.md` §8).

---

## 5. Current measured state (21 December 2026)

### 5.1 Desktop unsigned preview releases r2 / r3 — external dated status

**External evidence, not in this repository:** `mission-control/STACK-STATUS.md` (line dated 21 Dec 2026) and `mission-control/evidence/desktop-sandbox-2026-12-21/`. The in-repo facts are: `.github/workflows/desktop-install-smoke.yml` names `desktop-v2.2.8-unsigned-r3` as its example published unsigned prerelease; `docs/KNOWN-LIMITS.md` and `docs/desktop/RELEASE.md` state signed desktop installers are **not yet proven** and that unsigned artifacts are for explicit manual dispatch only, not for distribution.

External dated status (as recorded there, not re-verified by a build in this lane):

- `desktop-v2.2.8-unsigned` was broken (blank window); `desktop-v2.2.8-unsigned-r2` was the working unsigned prerelease with Windows NSIS setup (27.7 MB, sidecar), macOS arm64 DMG (36.7 MB, sidecar), Linux x64 AppImage (126.6 MB, sidecar), `SHA256SUMS.txt`, and CycloneDX/SPDX desktop SBOMs.
- r2 was verified in an external sandbox (Debian 13, Xvfb+xfwm4): AppImage sha256 matched, UI rendered, bundled sidecar started, and the launch-to-receipt flow passed against a deterministic stub sidecar (New Session → prompt → Approval required → Allow once → receipt decision `ALLOW`); evidence in `mission-control/evidence/desktop-sandbox-2026-12-21/`.
- `desktop-v2.2.8-unsigned-r3` was published with the AppImage launcher env scrub and the bwrap usability probe; the S0 fixes are recorded on `main` @ `7f7f975c`.
- Both preview releases are **unsigned** (no code-signing certificates in repo secrets; OS warnings expected). The `desktop/package.json`, `desktop/src-tauri/tauri.conf.json`, and `desktop/src-tauri/Cargo.toml` versions in this tree are `2.2.8`.

### 5.2 Real-model run (external evidence)

**External evidence, not in this repository:** `mission-control/evidence/desktop-sandbox-2026-12-21/nemotron-real/README.md` and `mission-control/STACK-STATUS.md` (21 Dec 2026).

- Build: `desktop-v2.2.8-unsigned-r2` Linux AppImage in the external sandbox.
- Model: NVIDIA Nemotron 3.5 Super VL (`nvidia/nemotron-3.5-super-vl-120b-a12b`) via an NVIDIA OpenAI-compatible endpoint, configured as a Custom provider in the app's own config store (`provider/test` ready, `latencyMs=1187`).
- Result: task fixed `calc.py` (`a - b` → `a + b`) so `verify.py` prints `PASS`; turn status **completed**; **25 s** ("Worked for 25s"); **13 LLM calls**; **94,304 prompt + 1,069 completion tokens**; **1.4–2.7 s/call**.
- Two sandbox findings recorded there: (1) in the Firecracker VM the Ask preset's `bash` failed with `bwrap: Can't mount proc on /proc: Operation not permitted`; switching the session to Full access let commands run (the S0 bwrap probe was added afterwards); (2) the AppImage `AppRun` leaked `PYTHONHOME`/`PYTHONPATH`, so system `python3` needed `PYTHONHOME=/usr` (S0 env scrub added afterwards).
- RAM in that run: idle ~471 MB, active ~520–576 MB, idle CPU ~0% (matches the in-repo measurement below).

### 5.3 Desktop memory — in-repo measurement

**Measured** (`desktop/evidence/perf/README.md`, single-session Linux-host baseline taken 21 Dec 2026 with `desktop/scripts/measure-memory.mjs`):

| State | Total | Breakdown |
|---|---|---|
| Idle session | **~471 MB** | WebKitWebProcess 188 MB, dirgha-desktop 148 MB, sidecar 86 MB, WebKitNetworkProcess 49 MB |
| Active model session | **~520–576 MB** | WebKitWebProcess 225–248 MB, dirgha-desktop 150–167 MB, sidecar 105–112 MB, WebKitNetworkProcess 39–49 MB |
| Idle CPU | **~0%** | Memory-bound, not CPU-bound |

Honesty note in the source: single-session numbers from one host, not a statistical baseline; totals sum per-process Pss (RSS fallback where Pss unavailable); no guaranteed bounds across machines, WebKit versions, or model sizes. The stated budget targets are idle ≤ 250 MB and active ≤ 350 MB — the current build is **above both targets**; CI wiring is "intended, not yet wired" (`desktop/evidence/perf/README.md`; `docs/experience/INDUSTRY-STANDARDS.md`).

### 5.4 Desktop shell benchmark — in-repo measurement

**Measured** (`desktop/evidence/benchmarks/desktop-bench-2026-12-20T13-25-35-159Z.md`, generated by `desktop/scripts/bench-desktop.mjs` on Windows 10, i5-4200U, 8 GB RAM, Node v24.12.0):

| Metric | Value | n | Spread | Note |
|---|---:|---:|---|---|
| Desktop shell ready | **854 ms median** | 5 | min 781.9, max 1084.6 | navigation start → `main[data-inspector]` |
| Desktop browser launch | 241.1 ms | 1 | — | headless Chromium start-up, timed once |
| Desktop Chromium working set | **296.7 MB median** | 5 | min 245.7, max 398.1 | Chromium process-tree sum after shell ready |
| Desktop bundle (total gz) | **1.48 MB** | — | — | read from `desktop/bundle-budget.json` |

Caveats from the report: this is the web bundle served over HTTP by `vite preview` and loaded by headless Chromium, **not** a native Tauri build; Chromium start-up is excluded from the shell-ready samples; working set is not PSS; the bundle figure is transfer size, not runtime cost; the host was unpinned and loaded. The report also includes a CLI peer comparison that its own caveats call not apples-to-apples; it is not repeated here. Separately, `docs/experience/INDUSTRY-STANDARDS.md` records the boot→ready startup budget targets as **claimed-unverified** (targets, not measurements) and the bundle-budget gate as PASS (+0.0% vs baseline) but **not wired into CI**.

### 5.5 Gap status — internal dated status vs what is verified in-repo

**Internal dated status (not re-derived here):** desktop **16/34 verified = 47.1%**; program **124/229 = 54.1%**. Mark this as an internal dated status carried from the wave brief: `docs/architecture/STACK-TAXONOMY.md` §5 explicitly says those ratios do not appear in this worktree and need a re-derivation pass before being quoted publicly. The reproducible in-repo coverage number is the desktop RPC contract guard: 126 quoted methods, 41 uncalled (85 called), plus 25 notifications and 128 schema entries including lifecycle (§2.1 above).

**What is verified in-repo** (per `docs/experience/INDUSTRY-STANDARDS.md`, audit dated 21 Dec 2026 — this is the citation for verified evidence, not the internal ratio):

| Area | Verified evidence | Limit |
|---|---|---|
| Design conformance (WCAG contrast) | `scripts/design-conformance.mjs --check`: 7 palettes, 518 contrast pairs, 604 files scanned, 6 documented exceptions, exit 0 | Local-only; not in CI; not web console or mobile palettes |
| Desktop responsive captures | 54 PNGs (9 scenes × 3 widths × 2 themes), 0 horizontal overflow (`desktop/evidence/responsive-matrix/INDEX.md`) | 22/54 have an element outside the viewport box (documented off-canvas) |
| Desktop DOM journeys | 29/29 scenarios passed (`desktop/evidence/workflows/REPORT.md`) | jsdom + fake backends, not a real window/server |
| Desktop width matrix | 15/15 across 320/768/1440 (`desktop/evidence/width-matrix/README.md`) | — |
| Desktop rendered screenshots | 27 PNGs exist (9 scenes × 3 widths), headless Chromium + fixture data (`docs/validation/screenshots/desktop/INDEX.md`) | Doc says "24" vs 27 on disk — doc drift |
| Desktop bundle budget | PASS +0.0% vs baseline, 44 rows (`desktop/evidence/bundle-budget/README.md`) | Not wired into CI; build output gitignored |
| Desktop memory | Measured ~471 MB idle / ~520–576 MB active (`desktop/evidence/perf/README.md`) | Above ≤250/≤350 MB targets; not gated |
| Desktop startup | Shell ready median 854 ms (bench above) | Boot→ready targets unmeasured; claimed-unverified |
| CLI evidence pack | 9 artifacts in `docs/validation/evidence/cli/` (streaming, approval frames, permission modes, slash registry, theme, notification sound, usage meter) | No CLI/TUI end-to-end journey equivalent to desktop journeys |
| Mobile | Accessibility labels test (48dp targets), approval round-trip unit tests + one 320px PNG (`mobile/evidence/approval-sheet-320.png`) | No rendered mobile matrix; no device pass |
| Lab operations console | 3 widths screenshots (`docs/lab/screenshots/lab-console-*.png`) | axe result claimed-unverified (no committed axe JSON) |
| MCP tool surface | `docs/mcp-tools.md` generated from binary `tools/list` (24 tools) | Several tools explicitly demo/simulated |
| Rust release size | Windows x86_64 measurement (`desktop/evidence/rust-size/README.md`) | Single-host Windows |
| Native e2e smoke | Documented pass on Linux (`docs/release/desktop-native-e2e.md`) | Claimed-unverified; Windows unsupported; macOS/Windows native automation outside harness |

Known missing gates recorded in `docs/experience/INDUSTRY-STANDARDS.md` §4: no automated axe/ARIA sweep on Desktop or web build; no Nielsen heuristic evaluation on record; no Material 3 or macOS/Windows HIG review; desktop web-build e2e not run; sidecar-start evidence SKIP; packaged round-trip SKIP (no frozen sidecar/Tauri bundle on the authoring machine); LSP production default unavailable; desktop SSO host adapters not wired; multi-window native adapter not wired.

---

## 6. Honest limits today

Grouped from `docs/KNOWN-LIMITS.md`, `README.md` §Known limits, and `docs/experience/SCREENS-AND-FLOWS.md` §3.

**Execution, browser, voice, computer use**

- **Remote execution is a loopback slice.** `dirgha-hostd` binds `127.0.0.1`; there is no relay deployment, no reconnect or queueing, no key rotation or revocation, and one action runs at a time; a dropped connection exits the daemon and the operator restarts it. The Noise XX channel (`crates/dirgha-channel`) and relay (`crates/dirgha-relay`) exist, but the relay runs on loopback for the demo (`README.md` §Known limits, `docs/host-exec.md`, `docs/host-transport.md`).
- **Browser is headless and single-page.** Built-in Chromium tool via Playwright (`goto`, `click`, `screenshot`, `content`, `close`); one browser and page per process/session; Playwright browsers must be installed; it is not a visible desktop browser; parallel browsing needs separate sessions (`README.md`).
- **Voice is one-shot transcription, not realtime.** `dirgha voice` records from the microphone (Linux `arecord`, macOS `sox`, or `ffmpeg`) and transcribes with Groq or OpenAI Whisper; desktop exposes `dictation/status` and `dictation/transcribe`. No realtime conversational voice session ships (`README.md`).
- **No native computer-use by default.** `dirgha computer` only reports readiness of the optional isolated workstation recipe; it does not control the desktop. Desktop control exists only when `dirgha-savvy` is installed separately and enabled (`dirgha savvy enable`; dry-run default; approvals for execution; `dirgha savvy disable` turns it off). Nothing is auto-installed or started while disabled (`README.md`; `docs/savvy/SURFACES.md`).
- **macOS AX acceptance is unverified.** Savvy's optional desktop executor probes Windows UIA (`pywinauto`), macOS AX (`pyobjc` via optional dependency; missing libraries report `available=False` with a reason) and Linux AT-SPI (`CHANGELOG.md`, desktop executor plug `savvy.desktop`); `docs/release/desktop-native-e2e.md` states macOS and Windows native automation are outside the Linux harness. No macOS AX acceptance run is recorded in this repository.
- **Sandboxing is not universal and depends on the OS adapter.** Developer sandbox policy defaults to `off`; `auto`/`strict` require bwrap and fail closed with `sandbox_unavailable` when no adapter is usable; Dirgha and Lokahi are application-layer controls and do not replace OS or container isolation (`docs/architecture/AVATARS.md`, `README.md`).

**Evidence, evaluation, compliance**

- **Eval harness is a foundation; no benchmark numbers are claimed.** `src/eval/` has suite manifests, a sequential runner with token/cost/wall-clock budgets, trajectory records, reproducibility fingerprints, McNemar gating, Wilson intervals and redaction; `dirgha eval` exposes `run`, `gate`, `report`, `replay`; SWE-Bench Lite and Terminal-Bench loaders/runners exist behind an injected executor only (`README.md` §Eval harness, `docs/eval-harness.md`).
- **Pre-audit, no SOC 2 or ISO certification.** SOC 2 Type I and II, ISO 27001 and an independent penetration test are roadmap items, not yet obtained; a valid receipt proves what was decided and recorded, not that the decision was wise; Dirgha is not the auditor and does not certify compliance (`README.md`, `docs/KNOWN-LIMITS.md` §Compliance wording).
- **SCITT / DSSE is a slice.** One receipt is exported as a DSSE envelope that verifies offline against the pack key; it is not a certified SCITT profile and claims no registry participation (`docs/KNOWN-LIMITS.md`).
- **Demo keys prove integrity, not identity.** `dirgha demo` and the pilot pack use a deterministic public demo key; production deployments sign with per-host or per-organisation keys (`docs/KNOWN-LIMITS.md`).

**Deployment, storage, releases**

- **Single-writer SQLite; no HA or failover.** The documented control-plane topology is one active SQLite writer on a single host; the Helm `replicaCount: 3` overlay has no Postgres driver behind it; multi-tenant authorization is covered by focused tests, not a certification (`docs/KNOWN-LIMITS.md` §High availability and multi-tenancy, `docs/adr/0001-single-writer-sqlite.md`, `docs/architecture/DIAGRAMS.md` §7).
- **Windows/macOS installers are unsigned; signed installers are not proven.** No credentialed `desktop-v*` tag run has succeeded end-to-end; no signed/notarized installer has been produced; `.deb` is excluded until Debian signing is wired; Linux AppImage signing and macOS notarization have not been exercised on a credentialed runner; the only unsigned path is an explicit manual dispatch with `allow_unsigned_draft: true`, not for distribution (`docs/KNOWN-LIMITS.md` §Desktop release signing, `docs/desktop/RELEASE.md` honest gaps). The published r2/r3 previews are unsigned (external status, §5.1).
- **Desktop RPC surface is larger than the local Python app-server.** Production delegates missing desktop domains to a pinned upstream runtime; the inventory proves disposition coverage (0 missing/unsupported called methods at the 2026-12-17 measurement), not full platform support; the pilot pack exercises the CLI governed path and canonical receipt layer, not the full desktop surface (`docs/KNOWN-LIMITS.md` §Desktop RPC surface).
- **Desktop packaged/release verification is incomplete.** `desktop/evidence/packaged-roundtrip/README.md` records a strict packaged run as SKIP (no frozen sidecar/Tauri bundle on the authoring host) while verifier/unit tests PASS; `docs/desktop/RELEASE.md` lists eight honest release gaps (no signed installer, no generated `release-manifest.json` instance, macos-x64 not in matrix, Windows NSIS only, `.deb` excluded, Rust crate SBOMs not generated, updater endpoint unset in checked-in config, dry-run mirrors schema rules).
- **Module version drift and external compatibility are open.** Guard 1.3.3 package is ahead of tag `v1.3.2`; Scan package 0.2.3 / Cargo 0.2.0 / tag `v0.3.0-pilot.1` disagree; `docs/compatibility/manifest-2026-12-21.json` sets `arnikoExternalCompatibility: false` and `lokahiExternalCompatibility: false`.

**Surface parity gaps (`docs/experience/SCREENS-AND-FLOWS.md` §3)**

- **Web/mobile parity with desktop flows is unverified.** The web console's own React screens are not in this repository (they build from a separate `dirgha-web` project), so only the API sections and route contract are verifiable here; mobile has no rendered screenshot matrix (every mobile claim rests on unit tests plus one 320px approval PNG); mobile can view runs, diffs and approvals but has no send-turn or provider/BYOK flow; cross-device settings sync is a gap.
- **Other named gaps:** automation/runner has no CLI or TUI entry; enterprise settings sections (Policy, Members, Billing, Activity, Audit log, Git & PRs) are honest placeholders pointing to the Enterprise destination; at 320px the Settings dialog keeps its 200px rail and squeezes content; the inspector's last five tabs sit beyond the initial scroll position at every width; TUI and CLI lack end-to-end journey tests; the Firefox MV3 extension gate has no rendered/automated evidence in a real browser.

**Domain limits**

- **Robotics:** CPU-simulation refusal check only; no hardware safety claim, no teleoperation claim, no robot hardware driven by the demo (`docs/KNOWN-LIMITS.md`).
- **Payments:** the pilot pack contains no payment action and no funds move; settlement remains local/test-only; `abundanceLiveSettlement: false` (`docs/KNOWN-LIMITS.md`, `docs/compatibility/manifest-2026-12-21.json`). Control-plane billing is mock/test-only.

---

## 7. Where Dirgha is heading (2.3 → 2.4) — plan and targets, not shipped

Everything in this section is **target / plan**, not a shipped claim.

| Direction | What it means | What exists today | Grounding |
|---|---|---|---|
| **Signed installers** | A credentialed `desktop-v*` tag run that produces signed (and, on macOS, notarized) installers and verifies them with `verify-release-bundle.py --signed --notarized`; wire `.deb`, Linux AppImage signing, and generate the release-manifest instance from verified checksums/signatures | Release workflow validates credentials and fails closed; manifest schema/validator/update channel implemented; signed installers not yet proven | `docs/KNOWN-LIMITS.md` §Desktop release signing; `docs/desktop/RELEASE.md`; `.github/workflows/desktop-release.yml` |
| **RAM ≤ 250 MB idle / ≤ 350 MB active** | 2.3 target for the desktop process tree | Measured ~471 MB idle, ~520–576 MB active; `desktop/scripts/measure-memory.mjs` supports budget flags; CI gate intended, not wired | Targets stated in `desktop/evidence/perf/README.md`; external RAM research (`mission-control/evidence/desktop-sandbox-2026-12-21/ram-research-2026-12-21.md`, not in repo) names sidecar migration and webview/DOM trimming as the main levers; native Rust UI evaluated for 2.4+ only if the target is missed |
| **Rust core migration** | Move hot runtime work — notably the Python sidecar (~86–112 MB of the tree) — toward the existing Rust crates (`native-host`, `dirgha-core`, `llm-router`, `dirgha-relay`, `memory-mgp`, `dirgha-channel`, `dirgha-cluster`, `dirgha-hostd`, `lokahi-gate`) and the Tauri shell (`desktop/src-tauri/src/sidecar.rs`) | Rust crates, Rust MCP native host, Rust Tauri shell, and Rust sidecar env scrub exist; the desktop runtime is still the Python sidecar | `docs/architecture/STACK-TAXONOMY.md` §1–2; external RAM research (above); not shipped |
| **Unified approvals / receipts across surfaces** | Close the parity gaps so every surface shares one approval model and one receipt chain with equal coverage; per the 2026-12-19 decision, shared primitives collapse to one implementation each | Unified-experience rules already state one RPC contract, one approval model, one receipt chain, shared tokens, one settings model, honest degradation; current coverage is uneven (desktop 85/126 quoted methods called; TUI receipt viewer gap; mobile evidence partial; MCP gap) | `docs/architecture/STACK-TAXONOMY.md` §4–5; `docs/product/README.md`; `docs/experience/SCREENS-AND-FLOWS.md` §3; not shipped |
| **Hero wedge** | Make the governed-teammate path a live, visible product story: live provider instead of scripted `MockProvider`, real human approval in Desktop/Web UI, multi-agent relay execution, signed module line | `npm run hero-demo` proves the governed plumbing end-to-end offline in 7/7 steps (policy decisions, approvals, diff, offline evidence verify, $5 budget cap) with scripted provider and harness auto-approval | `docs/DEMO-GOVERNED-TEAMMATES.md` (honest limits list what remains outside the slice); `scripts/hero-demo.mjs`; `package.json` `hero-demo` script; not shipped |

---

## Verification note

Every repository path cited in this document was checked to exist in this worktree on 21 December 2026 (scoped reads and `Test-Path` checks only; no builds or tests run in this lane). External paths under `mission-control/` were checked on the same machine and are explicitly labelled external evidence, not part of this repository.
