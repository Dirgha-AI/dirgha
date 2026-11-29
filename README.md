<div align="center">
  <img src="assets/banner.png" alt="Dirgha — Security, payment, and control harness for autonomous agents and robots" width="100%">

  <h1>Dirgha</h1>

  <p><strong>Security, payment, and control harness for autonomous agents and robots.</strong></p>
</div>

Dirgha is the runtime and control layer of that harness, for coding agents, remote hosts, and robotics simulators. It lets developers and engineering teams run autonomous AI agents on their own machines with any model provider (OpenRouter, Anthropic, OpenAI, Gemini, DeepSeek, or offline Ollama and llama.cpp) — or drop a local loopback gateway in front of Claude Code, Codex, OpenCode, and Gemini CLI.

For solo developers, Dirgha works out of the box as a fast terminal and desktop coding agent with zero friction. When teams need hard security boundaries, the exact same binary enforces human-authored Lokahi rules before tools execute, runs offline Arniko secret and code checks, scopes remote execution to pinned Ed25519 host keys, and writes offline-verifiable traces.

---

## Why Dirgha Exists

Teams adopting AI coding and automation agents run into three recurring problems:

- **Vendor lock-in and cloud custody.** Most hosted coding tools tie you to one model provider, retain transcripts on external servers, and stop working in air-gapped or local-model environments.
- **Unchecked local privileges.** Coding CLIs run shell, file, git, and MCP calls directly on developer laptops with prompt-level guardrails that a model or injected document can bypass.
- **No verifiable record.** When an agent executes a command on a workstation or remote host, teams have no cryptographic trace proving which rule authorized the action, which machine ran it, and who approved it.

Dirgha puts local execution, deterministic policy enforcement, pre-release scanning, and verifiable traces into one Apache-2.0 codebase.

---

## Quick Start

Requires **Node.js 22 or newer**. Rust stable is optional and only needed to compile the native kernel from source.

```bash
git clone https://github.com/Dirgha-AI/dirgha.git
cd dirgha && npm ci && npm run build
node bin/dirgha.mjs doctor
```

Run a one-shot verified task with your own API key (or local Ollama / free OpenRouter model):

```bash
node bin/dirgha.mjs verify "fix parser edge case" --accept "npm test"
```

---

## Progressive Governance

Security in Dirgha is strictly opt-in for solo builders and lockable for organizations.

| Profile | Lokahi Policy Gate | Arniko Scan | Best for |
|---|---|---|---|
| `developer` *(default)* | Off | Off | Solo developers who want zero overhead |
| `safe-dev` | Advisory (log only) | Off | Visibility into tool calls without blocking |
| `team` | Enforced (fail-closed) | Pre-commit scan | Shared engineering repositories |
| `enterprise` | Enforced + signed manifests | Pre-commit & write guard | Regulated teams needing verifiable traces |
| `robotics` | Enforced + S2 human approval | On | MuJoCo simulation and physical-AI pipelines |

Switch profiles per session (`--profile team`, `--lokahi`, `--arniko`), or deploy a read-only organization policy lock at `/etc/dirgha/policy.json` (or `DIRGHA_ORG_POLICY`) so managed machines fail closed and reject bypass flags.

---

## Core Capabilities

