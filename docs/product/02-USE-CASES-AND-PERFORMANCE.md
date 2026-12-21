# Use cases and performance — what Dirgha is for, and how it performs today

**Date:** 21 December 2026 · **Repo snapshot:** `main` at `57224227` (`v2.2.8-11-g57224227`) · **Package:** `@dirgha/code` 2.2.8 · **Wave:** S2 / lane P2.

Companion to [`01-WHAT-DIRGHA-IS-NOW.md`](01-WHAT-DIRGHA-IS-NOW.md) (the as-built snapshot). This document answers: what problem does Dirgha solve, who uses it, what the concrete use cases are, what proves each one, and how we perform **today** — honestly labelled. No competitor names; categories only. Naming follows the 2026-12-19 owner decision recorded in `docs/product/README.md` and `docs/MODULES.md`.

**Labels used in this document:**

| Label | Meaning |
|---|---|
| **Verified** | A file, test, gate, run transcript, or generated artifact (in this repository, or external dated evidence named explicitly) demonstrates the claim. |
| **Measured** | A number with a dated artifact cited. |
| **Partial** | Implemented, with named coverage limits. |
| **Gap** | Not present or not proven anywhere we can point to. |
| **Unmeasured** | No measurement exists. Never invented; always named. |
| **External evidence** | Dated artifact outside this repository (workspace `mission-control/` or `swarm/`), named explicitly, not committed here. |
| **Target** | Not shipped. |

---

## 1. The problem Dirgha solves

Teams adopting coding and automation agents run into the same five problems. The first three are quoted almost verbatim from `README.md` §"Why this exists"; the last two follow from the same design position and are grounded below.

| # | Problem | Grounding |
|---|---|---|
| 1 | **Vendor lock-in and cloud custody.** Most hosted coding tools tie you to one model provider, keep your transcripts on someone else's server, and stop working in an air-gapped or local-model environment. | `README.md` §Why this exists |
| 2 | **Unchecked local privileges.** A coding CLI runs shell, file, git and MCP calls directly on a developer's laptop. Prompt-level guardrails are not a security boundary: a model, or a document the model reads, can bypass them. | `README.md` §Why this exists; the alternative Dirgha ships is deterministic policy evaluated **before** a tool runs (`README.md` opening paragraphs) |
| 3 | **No verifiable record.** When an agent executes a command on a workstation or a remote host, nothing proves which rule authorized it, which machine ran it, or who approved it. | `README.md` §Why this exists; answered by signed receipts that verify offline (`docs/receipts.md`, `docs/host-exec.md`) |
| 4 | **Spend without limits.** Agents that call metered services need per-transaction, daily, lifetime and cumulative caps that fail closed — not an implicit "unlimited". | `docs/SPEND.md` (all four caps required positive integers; tampered caps deny with `POLICY_INVALID`); integrations gateway gates spend by mandate caps (`README.md` §Core capabilities) |
| 5 | **Model gatekeeping.** The agent should run against the provider the user chooses — OpenRouter, Anthropic, OpenAI, Gemini, DeepSeek, Groq, Mistral, NVIDIA NIM, any OpenAI-compatible endpoint, or fully offline with Ollama and llama.cpp — under the user's own keys, not a platform's approved list or subscription. | `README.md` opening paragraph; BYOK storage (`docs/AGENT-INTEGRATION.md` §2.1); offline local models (`docs/local-models.md`) |

Dirgha's answer is one Apache-2.0 codebase that is a fast local agent by default and an auditable, policy-gated, spend-capped system when the profile says so (`README.md` §Why this exists, §Progressive governance).

---

## 2. Who uses it, and how

Entry surfaces per persona. Surface inventory per surface: `docs/experience/SCREENS-AND-FLOWS.md` §1; the five-surface table is in `docs/product/01-WHAT-DIRGHA-IS-NOW.md` §4.4.

