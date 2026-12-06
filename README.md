<div align="center">
  <img src="assets/banner.svg" alt="Dirgha banner: local-first coding agent runtime under human-authored policy" width="100%">
</div>

# Dirgha

Local-first coding agent runtime with deterministic policy, host-scoped execution, and offline-verifiable traces.

## What is Dirgha?

Dirgha runs a coding agent on your machine against the model provider you choose, including fully offline local models. Human-authored policy is evaluated before a tool runs, remote hosts are identified by pinned keys rather than hostnames, and every run writes a trace you can verify offline, so the same binary serves a solo developer and a regulated team.

## Who is it for?

- Solo developers who want a fast local coding agent without hosted custody of their transcripts.
- Teams that need tool calls and file writes governed by readable policy before they execute.
- Regulated organizations that need a verifiable record of which rule authorized an action.
- Robotics and physical-AI teams evaluating policies in seeded simulation before hardware.

## How it works

1. You choose a model provider, cloud or local, and Dirgha runs the agent loop on your machine.
2. Before a governed tool runs, human-authored Lokahi policy evaluates shell commands, file writes, git operations, and MCP calls.
3. Remote hosts are addressed by a pinned Ed25519 host key fingerprint, never by a mutable hostname.
4. Every governed action is sealed into a trace or ledger segment that verifies offline, with the daemon stopped.

Security is progressive. The default developer profile leaves policy off so solo work has no overhead, while team and enterprise profiles enforce the gate fail-closed and can be locked organization-wide so a managed machine cannot be argued out of its policy.

| Profile | Lokahi policy gate | Arniko scan | Best for |
|---|---|---|---|
| `developer` (default) | Off | Off | Solo developers who want no overhead |
| `safe-dev` | Advisory (log only) | Off | Seeing which tool calls happen without blocking any |
| `team` | Enforced (fail-closed) | Pre-commit scan | Shared engineering repositories |
| `enterprise` | Enforced, signed manifests | Pre-commit and write guard | Regulated teams that need verifiable traces |
| `robotics` | Enforced, S2 human approval | On | MuJoCo simulation and physical-AI pipelines |

Core capabilities include a loopback gateway that puts Lokahi enforcement in front of other coding agents over loopback only, built-in Arniko scanning to SARIF, MCP servers over stdio and Streamable HTTP, a desktop client with a JSON-RPC sidecar, and seeded MuJoCo robotics evaluation with time-limited human approvals.

## Install / quick start

Node.js 22 or newer. Rust stable is optional and only needed to compile the native kernel from source.

```bash
npm install -g @dirgha/code
dirgha doctor
```

To build the current source instead:

```bash
git clone https://github.com/Dirgha-AI/dirgha.git
cd dirgha && npm ci && npm run build
node bin/dirgha.mjs doctor
```

Run a task verified by a command you name, so the agent cannot declare its own success:

```bash
dirgha verify "fix the parser edge case" --accept "npm test"
```

Or put a loopback gateway in front of an agent you already run:

```bash
dirgha gateway        # then point your agent at the local address it prints
```

## Trust and limits

- The default developer profile leaves policy enforcement off. Enforcement is opt-in until you select a profile that enables it.
- Dirgha and Lokahi are application-layer controls. They do not replace operating-system or container isolation.
- Remote execution is currently a loopback slice: there is no deployed relay, no reconnect or queueing, and no key rotation or revocation yet, and one action runs at a time.
- Secret masking replaces registered secrets and a limited set of token prefixes. It is not a comprehensive data-loss prevention system.
- An independent penetration test and SOC 2 and ISO 27001 certification are scheduled work, not yet obtained. The same status is published in the [DPA](https://dirgha.ai/dpa).

## How it fits the Dirgha suite

Dirgha is the deployable runtime segment of the Dirgha spine: open agent execution that is verifiable, with policy and scanning built in rather than bolted on.

- [Arniko](https://github.com/Dirgha-AI/arniko) is the verifiable security segment: scanning that states what it proved, also available through Dirgha's built-in scan.
- [Lokahi](https://github.com/Dirgha-AI/lokahi) is the verifiable policy segment: the deterministic gate Dirgha evaluates before governed tool calls run.
- [Abundance](https://github.com/Dirgha-AI/abundance) is the payable segment: budgeted wallets and spending caps for agents that need to pay for work.
- [Dirgha Skills](https://github.com/Dirgha-AI/dirgha-skills) distributes the open agent skills a Dirgha session can load for specialized tasks.

## Frequently asked questions

### Which model providers can Dirgha use?

Bring your own keys for OpenRouter, Anthropic, OpenAI, Gemini, DeepSeek, Groq, Mistral, NVIDIA NIM, or any OpenAI-compatible endpoint, or run fully offline against Ollama and llama.cpp.

### Is policy enforcement on by default?

No. The default developer profile is intentionally frictionless for solo work. Select `safe-dev`, `team`, `enterprise`, or `robotics`, or set an organization policy, when you need enforcement that fails closed.

### What does the gateway do?

`dirgha gateway` puts deterministic Lokahi enforcement in front of an agent you already run, over loopback only, so its tool calls are subject to the same human-authored policy.

### Can I verify a run after the fact?

Yes. Governed actions seal per-host ledger segments and traces that verify offline with the evidence commands, without trusting the machine that produced them.

### Does Dirgha replace sandboxing?

No. Dirgha governs decisions at the application layer and records them. Operating-system and container isolation remain separate controls you should still apply.

## Canonical links

- [Getting started](docs/getting-started.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Safety](docs/safety.md)
- [Host execution](docs/host-exec.md)
- [MCP tools](docs/mcp-tools.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Security](SECURITY.md)
- [Support](SUPPORT.md)
- [License](LICENSE)
- [Releases](https://github.com/Dirgha-AI/dirgha/releases)

Report vulnerabilities privately to [hello@dirgha.ai](mailto:hello@dirgha.ai) with `SECURITY` in the subject. See [SECURITY.md](SECURITY.md).

---

<div align="center">

[Website](https://dirgha.ai) · [GitHub](https://github.com/Dirgha-AI) · [X](https://x.com/salik) · [Sponsor](https://github.com/sponsors/Dirgha-AI) · [Contact](mailto:hello@dirgha.ai)

<sub>Dirgha builds open runtime, security, and payment infrastructure for enterprise agents and robots.</sub>

</div>
