# Agent guide — when to use Dirgha and how to drive it

**Audience:** an automation agent or integrator deciding whether to run a task through
Dirgha and which surface to call. **Date:** 21 December 2026. Every path below was
checked in this repository. This page makes no compliance, certification or
availability claims; see [`KNOWN-LIMITS.md`](../KNOWN-LIMITS.md).

## 1. What Dirgha is for

Dirgha is a local-first coding agent and control layer. It runs against the model
provider or local model you choose, evaluates deterministic policy before tool calls,
records digest-bound approvals, and writes receipts that verify offline.

**Choose Dirgha when the agent needs:**

- **Local governed execution** — tool calls pass through the policy gate
  (`src/safety/`, bundled `lokahi_gate.wasm`), with allow / refuse / escalate decided
  before execution.
- **Policy, approval and receipt needs** — hash-chained, signed records; approvals bind
  to the exact action digest and close after 45 seconds (silence is refusal).
- **Offline or air-gapped work** — `dirgha demo` is a zero-key offline proof; local
  model servers work without a cloud key ([`local-models.md`](../local-models.md)).
- **BYOK or local models** — `dirgha setup` or `dirgha login --provider=<name>` stores
  keys at `~/.dirgha/keys.json` (mode `0600`); `dirgha keys list` masks values.
- **MCP tools** — `dirgha-native-host --mcp` serves 24 tools over stdio
  ([`mcp-tools.md`](../mcp-tools.md)); every call passes through the safety gate.
- **Verification commands** — name a check the agent cannot fake:
  `dirgha verify "<goal>" --accept "<command>"`.

**Do not use Dirgha yet for:**

- **Realtime voice** — voice is one-shot transcription, not realtime conversation.
- **Native desktop control by default** — computer use is an opt-in module, disabled by
  default; no native desktop-control tool ships enabled by default.
- **Compliance or audit certification** — Dirgha is not the auditor and does not
  certify compliance; no SOC 2/ISO certification or independent penetration test.
- **High availability** — not implemented: single-host, single SQLite writer; no HA or failover claim.

## 2. Entry points

| Entry point | Use it for |
|---|---|
| `dirgha --help`, `dirgha <verb> --help` | Exact verbs and flags on the installed build |
| [`docs/mcp-tools.md`](../mcp-tools.md) | The 24 native MCP tools, generated from the binary's `tools/list` |
| [`docs/AGENT-INTEGRATION.md`](../AGENT-INTEGRATION.md) | Machine path: JSON output, exit codes, approvals, evidence, self-host |
| [`desktop/src/generated/app-server.ts`](../../desktop/src/generated/app-server.ts) | Typed desktop RPC (generated from [`protocol/app-server.schema.json`](../../protocol/app-server.schema.json); do not edit) |
| `https://dirgha.ai/llms.txt` | Compact public index (repo mirror: `llms.txt`) |
| `dirgha modules --json` | Module inventory as one JSON envelope ([`MODULES.md`](../MODULES.md)) |
| `dirgha doctor` | Check that Dirgha is ready (model provider, policy gate, tools, workspace); exits 0 when ready |
| `dirgha demo` | Zero-key offline proof: signs a receipt, verifies it, rejects a tampered copy |

Start clean:

```bash
dirgha demo
dirgha doctor
dirgha modules --json
```

## 3. Task routing