| Persona | How they use it | Entry surface | Docs path |
|---|---|---|---|
| **Solo developer** | Default `developer` profile: Lokahi policy gate off, no governance overhead, fast local agent. BYOK keys (`~/.dirgha/keys.json`, mode `0600`) or a local Ollama/llama.cpp server; no account, no server needed. | CLI, TUI, Desktop | `README.md` §Progressive governance; `docs/getting-started.md`; `docs/local-models.md`; `docs/AGENT-INTEGRATION.md` §2.1 |
| **Team / platform engineer** | `team` profile: enforced fail-closed Lokahi gate, pre-commit Arniko scan. Deploys a read-only organization policy lock (`/etc/dirgha/policy.json` or `DIRGHA_ORG_POLICY`) so managed machines cannot be argued out of it by a bypass flag. Reviews approvals and diffs from the desktop/web console. | CLI (`--profile team`), Desktop, Web console, MCP | `README.md` §Progressive governance; `docs/ENTERPRISE_STACK.md` §2–3; `docs/APPROVALS.md` |
| **Security / compliance reviewer** | Does not run the agent; verifies it. Takes an evidence bundle offline and verifies it with the daemon stopped (`dirgha evidence verify`), reads the approval queue and hash-chained audit trail, and checks the receipt chain (Merkle checkpoints). | CLI (`dirgha evidence`, `dirgha approvals verify`), Web console, Desktop Verify tab / Evidence page | `docs/host-exec.md`; `docs/receipts.md`; `docs/APPROVALS.md` §Audit; `docs/security/OVERVIEW.md`; `docs/security/QUESTIONNAIRE.md`; `docs/EVIDENCE-INDEX.md` |
| **Regulated / enterprise operator** | `enterprise` profile: enforced gate + signed manifests, pre-commit and write-guard scans. Self-hosted control plane (single-host SQLite today, `docs/adr/0001-single-writer-sqlite.md`), Helm deployment chart, SARIF evidence, residency filters for GPU routing. Pre-audit: SOC 2/ISO 27001 and an independent penetration test are roadmap, not obtained. | Web console, Desktop (Enterprise destination), deploy charts | `docs/ENTERPRISE_STACK.md`; `docs/KNOWN-LIMITS.md` §Compliance wording; `deploy/helm/dirgha/`; `docs/security/QUESTIONNAIRE.md` |
| **Research / lab operator** | Dirgha Lab (`dirgha lab`, `@dirgha/lab-sdk`, `packages/lab-*`): compile a protocol, simulate against a digital twin, run a no-actuation shadow workcell, execute an approval-gated supervised assay **in simulation**, optimize a campaign under a budget, bundle a protocol pack with signed evidence. Supervised SDK execution is offline-only in this release; no hardware required for the test suites. | CLI (`dirgha lab`), Lab operations console, Desktop (Science runs destination) | `docs/lab/QUICKSTART.md`; `docs/lab/FOUNDATION.md`; `examples/lab-workcell/`; `packages/lab-sdk/` |
| **Robotics / physical-AI engineer** | `robotics` profile: enforced gate + S2 human approval + scan on. Runs seeded MuJoCo rollouts (`dirgha eval-robot`) with confidence intervals and HTML replays; drives simulation over MCP (`dirgha_sim_*`, `dirgha_gate_check`). Physical actions use safety class `S2HardwareOrCritical` and need a signed approval. CPU simulation only — no hardware safety claim. | CLI (`dirgha eval-robot`), MCP (`dirgha-native-host --mcp`) | `docs/robotics.md`; `docs/safety.md`; `docs/KNOWN-LIMITS.md` §Robotics |
| **Agent / automation operator** | Creates Avatars (persistent AI teammates: role, versioned instructions, model, policy profile, durable memory, budgets), binds routines/automations to them, runs multi-leg relays with host-side scoring, and drives everything from the CLI, desktop Agent inbox, control-plane API, or MCP. Every consequential action passes approvals and writes to the audit trail. | Control-plane API, Desktop (Agent inbox, Automations, Task manager), CLI (`dirgha avatar`), MCP | `docs/architecture/AVATARS.md`; `docs/architecture/AVATARS-RELAYS.md`; `docs/architecture/DURABLE-RUNS.md`; `docs/SPEND.md`; `docs/mcp-tools.md`; `docs/AGENT-INTEGRATION.md` |

---

## 3. Use-case catalog

Each use case: scenario and example prompt → what Dirgha does → what proves it → how we perform **today** → what is missing to reach "hero" quality.

### a. Governed coding agent on a real repo

- **Scenario.** A developer opens a real repository and hands the agent a bug with a machine-checkable acceptance condition, so the agent cannot declare its own success.
- **Example.** `dirgha verify "fix the parser edge case" --accept "npm test"` (`README.md` §Quick start). On desktop: New Session → prompt → approval card → diff review → receipt.
- **What Dirgha does.** Runs the turn against the configured provider; classifies each tool call; asks for a human decision where the permission preset requires one (approval bound to the SHA-256 digest of the exact `{tool, input}` payload); records the decision; and only reports success if the acceptance command the *user* named passes.
- **What proves it.** `README.md` §Quick start (`dirgha verify ... --accept`); `docs/DEMO-GOVERNED-TEAMMATES.md` + `scripts/hero-demo.mjs` (offline, scripted-provider end-to-end: policy decisions, approvals, diff, offline evidence verify, budget cap); **external dated evidence:** `mission-control/evidence/desktop-sandbox-2026-12-21/nemotron-real/README.md` — a real-model desktop run (21 Dec 2026) on `desktop-v2.2.8-unsigned-r2` Linux AppImage with `nvidia/nemotron-3.5-super-vl-120b-a12b` via an NVIDIA OpenAI-compatible endpoint: fixed `calc.py` (`a - b` → `a + b`) so `verify.py` prints **PASS**, turn **completed** in **25 s**, **13 LLM calls**, **94,304 prompt + 1,069 completion tokens**, **1.4–2.7 s/call**, with per-call JSONL (`llm.jsonl`) and screenshots.
- **How we perform TODAY.** **Verified** — the acceptance-command path is in-repo (`src/cli/`), and one real-model run exists (external evidence above). **Named limits:** that single run needed the session preset switched from Ask to Full access inside the Firecracker sandbox because `bwrap` cannot mount `/proc` there (Ask-preset `bash` failed with `bwrap: Can't mount proc on /proc: Operation not permitted`; a friendlier error and a `bwrap` usability probe were shipped afterwards — `mission-control/STACK-STATUS.md`, 21 Dec 2026, fixes on `main` @ `7f7f975c`); and the AppImage launcher leaked `PYTHONHOME`/`PYTHONPATH` (also fixed by the S0 env scrub). **Desktop gap matrix:** there is **no consolidated desktop gap-matrix file** in this repository; the closest in-repo records are `docs/desktop/RELEASE.md` §"Honest gap list" (8 release gaps) and the gap table in `docs/experience/INDUSTRY-STANDARDS.md` (`S2-GAP-MATRIX` row is an open item, not a shipped file).
- **What's missing for hero quality.** More than one real-model run and more than one task shape (multi-file refactors, test-fixing, migrations); a consolidated, ranked desktop gap matrix; per-OS sandbox parity so the Ask preset works everywhere; a repeatable acceptance-command story for desktop sessions (today `dirgha verify --accept` is the CLI verb).

