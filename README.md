<div align="center">
  <img src="assets/banner.png" alt="Dirgha: a coding agent that runs on your machine, with a rule before every tool call, an approval bound to the action, and a receipt that verifies offline" width="100%">

  <h1>Dirgha</h1>

  <p><strong>Every agent action gets a rule, an owner, and a receipt.</strong></p>
</div>

A complete coding agent for the terminal and desktop, against any model provider you hold a key for or a local model with no network. It decides before each tool call whether that call may run. Dirgha is security, control and payment infrastructure for enterprise agents and robots.

Five mechanisms run in order: a deterministic policy gate checks a human-authored rule ([Dirgha Guard](https://github.com/Dirgha-AI/lokahi), the `lokahi` module) **before** a tool runs, an approval binds the digest of the exact action, execution is sandboxed, every action becomes a signed receipt that verifies offline, and spend runs against a cap set in a contract rather than in a prompt. The same binary governs coding agents you already run.

```bash
npm install -g @dirgha/code
dirgha demo     # offline proof: seven checks pass and a tampered receipt is refused, no API key
```

30,000+ organic npm downloads between 1 April and 21 December 2026, $0 ad spend. Apache-2.0, telemetry off by default, no mandatory cloud proxy.

**Contents** · [Why this exists](#why-this-exists) · [Install](#install) · [Quick start](#quick-start) · [Progressive governance](#progressive-governance) · [What it governs](#what-it-governs) · [Modules](#modules) · [Status and roadmap](#status-and-roadmap) · [Community](#community)

## Why this exists

Teams adopting coding and automation agents run into the same problems.

- **Prompt guardrails are advice.** A shell command, a file write, a git push or an MCP call is governed by an instruction inside the prompt window, and a document the model reads can talk it out of that instruction.
- **Nobody can say who approved what.** When an agent executes on a workstation or a remote host, the trace is a log line in a service you have to trust, and it usually does not record which rule allowed the action or which person approved it.
- **Cloud custody comes with the tool.** Hosted coding agents keep your transcripts, choose your model provider, and stop working in an air-gapped environment or against a local model.

Dirgha makes the boundary a piece of code outside the model, keeps it on hardware you own, and writes a record that verifies without us.

## Install

### Windows: one file

Download `dirgha-<version>-win32-x64.exe` from the [latest release](https://github.com/Dirgha-AI/dirgha/releases/latest), save it as `dirgha.exe` in a folder on your `PATH`, and run `dirgha doctor`. The executable carries its own Node.js runtime and the built CLI, so nothing else needs to be installed.

```powershell
$version = "2.2.8"   # the release you are installing
$dir = "$env:LOCALAPPDATA\Programs\dirgha"
New-Item -ItemType Directory -Force $dir | Out-Null
Invoke-WebRequest "https://github.com/Dirgha-AI/dirgha/releases/download/v$version/dirgha-$version-win32-x64.exe" -OutFile "$dir\dirgha.exe"
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$dir*") { [Environment]::SetEnvironmentVariable("Path", "$userPath;$dir", "User") }
```

Open a new terminal and run `dirgha doctor`. macOS (`dirgha-<version>-darwin-arm64`) and Linux (`dirgha-<version>-linux-x64`) builds are attached to the same release; `chmod +x` the file and put it on your `PATH`. The desktop app uses `dirgha.exe` on `PATH` when it is present. Details, including what the executable embeds and how to build it, are in [docs/standalone-cli.md](docs/standalone-cli.md).

### npm

Node.js 22 or newer.

```bash
npm install -g @dirgha/code
dirgha doctor   # exits 0 when the CLI and the policy gate are healthy
```

The first run needs no account and no API key. `dirgha demo` runs seven checks offline in about a second, including an attempt to tamper with a receipt, which is refused.

To set up a model: `DEEPSEEK_API_KEY` (or any other provider key), or point it at a local model with Ollama or llama.cpp. `dirgha` reads the provider from the environment and from `~/.dirgha/config.json`.

From source:

```bash
git clone https://github.com/Dirgha-AI/dirgha.git
cd dirgha && npm ci && npm run build
node scripts/build-standalone.mjs   # optional: build the single-file executable
```

### Build native

The optional Rust kernel (`dirgha-native-host`: the MCP stdio server, cockpit, `--self-test` and the native kernel verbs) does not come from the npm install. With Rust stable installed, build it from the checkout:

```bash
npm run build:native
```

When the binary is on `PATH` or built in the checkout, the launcher routes kernel verbs to it; without it, the CLI falls back to the portable WebAssembly gate and `dirgha --self-test` reports `PORTABLE_WASM_FALLBACK`.

The desktop client builds from `desktop/` with Tauri. Preview installers for Windows, macOS and Linux are on the releases page and are unsigned.

## Quick start

```bash
cd your-project
dirgha "fix the failing parser test"            # one task, then a receipt
dirgha verify "fix the parser edge case" --accept "npm test"
dirgha gateway                                  # point an existing coding agent at the local address it prints
```

`dirgha verify` runs the task, then requires the acceptance command to pass before the run is recorded as a success. A run that fails its own acceptance check is recorded as a failure.

Approvals are separate from the task. When a rule marks an action as risky, the run pauses, the approval request names the exact action and its digest, and the request expires after 45 seconds. Silence is a refusal.

## Progressive governance

The default profile leaves policy off, so a solo developer gets a fast local agent with a receipt, and nothing to configure.

A profile raises the boundary without changing the binary:

| Profile | Gate | Scanning | For |
|---|---|---|---|
| `developer` (default) | off | off | a solo developer who wants no overhead |
| `safe-dev` | advisory, logged only | off | seeing which calls would be refused without blocking any |
| `team` | enforced, fail-closed | pre-commit | shared repositories |
| `enterprise` | enforced with signed manifests | pre-commit and write guard | teams that need verifiable traces |
| `robotics` | enforced, S2 human approval | on | simulation and physical-AI pipelines |

Switch per session with `--profile team`, `--lokahi` or `--arniko`. A managed machine can be locked with a read-only organisation policy at `/etc/dirgha/policy.json` or `DIRGHA_ORG_POLICY`, so a bypass flag does not undo the policy. The rules are a file you can read and diff, and the refusal names the rule that produced it.

## What it governs

- **Shell, file and git actions.** A destructive command, a write outside the workspace or a force-push is checked against the rules before it runs.
- **MCP tool calls.** Every MCP server call passes the gate, including servers added after install.
- **Credential and network access.** A rule can refuse a read of key material or an egress to a host that is not on the list.
- **Remote execution.** A remote host is addressed by a pinned Ed25519 key, so a renamed or replaced host fails closed.
- **Spend.** A spend intent passes Dirgha Guard and produces a `pay.spend.decision` receipt before any rail is called.

Each decision lands in a receipt: `dirgha.receipt/v1`, Ed25519 over a canonical payload digest, chained to its predecessor, with Merkle checkpoints. `dirgha receipt verify --in <receipt.json> --key <public.pem>` checks a receipt, its chain, or a `dirgha.lokahi-trace.v1` trace (the file `dirgha demo --out <dir>` writes) with no network.

## Modules

Dirgha is one product built from modules. Some ship inside this binary and some install from their own repository; all of them are governed by the same gate and write the same receipt format. `dirgha modules` lists what is present on a machine, with versions and licences. The canonical map is [`docs/MODULES.md`](docs/MODULES.md), backed by `modules.manifest.json`; the release train is in [`docs/RELEASES.md`](docs/RELEASES.md).

<!-- modules:start -->
| Module | Job | Ships |
|---|---|---|
| **Dirgha** (this repository) | The computer: CLI, desktop, web console, mobile, runner, sandbox, skills, MCP and gateway | Built in |
| **Dirgha Avatars** | Governed teammates, teams, relays, budgets, memory and computers | Built in |
| **Dirgha Guard** ([`lokahi`](https://github.com/Dirgha-AI/lokahi)) | Deterministic policy engine, MCP pre-flight gate, consent quorum and decision ledger | Bundled |
| **Dirgha Witness** ([`hetu`](https://github.com/Dirgha-AI/hetu)) | Checkpoints, witness quorum, deterministic adjudication and settlement anchors | Separate |
| **Dirgha Receipts** | Canonical dirgha.receipt/v1 format, hash chain, Merkle checkpoints and offline verifier | Built in |
| **Dirgha Jobs** | Canonical dirgha.job.v1 work protocol, GPU adapter, public/private projections, job receipts and the jobs/wallet/market/receipts CLI | Built in |
| **Dirgha Pay** ([`abundance`](https://github.com/Dirgha-AI/abundance)) | Spend authority: budgeted wallets, caps, dual-signature escrow and payment rails | Separate |
| **Dirgha Mail** ([`machine-mail`](https://github.com/Dirgha-AI/machine-mail)) | Sovereign mail for agents, robots, phones and machines (postboxd/MIMP, SMTP/IMAP/JMAP/MCP, Nostr) | Separate |
| **Dirgha Scan** ([`arniko`](https://github.com/Dirgha-AI/arniko)) | Security scanning, reachability, SARIF and SBOM/VEX | Separate |
| **Dirgha Computer Use** ([`savvy`](https://github.com/Dirgha-AI/savvy)) | Voice-first computer-use layer, MCP server, identity gate and receipts | Separate |
| **Dirgha Health** ([`sancho`](https://github.com/Dirgha-AI/sancho)) | Offline-first clinical intake: safety screen, signed records and FHIR export (vertical showcase) | Separate |
| **Dirgha Science** ([`science`](https://github.com/Dirgha-AI/science)) | Verifiable research and optimization run recording (vertical showcase) | Separate |
| **Dirgha Lab** | Lab protocol toolchain: compile, simulate, verify, optimize, bench, packs, fleet, console and SDK | Built in |
<!-- modules:end -->

The gate also ships inside `@dirgha/code` at [`src/sdk`](src/sdk) as `DirghaGate`, `DirghaStreamGuard` and adapters for Vercel AI and MCP, so an agent you already run can call it without installing anything else.
The control-plane SDK client `@dirgha/sdk` ([`packages/sdk`](packages/sdk)) is a private, source-only package (0.1.0, not published to npm).

Module sources:

- **[`Dirgha-AI/lokahi`](https://github.com/Dirgha-AI/lokahi)** ([releases](https://github.com/Dirgha-AI/lokahi/releases), Apache-2.0). Source of Dirgha Guard.
- **[`Dirgha-AI/arniko`](https://github.com/Dirgha-AI/arniko)** ([releases](https://github.com/Dirgha-AI/arniko/releases), Apache-2.0 OR MPL-2.0). Source of Dirgha Scan.
- **[`Dirgha-AI/abundance`](https://github.com/Dirgha-AI/abundance)** ([releases](https://github.com/Dirgha-AI/abundance/releases), Apache-2.0). Source of Dirgha Pay.
- **[`Dirgha-AI/Hetu`](https://github.com/Dirgha-AI/Hetu)**, **[`Dirgha-AI/machine-mail`](https://github.com/Dirgha-AI/machine-mail)**, **[`Dirgha-AI/savvy`](https://github.com/Dirgha-AI/savvy)**, **[`Dirgha-AI/science`](https://github.com/Dirgha-AI/science)**, **[`Dirgha-AI/sancho`](https://github.com/Dirgha-AI/sancho)**. Sources of Dirgha Witness, Mail, Computer Use, Science and Health.

## App and clients

- **Terminal.** A full TUI, plus `dirgha` for one task at a time. Durable [automations](docs/AUTOMATIONS.md) run commands or headless-agent prompts on a cron schedule or a named event, with a foreground scheduler suitable for a service manager.
- **Linear issue environments.** [`dirgha linear-code`](docs/linear-code.md) selects a local repository by issue prefix, prepares an isolated worktree, and runs an agent investigation, implementation, or explicit test command. Sessions resume the same checkout; this is a local runner, not a hosted environment sandbox.
- **Desktop.** Tauri app for Windows, macOS and Linux, with the same RPC contract as the terminal. Preview installers are unsigned.
- **Web console and mobile.** Part of the self-hosted control plane in `packages/control-plane`.
- **Gateway.** A loopback address that an Anthropic-wire or OpenAI-wire coding agent can point at, so its calls pass the same gate.
- **Browser, voice and computer control.** Optional and off by default. Computer use is one step: `dirgha computer setup` installs Dirgha Computer Use, records the model profile, enables it and runs the smoke test; the desktop Computer Use panel offers the same setup.

## Status and roadmap

**Current scope and scheduled milestones:**

- **RPC coverage.** 107 app-server methods are implemented locally, with 0 delegated to the upstream dispatcher; all 95 methods the desktop calls are covered (0 gaps). The counted list is in [`docs/PROTOCOL.md`](docs/PROTOCOL.md).
- **Desktop memory.** Hosted-gate idle measurement is 193.9–207.3 MB on the dock device (WebKitGTK 2.54.5, stub sidecar excluded; 235.1 MB before the 25 Dec GL-probe change); the full tree with the Python sidecar is 286.6 MB, and the 21 Dec full-session baseline was ~471 MB idle (520 to 576 MB active). Reducing full-session idle memory toward 250 MB is scheduled.
- **Installers are preview builds.** Windows, macOS and Linux preview builds are unsigned; signed installers are scheduled.
- **Single host today.** The control plane uses SQLite on one machine; multi-node high availability is planned (design note: [`docs/design/store-ha-design.md`](docs/design/store-ha-design.md), not implemented).
- **Approval quorum.** The control-plane approval queue supports an optional m-of-n quorum (`--quorum=2-of-3`, distinct signed S2 votes); the native S2 path and the default flow remain single-approver.
- **The gate is application-layer.** Pair it with operating-system isolation; a root operator on the same machine is outside its boundary.
- **Certification is scheduled.** SOC 2, ISO 27001 and an independent penetration test are scheduled post-pilot milestones.
- **Eval gate.** `node scripts/run-eval-ci.mjs` runs the evaluation regression gate and fails on regressions or unexpected passes.

Today the full path runs locally; the Noise XX channel and relay run on loopback, with remote deployment planned.

## Community

- **Docs:** [dirgha.ai/docs](https://dirgha.ai/docs) · [`docs/`](docs/)
- **Issues and discussions:** [github.com/Dirgha-AI/dirgha/issues](https://github.com/Dirgha-AI/dirgha/issues) · [Discussions](https://github.com/orgs/Dirgha-AI/discussions)
- **Contributing:** [`CONTRIBUTING.md`](CONTRIBUTING.md). Every PR title becomes a release note, so name what a user can now do.
- **Security:** email [hello@dirgha.ai](mailto:hello@dirgha.ai) with `SECURITY` in the subject. [`SECURITY.md`](SECURITY.md) lists the accepted risks.
- **Skills:** [`dirgha-skills`](https://github.com/Dirgha-AI/dirgha-skills) installs agent skills as plain files.
- **Sponsor:** [github.com/sponsors/Dirgha-AI](https://github.com/sponsors/Dirgha-AI)

Apache-2.0.