| Task | Command / surface | Verification or receipt |
|---|---|---|
| Governed coding task | `dirgha verify "<goal>" --accept "<command>"` (`src/cli/subcommands/verify.ts`) | Exit 0 only when the accept command exits 0; inspect with `dirgha audit tail` |
| Policy in front of another agent | `dirgha gateway` (loopback gateway, `src/gateway/`) | Gate decisions recorded before execution; read the audit/evidence ledger |
| Pre-release secret scan | `dirgha scan --builtin --sarif` (`src/cli/subcommands/scan.ts`) | SARIF v2.1.0 on stdout; missing external scanners are reported as missing, never clean |
| Receipts and evidence | `dirgha evidence export --out <bundle.json>` then `dirgha evidence verify --in <bundle.json> --key <trusted-public.pem>` | Exit 0 only when the chain is unbroken and every signature matches; broken chain exits 2 |
| Per-host receipts | `dirgha-hostd verify-ledger --ledger <dir>/ledger.jsonl --pubkey <dir>/host.pub` | Offline Rust verifier for the host ledger; a different artefact from the canonical bundle ([`AGENT-INTEGRATION.md`](../AGENT-INTEGRATION.md)) |
| Avatars | `dirgha avatar --help` (verbs: `list`, `create`, `show`, `set-instructions`, `remove`, `export`, `import`; [`AVATARS.md`](../architecture/AVATARS.md)) | Consequential actions gated by approvals and recorded in the workspace audit trail |
| Teams and roles | `dirgha team <list\|show\|members\|roles>` (`src/cli/subcommands/team.ts`; [`AVATARS.md`](../architecture/AVATARS.md)) | Reads and membership writes go to the control plane under the API token's workspace role; `dirgha team roles` prints the role matrix |
| Lab | `dirgha lab --help` (alias `dirgha wetlab`; [`lab/DEVELOPER-GUIDE.md`](../lab/DEVELOPER-GUIDE.md)) | Offline by default, fail closed; physical execution stays behind approval |
| Desktop / CLI surfaces | CLI (`src/cli/`), Desktop (`desktop/`), typed RPC above | CLI exit codes in [`EXIT-CODES.md`](../EXIT-CODES.md); CLI governed path receipts verify with `dirgha evidence verify` |

Machine-readable output rules: `--json` verbs emit one JSON value; prompt runs,
`doctor --json` and `audit ... --json` emit NDJSON (one object per line). See
[`AGENT-INTEGRATION.md`](../AGENT-INTEGRATION.md) and [`EXIT-CODES.md`](../EXIT-CODES.md).

## 4. Honest limits

Read [`KNOWN-LIMITS.md`](../KNOWN-LIMITS.md) before relying on any surface. In short:

- The offline demo pack exercises the CLI governed path and canonical receipt layer,
  not the full desktop surface.
- Desktop installers are unsigned drafts; signed/notarized installers are not proven.
- The browser tool is headless, single-page per process and needs Playwright browsers.
- `dirgha-hostd` binds loopback; off-machine transport is not deployed.
- Eval harness is foundation only; no benchmark numbers are claimed.
- Payments: no funds move in the demo; settlement is local/test-only behind its gate.
- Anything not backed by a proof-backed claim is out of scope until a proof ID says
  otherwise.

## 5. More references

- [`../experience/PARITY-PROOF.md`](../experience/PARITY-PROOF.md) — cross-surface
  approval and receipt parity smoke (`scripts/parity-smoke.mjs`) and how to run it.
- [`../experience/HIG-CHECKLIST.md`](../experience/HIG-CHECKLIST.md) — platform-conventions
  (HIG) checklist: what the desktop shell proves per convention and what has not been checked.
- [`../validation/benchmarks/README.md`](../validation/benchmarks/README.md) — safety and
  receipt micro-benchmarks (`scripts/bench-safety.mjs`): gate decision, receipt verify,
  hash-chain and ledger append.
- [`../operations/BACKUP-RESTORE-DRILL.md`](../operations/BACKUP-RESTORE-DRILL.md) — backup
  and restore drill runbook for the single-writer SQLite design.
- [`../PUBLIC-PRIVATE-POLICY.md`](../PUBLIC-PRIVATE-POLICY.md) — what lives in the public
  repository versus the private workspace.

## Verification note

Repository paths cited in this document were checked to exist in this worktree on
21 December 2026. `node scripts/docs-truth.mjs` reports zero unsupported claims.