### b. Approval-gated tool use

- **Scenario.** The agent wants to run something consequential; a human decides, and the decision is bound and recorded.
- **Example.** Desktop session preset **Ask**: the model issues `bash ls -la …`; an approval card renders **Allow once / Always allow / Deny**; choosing one resolves the pending approval and the run continues or stops.
- **What Dirgha does.** One approval center across surfaces (`dirgha.approval/v1`, `src/approvals/model.ts`): digest-bound action (`action.inputDigest`), bounded TTL (max 3600 s), expiry is terminal (410), deny wins, idempotent double-decide, optional step-up (`webauthn`/`totp`/signed ticket), and every decision written to an append-only hash-chained audit log with secrets redacted. Per-surface approval state machines are fail-closed on unknown states (ADR-0002).
- **What proves it.** `docs/APPROVALS.md`; **`docs/adr/0002-approval-state-machines.md`** (Accepted, 2026-12-16 — per-surface state machines, fail-closed on unknown, decisions name the action digest); desktop DOM journeys 11–15 (approval cards: `approved_once`, `denied`, exact-scope naming, no double decide, resolved card shows the outcome — `desktop/evidence/workflows/REPORT.md`, 2026-12-20, 29/29 passed); CLI approval frames and permission modes (`docs/validation/cli-evidence.md`, CLI-05/CLI-06); **external dated evidence:** `mission-control/evidence/desktop-sandbox-2026-12-21/` — screenshots `03-approval-required.png` (Allow once / Always allow / Deny card) and `04-receipt-recorded.png`, plus `native-receipt.json`: decision `ALLOW`, `reasonCode: human_approved_once`, `actionDigest: sha256:dfa6…35ab` (stub-sidecar e2e run, `simulated: true` — it proves the receipt flow, not a live-model action).
- **How we perform TODAY.** **Verified** for the model, the state machines, the desktop/CLI surfaces, and the sandbox receipt flow. **Named limit:** the real-model run (§a) used Full access because the Ask preset's sandbox could not start in that VM; the approval *card* was exercised in the same sandbox only against the stub sidecar.
- **What's missing for hero quality.** Approval latency measurement (time-to-decision is unmeasured — §5); a recorded human-decision video against a live model; step-up methods wired to real WebAuthn/TOTP verifiers in a deployment (the hook interface is shipped, default verifier is a proof-string check — `docs/APPROVALS.md`).

### c. Policy gate in front of any agent (loopback gateway + SDK gate)

- **Scenario.** A team already runs an Anthropic- or OpenAI-wire coding agent; they want the same deterministic Lokahi enforcement in front of it without changing the agent.
- **Example.** `dirgha gateway` — then point the existing agent at the loopback address the gateway prints (`README.md` §Quick start). For in-process integration: the SDK gate in `src/sdk` (`DirghaGate`, `DirghaStreamGuard`, Vercel AI and MCP adapters) classifies and evaluates tool calls through the same gate.
- **What Dirgha does.** `src/gateway/server.ts` binds loopback with Host/Origin/CORS checks, auth, framing validation and slowloris timeouts; `src/gateway/upstream-proxy.ts` proxies `/v1/messages` and `/v1/chat/completions`; an inbound prompt-injection scanner (`hardening/injection.ts`) applies log/block/sanitise; tool calls are buffered and evaluated by the Lokahi WASM gate + declarative policy (`src/gateway/interceptor.ts`, `src/gateway/streaming.ts`) and the stream is destroyed fail-closed on a refused call; every tool decision is written to an Ed25519-signed hash-chained audit ledger; usage is captured into a bounded ledger with honest `"unknown"` when the provider does not report it.
- **What proves it.** `docs/gateway/ARCHITECTURE.md` — an implementation review that marks every capability present/partial/missing with file pointers; `src/sdk/gate.ts`, `src/sdk/stream-guard.ts`; `README.md` §Core capabilities ("Loopback SSE gateway … no proxy fees and no inbound ports"); gateway tests under `src/gateway/__tests__/` (e.g. `gateway-observability.test.ts`, indexed in `docs/EVIDENCE-INDEX.md`).
- **How we perform TODAY.** **Verified** as implemented and reviewed (`docs/gateway/ARCHITECTURE.md` is explicit that it reviews implementation, not roadmap). **Named limits:** the gateway adds a local proxy hop; **gateway-added latency is unmeasured**; the SDK gate is not a separately published npm package (`README.md`).
- **What's missing for hero quality.** A measured latency/throughput budget for the gateway hop; a one-command guided story ("point your agent at this") validated against at least one real third-party agent; packaging the SDK gate for direct import.

