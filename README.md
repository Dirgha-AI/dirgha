<div align="center">
  <img src="assets/banner.png" alt="Dirgha: a local-first control plane for agents, with a rule before every tool call, an approval bound to the action, and a receipt that verifies offline" width="100%">

  <h1>Dirgha</h1>

  <p><strong>Every agent action gets a rule, an owner, and a receipt.</strong></p>
</div>

Dirgha is a local-first control plane for agents. It is security, control and payment infrastructure for enterprise agents and robots, and it runs on hardware you own.

What you install is an open-source coding agent for the terminal and the desktop, against the model provider you choose: any OpenAI-compatible endpoint, or fully offline with Ollama and llama.cpp. The same binary is the control layer for the work that agent does, and for coding agents you already run. Enforcement is a set of human-authored rules ([Dirgha Guard](https://github.com/Dirgha-AI/lokahi), the Dirgha Guard module) evaluated **before** a tool runs, not an instruction in a prompt that an injected document can talk a model out of. A shell command, a file write, a git push or an MCP call is allowed or refused by policy. An action that needs a person waits for an approval bound to its digest. Remote execution is scoped to a pinned Ed25519 host key rather than a mutable hostname, and every run writes a receipt you can verify offline.

For a solo developer none of that is in the way: the default profile leaves policy off and you get a fast local agent. For a team it is the same binary with a profile that fails closed.

**Contents** · [Why this exists](#why-this-exists) · [Install](#install) · [Quick start](#quick-start) · [Progressive governance](#progressive-governance) · [Core capabilities](#core-capabilities) · [Browser, voice, and computer](#browser-voice-and-computer) · [Dirgha Lab](#dirgha-lab) · [Evaluation](#evaluation) · [Modules](#modules) · [Community and contributing](#community-and-contributing) · [Documentation and scope](#documentation-and-scope)

## Why this exists

Teams adopting coding and automation agents run into the same three problems.

- **Vendor lock-in and cloud custody.** Most hosted coding tools tie you to one model provider, keep your transcripts on someone else's server, and stop working in an air-gapped or local-model environment.
- **Unchecked local privileges.** A coding CLI runs shell, file, git and MCP calls directly on a developer's laptop. Prompt-level guardrails are not a security boundary: a model, or a document the model reads, can bypass them.
- **No verifiable record.** When an agent executes a command on a workstation or a remote host, nothing proves which rule authorized it, which machine ran it, or who approved it.

Dirgha puts local execution, deterministic policy enforcement, pre-release scanning and verifiable traces into one Apache-2.0 codebase, so the same tool that is convenient alone is auditable in a regulated team.

## Install

Node.js 22 or newer. Rust stable is optional and only needed to compile the native kernel from source.

```bash
npm install -g @dirgha/code
dirgha demo     # zero-key offline proof — no account or API key needed
dirgha doctor   # exits 0 when the CLI + WASM gate are healthy (native host is optional)
```

The npm release trails the repository; to build the current source instead:

```bash
git clone https://github.com/Dirgha-AI/dirgha.git
cd dirgha && npm ci && npm run build
node bin/dirgha.mjs doctor
```

## Quick start

Run a task and have it verified by a command you name, so the agent cannot declare its own success:

```bash
dirgha verify "fix the parser edge case" --accept "npm test"
```

Or put a loopback gateway in front of an agent you already run, so its tool calls are subject to the same policy:

```bash
dirgha gateway        # then point an Anthropic- or OpenAI-wire coding agent at the local address it prints
```

## Progressive governance

Security is opt-in for solo builders and lockable for organizations.

| Profile | Lokahi policy gate | Arniko scan | Best for |
|---|---|---|---|
| `developer` *(default)* | Off | Off | Solo developers who want no overhead |
| `safe-dev` | Advisory (log only) | Off | Seeing which tool calls happen without blocking any |
| `team` | Enforced (fail-closed) | Pre-commit scan | Shared engineering repositories |
| `enterprise` | Enforced + signed manifests | Pre-commit and write guard | Regulated teams that need verifiable traces |
| `robotics` | Enforced + S2 human approval | On | MuJoCo simulation and physical-AI pipelines |

Switch profiles per session (`--profile team`, `--lokahi`, `--arniko`), or deploy a read-only organization lock at `/etc/dirgha/policy.json` (or `DIRGHA_ORG_POLICY`) so managed machines fail closed and cannot be argued out of it by a bypass flag.

## Core capabilities

- **Governed AI teammates (Avatars).** Create persistent Avatars with versioned instructions, scoped durable memory, teams with `@mention` delegation and approval-gated Captain tools, and routines bound to an Avatar and executed by the lease-fenced runner. Every Avatar can register a computer, and the CLI provisions a local working directory with `dirgha avatar computer`; see [`docs/architecture/AVATARS.md`](docs/architecture/AVATARS.md). Relay loops add clean-context legs, host-side scoring and approval-gated budget raises; see [`docs/architecture/AVATARS-RELAYS.md`](docs/architecture/AVATARS-RELAYS.md).
- **Optional Savvy computer use (opt-in, default off).** Install `dirgha-savvy` separately and enable with `dirgha savvy enable`; Dirgha lazy-loads `savvy mcp` (120s timeout) only when enabled, routes Savvy reads/execs through the Lokahi intent classes, and `dirgha savvy disable` turns it off. Nothing is auto-installed or started while disabled; the desktop Settings Savvy card is default off and reads/writes the same `savvy.enabled` preference in `~/.dirgha/config.json` through the local `savvy/status` and `savvy/set-enabled` RPC methods (falling back to a local preference only when the sidecar is unreachable).
- **Any model, cloud or offline.** Bring your own keys for the providers above, or run fully offline against Ollama and llama.cpp.
- **Memory writes are gated against poisoning.** A persisted instruction or memory note that carries an injected instruction is refused at the write boundary with `reason: "refused"`, a poisoned batch makes `writeAutoMemoryEntries` throw, and the red-team corpus exercises the pattern; see [`docs/REPLAY-EVALS-MEMORY.md`](docs/REPLAY-EVALS-MEMORY.md) and [`docs/CLI-MEMORY-SKILLS.md`](docs/CLI-MEMORY-SKILLS.md).
- **Loopback SSE gateway.** Put deterministic Lokahi enforcement in front of any Anthropic- or OpenAI-wire coding agent over `127.0.0.1`, with no proxy fees and no inbound ports. Request bodies are scanned for prompt injection (`log` by default, `block` or `sanitise` on demand), and model output is scanned on the response side too: the default `log` action forwards output unchanged and logs rule ids only, while `block` (non-streaming) returns a 502 refusal and destroys flagged streams without forwarding the remainder.
- **Host-scoped execution with offline-verifiable receipts.** A host is identified by its Ed25519 key fingerprint, never a hostname. `dirgha-hostd` runs one verb and every action seals a per-host ledger segment that verifies offline with `dirgha evidence verify`, with the daemon stopped. **The transport off the machine is not deployed yet**: the Noise XX channel (`crates/dirgha-channel`) and the relay (`crates/dirgha-relay`) exist, but the relay runs on loopback for the demo, so today the whole path is local. See [`docs/host-exec.md`](docs/host-exec.md) and [`docs/host-transport.md`](docs/host-transport.md).
- **A Rust MCP kernel, plus Exa search.** Connect any local stdio or remote Streamable HTTP MCP server, expose the native Rust kernel over MCP (`dirgha-native-host --mcp`) — the served [tool registry](docs/mcp-tools.md) is generated from the binary's own `tools/list` reply — or use the built-in keyless Exa MCP search.
- **Built-in Arniko security scanning.** Run `dirgha scan --builtin --sarif` offline, or orchestrate locally installed `gitleaks`, `semgrep` and `trivy` into an OASIS SARIF v2.1.0 report. A binary that is missing is reported as missing, never as a clean result.
- **Offline red-team self-audit.** `dirgha redteam catalog|self-audit|campaign|verify|archive` runs the attack-class coverage report, the nightly corpus scorer, and the v1 AppSec fixture campaign (find → prove → gate → attack → heal → re-attack → learn) on loopback, then verifies the chained campaign receipts offline. `dirgha redteam archive list|verify|record|rollback` exposes the append-only self-modification archive offline: metadata-only listing, signature/chain/approval verification with `--key` or `--trust-store`, and approval-bound append without minting approvals. Every action is deterministic for a given tree: no network, no live model, no browser. The current catalog reports 12/12 attack classes covered, 0 partial, 0 none, but only the AppSec fixture corpus is executed by the campaign — no attack-success-rate is claimed. See [`docs/REDTEAM.md`](docs/REDTEAM.md).
- **One offline receipt verifier.** `dirgha receipt verify` checks canonical `dirgha.receipt/v1` receipts, ledgers with checkpoints, JSONL audit records and signed bundles, and binds known kinds to their payload markers so a valid signature over the wrong payload shape fails closed with `kind_payload_mismatch`. See [`docs/receipts.md`](docs/receipts.md).
- **Governed third-party integrations.** `dirgha integrations` connects agents to Gmail, GitHub, Slack, Notion, Stripe and more through a self-hosted gateway ([`packages/integrations`](packages/integrations)): credentials encrypted at rest and injected server-side, writes gated by approval, spend gated by mandate caps, every call written to a hash-chained audit log. No third-party integration cloud holds your users' tokens.
- **Desktop client and sidecar.** The bundled Tauri desktop app (`desktop/`) is backed by the JSON-RPC sidecar (`app_server/`), with sandboxed artifact previews and progressive streaming.
- **MuJoCo robotics evaluation.** Run seeded simulation rollouts (`dirgha eval-robot`) with confidence intervals, CSP-escaped HTML replays, and 45-second fail-closed S2 human approvals.

## Browser, voice, and computer

- **Browser use (headless).** Agents have a built-in Chromium browser tool powered by Playwright (`goto`, `click`, `screenshot`, `content`, `close`). One browser and page stay alive across calls within a session, so multi-step web tasks keep their DOM state; screenshots land in `~/.dirgha/screenshots`. Playwright loads lazily: if its browsers are not installed, the tool returns a structured error instead of crashing. Use it for web research, page inspection and screenshot evidence. It is not a visible desktop browser, and it keeps a single page — parallel browsing needs separate sessions.
- **Voice (one-shot transcription).** `dirgha voice` records from the microphone (Linux `arecord`, macOS `sox`, or `ffmpeg` on any platform) and transcribes with Groq Whisper or OpenAI Whisper; `dirgha voice "prompt"` sends the transcript as an agent prompt. The desktop client exposes the same capability over the app-server RPC (`dictation/status`, `dictation/transcribe`). There is no realtime conversational voice session in this release.
- **Computer use: optional Savvy MCP (disabled by default).** `dirgha computer` reports readiness of the optional isolated workstation recipe (the `workstation/Dockerfile` with CAD/PCB/robotics tools under Xvfb/VNC); it does not control your desktop by itself. Desktop control is available only when you separately install `dirgha-savvy` and opt in with `dirgha savvy enable` (dry-run default; approvals for execution; `dirgha savvy disable` turns it off). No mouse, keyboard or screen-control agent tool ships enabled by default, and anything that needs a human decision goes through policy approvals and signed receipts instead of silent desktop control.

## Dirgha Lab

Dirgha Lab is the offline automation layer for laboratory protocols, in this repository under `packages/lab-*` with the public `@dirgha/lab-sdk`. Use it when the job is to compile a protocol, simulate it against a digital twin, verify the result, run a shadow (no-actuation) workcell, execute an approval-gated supervised assay in simulation, optimize a campaign under a budget, or review and bundle a protocol pack with signed evidence.

```bash
npm run build:lab-sdk   # build the Lab SDK (required once per checkout)
dirgha lab              # compile, simulate, run and verify wet-lab workflows (alias: wetlab)
```

Start with [`docs/lab/QUICKSTART.md`](docs/lab/QUICKSTART.md) and the runnable [`examples/lab-workcell/`](examples/lab-workcell/). Physical execution is opt-in, approval-gated and fail-closed (stop/estop priority); supervised SDK execution is offline-only in this release, and driver certification records are local and review-gated — no hardware is required for the test suites.

## Evaluation

`src/eval/` is the measurement layer for agent changes: strict JSON suite manifests ([`datasets/eval/`](datasets/eval)), a sequential runner with token, cost and wall-clock budgets, per-task trajectory records persisted as redacted JSON Lines and validated on read, and a reproducibility fingerprint over git state, runtime, model and suite hash. Reports diff task by task, and a baseline-vs-candidate gate applies an exact McNemar test with `smoke`, `release` and `rsi` presets. It also provides throwaway sandbox directories, artifact and acceptance-command verifiers with isolation limits, secret redaction for eval output (enforced at the trajectory persistence boundary), and Wilson-interval summary statistics.

**Status: foundation.** The modules and their offline tests are in this tree, and `dirgha eval` exposes `run`, `gate`, `report` and `replay` over them. Seven committed offline suites (72 tasks total) run behind `node scripts/run-eval-ci.mjs`, which fails on a regression, a missing case or an unexpected pass. SWE-Bench Lite and Terminal-Bench expose offline dataset loaders and runners behind an injected executor, so no benchmark numbers are claimed. See [`docs/eval-harness.md`](docs/eval-harness.md) for the module map, suite and trajectory formats, budget model, gate policy, fingerprinting, sandboxing and redaction, and how to add a dataset.

## Modules

Dirgha is one product built from modules. Some ship inside this binary and some install from their own repository; all of them are designed to answer to the same gate and write the same receipt format, and [`docs/architecture/SECURITY-ARCHITECTURE.md`](docs/architecture/SECURITY-ARCHITECTURE.md) records what is implemented today. `dirgha modules` lists what is present on a machine, with versions and licences. The canonical map (Dirgha names, repository aliases, status, recorded versions, licences and install hints) is [`docs/MODULES.md`](docs/MODULES.md), backed by `modules.manifest.json`; the release train is in [`docs/RELEASES.md`](docs/RELEASES.md).

| Module | Job | Ships |
|---|---|---|
| **Dirgha** (this repository) | Coding agent, loopback gateway, digest-bound approvals, signed receipts, desktop client, self-hosted control plane | Built in |
| **Dirgha Receipts** (`dirgha evidence verify`) | Signed action receipts that verify offline, without the daemon that wrote them | Built in |
| **Dirgha Avatars** (`dirgha avatar`) | Named agent identities with their own permissions and records | Built in |
| **Dirgha Lab** (`@dirgha/lab-sdk`, `dirgha lab`) | Offline lab protocol compile, simulate and verify, protocol packs, driver certification | Built in |
| **Dirgha Guard** ([`lokahi`](https://github.com/Dirgha-AI/lokahi)) | Deterministic allow, clamp or refuse for MCP tools and robot actions | Bundled |
| **Dirgha Scan** ([`arniko`](https://github.com/Dirgha-AI/arniko)) | Pre-release scanning of code, IaC, containers and supply chain | Separate |
| **Dirgha Pay** ([`abundance`](https://github.com/Dirgha-AI/abundance)) | Spend caps, dual-signed approvals, escrow settlement | Separate, preview |

Module sources:

- **[`Dirgha-AI/dirgha`](https://github.com/Dirgha-AI/dirgha)** ([releases](https://github.com/Dirgha-AI/dirgha/releases), Apache-2.0). Runtime, loopback gateway, host execution, and this desktop client. Subpackages: [`packages/control-plane`](packages/control-plane) (self-hosted control plane) and [`packages/integrations`](packages/integrations) (governed third-party app gateway: vaulted credentials, policy-gated execution, signed audit). The deterministic gate ships inside `@dirgha/code` at [`src/sdk`](src/sdk) (`DirghaGate`, `DirghaStreamGuard`, Vercel AI and MCP adapters); it is not a separately published npm package.
- **[`Dirgha-AI/lokahi`](https://github.com/Dirgha-AI/lokahi)** ([releases](https://github.com/Dirgha-AI/lokahi/releases), Apache-2.0). Source of Dirgha Guard: the deterministic, fail-closed policy engine for MCP and VLA robots.
- **[`Dirgha-AI/arniko`](https://github.com/Dirgha-AI/arniko)** ([releases](https://github.com/Dirgha-AI/arniko/releases), Apache-2.0 OR MPL-2.0). Source of Dirgha Scan: pre-release code, IaC, container and supply-chain scanning that states what it proved.
- **[`Dirgha-AI/abundance`](https://github.com/Dirgha-AI/abundance)** ([releases](https://github.com/Dirgha-AI/abundance/releases), Apache-2.0). Source of Dirgha Pay: non-custodial spend authority and payment rail for agents.

## Community and contributing

[![GitHub stars](https://img.shields.io/github/stars/Dirgha-AI/dirgha?style=social)](https://github.com/Dirgha-AI/dirgha)

If Dirgha is useful, star the [repo](https://github.com/Dirgha-AI/dirgha) and
[watch releases](https://github.com/Dirgha-AI/dirgha/releases) so other
developers find it. New contributors can start with the
[good first issues](https://github.com/Dirgha-AI/dirgha/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
query, [`CONTRIBUTING.md`](CONTRIBUTING.md), [`GOVERNANCE.md`](GOVERNANCE.md),
[`SUPPORT.md`](SUPPORT.md) and the
[contributor loop](docs/community/CONTRIBUTOR-LOOP.md).

No CLA; sign off commits; contributors are credited in release notes.

[CLI telemetry](docs/privacy/CLI-TELEMETRY.md) is opt-in and off by default.

## Documentation and scope

**For agents and contributors:** start with this README, then use the smallest entry point that matches the task — `dirgha --help` and `dirgha <verb> --help` for the CLI surface, [`docs/mcp-tools.md`](docs/mcp-tools.md) (generated from the native binary's own tool list) for MCP tools, `desktop/src/generated/app-server.ts` for the typed desktop protocol, and [`https://dirgha.ai/llms.txt`](https://dirgha.ai/llms.txt) for the website's agent-readable index. The end-to-end agent and enterprise integrator quickstart is at [`docs/AGENT-INTEGRATION.md`](docs/AGENT-INTEGRATION.md). Prefer documented commands and types over guessing flags.

In-depth guides live under [`docs/`](docs/): [getting started](docs/getting-started.md) · [architecture](docs/ARCHITECTURE.md) · [safety](docs/safety.md) · [Guard policy surface](docs/GUARD.md) · [receipts](docs/receipts.md) · [approvals](docs/APPROVALS.md) · [red-team self-audit](docs/REDTEAM.md) · [local models](docs/local-models.md) · [host execution](docs/host-exec.md) · [host transport](docs/host-transport.md) · [MCP tools](docs/mcp-tools.md) · [agent features](docs/agent-features.md) · [robotics](docs/robotics.md) · [lab quickstart](docs/lab/QUICKSTART.md) · [extensions](docs/extensions.md) · [enterprise stack](docs/ENTERPRISE_STACK.md) · [compatibility](docs/compatibility/README.md) · [changelog](CHANGELOG.md).

**Known limits:**

- The full TypeScript and Rust test suite is verified on Linux in CI; the current result is in the CI run history for [the CI workflow](.github/workflows/ci.yml), not a count kept in this file.
- **Browser and voice limits.** The browser tool is headless and single-page per process and needs Playwright browsers installed; voice is one-shot transcription, not a realtime conversation. There is no native computer-use (desktop control) tool in this release — see [Browser, voice, and computer](#browser-voice-and-computer).
- **CLI startup is gated, not promised.** `bench/cli-startup-check.mjs` compares `dirgha --version` and `dirgha --help` against the committed baseline in `bench/cli-startup-baseline.json` and fails on a regression past `max(floor, multiplier × baseline)`. It is wall-clock only and measured on a shared 2-vCPU host, so it compares the loudest sample (p95) against a generous threshold; `DIRGHA_CLI_STARTUP_THRESHOLD_MULTIPLIER` may loosen it but never below baseline. Re-measure before quoting a number — see [`bench/README.md`](bench/README.md).
- **Remote execution is a loopback slice.** `hostd` binds `127.0.0.1`. There is no relay deployment, no reconnect or queueing, no key rotation or revocation, and one action runs at a time; a dropped connection exits the daemon and the operator restarts it.
- Dirgha and Lokahi are application-layer controls. They do not replace OS or container isolation. An independent penetration test is scheduled work, not yet obtained.
- **Compliance:** SOC 2 Type I and II, ISO 27001 and an independent penetration test are roadmap items, not yet obtained. The same status is published in the [DPA](https://dirgha.ai/dpa).
- Relay client authentication (`SAL-222`), K1/K2 key rotation, session recording, distributed cluster execution (`step_forward`) and physical robot hardware controllers remain tracked for upcoming milestones.
- Private deployment templates (Docker Compose, Kubernetes, Helm, Terraform) are maintained outside this public repository.

---

Licensed under the [Apache License 2.0](LICENSE).

- **Website and docs:** [dirgha.ai](https://dirgha.ai) · [dirgha.ai/docs](https://dirgha.ai/docs)
- **Contributing:** [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **Contact and security reports:** [`hello@dirgha.ai`](mailto:hello@dirgha.ai) — for a vulnerability disclosure, put `SECURITY` in the subject line and see [`SECURITY.md`](SECURITY.md). Please do not open a public issue for a security report. Enterprise security review: [`docs/security/OVERVIEW.md`](docs/security/OVERVIEW.md).