- **Any model, cloud or offline:** Bring your own keys (Anthropic, OpenAI, Gemini, OpenRouter, DeepSeek, Groq, Mistral, NVIDIA NIM, or any OpenAI-compatible endpoint) or run fully offline with Ollama and llama.cpp.
- **Loopback SSE Gateway:** Place deterministic Lokahi policy enforcement in front of Claude Code, Codex, OpenCode, or Gemini CLI over `127.0.0.1` with zero proxy fees and no inbound ports.
- **Host-scoped remote execution (`hostd` + Noise XX):** Every host is identified by its Ed25519 key fingerprint, never a mutable hostname. `hostd` dials out over a Noise XX channel (`crates/dirgha-channel`) through a keyless opaque relay (`crates/dirgha-relay`) with no inbound listening sockets, redeems single-use `host:<id>` grants, and seals per-host ledger segments verifiable offline (`dirgha evidence verify`). See [`docs/host-exec.md`](docs/host-exec.md) and [`docs/host-transport.md`](docs/host-transport.md).
- **24-tool Rust MCP kernel & Exa search:** Connect any local stdio or remote Streamable HTTP MCP server, expose Dirgha's native Rust kernel over MCP (`dirgha-native-host --mcp`), or use built-in keyless Exa MCP search.
- **Built-in Arniko security scanning:** Run `dirgha scan --builtin --sarif` offline or orchestrate locally installed `gitleaks`, `semgrep`, and `trivy` to emit OASIS SARIF v2.1.0 reports. Missing binaries are reported honestly — never faked.
- **Desktop client & sidecar:** Run the bundled Tauri desktop app (`desktop/`) backed by the JSON-RPC sidecar (`app_server/`) with sandboxed artifact previews and progressive streaming.
- **MuJoCo robotics evaluation:** Run seeded simulation rollouts (`dirgha eval-robot`) with confidence intervals, CSP-escaped HTML replays, and 45-second fail-closed S2 human approvals.

---

## The Dirgha Suite

Dirgha is part of the [Dirgha AI](https://github.com/Dirgha-AI) open-source stack:

- **[`Dirgha-AI/dirgha`](https://github.com/Dirgha-AI/dirgha)** (`v2.0.3`, Apache-2.0) — Runtime, loopback gateway, host execution, and desktop client.
- **[`Dirgha-AI/arniko`](https://github.com/Dirgha-AI/arniko)** (`v0.2.1`, Apache-2.0 OR MPL-2.0) — Pre-release code, IaC, container, and supply-chain verification.
- **[`Dirgha-AI/lokahi`](https://github.com/Dirgha-AI/lokahi)** (`v1.3.1`, Apache-2.0) — Deterministic fail-closed policy firewall for MCP and VLA robots.
- **[`Dirgha-AI/abundance`](https://github.com/Dirgha-AI/abundance)** (`v0.1.1` preview, Apache-2.0) — Non-custodial spend authority and payment rail for agents.

---

## Documentation & Scope

All in-depth guides live under [`docs/`](docs/):
- [`docs/getting-started.md`](docs/getting-started.md) · [`docs/safety.md`](docs/safety.md) · [`docs/host-exec.md`](docs/host-exec.md) · [`docs/host-transport.md`](docs/host-transport.md) · [`docs/mcp-tools.md`](docs/mcp-tools.md) · [`docs/ENTERPRISE_STACK.md`](docs/ENTERPRISE_STACK.md) · [`CHANGELOG.md`](CHANGELOG.md)

**Scope and known limits:**
- Full TypeScript + Rust (`151` workspace tests across 13 crates) CI is verified on Linux.
- Dirgha and Lokahi are application-layer controls and do not replace OS or container isolation. An Independent Penetration Test is roadmap work, not yet obtained.
- **Compliance & Audit Roadmap:** SOC 2 Type I & II (scheduled post-pilot), ISO 27001, Independent Penetration Test, and External Smart-Contract Audit are roadmap items, not yet obtained. The same status is published in the [DPA](https://dirgha.ai/dpa).
- Relay client authentication (`SAL-222`), K1/K2 key rotation, session recording, distributed cluster execution (`step_forward`), and physical robot hardware controllers remain tracked for upcoming milestones.
- Private deployment templates (Docker Compose, Kubernetes, Helm, Terraform) are maintained outside this public repository.

---

## License & Contact

Licensed under the [Apache License 2.0](LICENSE).

- **Website & Docs:** [dirgha.ai](https://dirgha.ai) · [dirgha.ai/docs](https://dirgha.ai/docs)
- **Contact & security reports:** [`hello@dirgha.ai`](mailto:hello@dirgha.ai) *(include `SECURITY` in the subject line for vulnerability disclosures; see [`SECURITY.md`](SECURITY.md))*