### d. Pre-release security scanning

- **Scenario.** Before a release, a team scans the tree for secrets, SAST findings and supply-chain issues, and wants an honest report — including about which scanners were not available.
- **Example.** `dirgha scan --builtin --sarif > security-report.sarif` (built-in zero-dependency secret scanner, SARIF v2.1.0 output); with locally installed `gitleaks`/`semgrep`/`trivy` present, the CLI orchestrates them into the same report.
- **What Dirgha does.** Runs the built-in scanner offline (`src/cli/subcommands/scan.ts`; `dirgha scan --builtin` runs only the `dirgha-builtin-secrets` scanner); orchestrates locally installed scanners when present; and **a binary that is missing is reported as missing, never as a clean result** (`README.md` §Core capabilities). Dirgha Scan (Arniko) is the separate pre-release scanning module (code, IaC, containers, supply chain).
- **What proves it.** `README.md` §Core capabilities (Arniko scanning bullet); `src/cli/subcommands/scan.ts`; module status `separate` with honest version drift — package 0.2.3, Cargo workspace 0.2.0, tag `v0.3.0-pilot.1`, `arnikoExternalCompatibility: false` (`docs/compatibility/manifest-2026-12-21.json`, `docs/MODULES.md`).
- **How we perform TODAY.** **Partial.** The built-in scanner + SARIF + missing-tool honesty is in-repo; full Dirgha Scan (Arniko) is a separate install and its external compatibility is explicitly `false` in the compatibility manifest.
- **What's missing for hero quality.** One tested installation path for Dirgha Scan alongside `@dirgha/code` (today: build and `pnpm link --global`); a scan gate wired into a release workflow example; resolved version drift and a passing external-compatibility check.

### e. Governed AI teammates (Avatars, relays, teams, runner)

- **Scenario.** An operator staffs a workspace with persistent AI teammates that have roles, memory, budgets and approval-gated authority, and runs improvement loops without instruction drift.
- **Example.** Create an Avatar team from templates (17 built-in), assign an Avatar to a routine (automation), let the durable runner claim and execute it; or start a relay: bounded legs, clean-context start from the best artifact only, host-side numeric scoring, best-artifact handoff, budget raises only through an approved `raise_budget`.
- **What Dirgha does.** Avatars: role, versioned instructions (append-only history), per-role models, memory scope, per-step cost ledger, budgets (409 on exceed), teams with `@mention` delegation, Captain tools that create a pending approval instead of mutating directly, registered computers with leases/takeover/revocation (`docs/architecture/AVATARS.md`). Routines bind to an Avatar and execute through the **lease-fenced durable runner**: 32-byte lease token (only its SHA-256 stored), heartbeat/checkpoint/complete all fenced, expired leases requeued in-transaction, priorities/weights/quotas, durable wait/signal for approvals (`docs/architecture/DURABLE-RUNS.md`). Relays: P0 single-slot + P1 multi-slot swarms, approval-gated start and apply (`docs/architecture/AVATARS-RELAYS.md`).
- **What proves it.** `docs/architecture/AVATARS.md` + its indexed tests (`packages/control-plane/test/avatars*.test.ts`, `desktop/src/features/agents/AvatarsPage.test.tsx`); `docs/architecture/DURABLE-RUNS.md` + `packages/control-plane/test/durable-runs.test.ts`, `src/runner/__tests__/durable-runner.test.ts`; the offline hero demo (`npm run hero-demo`, `docs/DEMO-GOVERNED-TEAMMATES.md`) which builds a three-Avatar team with a $5.00 budget and proves the cap.
- **How we perform TODAY.** **Partial.** Avatars, teams, Captain approvals, routines, the durable runner, and relay P0+P1 slices are implemented and tested. Named limits: the rest of relay P1 (stateless reviewer, plateau gate, usage settlement, web/desktop swarm board, CLI swarm/promote/apply) and P2 (hardening, receipts, Captain integration) are **roadmap designs, not implemented behavior** (`docs/architecture/AVATARS-RELAYS.md` §Status); the hero demo uses a scripted provider and harness auto-approval (`docs/DEMO-GOVERNED-TEAMMATES.md` §Honest limits); automation/runner has **no CLI or TUI entry** (`docs/experience/SCREENS-AND-FLOWS.md` §3).
- **What's missing for hero quality.** Live-provider multi-avatar execution on camera; relay receipts + Captain integration (P2); CLI/TUI entry for automations; a recorded long-horizon run (days, not minutes) with memory and budget telemetry.

### f. Evidence and receipts

- **Scenario.** After the fact — an audit, an incident review, a customer question — someone proves exactly what the agent did, without trusting the machine it ran on.
- **Example.** `dirgha evidence verify --in <bundle> --key <pub.pem>` run with the daemon stopped; the reviewer checks signatures, the hash chain, and Merkle checkpoint inclusion offline.
- **What Dirgha does.** One canonical receipt format `dirgha.receipt/v1`: RFC 8785 JCS canonicalization, Ed25519 signatures, exact field sets (unknown members rejected), `payload_sha256` binding; hash-chained ledgers (`prev_hash`/`entry_hash`; tamper, deletion and reordering fail closed); RFC 6962 Merkle checkpoints with inclusion/consistency proofs; a trust store with revocation (`key_revoked` fails closed); adapters that wrap existing record types without rewriting history; a strict `ingest` profile. Host execution seals a per-host ledger segment per action, identified by the host's Ed25519 key fingerprint, not a hostname.
- **What proves it.** `docs/receipts.md` (full format + failure-reason list); `src/receipts/` (`receipt.ts`, `chain.ts`, `merkle.ts`, `trust-store.ts`, `adapters.ts`) with schema committed under `src/receipts/schema/` and **frozen verify vectors** under `src/receipts/vectors/receipts-v1.json` exercised by `src/receipts/__tests__/vectors.test.ts`; `docs/host-exec.md` (`dirgha evidence verify` as the offline verifier in the native binary); `docs/DSSE` slice in `docs/KNOWN-LIMITS.md` §SCITT/DSSE (one receipt exports as a DSSE envelope that verifies offline — a slice, not a certified profile).
- **How we perform TODAY.** **Verified** in-repo (format, vectors, tests, offline verifier, demo run in the hero demo with 2/2 receipts verified). **Measured (external evidence):** receipt verification p50 **0.15 ms** per receipt in a 100-receipt bundle (n=200, p95 0.17 ms) and 0.23 ms for one receipt — `swarm/2026-12-08-unified-stack/evidence/benchmarks-release-2026-12-09.json` (external workspace evidence, Linux host, 9 Dec 2026). Ledger append p50 **3.21 ms** / p95 **6.03 ms** over 200 appends: **internal dated measurement — evidence external to the repository** (no artifact committed here; label carried from the measurement record, not re-derived in this lane).
- **What's missing for hero quality.** A deployed external anchor (Dirgha Witness (Hetu) is `separate`/unverified version — `docs/MODULES.md`); a multi-host ledger story (today: loopback host-exec slice, one action at a time — `docs/host-exec.md`, `README.md` §Known limits); operator-facing "verify this release" packaging.

### g. Dirgha Lab (compile / simulate / shadow / supervised) and robotics eval

- **Scenario.** A lab automates a wet-lab protocol and a robotics engineer evaluates a policy — both must be safe-by-default, reproducible, and produce verifiable evidence.
- **Example.** `dirgha lab check/compile/simulate/shadow/supervise/campaign` over `examples/lab-workcell/` (no hardware, no credentials, offline). Robotics: `dirgha eval-robot` runs seeded MuJoCo rollouts on the bundled models (`dirgha_2dof_reacher`, `so101_6dof_arm`, `dex_arm_01_tendon`) with a success rate + confidence interval and an HTML replay.
- **What Dirgha does.** Lab: validates workcell+protocol, compiles actions, simulates against a digital twin, runs shadow (must not call a driver's `execute`), runs an approval-gated **supervised** assay — offline-only in this release, with a fail-closed refusal for real workcells — and campaigns under a budget with reproducibility manifests; evidence defaults to Ed25519 (unsigned dev evidence is opt-in). Robotics: physical actions use safety class `S2HardwareOrCritical` and need a signed approval (45-second fail-closed S2 window on the control plane); a missing sidecar returns `sidecar_not_found`, never a score.
- **What proves it.** `docs/lab/QUICKSTART.md` (runnable commands + expected outputs, e.g. four compiled actions / 4 simulated seconds; five-experiment campaign with identical reproducibility reports); `examples/lab-workcell/reference-pack.test.ts` (validated by `npx vitest run --config vitest.offline.config.ts examples/lab-workcell/reference-pack.test.ts`); `packages/lab-*` (19 lab packages); `docs/robotics.md`; `plugins/robotics-physical-ai/mujoco_eval_sidecar.py`; `docs/KNOWN-LIMITS.md` §Robotics.
- **How we perform TODAY.** **Verified** for the offline lab reference pack and the robotics simulation harness. **Named limits:** supervised SDK execution is **offline-only** (no hardware); driver certification records are local and review-gated; robotics is a CPU-simulation refusal check only — no hardware safety or teleoperation claim; demo tools (`dirgha_policy_infer`, `hardware_vendor_quote_order`, …) are explicitly `"simulated": true` placeholders.
- **What's missing for hero quality.** Latency/throughput numbers for lab and eval runs are **unmeasured**; a recorded supervised run on camera; certified hardware drivers (roadmap); real-robot policy adapters (LeRobot, openpi — `docs/robotics.md` §Roadmap).

### h. Computer use and voice-first workflows

- **Scenario (target vision).** A user says what they want out loud; the agent sees the screen, acts under policy, and asks before doing anything consequential — a voice-first, screen-aware assistant that is still gated and receipted.
- **What exists TODAY.**
  - **Headless single-page browser tool.** Built-in Chromium via Playwright (`goto`, `click`, `screenshot`, `content`, `close`); one browser and page alive per session for multi-step DOM state; screenshots land in `~/.dirgha/screenshots`; lazy Playwright load returns a structured error if browsers are missing (`README.md` §Browser, voice, and computer).
  - **One-shot voice transcription.** `dirgha voice` records from the microphone (Linux `arecord`, macOS `sox`, `ffmpeg` anywhere) and transcribes with Groq or OpenAI Whisper; `dirgha voice "prompt"` sends the transcript as an agent prompt; desktop exposes `dictation/status` and `dictation/transcribe` (push-to-talk). No realtime conversational session ships (`README.md`).
  - **Optional Dirgha Computer Use (Savvy), opt-in, default off.** `dirgha savvy enable` lazy-loads `savvy mcp` only when enabled; reads/execs route through the Lokahi intent classes; **dry-run default**, approvals for execution; `dirgha savvy disable` turns it off; nothing auto-installs or starts while disabled (`README.md`; `docs/savvy/SURFACES.md`). `dirgha computer` only reports readiness of the isolated-workstation recipe — it does not control the desktop.
- **What does NOT exist TODAY.** No native desktop-control tool enabled by default (the computer-use *planner* is an inert spike with a `DryRunAdapter` only — `docs/computer-use-spike.md`); no realtime voice session (the provider-agnostic realtime state machine is a **spike, not shipped** — `docs/voice-spike.md`); therefore **no full voice-first agent loop** (voice → screen observation → act → speak) end to end.
- **How we perform TODAY.** **Partial** (browser tool + one-shot voice shipped; computer use opt-in and dry-run by default) with explicit **Gaps** (native desktop control by default; realtime voice; the voice-first loop). Computer-use success rate and screen read-back accuracy: **unmeasured** (nothing beyond the dry-run spike exists to measure).
- **What's missing for hero quality.** Ship the realtime voice provider seam against one real provider (`docs/voice-spike.md` §"A real provider may be added only when it meets all of these"); a default-off but first-class desktop-control surface with per-action approval and read-back verification; measured WER and round-trip latency for voice; a computer-use success-rate benchmark with read-back accuracy.

### i. Fully agentic / zero-human workflows

- **Scenario.** Work runs unattended — scheduled, retried, budget-capped, receipted — and a human is pulled in only when the system says so.
- **What can run unattended TODAY.** Automations (schedules and webhook routes) create queued runs; the **lease-fenced durable runner** claims, checkpoints, retries (bounded `max_attempts`, default 3), survives worker crashes without double execution, and parks on approval waits without burning attempts (`docs/architecture/DURABLE-RUNS.md`). Spend is bounded by fail-closed envelopes (four caps, no implicit unlimited, tamper → denial) (`docs/SPEND.md`). Every consequential action writes receipts and audit events. Avatars bind instructions/model/memory to runs and record per-step costs (`docs/architecture/AVATARS.md`). Relay loops are bounded by hard leg and spend limits and park cleanly (`docs/architecture/AVATARS-RELAYS.md`).
- **Where humans must stay.** Approvals and step-up (every high-risk class, S2 hardware actions, Captain mutations, relay start/apply and budget raises); expiry is refusal; deny wins; the organization policy lock **fails closed** — a missing or malformed lock file refuses to start, and a bypass flag exits 1 (`docs/ENTERPRISE_STACK.md` §3). This is deliberate: "zero-human **with guardrails**" is the documented posture; "zero-human **without controls**" is not a documented Dirgha posture - the closest thing is the CLI's local `yolo` execution mode, which is an explicit per-developer flag that emits a warning because destructive commands will not prompt (`docs/validation/cli-evidence.md` CLI-06), and it cannot override an org lock.
- **How we perform TODAY.** **Partial.** The unattended plumbing (scheduler, leases, retries, waits, caps, receipts) is implemented and tested; long-horizon operation is not proven. Relay rest-of-P1/P2 items are roadmap (§e).
- **What's missing for hero quality.** Long-run autonomy evals (none exist — the eval harness has SWE-Bench Lite and Terminal-Bench loaders behind an injected executor and **claims no benchmark numbers**, `README.md` §Eval harness); documented safety cases for unattended classes; a kill-switch and run-level observability story that an operator can exercise cross-device (desktop Task manager exists; mobile is view/approve only — `docs/experience/SCREENS-AND-FLOWS.md` §3); measured crash-recovery times.

### j. Network modules (Dirgha Mail, Dirgha Pay) — roadmap / adjacent

- **Scenario.** Agents that need to reach the outside world (send and receive mail, spend and settle money) under the same policy + approval + receipt discipline.
- **What exists in THIS repo.** The **control plane** ships billing/spend surfaces: `packages/control-plane/src/billing/` exists, but control-plane billing is **mock/test-only** (`docs/KNOWN-LIMITS.md` §Payments: no payment action, no funds move; settlement local/test-only; `abundanceLiveSettlement: false` in `docs/compatibility/manifest-2026-12-21.json`). The **integrations gateway** (`packages/integrations`, `packages/integrations/src/gateway.mjs`) connects agents to Gmail, GitHub, Slack, Notion, Stripe and more through a self-hosted gateway: credentials encrypted at rest and injected server-side, writes gated by approval, spend gated by mandate caps, every call written to a hash-chained audit log — no third-party integration cloud holds user tokens (`README.md` §Core capabilities). The local **spend authority** (`dirgha spend`) is a capped ledger, explicitly *not* a payment rail (`docs/SPEND.md`).
- **What is adjacent (separate repos, optional).** Dirgha Mail (Machine Mail / MIMP) and Dirgha Pay (Abundance) are `separate` modules — installed independently, never auto-installed; Mail has no version verified in this repository, Pay records 0.1.1 (`docs/MODULES.md`, `modules.manifest.json`).
- **How we perform TODAY.** **Partial** for the in-repo surfaces (governed integrations gateway verified as implemented; billing mock-only); the network modules themselves are **roadmap/adjacent**, not features of this repository.
- **What's missing for hero quality.** A live Mail↔approval round trip recorded against this repo's approval center; a Pay settlement demonstrated behind the mandate-cap gate (currently test-only); resolving the "unknown version" honesty markers.

---

## 4. Performance scorecard

Only real numbers. Sources are dated artifacts; "internal dated measurement (external evidence)" means the artifact lives outside this repository and is named.

| Metric | Measured today | Source | Target / next |
|---|---|---|---|
| Desktop shell ready | **854 ms** median (n=5, min 781.9, max 1084.6); navigation start → `main[data-inspector]` | `desktop/evidence/benchmarks/desktop-bench-2026-12-20T13-25-35-159Z.md` (Windows 10, i5-4200U, 8 GB) — **caveat in source:** web bundle via `vite preview` + headless Chromium, **not a native Tauri build**; Chromium start-up excluded | Boot→ready on a real native Tauri build: **unmeasured**; targets recorded as claimed-unverified (`docs/experience/INDUSTRY-STANDARDS.md`) |
| Desktop bundle (total gz) | **1.48 MB** (1,552,032 bytes) | Same report; `desktop/evidence/bundle-budget/measure.json`; bundle-budget gate PASS (+0.0% vs baseline) but **not wired into CI** (`desktop/evidence/bundle-budget/README.md`) | Wire the gate into CI |
| Desktop RAM | Idle **~471 MB**; active model session **~520–576 MB**; idle CPU ~0% (single-session Linux-host Pss totals, 21 Dec 2026) | `desktop/evidence/perf/README.md` (+ matches the external sandbox run, §3a) | Targets **idle ≤ 250 MB / active ≤ 350 MB** stated in the same file — current build is **above both**; gate not wired into CI |
| Governed task (real model, desktop) | **25 s** turn; **13 LLM calls**; **94,304 prompt + 1,069 completion tokens**; per-call **1.4–2.7 s**; task: `calc.py` fix → `verify.py` PASS | **External evidence:** `mission-control/evidence/desktop-sandbox-2026-12-21/nemotron-real/README.md` + `llm.jsonl` (21 Dec 2026) | Repeat across task shapes and models; build a latency/cost distribution, not one run |
| Receipt verification (warm) | p50 **0.15 ms** per receipt in a 100-receipt bundle (n=200, p95 0.17 ms); single receipt p50 0.23 ms | **External workspace evidence:** `swarm/2026-12-08-unified-stack/evidence/benchmarks-release-2026-12-09.json` (Linux, node v22.23.5, 9 Dec 2026) | Bring into a committed benchmark artifact |
| Ledger append | p50 **3.21 ms** / p95 **6.03 ms** over 200 appends | **Internal dated measurement — evidence external to the repository** (not re-derived in this lane; no committed artifact) | Commit the artifact or re-measure |
| Control Plane health | startup-to-health **419 ms**; idle RSS **111.9 MB** (~112 MB); healthy | `swarm/2026-12-08-unified-stack/evidence/benchmarks-release-2026-12-09.json` (external, 9 Dec 2026) | Re-measure on the current release |
| CLI `--help` (cold spawn) | p50 **71.94 ms** (~72 ms), p95 117.8 ms, n=15 | Same external JSON (9 Dec 2026) | Keep under 100 ms p50 in release checks |
| CLI `doctor` (cold spawn) | p50 **1,798 ms** (~1.8 s), p95 5,011.9 ms, n=15 | Same external JSON | Reduce; investigate the p95 tail |
| Desktop DOM journeys | 29/29 scenarios passed (cold 56.5 s, warm 21.0 s) | `desktop/evidence/workflows/REPORT.md` (20 Dec 2026) — jsdom + fake backends, not a real window | Real-window e2e (`desktop/e2e/web.spec.ts` exists; needs venv + Playwright — not run in this worktree) |
| Full Linux suite | 1,967 passed / 18 skipped / 158 files / 18/18 bin, exit 0 (9 Dec 2026) | `swarm/2026-12-08-unified-stack/evidence/benchmarks-release-2026-12-09.json` (external) | Current result lives in CI run history, not a count kept in docs (`README.md` §Known limits) |

**Unmeasured today (named, not invented):** gateway-added latency; eval-harness benchmark scores (none claimed by design); lab/robotics run latency and throughput; approval time-to-decision; voice WER/latency; computer-use success rate; install success rate; crash-free rate; token/cost per successful task; memory and startup on native Tauri builds.

---

## 5. What we have not considered yet

Open measurement and design questions, in rough priority order. None of these has a number or an accepted design in this repository today.

1. **Long-session memory behaviour** — growth and leak behaviour over multi-hour/multi-day sessions; nothing measures the desktop tree beyond a single-session snapshot (`desktop/evidence/perf/README.md` is explicitly one host, one session).
2. **Concurrency and soak testing** — many parallel sessions/runners against one control plane; the durable runner is lease-fenced, but no soak or contention benchmark exists.
3. **Cold start on a real native Tauri build** — all startup numbers come from `vite preview` + headless Chromium, and the source report says so (`desktop/evidence/benchmarks/…md` caveats).
4. **Install success rate** — first-run install across OSes and permission prompts; no funnel measurement anywhere.
5. **Upgrade / rollback paths** — the update channel validates manifests and refuses downgrades in tests, but no real upgrade-then-rollback cycle has been measured on any platform.
6. **Crash-free rate** — no crash telemetry; CLI telemetry is opt-in and off by default (`README.md`), so no field reliability number can exist yet.
7. **Approval latency / time-to-approval** — how long a human takes to decide, and how often 45-second windows expire on the control plane; unmeasured.
8. **Offline coverage** — which features genuinely work with zero network (local models, evidence verify, lab), and which silently degrade; no offline-matrix test exists.
9. **Cross-platform parity** — Windows ConPTY, macOS AX, Linux AT-SPI/bwrap behaviours differ by platform; the harness is Linux-first (`docs/release/desktop-native-e2e.md`), and no per-OS parity matrix is measured.
10. **Token/cost per successful task** — the per-step cost ledger exists (`docs/architecture/AVATARS.md`) but no cost-per-successful-task metric is computed or reported.
11. **Model-switch continuity** — mid-task model switching ships (`docs/release/RELEASE-NOTES.md`), but no measurement of context-transfer quality across a switch.
12. **Accessibility metrics beyond contrast** — the design-conformance check covers 518 contrast pairs locally (`docs/experience/INDUSTRY-STANDARDS.md`), but no automated axe/ARIA sweep, screen-reader pass, or keyboard-only metric exists for desktop or web.
13. **Internationalisation (i18n)** — labels carry `i18n defaultValues` (`docs/experience/SCREENS-AND-FLOWS.md` §1.1), but no non-English locale is measured or claimed.
14. **Energy / battery impact** — idle CPU ~0% is recorded once; nothing measures Wh/hour on battery for active sessions.
15. **Disk footprint** — install and working-state disk usage over time (session stores, ledgers, artifacts, screenshots) is unmeasured.
16. **Eval dataset statistical power** — the gate applies an exact McNemar test (`README.md` §Eval harness), but no suite has been sized for power; no dataset has enough recorded runs to compute one.
17. **Adversarial / prompt-injection benchmarks** — the gateway ships an injection scanner with log/block/sanitise actions (`docs/gateway/ARCHITECTURE.md`), but there is no measured benchmark of detection/block rates against a corpus.
18. **Computer-use success rate and read-back accuracy** — nothing beyond a dry-run spike exists to measure (`docs/computer-use-spike.md`).
19. **Voice WER and round-trip latency** — one-shot transcription ships; no WER or latency numbers exist (`docs/voice-spike.md` explicitly claims no realtime latency).

---

## Verification note

Every repository path cited above was checked to exist in this worktree on 21 December 2026 (scoped reads, `Get-ChildItem` and `Test-Path` only — no builds, no tests, no recursive scans, per the laptop policy). External paths were checked on the same machine:

- `D:\Programs\Capy\workspace\mission-control\evidence\desktop-sandbox-2026-12-21\` (`nemotron-real\README.md`, `nemotron-real\llm.jsonl`, `native-receipt.json`, `03-approval-required.png`, `04-receipt-recorded.png`) — **external evidence**, not committed to this repository.
- `D:\Programs\Capy\workspace\mission-control\STACK-STATUS.md` (21 Dec 2026 entry) — external dated status.
- `D:\Programs\Capy\workspace\swarm\2026-12-08-unified-stack\evidence\benchmarks-release-2026-12-09.json` — external workspace benchmark evidence (cited as a path, not a repo file).

The ledger-append p50/p95 number in §4 is labelled **internal dated measurement — evidence external to the repository**: no committed artifact for it was found in this worktree or the cited external evidence directories during this lane, and it is not re-derived here.
